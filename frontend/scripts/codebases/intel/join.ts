// SPDX-License-Identifier: AGPL-3.0-only
/**
 * The join layer: extractor records (source coordinates) → served sidecar
 * (chunk coordinates). Runs inside Pass 2 of build-codebases right after
 * buildChunks, so `(chunkIndex, lineIndex, segmentIndex)` are exactly the
 * coordinates the browser will see for this build.
 *
 * Rules (spec §2):
 *  - an occurrence must start EXACTLY at a segment start and the source slice
 *    it covers must equal that segment's text; otherwise it is dropped (and
 *    counted) — the sidecar never points at a half-token;
 *  - occurrences on non-typeable lines or outside every chunk (curated gaps)
 *    are dropped and counted;
 *  - at most one ref per segment (the first in extractor order wins);
 *  - `symbols` are numbered by first use in (c, l, segmentIndex) order, with a
 *    line's `enclosing` counted before its refs; `lines` sorted by (c, l);
 *    `refs` sorted by segmentIndex — so the output is a pure function of the
 *    input (determinism gate: build twice → byte-identical).
 */
import type {
  CodeFileIntel,
  CodeFileIntelResolved,
  CodeIntelDef,
  CodeIntelLine,
  CodeIntelMember,
  CodeIntelParam,
  CodeIntelRole,
  CodeIntelSignature,
  CodeIntelSymbol,
  CodeIntelTier,
  CodeIntelTypeInfo,
  CodeIntelTypeRef,
  CodeLine,
} from "@monkeytype/schemas/codebases";
import { CODE_INTEL_MEMBER_CAP } from "@monkeytype/schemas/codebases";
import type { CurationChunk } from "../chunk";
import { segmentNamesSymbol } from "./check";
import type {
  IntelFileRecords,
  IntelMember,
  IntelParam,
  IntelSignature,
  IntelSymbol,
  IntelTypeInfo,
  IntelTypeRef,
} from "./types";

/* ------------------------------ v2 structure ---------------------------- */

/**
 * Which symbols leave the per-file sidecar for the codebase's shared table
 * (spec v2 §2). `share` decides per (non-local) symbol; `addMembers` decides
 * whether the MEMBERS of a directly referenced type are added to the file's
 * table (as stubs/records) so the type card's rows are drillable — the
 * per-file cost is one stub per member, which only the shared policies can
 * afford.
 */
export type SharePolicy = {
  id: string;
  share: (sym: IntelSymbol) => boolean;
  addMembers: boolean;
};

const isLocal = (sym: IntelSymbol): boolean => sym.id.startsWith("local:");
const hasStructure = (sym: IntelSymbol): boolean =>
  sym.sig !== undefined ||
  sym.type !== undefined ||
  sym.declaredType !== undefined;

export const SHARE_POLICIES: Record<
  "typed" | "external" | "none",
  SharePolicy
> = {
  /** every non-local symbol that carries sig/type/declaredType (default):
   *  the file keeps locals, packages, occurrence-only symbols and stubs */
  typed: {
    id: "typed",
    share: (sym) => !isLocal(sym) && (hasStructure(sym) || sym.shared === true),
    addMembers: true,
  },
  /** the spec's rule of thumb: corpus inline, stdlib/external with sig/type
   *  shared; members are not added (no drill into members) */
  external: {
    id: "external",
    share: (sym) =>
      !isLocal(sym) &&
      sym.def.where !== "corpus" &&
      (hasStructure(sym) || sym.shared === true),
    addMembers: false,
  },
  /** v1 layout: everything inline, no shared doc */
  none: { id: "none", share: () => false, addMembers: false },
};

export function sharePolicyOf(name: string | undefined): SharePolicy {
  if (name === undefined || name === "") {
    return SHARE_POLICIES.typed;
  }
  const p = (SHARE_POLICIES as Record<string, SharePolicy | undefined>)[name];
  if (p === undefined) {
    throw new Error(
      `unknown intel share policy '${name}' (expected ${Object.keys(SHARE_POLICIES).join("|")})`,
    );
  }
  return p;
}

