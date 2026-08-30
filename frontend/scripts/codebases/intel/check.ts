// SPDX-License-Identifier: AGPL-3.0-only
/**
 * `build-codebases --check-intel [<lang> <slug>]` — validate served intel
 * sidecars against the files they annotate (spec §2):
 *  - schema parse;
 *  - every ref coordinate exists, the line is typeable, and the segment text
 *    is the symbol's name (or ends with it: qualified names, quoted import
 *    paths);
 *  - `enclosing` / symbol indices in range; ids unique; lines sorted by
 *    (c, l); refs sorted by segmentIndex with no duplicates;
 *  - corpus definitions point at a fileId in the spine (and at a valid
 *    chunk/line of that file when coordinates are present);
 *  - coverage report: % typeable lines with ≥1 ref, % identifier segments
 *    referenced, % symbols with doc, tier mix, def.where mix, bytes;
 *  - v2 (intel-spec-v2 §1/§2): shared stubs resolvable in the shared doc
 *    (`index.intelShared`); every `sig`/`type`/`declaredType` type-ref
 *    `symbol` index in range and every `symbolId` resolvable (file table or
 *    shared doc); member `symbol` indices in range; `parts` sorted by offset;
 *    `memberTotal ≥ members.length`; members sorted exported-first-then-name
 *    (warning); shared-doc records must use `symbolId`, never `symbol`.
 * Returns problems (hard, exit 1) + stats; never throws on a bad sidecar.
 */
import { readdir, readFile, stat } from "node:fs/promises";
import { existsSync, readFileSync } from "node:fs";
import { join } from "node:path";
import {
  CODE_INTEL_MEMBER_CAP,
  CODE_INTEL_SHARED_MAX_BYTES,
  CodeFileIntelSchema,
  CodeFileSchema,
  CodeIntelSharedSchema,
  CodebaseIndexSchema,
  CodebaseSpineSchema,
  intelSharedFileFor,
  intelSharedFiles,
  isCodeIntelSymbolStub,
  type CodeIntelSharedRef,
  type CodeFile,
  type CodeFileIntel,
  type CodeIntelMember,
  type CodeIntelShared,
  type CodeIntelSignature,
  type CodeIntelSymbol,
  type CodeIntelTypeInfo,
  type CodeIntelTypeRef,
} from "@monkeytype/schemas/codebases";
import type { LanguageId } from "../languages";

export type IntelCheckStats = {
  files: number;
  filesWithIntel: number;
  bytes: number;
  typeableLines: number;
  linesWithRef: number;
  linesWithEnclosing: number;
  identifierSegments: number;
  identifierSegmentsReferenced: number;
  refs: number;
  symbols: number;
  symbolsWithDoc: number;
  tierMix: Record<string, number>;
  whereMix: Record<string, number>;
  roleMix: Record<string, number>;
  kindMix: Record<string, number>;
  /** v2 */
  sharedStubs: number;
  sharedSymbols: number;
  sharedBytes: number;
  symbolsWithSig: number;
  symbolsWithType: number;
  symbolsWithDeclaredType: number;
  typeRefs: number;
  /** the HEAD symbol of the ref resolved */
  typeRefsResolved: number;
  /** the head OR at least one `parts[]` symbol resolved — what the panel
   *  actually renders as a drillable chip (php request) */
  typeRefsAnyResolved: number;
  members: number;
  /** v3 §1.1 */
  aliases: number;
  aliasedRefs: number;
  /** v3 S2: corpus definitions by what the built corpus can say about them */
  corpusDefs: number;
  corpusDefsServed: number;
  corpusDefsUnserved: number;
  corpusDefsUnknown: number;
  corpusDefsMissing: number;
  /** served files with no sidecar, split by cause (go request) */
  filesNoIdentifiers: number;
  filesNotCovered: number;
  /** the first few of those, so "N not covered" is actionable */
  filesNotCoveredExamples: string[];
  /** v3 §2: shards of the shared document */
  sharedShards: number;
  /** v2 coverage by kind (per-file records + shared records once) */
  functionSymbols: number;
  functionSymbolsWithSig: number;
  typeSymbols: number;
  typeSymbolsWithMembers: number;
  varSymbols: number;
  varSymbolsWithDeclaredType: number;
  /** transient: every id some sidecar carries (a shared record may point at
   *  those as well as at other shared records) */
  sharedTargets?: Set<string>;
};

export type IntelCheckReport = {
  dir: string;
  problems: string[];
  warnings: string[];
  stats: IntelCheckStats;
};

const IDENT_RE = /^[A-Za-z_$][\w$]*$/;
const IDENT_TYPES = new Set([
  "function",
  "type",
  "variable",
  "constant",
  "plain",
]);

export function emptyIntelStats(): IntelCheckStats {
  return {
    files: 0,
    filesWithIntel: 0,
    bytes: 0,
    typeableLines: 0,
    linesWithRef: 0,
    linesWithEnclosing: 0,
    identifierSegments: 0,
    identifierSegmentsReferenced: 0,
    refs: 0,
    symbols: 0,
    symbolsWithDoc: 0,
    tierMix: {},
    whereMix: {},
    roleMix: {},
    kindMix: {},
    sharedStubs: 0,
    sharedSymbols: 0,
    sharedBytes: 0,
    symbolsWithSig: 0,
    symbolsWithType: 0,
    symbolsWithDeclaredType: 0,
    typeRefs: 0,
    typeRefsResolved: 0,
    typeRefsAnyResolved: 0,
    members: 0,
    aliases: 0,
    aliasedRefs: 0,
    corpusDefs: 0,
    corpusDefsServed: 0,
    corpusDefsUnserved: 0,
    corpusDefsUnknown: 0,
    corpusDefsMissing: 0,
    filesNoIdentifiers: 0,
    filesNotCovered: 0,
    filesNotCoveredExamples: [],
    sharedShards: 0,
    functionSymbols: 0,
    functionSymbolsWithSig: 0,
    typeSymbols: 0,
    typeSymbolsWithMembers: 0,
    varSymbols: 0,
    varSymbolsWithDeclaredType: 0,
  };
}

const emptyStats = emptyIntelStats;
export const emptyIntelCheckStats = emptyIntelStats;

const FUNCTION_KINDS = new Set(["function", "method"]);
const TYPE_ONLY_KINDS = new Set([
  "type",
  "struct",
  "interface",
  "class",
  "enum",
]);
const VAR_KINDS = new Set(["variable", "constant", "parameter", "field"]);

const SIG_KINDS = new Set(["function", "method", "unknown"]);
const TYPE_KINDS = new Set([
  "type",
  "struct",
  "interface",
  "class",
  "enum",
  "unknown",
  // a namespace carries members without being a type: TS/JSX `namespace JSX`,
  // C++/C# `namespace`, a Go package's exported set
  "module",
  "package",
]);
const DECL_KINDS = new Set([
  "variable",
  "constant",
  "parameter",
  "field",
  "unknown",
]);
/**
 * v3, narrowed after G5: a CALLABLE may carry a declared type INSTEAD OF a
 * `sig`. An optional method property (`componentDidMount?(): void`) types as
 * `(() => void) | undefined`, which no signature can express, so the ts/js
 * adapter records the type it does have — correct data, and the mirror of the
 * rule that made `sig` legal on a value kind (a function-valued constant).
 *
 * Putting `function`/`method` into DECL_KINDS outright, as the hardening round
 * did, was a blanket allow: it also accepted a callable that carries BOTH.
 * Measured over all 16 built pilots, `sig` AND `declaredType` on one callable
 * occurs **0** times (preact 49/49, hono 1/1 and every other no-sig callable
 * carry only the declaredType), so requiring the substitution to be real costs
 * nothing today and keeps the signal. A kind that IS a type
 * (class/interface/struct/enum/type) or a namespace is still reported either
 * way: python's `typing.Optional` (kind `class`, with a declaredType) is
 * exactly the shape this rule exists to surface.
 */
const DECL_SUBSTITUTE_KINDS = new Set(["function", "method"]);

/** Compare members the way the spec orders them: exported first, then name. */
export function memberOrder(a: CodeIntelMember, b: CodeIntelMember): number {
  const ea = a.exported === true ? 0 : 1;
  const eb = b.exported === true ? 0 : 1;
  if (ea !== eb) {
    return ea - eb;
  }
  return a.name < b.name ? -1 : a.name > b.name ? 1 : 0;
}

/**
 * v2 structure checks for ONE (materialised) symbol. `resolve` answers whether
 * a symbol id is known (file table or shared doc); `symbolsLength` bounds the
 * numeric indices (0 for shared-doc records, where indices are forbidden).
 */
