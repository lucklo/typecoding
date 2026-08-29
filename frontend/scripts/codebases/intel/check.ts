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
import { existsSync } from "node:fs";
import { join } from "node:path";
import {
  CODE_INTEL_MEMBER_CAP,
  CodeFileIntelSchema,
  CodeFileSchema,
  CodeIntelSharedSchema,
  CodebaseIndexSchema,
  CodebaseSpineSchema,
  isCodeIntelSymbolStub,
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
  typeRefsResolved: number;
  members: number;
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
    members: 0,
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
]);
const DECL_KINDS = new Set([
  "variable",
  "constant",
  "parameter",
  "field",
  "unknown",
]);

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
      if (
        p.symbol !== undefined &&
        (ctx.inShared || p.symbol >= ctx.symbolsLength)
      ) {
        problems.push(`${where}: ${at} part symbol #${p.symbol} invalid`);
      }
      if (p.symbolId !== undefined && !ctx.resolve(p.symbolId)) {
        problems.push(
          `${where}: ${at} part symbolId ${p.symbolId} resolves to nothing`,
        );
      }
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
    if (!SIG_KINDS.has(sym.kind)) {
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
    if (!DECL_KINDS.has(sym.kind)) {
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
};

export const SEGMENT_DIALECTS: Partial<Record<LanguageId, SegmentDialect>> = {
  javascript: { identExtra: "#" },
  typescript: { identExtra: "#" },
  php: { sigils: ["$"] },
  swift: { selectorNames: true },
};

/** the union of every row — used when the language is unknown */
const ANY_DIALECT: SegmentDialect = {
  identExtra: "#",
  sigils: ["$"],
  selectorNames: true,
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
 *     `sigils`, PHP `$request`).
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
      if (s.def.fileId !== undefined) {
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
      } else if (s.kind !== "package" && s.kind !== "module") {
        // A package/module is a directory or a build unit, not a file, so it
        // legitimately has a def.path without a fileId; everything else in the
        // corpus should have resolved to a served file.
        ctx.warnings.push(
          `${tag}: corpus symbol ${s.name} has no fileId (${s.def.path})`,
        );
      }
    }
  });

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
      if (
        !segmentNamesSymbol(seg.text, sym.name, ctx.language) &&
        !quotedQualified
      ) {
        problems.push(
          `${tag}: line ${rec.c}:${rec.l} segment ${segmentIndex} ${JSON.stringify(seg.text)} != symbol ${JSON.stringify(sym.name)}`,
        );
      }
      referenced.add(`${rec.c}:${rec.l}:${segmentIndex}`);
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

/** Check every sidecar under one codebase output dir. */
export async function checkIntelDir(dir: string): Promise<IntelCheckReport> {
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
  let language: string | undefined;
  let expectedFiles: number | undefined;
  let shared: CodeIntelShared | undefined;
  report.stats.sharedTargets = new Set();
  try {
    const index = CodebaseIndexSchema.parse(
      JSON.parse(await readFile(join(dir, "index.json"), "utf8")),
    );
    const spine = CodebaseSpineSchema.parse(
      JSON.parse(await readFile(join(dir, index.spine), "utf8")),
    );
    spineIds = new Set(spine.map((e) => e.fileId));
    language = index.language;
    expectedFiles = index.intel?.files;
    if (index.intelShared !== undefined) {
      const sharedPath = join(dir, index.intelShared);
      try {
        shared = CodeIntelSharedSchema.parse(
          JSON.parse(await readFile(sharedPath, "utf8")),
        );
        report.stats.sharedBytes = (await stat(sharedPath)).size;
      } catch (e) {
        report.problems.push(
          `${dir}: index.intelShared=${index.intelShared} unreadable (${String(e).slice(0, 300)})`,
        );
      }
    }
  } catch (e) {
    report.warnings.push(`${dir}: index/spine unreadable (${String(e)})`);
  }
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
      shared,
      language,
    });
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
  return report;
}

function pct(n: number, d: number): string {
  return d === 0 ? "n/a" : `${((100 * n) / d).toFixed(1)}%`;
}

export function formatIntelReport(r: IntelCheckReport): string {
  const s = r.stats;
  const mix = (m: Record<string, number>): string =>
    Object.entries(m)
      .sort((a, b) => b[1] - a[1] || (a[0] < b[0] ? -1 : 1))
      .map(([k, v]) => `${k}=${v}`)
      .join(" ") || "-";
  return [
    `intel check: ${r.dir}`,
    `  files: ${s.filesWithIntel}/${s.files} with sidecar, ${s.bytes} bytes total (${s.filesWithIntel === 0 ? 0 : Math.round(s.bytes / s.filesWithIntel)} B/file)`,
    `  lines: ${pct(s.linesWithRef, s.typeableLines)} of ${s.typeableLines} typeable lines have ≥1 ref; ${pct(s.linesWithEnclosing, s.typeableLines)} have an enclosing symbol`,
    `  identifiers: ${pct(s.identifierSegmentsReferenced, s.identifierSegments)} of ${s.identifierSegments} identifier segments referenced (${s.refs} refs)`,
    `  symbols: ${s.symbols} (${pct(s.symbolsWithDoc, s.symbols)} with doc; v2: ${s.symbolsWithSig} with sig, ${s.symbolsWithType} with type (${s.members} members), ${s.symbolsWithDeclaredType} with declaredType; ${pct(s.typeRefsResolved, s.typeRefs)} of ${s.typeRefs} type refs resolved)`,
    `  v2 coverage: functions with sig ${pct(s.functionSymbolsWithSig, s.functionSymbols)} of ${s.functionSymbols}; types with members ${pct(s.typeSymbolsWithMembers, s.typeSymbols)} of ${s.typeSymbols}; variables/fields/params with declared type ${pct(s.varSymbolsWithDeclaredType, s.varSymbols)} of ${s.varSymbols}`,
    `  shared: ${s.sharedStubs} stubs in files; shared doc ${s.sharedSymbols} symbols, ${s.sharedBytes} bytes`,
    `  tier mix: ${mix(s.tierMix)}`,
    `  def.where mix: ${mix(s.whereMix)}`,
    `  role mix: ${mix(s.roleMix)}`,
    `  kind mix: ${mix(s.kindMix)}`,
    `  warnings: ${r.warnings.length}${r.warnings.length > 0 ? `\n    ${r.warnings.slice(0, 20).join("\n    ")}` : ""}`,
    `  problems: ${r.problems.length}${r.problems.length > 0 ? `\n    ${r.problems.slice(0, 50).join("\n    ")}` : ""}`,
  ].join("\n");
}