/** Every symbol id a symbol's structure names (types, members). */
export function structureTargets(sym: IntelSymbol): string[] {
  const out: string[] = [];
  const ref = (r: IntelTypeRef | undefined): void => {
    if (r === undefined) {
      return;
    }
    if (r.symbol !== undefined) {
      out.push(r.symbol);
    }
    for (const p of r.parts ?? []) {
      out.push(p.symbol);
    }
  };
  const sig = (g: IntelSignature | undefined): void => {
    if (g === undefined) {
      return;
    }
    ref(g.receiver?.type);
    for (const p of g.params) {
      ref(p.type);
    }
    for (const p of g.returns) {
      ref(p.type);
    }
  };
  ref(sym.declaredType);
  sig(sym.sig);
  const t = sym.type;
  if (t !== undefined) {
    ref(t.underlying);
    for (const e of t.extends ?? []) {
      ref(e);
    }
    for (const e of t.implements ?? []) {
      ref(e);
    }
    for (const m of t.members) {
      ref(m.type);
      sig(m.sig);
      if (m.symbol !== undefined) {
        out.push(m.symbol);
      }
    }
  }
  return out;
}

/** id → reference resolver: a number is a per-file index (`symbol`), a
 *  string the canonical id kept as `symbolId` (shared-doc records);
 *  `member` marks a member link (policy-gated adds). */
export type StructureResolver = (
  id: string,
  member: boolean,
) => number | string | undefined;

function refFields(r: number | string | undefined): {
  symbol?: number;
  symbolId?: string;
} {
  if (typeof r === "number") {
    return { symbol: r };
  }
  if (typeof r === "string") {
    return { symbolId: r };
  }
  return {};
}

function servedTypeRef(
  r: IntelTypeRef,
  resolve: StructureResolver,
): CodeIntelTypeRef {
  const out: CodeIntelTypeRef = { text: r.text };
  if (r.symbol !== undefined) {
    Object.assign(out, refFields(resolve(r.symbol, false)));
  }
  const parts: NonNullable<CodeIntelTypeRef["parts"]> = [];
  for (const p of r.parts ?? []) {
    const ref = refFields(resolve(p.symbol, false));
    if (ref.symbol !== undefined || ref.symbolId !== undefined) {
      parts.push({ text: p.text, ...ref, at: p.at });
    }
  }
  if (parts.length > 0) {
    out.parts = parts;
  }
  return out;
}

function servedParam(
  p: IntelParam,
  resolve: StructureResolver,
): CodeIntelParam {
  return {
    ...(p.name === undefined ? {} : { name: p.name }),
    ...(p.type === undefined ? {} : { type: servedTypeRef(p.type, resolve) }),
    ...(p.default === undefined ? {} : { default: p.default }),
    ...(p.variadic === undefined ? {} : { variadic: p.variadic }),
    ...(p.optional === undefined ? {} : { optional: p.optional }),
    ...(p.doc === undefined ? {} : { doc: p.doc }),
  };
}

function servedSignature(
  g: IntelSignature,
  resolve: StructureResolver,
): CodeIntelSignature {
  return {
    ...(g.keyword === undefined ? {} : { keyword: g.keyword }),
    ...(g.modifiers === undefined || g.modifiers.length === 0
      ? {}
      : { modifiers: [...g.modifiers] }),
    ...(g.receiver === undefined
      ? {}
      : { receiver: servedParam(g.receiver, resolve) }),
    ...(g.typeParams === undefined || g.typeParams.length === 0
      ? {}
      : { typeParams: [...g.typeParams] }),
    params: g.params.map((p) => servedParam(p, resolve)),
    returns: g.returns.map((p) => servedParam(p, resolve)),
  };
}

function servedMember(
  m: IntelMember,
  resolve: StructureResolver,
): CodeIntelMember {
  const sym = refFields(
    m.symbol === undefined ? undefined : resolve(m.symbol, true),
  );
  const sigText =
    m.sigText === undefined
      ? undefined
      : m.sigText.length > MAX_SIGNATURE_CHARS
        ? `${m.sigText.slice(0, MAX_SIGNATURE_CHARS - 1)}…`
        : m.sigText;
  return {
    name: m.name,
    kind: m.kind,
    ...(m.type === undefined ? {} : { type: servedTypeRef(m.type, resolve) }),
    ...(m.sig === undefined ? {} : { sig: servedSignature(m.sig, resolve) }),
    ...(sigText === undefined ? {} : { sigText }),
    ...(m.doc === undefined ? {} : { doc: m.doc }),
    ...sym,
    ...(m.exported === undefined ? {} : { exported: m.exported }),
    ...(m.static === undefined ? {} : { static: m.static }),
  };
}