export function checkSymbolV2(
  sym: CodeIntelSymbol,
  where: string,
  ctx: {
    stats: IntelCheckStats;
    problems: string[];
    warnings: string[];
    resolve: (id: string) => boolean;
    symbolsLength: number;
    inShared: boolean;
  },
): void {
  const { stats, problems, warnings } = ctx;
  const ref = (r: CodeIntelTypeRef | undefined, at: string): void => {
    if (r === undefined) {
      return;
    }
    stats.typeRefs++;
    let resolved = false;
    if (r.symbol !== undefined) {
      if (ctx.inShared) {
        problems.push(
          `${where}: ${at} uses a per-file symbol index inside the shared doc (use symbolId)`,
        );
      } else if (r.symbol >= ctx.symbolsLength) {
        problems.push(`${where}: ${at} symbol #${r.symbol} out of range`);
      } else {
        resolved = true;
      }
    }
    if (r.symbolId !== undefined) {
      if (ctx.resolve(r.symbolId)) {
        resolved = true;
      } else {
        problems.push(
          `${where}: ${at} symbolId ${r.symbolId} resolves to nothing`,
        );
      }
    }
    if (resolved) {
      stats.typeRefsResolved++;
    }
    let anyResolved = resolved;
    let prevEnd = -1;
    for (const p of r.parts ?? []) {
      if (p.at[0] < prevEnd || p.at[1] < p.at[0] || p.at[1] > r.text.length) {
        problems.push(
          `${where}: ${at} parts not sorted/inside text at ${JSON.stringify(p.text)}`,
        );
      }
      prevEnd = p.at[1];
      if (r.text.slice(p.at[0], p.at[1]) !== p.text) {
        problems.push(
          `${where}: ${at} part ${JSON.stringify(p.text)} != text slice`,
        );
      }
      if (p.symbol !== undefined) {
        if (ctx.inShared || p.symbol >= ctx.symbolsLength) {
          problems.push(`${where}: ${at} part symbol #${p.symbol} invalid`);
        } else {
          anyResolved = true;
        }
      }
      if (p.symbolId !== undefined) {
        if (ctx.resolve(p.symbolId)) {
          anyResolved = true;
        } else {
          problems.push(
            `${where}: ${at} part symbolId ${p.symbolId} resolves to nothing`,
          );
        }
      }
    }
    if (anyResolved) {
      stats.typeRefsAnyResolved++;
    }
  };
  const sig = (s: CodeIntelSignature | undefined, at: string): void => {
    if (s === undefined) {
      return;
    }
    ref(s.receiver?.type, `${at} receiver`);
    s.params.forEach((p, i) =>
      ref(p.type, `${at} param #${i} ${p.name ?? ""}`),
    );
    s.returns.forEach((p, i) => ref(p.type, `${at} return #${i}`));
  };
  const type = (t: CodeIntelTypeInfo | undefined, at: string): void => {
    if (t === undefined) {
      return;
    }
    ref(t.underlying, `${at} underlying`);
    (t.extends ?? []).forEach((e, i) => ref(e, `${at} extends #${i}`));
    (t.implements ?? []).forEach((e, i) => ref(e, `${at} implements #${i}`));
    if (t.memberTotal !== undefined && t.memberTotal < t.members.length) {
      problems.push(
        `${where}: ${at} memberTotal ${t.memberTotal} < ${t.members.length} members`,
      );
    }
    if (t.members.length > CODE_INTEL_MEMBER_CAP) {
      problems.push(
        `${where}: ${at} ${t.members.length} members > cap ${CODE_INTEL_MEMBER_CAP}`,
      );
    }
    const names = new Set<string>();
    t.members.forEach((m, i) => {
      stats.members++;
      const mat = `${at} member ${m.name}`;
      // Overloading languages (java, kotlin, csharp, cpp, swift) legally
      // declare several members sharing one name and kind; what must stay
      // unique is the member's IDENTITY, so the key carries every
      // discriminator an extractor can supply: each parameter by BOTH its
      // rendered text and its resolved symbol (two overloads can render the
      // same "Optional<?>" for different types, and "ByteBuffer" vs
      // "ByteBuffer[]" resolve to the same head symbol), the one-line
      // signature (where Swift's argument labels live), and finally the
      // symbol the row drills into.
      const paramKey =
        m.sig === undefined
          ? ""
          : m.sig.params
              .map(
                (p) =>
                  `${p.type?.text ?? "?"}#${p.type?.symbolId ?? p.type?.symbol ?? ""}${p.variadic === true ? "..." : ""}`,
              )
              .join(",");
      const key = `${m.kind}:${m.name}:${paramKey}:${m.sigText ?? ""}:${m.symbolId ?? m.symbol ?? ""}`;
      if (names.has(key)) {
        problems.push(`${where}: ${mat} duplicated`);
      }
      names.add(key);
      ref(m.type, mat);
      sig(m.sig, mat);
      if (m.symbol !== undefined) {
        if (ctx.inShared) {
          problems.push(
            `${where}: ${mat} uses a per-file symbol index inside the shared doc (use symbolId)`,
          );
        } else if (m.symbol >= ctx.symbolsLength) {
          problems.push(`${where}: ${mat} symbol #${m.symbol} out of range`);
        }
      }
      if (m.symbolId !== undefined && !ctx.resolve(m.symbolId)) {
        problems.push(
          `${where}: ${mat} symbolId ${m.symbolId} resolves to nothing`,
        );
      }
      if (m.sigText !== undefined && m.sigText.length > 200) {
        problems.push(`${where}: ${mat} sigText > 200`);
      }
      const prev = t.members[i - 1];
      if (prev !== undefined && memberOrder(prev, m) > 0) {
        problems.push(
          `${where}: ${at} members not sorted (exported first, then name) at ${m.name}`,
        );
      }
    });
  };
  if (FUNCTION_KINDS.has(sym.kind)) {
    stats.functionSymbols++;
    if (sym.sig !== undefined) {
      stats.functionSymbolsWithSig++;
    }
  } else if (TYPE_ONLY_KINDS.has(sym.kind)) {
    stats.typeSymbols++;
    if (sym.type !== undefined && sym.type.members.length > 0) {
      stats.typeSymbolsWithMembers++;
    }
  } else if (VAR_KINDS.has(sym.kind)) {
    stats.varSymbols++;
    if (sym.declaredType !== undefined) {
      stats.varSymbolsWithDeclaredType++;
    }
  }
  if (sym.sig !== undefined) {
    stats.symbolsWithSig++;
    // A function-VALUED constant/field/parameter/variable is the ordinary
    // shape in every language with first-class functions (ts/js `const f = ()
    // => …`, go func values, rust closures, python callables) and the kind
    // vocabulary has no "function-valued constant" — so a `sig` alone says
    // nothing. Only a record that carries a signature and NO type at all is
    // odd enough to report.
    if (
      !SIG_KINDS.has(sym.kind) &&
      sym.declaredType === undefined &&
      sym.type === undefined
    ) {
      warnings.push(`${where}: ${sym.name} has sig but kind ${sym.kind}`);
    }
    sig(sym.sig, "sig");
  }
  if (sym.type !== undefined) {
    stats.symbolsWithType++;
    if (!TYPE_KINDS.has(sym.kind)) {
      warnings.push(`${where}: ${sym.name} has type info but kind ${sym.kind}`);
    }
    type(sym.type, "type");
  }
  if (sym.declaredType !== undefined) {
    stats.symbolsWithDeclaredType++;
    if (DECL_SUBSTITUTE_KINDS.has(sym.kind)) {
      if (sym.sig !== undefined) {
        warnings.push(
          `${where}: ${sym.name} has declaredType but kind ${sym.kind} already has a sig`,
        );
      }
    } else if (!DECL_KINDS.has(sym.kind)) {
      warnings.push(
        `${where}: ${sym.name} has declaredType but kind ${sym.kind}`,
      );
    }
    ref(sym.declaredType, "declaredType");
  }
}

/**
 * Validate every record of a shared doc (keys sorted, ids consistent, refs by
 * `symbolId` only). A `symbolId` may name another shared record or an id some
 * sidecar carries inline (`stats.sharedTargets`, filled by the per-file
 * checks — run this AFTER them). Corpus symbols are allowed here: the
 * `typed` share policy moves every structured symbol to the shared table.
 */
export function checkSharedDoc(
  shared: CodeIntelShared,
  ctx: { stats: IntelCheckStats; problems: string[]; warnings: string[] },
): void {
  const ids = Object.keys(shared.symbols);
  const sorted = [...ids].sort();
  if (ids.some((id, i) => id !== sorted[i])) {
    ctx.problems.push("shared: records not sorted by id");
  }
  const resolve = (id: string): boolean =>
    shared.symbols[id] !== undefined ||
    ctx.stats.sharedTargets?.has(id) === true;
  for (const [id, sym] of Object.entries(shared.symbols)) {
    ctx.stats.sharedSymbols++;
    if (sym.id !== id) {
      ctx.problems.push(`shared: record ${id} has id ${sym.id}`);
    }
    checkSymbolV2(sym, `shared ${sym.name}`, {
      ...ctx,
      resolve,
      symbolsLength: 0,
      inShared: true,
    });
  }
}

function bump(rec: Record<string, number>, key: string): void {
  rec[key] = (rec[key] ?? 0) + 1;
}

/**
 * Per-language spellings the shared segment matcher has to know about.
 *
 * This is a TABLE, not a code path per language: every rule below is written
 * once in `segmentNamesSymbol`, and a row only says which languages spell
 * that shape. A caller that does not know the language (the unit tests, an
 * old sidecar with no index.json) gets `ANY_DIALECT`, the union of every row,
 * so nothing regresses when the language is unknown.
 */
export type SegmentDialect = {
  /** characters that belong INSIDE an identifier beyond `[\w$]` — ES private
   *  names are spelled with the `#`, so the symbol IS `#routes` and the
   *  tokenizer's segment is `.#routes.` */
  identExtra?: string;
  /** leading markers a segment carries that the symbol name does not — PHP
   *  writes `$request` for the symbol `request` */
  sigils?: string[];
  /** symbol names embed their argument labels (Swift `index(after:)`,
   *  `min(count:sortedBy:)`; Objective-C `initWithFrame:`), and the tokenizer
   *  puts the base name and each label on its own segment */
  selectorNames?: boolean;
  /** the language lets a declaration site drop a suffix of the symbol's name:
   *  C# writes `[Obsolete]` for the type `ObsoleteAttribute` */
  nameSuffixes?: string[];
};

export const SEGMENT_DIALECTS: Partial<Record<LanguageId, SegmentDialect>> = {
  javascript: { identExtra: "#" },
  typescript: { identExtra: "#" },
  php: { sigils: ["$"] },
  swift: { selectorNames: true },
  csharp: { nameSuffixes: ["Attribute"] },
};

/** the union of every row — used when the language is unknown */
const ANY_DIALECT: SegmentDialect = {
  identExtra: "#",
  sigils: ["$"],
  selectorNames: true,
  nameSuffixes: ["Attribute"],
};

function dialectOf(language: string | undefined): SegmentDialect {
  if (language === undefined) {
    return ANY_DIALECT;
  }
  return SEGMENT_DIALECTS[language as LanguageId] ?? {};
}