/** Members: exported first, then by name (spec v2 §1). Stable for equal keys. */
export function sortMembers<T extends { name: string; exported?: boolean }>(
  members: readonly T[],
): T[] {
  return [...members].sort(
    (a, b) =>
      Number(b.exported === true) - Number(a.exported === true) ||
      (a.name < b.name ? -1 : a.name > b.name ? 1 : 0),
  );
}

function servedTypeInfo(
  t: IntelTypeInfo,
  resolve: StructureResolver,
): CodeIntelTypeInfo {
  // every extractor's members are sorted + capped here (idempotent), and
  // `memberTotal` carries the TRUE count whenever the list was cut
  const sorted = sortMembers(t.members);
  const total = Math.max(t.memberTotal ?? 0, sorted.length);
  const members = sorted
    .slice(0, CODE_INTEL_MEMBER_CAP)
    .map((m) => servedMember(m, resolve));
  return {
    shape: t.shape,
    ...(t.underlying === undefined
      ? {}
      : { underlying: servedTypeRef(t.underlying, resolve) }),
    ...(t.extends === undefined || t.extends.length === 0
      ? {}
      : { extends: t.extends.map((e) => servedTypeRef(e, resolve)) }),
    ...(t.implements === undefined || t.implements.length === 0
      ? {}
      : { implements: t.implements.map((e) => servedTypeRef(e, resolve)) }),
    ...(t.typeParams === undefined || t.typeParams.length === 0
      ? {}
      : { typeParams: [...t.typeParams] }),
    members,
    ...(total > members.length || t.memberTotal !== undefined
      ? { memberTotal: total }
      : {}),
  };
}

/** The served v2 fields of a symbol with every symbol id resolved through
 *  `resolve` (file indices in the join, `ids` indices in the shared doc). */
export function servedStructure(
  sym: IntelSymbol,
  resolve: StructureResolver,
): Pick<CodeIntelSymbol, "exported" | "declaredType" | "sig" | "type"> {
  return {
    ...(sym.exported === undefined ? {} : { exported: sym.exported }),
    ...(sym.declaredType === undefined
      ? {}
      : { declaredType: servedTypeRef(sym.declaredType, resolve) }),
    ...(sym.sig === undefined
      ? {}
      : { sig: servedSignature(sym.sig, resolve) }),
    ...(sym.type === undefined
      ? {}
      : { type: servedTypeInfo(sym.type, resolve) }),
  };
}

/** The sidecar as written: shared symbols replaced by stubs. */
export function toServedIntel(
  intel: CodeFileIntelResolved,
  sharedIds: ReadonlySet<string>,
): CodeFileIntel {
  return {
    ...intel,
    symbols: intel.symbols.map((s) =>
      sharedIds.has(s.id) ? { id: s.id, shared: true as const } : s,
    ),
  };
}

/** Hard caps from the schema (`signature.max(200)`, `doc.max(12)`). */
export const MAX_SIGNATURE_CHARS = 200;
export const MAX_DOC_LINES = 12;

export type JoinMeta = {
  language: string;
  codebase: string;
  commit: string;
  /** exact pinned tool string recorded in the sidecar */
  tool: string;
  tier: CodeIntelTier;
};

/** What the join needs to know about the WHOLE corpus (every tokenized file
 *  of this build), so corpus definitions get served coordinates. */
export type CorpusIndex = {
  /** repo-relative path → served fileId */
  fileIdByPath: Map<string, string>;
  /** repo-relative path → that file's chunk boundaries (this build) */
  chunkDefsByPath: Map<string, CurationChunk[]>;
};

export type JoinInput = {
  /** full source of the file (UTF-16 slicing, like the tokenizer) */
  source: string;
  /** full tokenized file (0-based; line N = lines[N]) */
  lines: CodeLine[];
  /** this file's chunk boundaries (1-based inclusive source lines) */
  chunkDefs: CurationChunk[];
  fileId: string;
  meta: JoinMeta;
  corpus: CorpusIndex;
  /** v2 share policy (default SHARE_POLICIES.typed) */
  policy?: SharePolicy;
};

export type JoinStats = {
  occurrences: number;
  refs: number;
  lines: number;
  symbols: number;
  symbolsWithDoc: number;
  droppedOutsideChunks: number;
  droppedNonTypeable: number;
  droppedNoSegment: number;
  droppedDuplicate: number;
  droppedUnknownSymbol: number;
  droppedMultiline: number;
  /** v2: symbols added because a shown signature/member list names them */
  addedSymbols: number;
  /** v2: symbols written as stubs into the shared table */
  sharedSymbols: number;
  /** v3: (symbol, alias) bindings written into the sidecar's `aliases` */
  aliases: number;
  /** v3: refs whose segment is spelled with an alias the file declares */
  aliasedRefs: number;
  /** v3: refs whose segment names neither the symbol nor a declared alias —
   *  exactly what `--check-intel` reports as a problem */
  unnamedRefs: number;
};

/** 1-based source line → served (chunkIndex, lineIndex), or undefined when the
 *  line falls in a curated gap. Build-side twin of the frontend's
 *  `locateSourceLine` (test/code/context/lines.ts). */
export function locateSourceLine(
  chunkDefs: CurationChunk[],
  sourceLine: number,
): { chunkIndex: number; lineIndex: number } | undefined {
  for (let chunkIndex = 0; chunkIndex < chunkDefs.length; chunkIndex++) {
    const c = chunkDefs[chunkIndex];
    if (c === undefined) {
      continue;
    }
    if (sourceLine >= c.startLine && sourceLine <= c.endLine) {
      return { chunkIndex, lineIndex: sourceLine - c.startLine };
    }
  }
  return undefined;
}

/** The segment starting EXACTLY at UTF-16 column `col` of a line, if any. */
export function segmentAtColumn(
  line: CodeLine,
  col: number,
): { segmentIndex: number; text: string } | undefined {
  let pos = 0;
  for (let i = 0; i < line.segments.length; i++) {
    const seg = line.segments[i];
    if (seg === undefined) {
      continue;
    }
    if (pos === col) {
      return { segmentIndex: i, text: seg.text };
    }
    if (pos > col) {
      return undefined;
    }
    pos += seg.text.length;
  }
  return undefined;
}

/** The segment CONTAINING UTF-16 column `col` (with the offset inside it). */
export function segmentContaining(
  line: CodeLine,
  col: number,
): { segmentIndex: number; text: string; offset: number } | undefined {
  let pos = 0;
  for (let i = 0; i < line.segments.length; i++) {
    const seg = line.segments[i];
    if (seg === undefined) {
      continue;
    }
    if (col >= pos && col < pos + seg.text.length) {
      return { segmentIndex: i, text: seg.text, offset: col - pos };
    }
    pos += seg.text.length;
  }
  return undefined;
}

/** A glued segment: the tokenizer sometimes fuses an identifier with the
 *  punctuation around it into ONE segment — a package qualifier in front of
 *  a qualified type (`tea.Model` → `tea.` + `Model`; `(tea.`, `[]key.`), or a
 *  name the highlight query does not capture (PHP `new RouteRunner(`,
 *  `instanceof HttpException)`, `static::`). An occurrence of the identifier
 *  lands on that segment when only punctuation precedes it inside the segment
 *  and only punctuation follows it (`segmentNamesSymbol` in check.ts accepts
 *  the same shape). */
export function qualifierSegment(
  line: CodeLine,
  col: number,
  ident: string,
): { segmentIndex: number; text: string } | undefined {
  const seg = segmentContaining(line, col);
  if (seg === undefined) {
    return undefined;
  }
  const before = seg.text.slice(0, seg.offset);
  if (!/^[^\w$]*$/.test(before)) {
    return undefined;
  }
  // the glue is whatever punctuation the language spells: a dot
  // (Go/Python/JS), `::` (C++/Rust/PHP), `\\` (PHP), or a trailing `(`/`)`
  // the highlight query left glued on. Accept ANY punctuation run.
  const rest = seg.text.slice(seg.offset);
  if (!rest.startsWith(ident) || !/^[^\w$]*$/.test(rest.slice(ident.length))) {
    return undefined;
  }
  // an exact segment is not glued — `segmentAtColumn` owns that case
  if (seg.text === ident) {
    return undefined;
  }
  return { segmentIndex: seg.segmentIndex, text: seg.text };
}

/** Collapse whitespace to single spaces and cap to the schema's signature
 *  length (an ellipsis marks the cut). */
export function normalizeSignature(sig: string): string {
  const s = sig.replace(/\s+/g, " ").trim();
  if (s.length <= MAX_SIGNATURE_CHARS) {
    return s;
  }
  return `${s.slice(0, MAX_SIGNATURE_CHARS - 1)}…`;
}