/** `^[^\w$X]*([\w$X]+)[^\w$]*$` for the dialect's extra identifier chars */
const gluedRes = new Map<string, RegExp>();
function gluedRe(identExtra: string): RegExp {
  let re = gluedRes.get(identExtra);
  if (re === undefined) {
    // identExtra is a literal from the table above; keep it regex-safe
    const x = identExtra.replace(/[\\\]^-]/g, "\\$&");
    re = new RegExp(`^[^\\w$${x}]*([\\w$${x}]+)[^\\w$]*$`);
    gluedRes.set(identExtra, re);
  }
  return re;
}

/**
 * Does the served segment text name this symbol? The rules, in order:
 *  1. exact, or exact once the quotes are stripped (`"errors"`);
 *  2. GLUED segment — the tokenizer fuses an identifier with the punctuation
 *     around it into one segment: a qualifier in front of a qualified type
 *     (`tea.`, `(tea.`, `[]key.`, `std::`, `Slim\`) or a name the highlight
 *     query never captured (`RouteRunner(`, `HttpException)`, `static::`).
 *     `join.ts qualifierSegment` produces exactly this shape;
 *  3. a qualified tail (`pkg.Name`, `github.com/x/ansi`);
 *  4. SELECTOR-STYLE names — the base name and each argument label of
 *     `index(after:)` each name the symbol (dialect: `selectorNames`);
 *  5. a SIGIL the language writes but the symbol name does not (dialect:
 *     `sigils`, PHP `$request`);
 *  6. a NAME SUFFIX the declaration site may drop (dialect: `nameSuffixes`,
 *     C# `[Obsolete]` for the type `ObsoleteAttribute`).
 * An IMPORT ALIAS is NOT a rule here — it is a property of one file, not of
 * the language, and it is checked against the sidecar's own `aliases` table
 * (intel-spec-v2 §1.1) in `checkFileIntel`.
 * `language` selects the dialect; omit it and every rule is enabled.
 */
export function segmentNamesSymbol(
  text: string,
  name: string,
  language?: string,
): boolean {
  if (name.length === 0) {
    return false;
  }
  if (text === name) {
    return true;
  }
  const d = dialectOf(language);
  const unquoted = text.replace(/^["'`]+|["'`]+$/g, "");
  if (unquoted === name) {
    return true;
  }
  if (gluedRe(d.identExtra ?? "").exec(text)?.[1] === name) {
    return true;
  }
  if (unquoted.endsWith(name)) {
    const before = unquoted[unquoted.length - name.length - 1];
    if (before === undefined || !/[\w$]/.test(before)) {
      return true;
    }
  }
  if (d.selectorNames === true) {
    const compound = /^([^(]*)\((.*)\)$/.exec(name);
    if (compound !== null) {
      const base = compound[1] ?? "";
      if (base !== "" && segmentNamesSymbol(text, base, language)) {
        return true;
      }
      for (const label of (compound[2] ?? "").split(":")) {
        if (label !== "" && label !== "_" && unquoted === label) {
          return true;
        }
      }
    }
  }
  for (const sigil of d.sigils ?? []) {
    if (
      text.startsWith(sigil) &&
      text.length > sigil.length &&
      segmentNamesSymbol(text.slice(sigil.length), name, language)
    ) {
      return true;
    }
  }
  for (const suffix of d.nameSuffixes ?? []) {
    if (
      name.length > suffix.length &&
      name.endsWith(suffix) &&
      segmentNamesSymbol(text, name.slice(0, -suffix.length), language)
    ) {
      return true;
    }
  }
  return false;
}

/** Validate ONE sidecar against its file. Pure; used by the unit tests. */
export function checkFileIntel(
  file: CodeFile,
  intel: CodeFileIntel,
  ctx: {
    stats: IntelCheckStats;
    problems: string[];
    warnings: string[];
    /** fileId → CodeFile (lazy) for corpus def coordinate checks */
    loadFile?: (fileId: string) => CodeFile | undefined;
    spineIds?: Set<string>;
    /** v3 S2: repo-relative path of every SERVED file (the spine), so a
     *  corpus `def.path` that names a served file but carries no `fileId` is
     *  a join miss rather than an unserved definition */
    spinePaths?: Set<string>;
    /** v3 S2: does this repo-relative path exist in the CLONE? Supplied by
     *  the build (it has the clone); absent for a check over an already-served
     *  corpus, and then an unserved `def.path` is only counted, never warned
     *  about — the check must not invent 1,660 warnings for data it cannot
     *  see. */
    inClone?: (path: string) => boolean;
    /** v2: the codebase's shared doc (stubs + symbolId refs resolve here) */
    shared?: CodeIntelShared;
    /** index.json's `language` — picks the SEGMENT_DIALECTS row. Absent =
     *  every dialect rule is enabled (see segmentNamesSymbol). */
    language?: string;
  },
): void {
  const { stats, problems } = ctx;
  const tag = intel.fileId;
  if (intel.fileId !== file.fileId) {
    problems.push(`${tag}: sidecar fileId ${intel.fileId} != ${file.fileId}`);
  }
  bump(stats.tierMix, `file:${intel.tier}`);
  const ids = new Set<string>();
  const fileIds = new Set(intel.symbols.map((e) => e.id));
  for (const id of fileIds) {
    stats.sharedTargets?.add(id);
  }
  const resolve = (id: string): boolean =>
    fileIds.has(id) || ctx.shared?.symbols[id] !== undefined;
  intel.symbols.forEach((entry, i) => {
    stats.symbols++;
    let s: CodeIntelSymbol;
    if (isCodeIntelSymbolStub(entry)) {
      stats.sharedStubs++;
      if (ids.has(entry.id)) {
        problems.push(`${tag}: duplicate symbol id ${entry.id}`);
      }
      ids.add(entry.id);
      const rec = ctx.shared?.symbols[entry.id];
      if (rec === undefined) {
        problems.push(
          `${tag}: shared stub #${i} ${entry.id} has no record in the shared doc`,
        );
        return;
      }
      s = rec;
      bump(stats.tierMix, s.tier);
      bump(stats.whereMix, s.def.where);
      bump(stats.kindMix, s.kind);
      if (s.doc !== undefined && s.doc.length > 0) {
        stats.symbolsWithDoc++;
      }
      return; // structure of shared records is checked once, in checkSharedDoc
    }
    s = entry;
    checkSymbolV2(s, `${tag}: symbol #${i} ${s.name}`, {
      stats,
      problems,
      warnings: ctx.warnings,
      resolve,
      symbolsLength: intel.symbols.length,
      inShared: false,
    });
    if (s.doc !== undefined && s.doc.length > 0) {
      stats.symbolsWithDoc++;
    }
    bump(stats.tierMix, s.tier);
    bump(stats.whereMix, s.def.where);
    bump(stats.kindMix, s.kind);
    if (ids.has(s.id)) {
      problems.push(`${tag}: duplicate symbol id ${s.id}`);
    }
    ids.add(s.id);
    if (s.tier === "fallback" && s.confidence === undefined) {
      ctx.warnings.push(
        `${tag}: fallback symbol #${i} ${s.name} has no confidence`,
      );
    }
    if (s.def.where === "corpus") {
      stats.corpusDefs++;
      if (s.def.fileId !== undefined) {
        stats.corpusDefsServed++;
        if (ctx.spineIds !== undefined && !ctx.spineIds.has(s.def.fileId)) {
          problems.push(
            `${tag}: symbol ${s.name} def.fileId ${s.def.fileId} not in spine`,
          );
        } else if (s.def.chunkIndex !== undefined && ctx.loadFile) {
          const defFile =
            s.def.fileId === file.fileId ? file : ctx.loadFile(s.def.fileId);
          const chunk = defFile?.chunks[s.def.chunkIndex];
          const line =
            s.def.lineIndex === undefined
              ? undefined
              : chunk?.lines[s.def.lineIndex];
          if (
            defFile !== undefined &&
            (chunk === undefined || line === undefined)
          ) {
            problems.push(
              `${tag}: symbol ${s.name} def coordinates ${s.def.fileId}@${s.def.chunkIndex}:${s.def.lineIndex} do not exist`,
            );
          }
        }
      } else {
        // S2 — a corpus symbol WITHOUT a served fileId. v2 warned about every
        // one of them (1,660 on gson alone) and v3 stopped warning about
        // package/module symbols, which silenced the only rule that caught a
        // fabricated path (12 of java's 36 corpus package symbols pointed at
        // a path that is nowhere in the clone). So: decide by what the built
        // corpus and the clone can actually prove, and say which case it is.
        if (s.def.path === "") {
          // nothing to validate: a namespace with no single defining file
          stats.corpusDefsUnknown++;
        } else if (ctx.spinePaths?.has(s.def.path) === true) {
          // the defining file IS served, so the join should have found its id
          stats.corpusDefsMissing++;
          ctx.warnings.push(
            `${tag}: corpus symbol ${s.name} has no fileId although ${s.def.path} is served (join miss)`,
          );
        } else if (ctx.inClone === undefined) {
          // no clone to check against — count it, do not guess
          stats.corpusDefsUnknown++;
        } else if (ctx.inClone(s.def.path)) {
          // exists in the repo, not in the served subset (size cap, curation,
          // headers, .d.ts, a directory for a package symbol): expected
          stats.corpusDefsUnserved++;
        } else {
          stats.corpusDefsMissing++;
          ctx.warnings.push(
            `${tag}: corpus symbol ${s.name} def.path ${s.def.path} does not exist in the clone`,
          );
        }
      }
    }
  });

  // v3 §1.1: the names THIS FILE binds a symbol to. Validated here so a
  // sidecar cannot smuggle an arbitrary name past the ref check below.
  const aliasesOf = new Map<number, Set<string>>();
  let prevAlias: [number, string] | undefined;
  for (const entry of intel.aliases ?? []) {
    const [index, alias] = entry;
    stats.aliases++;
    if (
      prevAlias !== undefined &&
      (prevAlias[0] > index ||
        (prevAlias[0] === index && prevAlias[1] >= alias))
    ) {
      problems.push(
        `${tag}: aliases not sorted/unique at #${index} ${JSON.stringify(alias)}`,
      );
    }
    prevAlias = entry;
    if (intel.symbols[index] === undefined) {
      problems.push(
        `${tag}: alias ${JSON.stringify(alias)} symbol #${index} out of range`,
      );
      continue;
    }
    if (!IDENT_RE.test(alias)) {
      problems.push(
        `${tag}: alias ${JSON.stringify(alias)} is not an identifier`,
      );
      continue;
    }
    let set = aliasesOf.get(index);
    if (set === undefined) {
      set = new Set();
      aliasesOf.set(index, set);
    }
    set.add(alias);
  }
  const aliasUsed = new Set<string>();

  let prevKey = -1;
  const referenced = new Set<string>();
  for (const rec of intel.lines) {
    const key = rec.c * 1_000_000 + rec.l;
    if (key <= prevKey) {
      problems.push(`${tag}: lines not sorted/unique at ${rec.c}:${rec.l}`);
    }
    prevKey = key;
    const chunk = file.chunks[rec.c];
    const line = chunk?.lines[rec.l];
    if (chunk === undefined || line === undefined) {
      problems.push(`${tag}: line ${rec.c}:${rec.l} does not exist`);
      continue;
    }
    if (!line.typeable) {
      problems.push(`${tag}: line ${rec.c}:${rec.l} is not typeable`);
    }
    if (rec.enclosing !== undefined) {
      stats.linesWithEnclosing++;
      if (intel.symbols[rec.enclosing] === undefined) {
        problems.push(
          `${tag}: line ${rec.c}:${rec.l} enclosing #${rec.enclosing} out of range`,
        );
      }
    }
    if (rec.refs.length > 0) {
      stats.linesWithRef++;
    }
    let prevSeg = -1;
    for (const [segmentIndex, symbolIndex, role] of rec.refs) {
      stats.refs++;
      bump(stats.roleMix, role);
      if (segmentIndex <= prevSeg) {
        problems.push(
          `${tag}: line ${rec.c}:${rec.l} refs not sorted/unique at segment ${segmentIndex}`,
        );
      }
      prevSeg = segmentIndex;
      const seg = line.segments[segmentIndex];
      const entry = intel.symbols[symbolIndex];
      const sym =
        entry === undefined
          ? undefined
          : isCodeIntelSymbolStub(entry)
            ? ctx.shared?.symbols[entry.id]
            : entry;
      if (seg === undefined) {
        problems.push(
          `${tag}: line ${rec.c}:${rec.l} segment ${segmentIndex} does not exist`,
        );
        continue;
      }
      if (entry === undefined) {
        problems.push(
          `${tag}: line ${rec.c}:${rec.l} symbol #${symbolIndex} out of range`,
        );
        continue;
      }
      if (sym === undefined) {
        continue; // unresolved stub: reported once above
      }
      // a quoted import path that IS the symbol's qualified name names it
      // (`"charm.land/bubbletea/v2"` → package `bubbletea`)
      const quotedQualified =
        sym.qualifiedName !== undefined &&
        seg.text.replace(/^["'`]+|["'`]+$/g, "") === sym.qualifiedName;
      // v3 §1.1: `import okio.Socket as OkioSocket` — the file writes the
      // symbol `Socket` as `OkioSocket`, and the sidecar says so. The alias
      // must be DECLARED for this exact symbol, so a ref that landed on the
      // wrong identifier is still a problem.
      const aliased = [...(aliasesOf.get(symbolIndex) ?? [])].some((a) =>
        segmentNamesSymbol(seg.text, a, ctx.language),
      );
      if (aliased) {
        stats.aliasedRefs++;
        for (const a of aliasesOf.get(symbolIndex) ?? []) {
          if (segmentNamesSymbol(seg.text, a, ctx.language)) {
            aliasUsed.add(`${symbolIndex}:${a}`);
          }
        }
      }
      if (
        !segmentNamesSymbol(seg.text, sym.name, ctx.language) &&
        !quotedQualified &&
        !aliased
      ) {
        problems.push(
          `${tag}: line ${rec.c}:${rec.l} segment ${segmentIndex} ${JSON.stringify(seg.text)} != symbol ${JSON.stringify(sym.name)}`,
        );
      }
      referenced.add(`${rec.c}:${rec.l}:${segmentIndex}`);
    }
  }

  for (const [index, names] of aliasesOf) {
    for (const alias of names) {
      if (!aliasUsed.has(`${index}:${alias}`)) {
        ctx.warnings.push(
          `${tag}: alias ${JSON.stringify(alias)} declared for symbol #${index} but no ref is written that way`,
        );
      }
    }
  }

  // Coverage denominators from the FILE (what a learner could ask about).
  file.chunks.forEach((chunk, c) => {
    chunk.lines.forEach((line, l) => {
      if (!line.typeable) {
        return;
      }
      stats.typeableLines++;
      line.segments.forEach((seg, s) => {
        if (!seg.typeable || !IDENT_TYPES.has(seg.tokenType)) {
          return;
        }
        if (!IDENT_RE.test(seg.text)) {
          return;
        }
        stats.identifierSegments++;
        if (referenced.has(`${c}:${l}:${s}`)) {
          stats.identifierSegmentsReferenced++;
        }
      });
    });
  });
}

/**
 * v3 §2: one shard of a sharded shared document — it must declare itself, fit
 * the cap, and hold exactly the ids the manifest routes to it (otherwise the
 * loader would fetch the wrong file and see a stub as unresolved).
 */
function checkShard(
  doc: CodeIntelShared,
  name: string,
  size: number,
  shardCount: number,
  ref: CodeIntelSharedRef | undefined,
  report: IntelCheckReport,
): void {
  if (doc.shard === undefined) {
    report.problems.push(`${report.dir}: shard ${name} has no shard record`);
  } else if (doc.shard.of !== shardCount) {
    report.problems.push(
      `${report.dir}: shard ${name} says ${doc.shard.of} shard(s), manifest has ${shardCount}`,
    );
  }
  // v3: a PROBLEM, not a warning. The cap is the contract the loader and the
  // CDN are sized against, and as a warning it could not fail a gate — which
  // is how python/sqlalchemy shipped a 8,388,908 B shard (300 B over) with
  // `problems: 0`. It is now unreachable for correct output: `shardSharedDoc`
  // budgets for the shard descriptor it was silently omitting.
  if (size > CODE_INTEL_SHARED_MAX_BYTES) {
    report.problems.push(
      `${report.dir}: shard ${name} is ${size} B, over the ${CODE_INTEL_SHARED_MAX_BYTES} B cap`,
    );
  }
  for (const id of Object.keys(doc.symbols)) {
    const routed = intelSharedFileFor(ref, id);
    if (routed !== name) {
      report.problems.push(
        `${report.dir}: shared record ${id} is in ${name} but the manifest routes it to ${String(routed)}`,
      );
      return;
    }
  }
}

/**
 * v3: the fraction of sidecar-CAPABLE served files (files with at least one
 * identifier token) a codebase must actually carry a sidecar for before the
 * check calls the ingest broken.
 *
 * Justified by measurement, not by taste: across the fifteen pilots built on
 * this branch the lowest legitimate value is kotlin/okhttp at 85.3 %
 * (481/564 — a repo with a large hand-written test tree the extractor does
 * not index), and the thirteen shipped pilots are all ≥ 97.8 %. The floor is
 * not a coverage target; it is the line under which "the extractor ran" stops
 * being a defensible description of the output. 50 % leaves a 35-point margin
 * under the worst real corpus and still fails a run that indexed a third of
 * the repo and stopped.
 */
export const INTEL_COVERAGE_FLOOR = 0.5;

/*
 * v3 gate, SUBSTANCE (adversarial finding G2). Counting sidecar FILES is a
 * proxy for "the ingest produced usable intel", and the proxy has now failed
 * twice: once on a missing directory and once on 33/33 schema-valid but EMPTY
 * sidecars (`symbols: []`, `lines: []`) that passed with 0 warnings and 0
 * problems while the panel rendered EmptyCard on all 10,709 typeable lines.
 * The floors below measure the CONTENT the panel actually reads.
 *
 * Every floor is derived from the sixteen pilots built on this branch and
 * leaves a margin far wider than the spread of that population — a gate that
 * fires on a healthy corpus is worse than the defect it looks for.
 */

/**
 * Fraction of TYPEABLE lines that carry at least one ref — the panel's own hit
 * rate, since a line with no ref renders EmptyCard.
 *
 * Measured, 16 pilots: min 55.65 % (typescript/zod, the tree-sitter fallback
 * tier), max 79.81 % (java/gson). The floor is 10 %: a 45-point margin under
 * the worst legitimate corpus (5.5× below it), while an ingest that produced
 * empty or near-empty sidecars sits at 0.0 %.
 */
export const INTEL_REF_LINE_FLOOR = 0.1;

/**
 * Symbols per sidecar-carrying file — the same defect from the other side: a
 * sidecar with no symbol table can hold no ref, and a corpus whose line
 * records survived but whose symbol tables did not still renders nothing.
 *
 * Measured, 16 pilots: min 52.4 (typescript/zod), max 575.9 (java/gson). The
 * floor is 2, i.e. 26× below the lowest legitimate corpus.
 */
export const INTEL_SYMBOLS_PER_FILE_FLOOR = 2;

/**
 * Fraction of callable symbols (kind `function`/`method`) that carry a
 * structured `sig` — the gating signal restored for M1/G5 after `declaredType`
 * became legal on a callable kind. Without it, no rule in this file required a
 * callable to describe its parameters at all.
 *
 * Measured, 16 pilots (`v2 coverage: functions with sig`): min 66.05 %
 * (python/sqlalchemy), then 68.88 % (rust/ripgrep) and 78.22 % (c/mimalloc),
 * with ten corpora at 100 %. The floor is 25 %: a 41-point margin under the
 * lowest legitimate corpus, and it still fails an adapter that stopped
 * emitting signatures.
 */
export const INTEL_SIG_RATIO_FLOOR = 0.25;

/** …and only once there are enough callables for a ratio to mean anything. The
 *  smallest callable population of the 16 pilots is 1,011 (typescript/hono by
 *  this file's accounting), so 200 is never reached by a real corpus. */
export const INTEL_SIG_RATIO_MIN_CALLABLES = 200;

/**
 * v3 (trust finding N1): the ledger is the gate's only authority, so reading it
 * must never fail quietly.
 *
 * `loadIntelLedger()` used to answer `new Set()` for a missing file AND for a
 * parse error, printing nothing — so deleting or corrupting one tracked file
 * turned the sweep back into its pre-G1 form: the dead codebase drops out of
 * `check`, `dead` is empty, and the sweep exits 0 on exactly the corpus the
 * gate exists to fail. Measured on a registered pilot stripped of its intel:
 * real ledger → `EXIT=1`, `1 REGISTERED codebase(s) … zig/n1-dead`; ledger
 * deleted → `EXIT=0`, the codebase never named; ledger replaced by
 * `{ this is not json` → `EXIT=0`, likewise.
 *
 * This parser therefore THROWS on every shape that is not a ledger. An empty
 * ledger is spelled `[]` — a deliberate, diffable, tracked statement that this
 * corpus requires intel of nothing, which is not something a missing file can
 * say by accident.
 */
export function parseIntelLedger(text: string, path: string): Set<string> {
  let parsed: unknown;
  try {
    parsed = JSON.parse(text);
  } catch (e) {
    throw new Error(
      `intel ledger ${path}: not valid JSON (${(e as Error).message}) — every ` +
        `--check-intel run reads this file to decide which codebases MUST carry intel, ` +
        `so an unreadable ledger disables the gate. Restore it ` +
        `(git checkout curation/intel.json); an intentionally empty ledger is written as [].`,
    );
  }
  if (!Array.isArray(parsed)) {
    throw new Error(
      `intel ledger ${path}: expected a JSON array of "<lang>/<slug>" strings, got ` +
        `${parsed === null ? "null" : typeof parsed} — an intentionally empty ledger is written as [].`,
    );
  }
  const bad = parsed.filter(
    (e) => typeof e !== "string" || !/^[a-z0-9_+-]+\/[A-Za-z0-9._-]+$/.test(e),
  );
  if (bad.length > 0) {
    const names = bad
      .slice(0, 5)
      .map((e) => JSON.stringify(e))
      .join(", ");
    throw new Error(
      `intel ledger ${path}: ${bad.length} entry/entries are not "<lang>/<slug>": ${names}`,
    );
  }
  // A duplicate is always a hand-edit gone wrong: `new Set()` would swallow it
  // and the printed "N registered" would then disagree with the file.
  const entries = parsed as string[];
  const dupes = [
    ...new Set(entries.filter((e, i) => entries.indexOf(e) !== i)),
  ];
  if (dupes.length > 0) {
    throw new Error(
      `intel ledger ${path}: ${dupes.length} duplicate entry/entries (${dupes.slice(0, 5).join(", ")}) — ` +
        `the ledger is a set; a duplicate means the file was edited by hand and not re-read`,
    );
  }
  return new Set(entries);
}

/**
 * v3 (R3a, rollout round): a ledger entry that names NOTHING must be loud.
 *
 * `planIntelSweep` puts a registered codebase with no output directory in
 * `notBuilt` and merely prints `not built on this host (skipped)` — deliberate,
 * because the local corpus is routinely deleted after a sync. But that made a
 * one-character typo in the tracked ledger a silent de-registration: with
 * `["zig/gtp_b", …]` for `zig/gtp-b`, the dead directory landed in `skipped`,
 * the phantom entry in `notBuilt`, and the sweep printed `problems: 0` and
 * exited 0 on a corpus with a registered, built, intel-less codebase
 * (measured).
 *
 * The catalog is the fix, and it is host-independent: `curation/sources.json`
 * lists every codebase this corpus can ever serve, so an entry that is not in
 * it can never be built, on any host, and is a typo or a stale removal — never
 * "not built here". This runs with no corpus on disk, which is what makes the
 * gate CI-callable (`--check-intel-ledger`).
 */
export function checkIntelLedgerRegistry(
  registered: ReadonlySet<string>,
  catalogued: ReadonlySet<string>,
  ledgerPath: string,
): string[] {
  const unknown = [...registered].filter((k) => !catalogued.has(k)).sort();
  if (unknown.length === 0) return [];
  return [
    `intel ledger ${ledgerPath}: ${unknown.length} entry/entries name no catalogued codebase: ${unknown.join(", ")} — ` +
      `every entry must be a "<lang>/<slug>" in curation/sources.json. An entry that matches nothing can never be built, ` +
      `so the sweep would file it under "not built on this host" forever and require intel of nothing`,
  ];
}

/**
 * v3 (adversarial finding G1): what the whole-corpus sweep must visit.
 *
 * The sweep used to build its list by filtering to directories that ALREADY
 * contained a `.intel.json`, so the one codebase whose intel build died was
 * the one codebase it skipped — and the sweep exited 0. The list now comes
 * from what the corpus SAYS should have intel:
 *
 *  - `expected` — the ledger `curation/intel.json`, the intel counterpart of
 *    `curation/built.json`: the codebases this corpus serves intel for. An
 *    entry whose directory exists and serves files but carries no intel at all
 *    is `dead`; it is checked, and it fails.
 *  - index metadata — `index.intel` / `index.intelShared` declare intel even
 *    when no sidecar survived on disk.
 *  - artefacts on disk — a `.intel.json` sidecar or an `.intel-shared.json`
 *    document. Present but unregistered is a warning, never a reason to skip.
 *
 * A ledger entry with NO output directory is `notBuilt`, not a problem: the
 * local corpus is routinely deleted after a sync, so failing on it would fire
 * on a healthy host. "Built, but has no intel" is the defect; "not built here"
 * is a fact about the host.
 */
export type IntelSweepPlan = {
  /** "lang/slug", sorted — every codebase checkIntelDir must run on */
  check: string[];
  /** registered, serves files, carries no intel artefact or declaration */
  dead: string[];
  /** registered, no output directory on this host */
  notBuilt: string[];
  /** has intel but is absent from the ledger */
  unregistered: string[];
  /** neither intel nor a registration — not checked */
  skipped: string[];
};

export async function planIntelSweep(
  root: string,
  expected: ReadonlySet<string>,
): Promise<IntelSweepPlan> {
  const plan: IntelSweepPlan = {
    check: [],
    dead: [],
    notBuilt: [],
    unregistered: [],
    skipped: [],
  };
  const seen = new Set<string>();
  if (existsSync(root)) {
    for (const lang of (await readdir(root)).sort()) {
      const langDir = join(root, lang);
      if (!(await stat(langDir)).isDirectory()) continue;
      for (const cb of (await readdir(langDir)).sort()) {
        const dir = join(langDir, cb);
        if (!(await stat(dir)).isDirectory()) continue;
        const key = `${lang}/${cb}`;
        seen.add(key);
        const top = await readdir(dir);
        const filesDir = join(dir, "files");
        const inFiles = existsSync(filesDir) ? await readdir(filesDir) : [];
        const served = inFiles.some(
          (n) => n.endsWith(".json") && !n.endsWith(".intel.json"),
        );
        let declared = false;
        try {
          const index = JSON.parse(
            await readFile(join(dir, "index.json"), "utf8"),
          ) as { intel?: unknown; intelShared?: unknown };
          declared =
            index.intel !== undefined || index.intelShared !== undefined;
        } catch {
          /* an unreadable index is the check's business, not the plan's */
        }
        const artefact =
          inFiles.some((n) => n.endsWith(".intel.json")) ||
          top.some((n) => n.endsWith(".intel-shared.json"));
        if (declared || artefact) {
          plan.check.push(key);
          if (!expected.has(key)) plan.unregistered.push(key);
        } else if (expected.has(key)) {
          // registered and built, with nothing to show for it — the G1 case
          plan.check.push(key);
          if (served) plan.dead.push(key);
        } else {
          plan.skipped.push(key);
        }
      }
    }
  }
  for (const key of [...expected].sort()) {
    if (!seen.has(key)) plan.notBuilt.push(key);
  }
  return plan;
}

/** The escape-hatch record `build-codebases` writes for a non-default build. */
export const INTEL_BUILD_RECORD = "intel-build.json";

/**
 * v3 (trust finding N5): a corpus built with an escape hatch must not pass.
 *
 * `INTEL_CC_ALLOW_STDLIB_MISMATCH=1` let a Linux host that is NOT the target
 * write sidecars claiming the target's stdlib; the output recorded only the
 * TARGET pin, `--check-intel` exited 0 with 0 problems, and ~22 of its 94 files
 * differ from the legal build. The build now writes `intel-build.json` (a file
 * `deploy/reconcile-manifests.cjs` never rewrites — it rebuilds `index.json`
 * from a literal and drops every key it does not know, `intel` included), and
 * this rule fails the corpus that carries a non-portable one.
 *
 * The record is written ONLY for a non-default build, so its absence is the
 * normal case and never a problem; a malformed one is, because a record that
 * cannot be read is the silent-disable shape all over again.
 */
function checkIntelBuildRecord(dir: string, report: IntelCheckReport): void {
  const path = join(dir, INTEL_BUILD_RECORD);
  if (!existsSync(path)) return;
  let rec: {
    portable?: unknown;
    overrides?: unknown;
    host?: unknown;
    note?: unknown;
  };
  try {
    rec = JSON.parse(readFileSync(path, "utf8")) as typeof rec;
  } catch (e) {
    report.problems.push(
      `${dir}: ${INTEL_BUILD_RECORD} is unreadable (${String(e).slice(0, 200)}) — it records how this corpus was built; a record that cannot be read cannot clear it`,
    );
    return;
  }
  const overrides = Array.isArray(rec.overrides)
    ? rec.overrides.map(String)
    : [];
  if (rec.portable === false) {
    report.problems.push(
      `${dir}: built NON-PORTABLY${overrides.length > 0 ? ` with ${overrides.join(", ")}` : ""}` +
        ` (${INTEL_BUILD_RECORD}: ${typeof rec.note === "string" ? rec.note.slice(0, 300) : "no note"})` +
        ` — these sidecars must not be published; re-ingest on the host the pins name`,
    );
    return;
  }
  if (overrides.length > 0 || typeof rec.host === "string") {
    report.warnings.push(
      `${dir}: built on a non-target ingest host${typeof rec.host === "string" ? ` (${rec.host})` : ""}` +
        `${overrides.length > 0 ? `, overrides ${overrides.join(", ")}` : ""} — see ${INTEL_BUILD_RECORD}`,
    );
  }
}

/**
 * v3 (R2, rollout round): the served manifest must still POINT at the intel
 * that is on disk.
 *
 * `deploy/reconcile-manifests.cjs` rebuilds every served `index.json` from a
 * literal (`version, language, codebase, repo, commit, license, totals,
 * spine`, plus `bundles`), so on the first deploy after an intel ingest it
 * would silently strip `intel` and `intelShared` from all 16 manifests — the
 * same class of bug that blanked the corpus totals in round 1 (memory:
 * corpus-manifest-clobber). The frontend gates the whole layer on the pointer:
 * `codebase-controller.ts` returns `undefined` for every sidecar when
 * `index.intel === undefined` in a production build, so the panel would render
 * "no metadata" on a corpus whose sidecars are all present and correct.
 *
 * Measured on `zig/gtp-b` (a copy of the shipped zig pilot) before this rule:
 * `index.intel` deleted, 33 sidecars and the shared doc untouched →
 * `files: 33/33 with sidecar`, `problems: 0`, `EXIT=0`. Deleting BOTH pointers
 * failed (10,300 problems) only because 10,298 shared STUBS were then
 * unresolvable — a codebase with no shared table would have passed either way.
 *
 * The rule is symmetric on purpose: artefacts with no pointer is the deploy
 * clobber; a pointer with no artefacts is a half-synced corpus.
 */
export function checkIntelPointers(
  dir: string,
  report: IntelCheckReport,
  found: {
    indexReadable: boolean;
    declaresIntel: boolean;
    declaresShared: boolean;
    intelSidecars: number;
    sharedDocs: number;
  },
): void {
  if (!found.indexReadable) return; // an unreadable index is already reported
  if (found.intelSidecars > 0 && !found.declaresIntel) {
    report.problems.push(
      `${dir}: ${found.intelSidecars} intel sidecar(s) on disk but index.json has no "intel" pointer — ` +
        `the panel gates every sidecar fetch on it, so this corpus serves intel that production would never ask for ` +
        `(a manifest rebuilt from a literal — deploy/reconcile-manifests.cjs — drops the key)`,
    );
  }
  if (found.sharedDocs > 0 && !found.declaresShared) {
    report.problems.push(
      `${dir}: ${found.sharedDocs} *.intel-shared.json on disk but index.json has no "intelShared" pointer — ` +
        `every shared stub would resolve to nothing`,
    );
  }
  if (found.declaresIntel && found.intelSidecars === 0) {
    report.problems.push(
      `${dir}: index.json declares "intel" but no *.intel.json is on disk — the sidecars did not survive the build or the sync`,
    );
  }
  if (found.declaresShared && found.sharedDocs === 0) {
    report.problems.push(
      `${dir}: index.json declares "intelShared" but no *.intel-shared.json is on disk — the shared table did not survive the build or the sync`,
    );
  }
}

/**
 * v3 (R3f, rollout round): the non-portability mark that TRAVELS with the
 * corpus is the one that is checked.
 *
 * N5 made `build-codebases` write `intel-build.json` next to the manifest and
 * failed the corpus that carries `{"portable": false}`. But that file is
 * untracked, gitignored and never synced by anything but a whole-directory
 * rsync: `rm -f <cb>/intel-build.json` restored `problems: 0`, `EXIT=0`
 * (measured) while `index.intel.tool` still ended in
 * `MISMATCH allowed by INTEL_CC_ALLOW_STDLIB_MISMATCH=1 — NOT portable`, and
 * `"portable": true` in a hand-edited record did the same. The manifest string
 * is what reaches production, so the manifest string is now the rule; the
 * record remains a second, independent statement of the same fact.
 */
export function checkIntelToolPortability(
  dir: string,
  report: IntelCheckReport,
  tool: string | undefined,
): void {
  if (tool === undefined) return;
  if (/NOT portable/i.test(tool)) {
    report.problems.push(
      `${dir}: index.intel.tool records a NON-PORTABLE build (${tool.slice(0, 300)}) — ` +
        `this string is what ships with the corpus; these sidecars must not be published, re-ingest on the host the pins name`,
    );
  }
}

/**
 * v3 (C1, close round): the corpus must have been built from the revision
 * `curation/sources.json` PINS.
 *
 * `build-codebases.ts` stamps `index.json.commit` — and every served file's
 * `original.commit` — from `readCommit(clone)`, i.e. the clone's ACTUAL HEAD,
 * falling back to the pin only when the clone has no `.git`. Nothing compared
 * the two, and `deploy/ingest-all.sh` reaches the mismatch on its own:
 *
 * ```bash
 * if ! git -C "$clone" fetch -q --depth 1 origin "$sha" 2>/dev/null; then
 *   warn "fetch-by-sha failed, falling back to default-branch HEAD"   # <- a WARNING
 * ```
 *
 * `fetch --depth 1 origin <sha>` fails routinely (a server with
 * `uploadpack.allowAnySHA1InWant` off, a force-pushed or GC'd commit, a mirror
 * behind the pin), and the run then builds the whole codebase from the remote's
 * default-branch HEAD: measured end to end, `1 ingested, 0 failed`, the served
 * manifest carrying `abf7018961…` against a pin of `0123456789…`, and every
 * gate green. That corpus is worse than one that fails to build — every
 * sidecar, every `def.line` and every permalink in it is wrong but plausible,
 * because they describe a tree nobody pinned.
 *
 * Measured before this rule, on the shipped `c/mimalloc` with `index.json`'s
 * commit hand-set to `deadbeef…` (pin `fef6b0dd70f9d7fa0750b0d0b9fbb471203b94cd`):
 * `--check-intel c mimalloc` → `warnings: 1, problems: 0, EXIT=0`.
 *
 * The rule fires only for a corpus that HAS intel (declared or on disk):
 * `--check-intel` is the intel gate, a sample/dev build never carries intel
 * (`build-codebases` refuses `--intel` without a clone, printing `--intel=…
 * ignored for the SAMPLE build`), and the 115 unregistered sample directories
 * are never in the sweep's plan at all. An unpinned catalogue entry
 * (`"commit": null`, which the schema allows) is a WARNING, not a problem —
 * there is nothing to compare against, and saying so is the point.
 */
export function checkIntelCommitPin(
  dir: string,
  report: IntelCheckReport,
  found: {
    indexReadable: boolean;
    hasIntel: boolean;
    /** `index.json.commit` as served */
    served: string | undefined;
    /** `curation/sources.json` pin: a sha, `null` (unpinned), or `undefined`
     *  (not catalogued / the caller does not know) */
    pinned: string | null | undefined;
  },
): void {
  if (!found.indexReadable || !found.hasIntel) return;
  const { served, pinned } = found;
  if (served === undefined) return; // an unreadable index is already reported
  if (pinned === undefined) {
    report.warnings.push(
      `${dir}: built at commit ${served} but curation/sources.json catalogues no such codebase — ` +
        `its provenance cannot be verified against a pin`,
    );
    return;
  }
  if (pinned === null) {
    report.warnings.push(
      `${dir}: built at commit ${served} but curation/sources.json pins no commit for it ("commit": null) — ` +
        `pin the ingestion SHA so a clone at the wrong revision is detectable`,
    );
    return;
  }
  if (served === pinned) return;
  const why =
    served === "SAMPLE"
      ? ` — "SAMPLE" means the build found no clone and used the inline sample input`
      : served === "HEAD"
        ? ` — "HEAD" means the clone had no readable .git and no pin was available at build time`
        : "";
  report.problems.push(
    `${dir}: built from commit ${served} but curation/sources.json pins ${pinned}${why} — ` +
      `every sidecar, def.line and permalink in this corpus describes a tree nobody pinned ` +
      `(deploy/ingest-all.sh falls back to the default-branch HEAD when fetch-by-sha fails, and only warns); ` +
      `re-clone at the pin and rebuild, or update the pin deliberately`,
  );
}

/**
 * v3 (C1, close round): which commit of THIS repo produced the corpus.
 *
 * Nothing in a corpus recorded it, so "is this corpus current?" was answered by
 * comparing `index.json` mtimes against commit timestamps — archaeology, and it
 * is how the rollout round found that 14 of the 16 pilots predated the commits
 * that changed their own extractors. `build-codebases` now stamps
 * `index.intel.builtCommit` next to `index.intel.tool` (the extractor pins);
 * a corpus with intel and no such field was built by an unknown revision.
 */
export function checkIntelBuiltCommit(
  dir: string,
  report: IntelCheckReport,
  found: { hasIntel: boolean; builtCommit: string | undefined },
): void {
  if (!found.hasIntel || found.builtCommit !== undefined) return;
  report.warnings.push(
    `${dir}: index.intel records no builtCommit — this corpus predates the field, so which revision of ` +
      `the build/extractor code produced it can only be guessed from mtimes; rebuild it to stamp one`,
  );
}

/** Check every sidecar under one codebase output dir. */
export async function checkIntelDir(
  dir: string,
  opts: {
    /** v3 S2: the clone the corpus was built from, so a corpus `def.path`
     *  outside the served subset can be told apart from a fabricated one */
    cloneDir?: string;
    /**
     * v3: `false` accepts a codebase with NO sidecars (built `--intel=off`).
     * The default is `true`, i.e. checking a codebase for intel and finding
     * none is a PROBLEM — otherwise the post-ingest gate cannot tell "built
     * and clean" from "never built" and can never fail (integration finding
     * F2).
     */
    requireIntel?: boolean;
    /**
     * v3 (C1): the commit `curation/sources.json` pins for this codebase.
     * `null` = catalogued but unpinned, `undefined` = the caller does not know
     * (no rule fires, beyond a warning that it could not be checked).
     * See {@link checkIntelCommitPin}.
     */
    pinnedCommit?: string | null;
  } = {},
): Promise<IntelCheckReport> {
  const report: IntelCheckReport = {
    dir,
    problems: [],
    warnings: [],
    stats: emptyStats(),
  };
  const filesDir = join(dir, "files");
  if (!existsSync(filesDir)) {
    report.problems.push(`${dir}: no files/ directory`);
    return report;
  }
  let spineIds: Set<string> | undefined;
  let spinePaths: Set<string> | undefined;
  let language: string | undefined;
  let expectedFiles: number | undefined;
  let shared: CodeIntelShared | undefined;
  /** v3 (R2): what the SERVED manifest declares, so a manifest that lost its
   *  intel pointers can be told apart from a codebase that never had any. */
  let indexReadable = false;
  let declaresIntel = false;
  let declaresShared = false;
  let indexIntelTool: string | undefined;
  /** v3 (C1): the revision the corpus claims, and the one that built it. */
  let indexCommit: string | undefined;
  let indexBuiltCommit: string | undefined;
  report.stats.sharedTargets = new Set();
  try {
    const index = CodebaseIndexSchema.parse(
      JSON.parse(await readFile(join(dir, "index.json"), "utf8")),
    );
    indexReadable = true;
    declaresIntel = index.intel !== undefined;
    declaresShared = index.intelShared !== undefined;
    indexIntelTool = index.intel?.tool;
    indexCommit = index.commit;
    indexBuiltCommit = index.intel?.builtCommit;
    const spine = CodebaseSpineSchema.parse(
      JSON.parse(await readFile(join(dir, index.spine), "utf8")),
    );
    spineIds = new Set(spine.map((e) => e.fileId));
    spinePaths = new Set(spine.map((e) => e.path));
    language = index.language;
    expectedFiles = index.intel?.files;
    if (index.intelShared !== undefined) {
      // v3 §2: one document, or a prefix-sharded set. The check merges every
      // shard (it validates the whole codebase); the LOADER fetches only the
      // shard a stub falls in, which is what the manifest is for.
      const files = intelSharedFiles(index.intelShared);
      report.stats.sharedShards = files.length;
      const merged: Record<string, CodeIntelSymbol> = {};
      let meta: CodeIntelShared | undefined;
      for (const name of files) {
        const sharedPath = join(dir, name);
        try {
          const doc = CodeIntelSharedSchema.parse(
            JSON.parse(await readFile(sharedPath, "utf8")),
          );
          const size = (await stat(sharedPath)).size;
          report.stats.sharedBytes += size;
          if (files.length > 1) {
            checkShard(
              doc,
              name,
              size,
              files.length,
              index.intelShared,
              report,
            );
          } else if (size > CODE_INTEL_SHARED_MAX_BYTES) {
            // an UNSHARDED document is over the cap only if the sharder
            // declined to split it (one oversized record) — still a problem
            report.problems.push(
              `${dir}: shared doc ${name} is ${size} B, over the ${CODE_INTEL_SHARED_MAX_BYTES} B cap and unsharded`,
            );
          }
          Object.assign(merged, doc.symbols);
          meta ??= doc;
        } catch (e) {
          report.problems.push(
            `${dir}: index.intelShared=${name} unreadable (${String(e).slice(0, 300)})`,
          );
        }
      }
      if (meta !== undefined) {
        shared = { ...meta, symbols: merged };
        delete shared.shard;
      }
    }
  } catch (e) {
    report.warnings.push(`${dir}: index/spine unreadable (${String(e)})`);
  }
  checkIntelBuildRecord(dir, report);
  const cloneDir = opts.cloneDir;
  const inClone =
    cloneDir === undefined
      ? undefined
      : (path: string): boolean => existsSync(join(cloneDir, path));
  const fileCache = new Map<string, CodeFile | undefined>();
  const loadFileSync = (fileId: string): CodeFile | undefined =>
    fileCache.get(fileId);
  const names = (await readdir(filesDir)).sort();
  const intelNames = names.filter((n) => n.endsWith(".intel.json"));
  for (const n of names) {
    if (!n.endsWith(".json") || n.endsWith(".intel.json")) {
      continue;
    }
    report.stats.files++;
  }
  // Pre-load every file (cheap relative to the sidecars) so cross-file def
  // coordinate checks are synchronous.
  for (const n of names) {
    if (!n.endsWith(".json") || n.endsWith(".intel.json")) {
      continue;
    }
    try {
      const f = CodeFileSchema.parse(
        JSON.parse(await readFile(join(filesDir, n), "utf8")),
      );
      fileCache.set(f.fileId, f);
    } catch (e) {
      report.problems.push(`${n}: file unreadable (${String(e)})`);
    }
  }
  for (const n of intelNames) {
    const fileId = n.slice(0, -".intel.json".length);
    const file = fileCache.get(fileId);
    if (file === undefined) {
      report.problems.push(
        `${n}: sidecar without a served file ${fileId}.json`,
      );
      continue;
    }
    report.stats.filesWithIntel++;
    report.stats.bytes += (await stat(join(filesDir, n))).size;
    let intel: CodeFileIntel;
    try {
      intel = CodeFileIntelSchema.parse(
        JSON.parse(await readFile(join(filesDir, n), "utf8")),
      );
    } catch (e) {
      report.problems.push(
        `${n}: schema parse failed (${String(e).slice(0, 300)})`,
      );
      continue;
    }
    checkFileIntel(file, intel, {
      stats: report.stats,
      problems: report.problems,
      warnings: report.warnings,
      loadFile: loadFileSync,
      spineIds,
      spinePaths,
      ...(inClone === undefined ? {} : { inClone }),
      shared,
      language,
    });
  }
  // A served file with no sidecar is not automatically a coverage defect: a
  // file with no typeable identifier at all (a fixture, a licence header, a
  // data blob) can never carry one. Report the two separately (go request).
  const withSidecar = new Set(
    intelNames.map((n) => n.slice(0, -".intel.json".length)),
  );
  for (const [fileId, f] of fileCache) {
    if (f === undefined || withSidecar.has(fileId)) {
      continue;
    }
    const hasIdent = f.chunks.some((chunk) =>
      chunk.lines.some(
        (line) =>
          line.typeable &&
          line.segments.some(
            (seg) =>
              seg.typeable &&
              IDENT_TYPES.has(seg.tokenType) &&
              IDENT_RE.test(seg.text),
          ),
      ),
    );
    if (hasIdent) {
      report.stats.filesNotCovered++;
      if (report.stats.filesNotCoveredExamples.length < 5) {
        report.stats.filesNotCoveredExamples.push(fileId);
      }
      // v3: NAME every drop. The counter alone let the tree-sitter tier lose 8
      // of zod's 399 files with `warnings: 0` (integration finding F5); a
      // silent drop is the same failure mode as a gate that cannot fail.
      report.warnings.push(
        `${fileId}: served file has identifier tokens but no intel sidecar (not covered)`,
      );
    } else {
      report.stats.filesNoIdentifiers++;
    }
  }
  if (shared !== undefined) {
    checkSharedDoc(shared, report);
  } else if (report.stats.sharedStubs > 0) {
    report.problems.push(
      `${dir}: ${report.stats.sharedStubs} stub(s) but index.intelShared is absent`,
    );
  }
  delete report.stats.sharedTargets;
  if (
    expectedFiles !== undefined &&
    expectedFiles !== report.stats.filesWithIntel
  ) {
    report.problems.push(
      `${dir}: index.intel.files=${expectedFiles} but ${report.stats.filesWithIntel} sidecar(s) on disk`,
    );
  }
  checkIntelPointers(dir, report, {
    indexReadable,
    declaresIntel,
    declaresShared,
    intelSidecars: intelNames.length,
    sharedDocs: (await readdir(dir)).filter((n) =>
      n.endsWith(".intel-shared.json"),
    ).length,
  });
  checkIntelToolPortability(dir, report, indexIntelTool);
  // v3 (C1): provenance. `hasIntel` keeps both rules off a corpus that carries
  // no intel at all — a sample/dev build has none, and the sweep never plans
  // one that is neither registered nor carrying an artefact.
  const hasIntel = declaresIntel || intelNames.length > 0;
  checkIntelBuiltCommit(dir, report, {
    hasIntel,
    builtCommit: indexBuiltCommit,
  });
  // The key is absent when the CALLER does not know the pin (a direct
  // checkIntelDir call); `undefined` under a present key means "catalogued
  // nowhere", which is a different statement and gets its own warning.
  if ("pinnedCommit" in opts) {
    checkIntelCommitPin(dir, report, {
      indexReadable,
      hasIntel,
      served: indexCommit,
      pinned: opts.pinnedCommit,
    });
  }
  // v3: the gate must be able to FAIL on an ingest that produced nothing.
  // Without this, `--check-intel` on a codebase whose intel build died printed
  // `files: 0/96 … problems: 0` and exited 0 (integration finding F2), so a
  // pipeline that runs build and check as separate steps reported a corpus
  // that renders EmptyCard on every line as clean.
  const s = report.stats;
  const capable = s.files - s.filesNoIdentifiers;
  const declared =
    expectedFiles === undefined
      ? "index.intel absent"
      : `index.intel.files=${expectedFiles}`;
  // v3 (G3): `files/` exists and serves nothing. The gate used to print
  // `files: 0/0 with sidecar`, one warning for the unreadable index, and exit
  // 0 — a codebase directory that is not a codebase.
  if (s.files === 0) {
    report.problems.push(
      `${dir}: serves no file at all (0 file JSON(s) under files/) — this is not a built codebase`,
    );
  }
  if (s.filesWithIntel === 0 && s.files > 0) {
    const msg = `${dir}: 0 intel sidecar(s) for ${s.files} served file(s) (${declared}) — the codebase was never built with --intel, or the intel build failed`;
    if (opts.requireIntel === false) {
      report.warnings.push(msg);
    } else {
      report.problems.push(msg);
    }
  } else if (
    s.filesWithIntel > 0 &&
    capable > 0 &&
    s.filesWithIntel / capable < INTEL_COVERAGE_FLOOR
  ) {
    report.problems.push(
      `${dir}: only ${s.filesWithIntel}/${capable} sidecar-capable file(s) have a sidecar (${pct(s.filesWithIntel, capable)}, floor ${(100 * INTEL_COVERAGE_FLOOR).toFixed(0)}%) — the intel build did not finish`,
    );
  }
  // v3 (G2): SUBSTANCE. Everything above counts sidecar FILES; 33/33 present
  // but empty sidecars satisfied all of it with `0.0% of 10709 typeable lines
  // have ≥1 ref` printed two lines above `problems: 0`. These read the content.
  if (s.filesWithIntel > 0) {
    // v3 (R3c, rollout round): every substance floor below is a RATIO, and
    // each one is guarded against a zero denominator — so a corpus with zero
    // typeable lines skipped all of them and printed `lines: n/a of 0 typeable
    // lines have ≥1 ref` two lines above `problems: 0` (measured: 33 sidecars,
    // 10,709 lines flipped to `typeable: false`, EXIT=0). A codebase nobody can
    // type a single line of is not a healthy corpus whatever its ratios say.
    if (s.typeableLines === 0) {
      report.problems.push(
        `${dir}: 0 typeable line(s) across ${s.files} served file(s) — nothing in this codebase can be typed, ` +
          `so every ratio below is vacuous; the tokenizer or the served files are broken`,
      );
    }
    if (
      s.typeableLines > 0 &&
      s.linesWithRef / s.typeableLines < INTEL_REF_LINE_FLOOR
    ) {
      report.problems.push(
        `${dir}: only ${s.linesWithRef}/${s.typeableLines} typeable line(s) carry a ref (${pctFloor(s.linesWithRef, s.typeableLines)}, floor ${(100 * INTEL_REF_LINE_FLOOR).toFixed(0)}%) — the sidecars are present but empty; the panel would render EmptyCard on the rest`,
      );
    }
    if (s.symbols / s.filesWithIntel < INTEL_SYMBOLS_PER_FILE_FLOOR) {
      report.problems.push(
        `${dir}: ${s.symbols} symbol(s) across ${s.filesWithIntel} sidecar(s) = ${(s.symbols / s.filesWithIntel).toFixed(2)} symbol(s) per sidecar (floor ${INTEL_SYMBOLS_PER_FILE_FLOOR}) — the symbol tables did not survive the build`,
      );
    }
    if (
      s.functionSymbols >= INTEL_SIG_RATIO_MIN_CALLABLES &&
      s.functionSymbolsWithSig / s.functionSymbols < INTEL_SIG_RATIO_FLOOR
    ) {
      report.problems.push(
        `${dir}: only ${s.functionSymbolsWithSig}/${s.functionSymbols} callable(s) carry a structured sig (${pctFloor(s.functionSymbolsWithSig, s.functionSymbols)}, floor ${(100 * INTEL_SIG_RATIO_FLOOR).toFixed(0)}%) — the adapter is not emitting signatures`,
      );
    }
    // v3 (trust finding N6): the >= 200 guard above exists so a RATIO means
    // something, but it also let a corpus with 199 callables and ZERO
    // signatures exit 0 with 0 problems (measured: 199 -> exit 0, 200 ->
    // exit 1). No ratio is needed to read "not one callable in this corpus
    // describes its parameters" — the lowest of the sixteen pilots is 66.05 %.
    if (s.functionSymbols > 0 && s.functionSymbolsWithSig === 0) {
      report.problems.push(
        `${dir}: 0 of ${s.functionSymbols} callable(s) carry a structured sig — the adapter emitted no signature at all`,
      );
    }
  }
  return report;
}

function pct(n: number, d: number): string {
  return d === 0 ? "n/a" : `${((100 * n) / d).toFixed(1)}%`;
}

/**
 * v3 (trust finding N8): a floor message printed the SAME rounded number on
 * both sides of its own boundary — 1070/10709 = 9.9916 % and 1071/10709 =
 * 10.0009 % both read `10.0%, floor 10%`, one failing and one passing, so the
 * message could not be used to tell which side of the rule a corpus was on.
 * Floor messages carry two more digits than `pct`.
 */
function pctFloor(n: number, d: number): string {
  return d === 0 ? "n/a" : `${((100 * n) / d).toFixed(3)}%`;
}

/**
 * The CLASS of a warning/problem: the message with every value that varies
 * per occurrence removed (file tag, symbol name, path, coordinates, quoted
 * text, numbers). Only 20 messages are ever printed, so without this no
 * reported breakdown of a 24,909-warning run is reproducible from the tool's
 * own output — every language round had to write its own re-derivation script.
 */
export function messageClass(msg: string): string {
  return msg
    .replace(/^[^:]*: /, "")
    .replace(/"(?:[^"\\]|\\.)*"/g, "…")
    .replace(/\b\d+\b/g, "N")
    .replace(/#N/g, "#N")
    .replace(/\s+\S*\/\S*/g, " …")
    .trim();
}

export function messageHistogram(msgs: readonly string[]): [string, number][] {
  const by = new Map<string, number>();
  for (const m of msgs) {
    const k = messageClass(m);
    by.set(k, (by.get(k) ?? 0) + 1);
  }
  return [...by.entries()].sort(
    (a, b) => b[1] - a[1] || (a[0] < b[0] ? -1 : 1),
  );
}

export function formatIntelReport(r: IntelCheckReport): string {
  const s = r.stats;
  /** every class with its count, so a capped list is still reproducible */
  const classes = (msgs: readonly string[]): string =>
    msgs.length === 0
      ? ""
      : `\n    by class:${messageHistogram(msgs)
          .map(([k, n]) => `\n      ${n} × ${k}`)
          .join("")}`;
  const mix = (m: Record<string, number>): string =>
    Object.entries(m)
      .sort((a, b) => b[1] - a[1] || (a[0] < b[0] ? -1 : 1))
      .map(([k, v]) => `${k}=${v}`)
      .join(" ") || "-";
  return [
    `intel check: ${r.dir}`,
    `  files: ${s.filesWithIntel}/${s.files} with sidecar (${s.filesNoIdentifiers} file(s) have no identifier tokens, ${s.filesNotCovered} not covered${s.filesNotCoveredExamples.length > 0 ? `: ${s.filesNotCoveredExamples.join(" ")}${s.filesNotCovered > s.filesNotCoveredExamples.length ? " …" : ""}` : ""}), ${s.bytes} bytes total (${s.filesWithIntel === 0 ? 0 : Math.round(s.bytes / s.filesWithIntel)} B/file)`,
    `  lines: ${pct(s.linesWithRef, s.typeableLines)} of ${s.typeableLines} typeable lines have ≥1 ref; ${pct(s.linesWithEnclosing, s.typeableLines)} have an enclosing symbol`,
    `  identifiers: ${pct(s.identifierSegmentsReferenced, s.identifierSegments)} of ${s.identifierSegments} identifier segments referenced (${s.refs} refs)`,
    `  symbols: ${s.symbols} (${pct(s.symbolsWithDoc, s.symbols)} with doc; v2: ${s.symbolsWithSig} with sig, ${s.symbolsWithType} with type (${s.members} members), ${s.symbolsWithDeclaredType} with declaredType; ${pct(s.typeRefsResolved, s.typeRefs)} of ${s.typeRefs} type refs resolved by head symbol, ${pct(s.typeRefsAnyResolved, s.typeRefs)} with any resolved symbol (head or parts[]))`,
    `  v2 coverage: functions with sig ${pct(s.functionSymbolsWithSig, s.functionSymbols)} of ${s.functionSymbols}; types with members ${pct(s.typeSymbolsWithMembers, s.typeSymbols)} of ${s.typeSymbols}; variables/fields/params with declared type ${pct(s.varSymbolsWithDeclaredType, s.varSymbols)} of ${s.varSymbols}`,
    `  shared: ${s.sharedStubs} stubs in files; shared doc ${s.sharedSymbols} symbols, ${s.sharedBytes} bytes${s.sharedShards > 1 ? ` in ${s.sharedShards} shard(s), ${Math.round(s.sharedBytes / s.sharedShards)} B/shard` : ""}`,
    `  aliases: ${s.aliases} import alias binding(s), ${s.aliasedRefs} ref(s) written with one`,
    `  corpus defs: ${s.corpusDefs} (${s.corpusDefsServed} resolved to a served file, ${s.corpusDefsUnserved} in a file the corpus does not serve, ${s.corpusDefsUnknown} unverifiable, ${s.corpusDefsMissing} BAD)`,
    `  tier mix: ${mix(s.tierMix)}`,
    `  def.where mix: ${mix(s.whereMix)}`,
    `  role mix: ${mix(s.roleMix)}`,
    `  kind mix: ${mix(s.kindMix)}`,
    `  warnings: ${r.warnings.length}${classes(r.warnings)}${r.warnings.length > 0 ? `\n    ${r.warnings.slice(0, 20).join("\n    ")}` : ""}`,
    `  problems: ${r.problems.length}${classes(r.problems)}${r.problems.length > 0 ? `\n    ${r.problems.slice(0, 50).join("\n    ")}` : ""}`,
  ].join("\n");
}