/** Trim, drop leading/trailing blank lines, cap to the schema's line count. */
export function normalizeDoc(doc: string[] | undefined): string[] | undefined {
  if (doc === undefined) {
    return undefined;
  }
  const lines = doc.map((l) => l.replace(/\s+$/, ""));
  while (lines.length > 0 && (lines[0] ?? "").trim() === "") {
    lines.shift();
  }
  while (lines.length > 0 && (lines[lines.length - 1] ?? "").trim() === "") {
    lines.pop();
  }
  if (lines.length === 0) {
    return undefined;
  }
  return lines.slice(0, MAX_DOC_LINES);
}

/** The same identity rules `--check-intel` applies to a ref's segment text:
 *  the name (with the language's dialect), or a quoted import path that IS
 *  the symbol's qualified name (`"charm.land/bubbletea/v2"` → `bubbletea`). */
function writtenNamesSymbol(
  written: string,
  sym: IntelSymbol | undefined,
  language?: string,
): boolean {
  if (sym === undefined) {
    return true; // unknown symbol: not this rule's business
  }
  if (segmentNamesSymbol(written, sym.name, language)) {
    return true;
  }
  return (
    sym.qualifiedName !== undefined &&
    written.replace(/^["'`]+|["'`]+$/g, "") === sym.qualifiedName
  );
}

/** One placed ref, as `collectAliases` needs to see it. */
export type AliasSite = {
  /** 0-based source line */
  sourceLine: number;
  segmentIndex: number;
  symbolId: string;
  role: CodeIntelRole;
  /** the identifier as WRITTEN at the occurrence (not the served segment,
   *  which may be glued: `OkioSocket.`) */
  ident: string;
};

/**
 * v3 (intel-spec-v2 §1.1) — which (symbol, written name) pairs this FILE
 * binds. A file may write a symbol under a name of its own (`import
 * okio.Socket as OkioSocket`, `import numpy as np`, `using Json =
 * System.Text.Json`), and the symbol record must keep its real name: the
 * record is shared across every file that references it.
 *
 * A pair is emitted only when it is both USED and AUTHORISED:
 *  - used: some ref of the symbol is written that way and the written name
 *    does not already name the symbol (`segmentNamesSymbol`);
 *  - authorised: the extractor reported the binding (`IntelOccurrence.alias`
 *    / `IntelFileRecords.aliases`), OR the name appears as a bare identifier
 *    segment on a line where a symbol OF THE SAME NAME has an `import`-role
 *    ref and that segment carries no ref of its own — i.e. the file's own
 *    import statement spells it. The second rule needs nothing from the
 *    adapter, so every language whose extractor marks its import occurrences
 *    gets aliases for free; it cannot invent one, because the written name
 *    has to appear on the import line of a symbol with that exact name.
 *
 * Authorisation is keyed by the symbol NAME, not by the id, because one
 * `import java.net.Socket as JavaNetSocket` binds the class, its constructor
 * (`…Socket#<init>()`) and its companion — all named `Socket`, all separate
 * symbols. Keying by name keeps the identity check meaningful: a ref that
 * landed on `JavaNetSocket` by mistake still has to resolve to a symbol
 * actually named `Socket`.
 *
 * Deterministic: derived from the placed refs and the served segments only.
 */
export function collectAliases(
  sites: readonly AliasSite[],
  lines: readonly CodeLine[],
  symbolOf: (symbolId: string) => IntelSymbol | undefined,
  declared: ReadonlyMap<string, ReadonlySet<string>>,
  language?: string,
): Map<string, Set<string>> {
  const used = new Map<string, Set<string>>();
  /** symbol NAME → the source lines a symbol of that name is imported on */
  const importLines = new Map<string, Set<number>>();
  const refSegments = new Map<number, Set<number>>();
  for (const site of sites) {
    let segs = refSegments.get(site.sourceLine);
    if (segs === undefined) {
      segs = new Set();
      refSegments.set(site.sourceLine, segs);
    }
    segs.add(site.segmentIndex);
    const symName = symbolOf(site.symbolId)?.name;
    if (site.role === "import" && symName !== undefined) {
      let ls = importLines.get(symName);
      if (ls === undefined) {
        ls = new Set();
        importLines.set(symName, ls);
      }
      ls.add(site.sourceLine);
    }
    if (
      !ALIAS_IDENT_RE.test(site.ident) ||
      writtenNamesSymbol(site.ident, symbolOf(site.symbolId), language)
    ) {
      continue;
    }
    let u = used.get(site.symbolId);
    if (u === undefined) {
      u = new Set();
      used.set(site.symbolId, u);
    }
    u.add(site.ident);
  }
  const out = new Map<string, Set<string>>();
  for (const [symbolId, names] of used) {
    const authorised = new Set(declared.get(symbolId) ?? []);
    const symName = symbolOf(symbolId)?.name ?? "";
    for (const sourceLine of importLines.get(symName) ?? []) {
      const line = lines[sourceLine];
      if (line === undefined) {
        continue;
      }
      const taken = refSegments.get(sourceLine) ?? new Set<number>();
      line.segments.forEach((seg, i) => {
        if (!taken.has(i) && ALIAS_IDENT_RE.test(seg.text)) {
          authorised.add(seg.text);
        }
      });
    }
    const hit = [...names].filter((n) => authorised.has(n)).sort();
    if (hit.length > 0) {
      out.set(symbolId, new Set(hit));
    }
  }
  return out;
}

type Pending = {
  c: number;
  l: number;
  /** 0-based source line */
  sourceLine: number;
  enclosing?: string;
  refs: Map<
    number,
    { symbolId: string; role: CodeIntelRole; /** as written */ ident: string }
  >;
};

/** v3 intel-spec-v2 §1.1 — see `collectAliases`. */
const ALIAS_IDENT_RE = /^[A-Za-z_$#][\w$]*$/;

/**
 * Join one file's extractor records with its served coordinates.
 * Pure; never throws for bad occurrences (they are counted in `stats`).
 */
export function joinIntel(
  records: IntelFileRecords | undefined,
  input: JoinInput,
): {
  /** fully materialised (no stubs) */
  intel: CodeFileIntelResolved;
  stats: JoinStats;
  /** ids of this file's symbols whose record lives in the shared table */
  sharedIds: Set<string>;
  /** their build-side records (for the shared doc builder) */
  sharedSymbols: Map<string, IntelSymbol>;
} {
  const stats: JoinStats = {
    occurrences: 0,
    refs: 0,
    lines: 0,
    symbols: 0,
    symbolsWithDoc: 0,
    droppedOutsideChunks: 0,
    droppedNonTypeable: 0,
    droppedNoSegment: 0,
    droppedDuplicate: 0,
    droppedUnknownSymbol: 0,
    droppedMultiline: 0,
    addedSymbols: 0,
    sharedSymbols: 0,
    aliases: 0,
    aliasedRefs: 0,
    unnamedRefs: 0,
  };
  const policy = input.policy ?? SHARE_POLICIES.typed;
  const sourceLines = input.source.split("\n");
  const symbols = records?.symbols ?? new Map<string, IntelSymbol>();
  /** v3: bindings the EXTRACTOR reported (per file or per occurrence) */
  const declared = new Map<string, Set<string>>();
  for (const [id, names] of records?.aliases ?? []) {
    declared.set(id, new Set(names));
  }
  const pending = new Map<string, Pending>();
  const pendingFor = (sourceLine0: number): Pending | undefined => {
    const loc = locateSourceLine(input.chunkDefs, sourceLine0 + 1);
    if (loc === undefined) {
      return undefined;
    }
    const key = `${loc.chunkIndex}:${loc.lineIndex}`;
    let p = pending.get(key);
    if (p === undefined) {
      p = {
        c: loc.chunkIndex,
        l: loc.lineIndex,
        sourceLine: sourceLine0,
        refs: new Map(),
      };
      pending.set(key, p);
    }
    return p;
  };

  // Enclosing symbol per typeable line: innermost definition range containing
  // the line (smallest span wins; ties → earliest start, then id — stable).
  const enclosing = [...(records?.enclosing ?? [])]
    .filter((e) => symbols.has(e.symbolId))
    .sort(
      (a, b) =>
        a.endLine - a.line - (b.endLine - b.line) ||
        a.line - b.line ||
        (a.symbolId < b.symbolId ? -1 : a.symbolId > b.symbolId ? 1 : 0),
    );
  if (enclosing.length > 0) {
    for (let i = 0; i < input.lines.length; i++) {
      const line = input.lines[i];
      if (line === undefined || !line.typeable) {
        continue;
      }
      const hit = enclosing.find((e) => i >= e.line && i <= e.endLine);
      if (hit === undefined) {
        continue;
      }
      const p = pendingFor(i);
      if (p !== undefined) {
        p.enclosing = hit.symbolId;
      }
    }
  }

  // Occurrences → refs. Stable order first so "first wins" is deterministic
  // regardless of the extractor's iteration order.
  const occurrences = [...(records?.occurrences ?? [])].sort(
    (a, b) =>
      a.line - b.line ||
      a.col - b.col ||
      (a.symbolId < b.symbolId ? -1 : a.symbolId > b.symbolId ? 1 : 0),
  );
  for (const occ of occurrences) {
    stats.occurrences++;
    if (!symbols.has(occ.symbolId)) {
      stats.droppedUnknownSymbol++;
      continue;
    }
    const line = input.lines[occ.line];
    const text = sourceLines[occ.line];
    if (line === undefined || text === undefined) {
      stats.droppedOutsideChunks++;
      continue;
    }
    if (occ.col + occ.length > text.length) {
      stats.droppedMultiline++;
      continue;
    }
    if (!line.typeable) {
      stats.droppedNonTypeable++;
      continue;
    }
    const loc = locateSourceLine(input.chunkDefs, occ.line + 1);
    if (loc === undefined) {
      stats.droppedOutsideChunks++;
      continue;
    }
    const ident = text.slice(occ.col, occ.col + occ.length);
    let seg = segmentAtColumn(line, occ.col);
    if (seg === undefined || seg.text !== ident) {
      seg = qualifierSegment(line, occ.col, ident);
    }
    if (seg === undefined) {
      stats.droppedNoSegment++;
      continue;
    }
    const p = pendingFor(occ.line);
    if (p === undefined) {
      stats.droppedOutsideChunks++;
      continue;
    }
    if (p.refs.has(seg.segmentIndex)) {
      stats.droppedDuplicate++;
      continue;
    }
    p.refs.set(seg.segmentIndex, {
      symbolId: occ.symbolId,
      role: occ.role,
      ident,
    });
    if (occ.alias !== undefined && occ.alias === ident) {
      const known = declared.get(occ.symbolId);
      if (known === undefined) {
        declared.set(occ.symbolId, new Set([ident]));
      } else {
        known.add(ident);
      }
    }
  }

  // Emit in (c, l) order; number symbols by first use.
  const ordered = [...pending.values()]
    .filter((p) => p.enclosing !== undefined || p.refs.size > 0)
    .sort((a, b) => a.c - b.c || a.l - b.l);
  const symbolIndex = new Map<string, number>();
  const outSymbols: CodeIntelSymbol[] = [];
  /** build-side record per output index */
  const outSources: IntelSymbol[] = [];
  const indexOf = (id: string): number => {
    const known = symbolIndex.get(id);
    if (known !== undefined) {
      return known;
    }
    const sym = symbols.get(id);
    if (sym === undefined) {
      throw new Error(`joinIntel: unknown symbol ${id}`);
    }
    const idx = outSymbols.length;
    symbolIndex.set(id, idx);
    outSymbols.push(finalizeSymbol(sym, input.corpus));
    outSources.push(sym);
    return idx;
  };
  const outLines: CodeIntelLine[] = [];
  const sites: AliasSite[] = [];
  for (const p of ordered) {
    const rec: CodeIntelLine = { c: p.c, l: p.l, refs: [] };
    if (p.enclosing !== undefined) {
      rec.enclosing = indexOf(p.enclosing);
    }
    const refs = [...p.refs.entries()].sort((a, b) => a[0] - b[0]);
    for (const [segmentIndex, r] of refs) {
      rec.refs.push([segmentIndex, indexOf(r.symbolId), r.role]);
      sites.push({
        sourceLine: p.sourceLine,
        segmentIndex,
        symbolId: r.symbolId,
        role: r.role,
        ident: r.ident,
      });
    }
    stats.refs += rec.refs.length;
    outLines.push(rec);
  }
  // v3 (intel-spec-v2 §1.1): the names this file binds a symbol to.
  const aliasesById = collectAliases(
    sites,
    input.lines,
    (id) => symbols.get(id),
    declared,
    input.meta.language,
  );
  const outAliases: [number, string][] = [];
  for (const [symbolId, names] of aliasesById) {
    const idx = symbolIndex.get(symbolId);
    if (idx === undefined) {
      continue;
    }
    for (const name of names) {
      outAliases.push([idx, name]);
    }
  }
  outAliases.sort((a, b) => a[0] - b[0] || (a[1] < b[1] ? -1 : 1));
  stats.aliases = outAliases.length;
  for (const site of sites) {
    if (
      writtenNamesSymbol(
        site.ident,
        symbols.get(site.symbolId),
        input.meta.language,
      )
    ) {
      continue;
    }
    if (aliasesById.get(site.symbolId)?.has(site.ident) === true) {
      stats.aliasedRefs++;
    } else {
      stats.unnamedRefs++;
    }
  }
  // v2: resolve the structure's symbol ids to file indices. A DIRECTLY
  // referenced symbol (level 0) may add the types its signature / members
  // name (level 1, via the extractor's global `lookup`); a level-1 symbol
  // resolves only against what the table already holds — bounded growth.
  const level: number[] = outSymbols.map(() => 0);
  const lookup = records?.lookup;
  const resolveFor =
    (allowAdd: boolean): StructureResolver =>
    (id, member) => {
      const known = symbolIndex.get(id);
      if (known !== undefined) {
        return known;
      }
      if (!allowAdd || (member && !policy.addMembers)) {
        return undefined;
      }
      const src = symbols.get(id) ?? lookup?.(id);
      if (src === undefined) {
        return undefined;
      }
      const idx = outSymbols.length;
      symbolIndex.set(id, idx);
      outSymbols.push(finalizeSymbol(src, input.corpus));
      outSources.push(src);
      level.push(1);
      stats.addedSymbols++;
      return idx;
    };
  for (let i = 0; i < outSymbols.length; i++) {
    const src = outSources[i];
    const out = outSymbols[i];
    if (src === undefined || out === undefined) {
      continue;
    }
    Object.assign(out, servedStructure(src, resolveFor(level[i] === 0)));
  }
  const sharedIds = new Set<string>();
  const sharedSymbols = new Map<string, IntelSymbol>();
  outSources.forEach((src) => {
    if (policy.share(src)) {
      sharedIds.add(src.id);
      sharedSymbols.set(src.id, src);
    }
  });
  stats.sharedSymbols = sharedIds.size;
  stats.lines = outLines.length;
  stats.symbols = outSymbols.length;
  stats.symbolsWithDoc = outSymbols.filter((s) => s.doc !== undefined).length;

  const intel: CodeFileIntelResolved = {
    version: 1,
    fileId: input.fileId,
    language: input.meta.language,
    codebase: input.meta.codebase,
    commit: input.meta.commit,
    tool: input.meta.tool,
    tier: input.meta.tier,
    symbols: outSymbols,
    lines: outLines,
    ...(outAliases.length === 0 ? {} : { aliases: outAliases }),
  };
  return { intel, stats, sharedIds, sharedSymbols };
}

/** Fixed key order + schema caps + served coordinates for corpus defs. */
export function finalizeSymbol(
  sym: IntelSymbol,
  corpus: CorpusIndex,
): CodeIntelSymbol {
  const def: CodeIntelDef = { where: sym.def.where, path: sym.def.path };
  if (sym.def.line !== undefined) {
    def.line = sym.def.line;
  }
  if (sym.def.where === "corpus") {
    const fileId = corpus.fileIdByPath.get(sym.def.path);
    if (fileId !== undefined) {
      def.fileId = fileId;
      const defs = corpus.chunkDefsByPath.get(sym.def.path);
      if (defs !== undefined && sym.def.line !== undefined) {
        const loc = locateSourceLine(defs, sym.def.line);
        if (loc !== undefined) {
          def.chunkIndex = loc.chunkIndex;
          def.lineIndex = loc.lineIndex;
        }
      }
    }
  }
  if (sym.def.pkg !== undefined) {
    def.pkg = sym.def.pkg;
  }
  if (sym.def.version !== undefined) {
    def.version = sym.def.version;
  }
  if (sym.def.url !== undefined) {
    def.url = sym.def.url;
  }
  if (sym.def.module !== undefined) {
    def.module = sym.def.module;
  }
  const out: CodeIntelSymbol = {
    id: sym.id,
    kind: sym.kind,
    name: sym.name,
    signature: normalizeSignature(sym.signature),
    def,
    tier: sym.tier,
  };
  if (sym.qualifiedName !== undefined) {
    out.qualifiedName = sym.qualifiedName;
  }
  const doc = normalizeDoc(sym.doc);
  if (doc !== undefined) {
    out.doc = doc;
  }
  if (sym.confidence !== undefined) {
    out.confidence = sym.confidence;
  }
  // Deterministic key order regardless of how the extractor built the object.
  return {
    id: out.id,
    kind: out.kind,
    name: out.name,
    ...(out.qualifiedName === undefined
      ? {}
      : { qualifiedName: out.qualifiedName }),
    signature: out.signature,
    ...(out.doc === undefined ? {} : { doc: out.doc }),
    def: out.def,
    tier: out.tier,
    ...(out.confidence === undefined ? {} : { confidence: out.confidence }),
  };
}
