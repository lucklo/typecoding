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
  CodeFileIntelResolved,
  CodeIntelDef,
  CodeIntelLine,
  CodeIntelRole,
  CodeIntelSymbol,
  CodeIntelTier,
  CodeLine,
} from "@monkeytype/schemas/codebases";
import type { CurationChunk } from "../chunk";
import type { IntelFileRecords, IntelSymbol } from "./types";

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

/** A qualifier segment: the tokenizer glues a package qualifier and its
 *  leading punctuation to one segment in front of a qualified type
 *  (`tea.Model` → `tea.` + `Model`; `(tea.`, `[]key.`). An occurrence of the
 *  qualifier lands on that segment when the segment text from the occurrence
 *  offset is exactly `<ident>.` and only punctuation precedes it. */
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
  if (seg.text.slice(seg.offset) !== `${ident}.`) {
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

type Pending = {
  c: number;
  l: number;
  /** 0-based source line */
  sourceLine: number;
  enclosing?: string;
  refs: Map<number, { symbolId: string; role: CodeIntelRole }>;
};

/**
 * Join one file's extractor records with its served coordinates.
 * Pure; never throws for bad occurrences (they are counted in `stats`).
 */
export function joinIntel(
  records: IntelFileRecords | undefined,
  input: JoinInput,
): { intel: CodeFileIntelResolved; stats: JoinStats } {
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
  };
  const sourceLines = input.source.split("\n");
  const symbols = records?.symbols ?? new Map<string, IntelSymbol>();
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
    p.refs.set(seg.segmentIndex, { symbolId: occ.symbolId, role: occ.role });
  }

  // Emit in (c, l) order; number symbols by first use.
  const ordered = [...pending.values()]
    .filter((p) => p.enclosing !== undefined || p.refs.size > 0)
    .sort((a, b) => a.c - b.c || a.l - b.l);
  const symbolIndex = new Map<string, number>();
  const outSymbols: CodeIntelSymbol[] = [];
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
    return idx;
  };
  const outLines: CodeIntelLine[] = [];
  for (const p of ordered) {
    const rec: CodeIntelLine = { c: p.c, l: p.l, refs: [] };
    if (p.enclosing !== undefined) {
      rec.enclosing = indexOf(p.enclosing);
    }
    const refs = [...p.refs.entries()].sort((a, b) => a[0] - b[0]);
    for (const [segmentIndex, r] of refs) {
      rec.refs.push([segmentIndex, indexOf(r.symbolId), r.role]);
    }
    stats.refs += rec.refs.length;
    outLines.push(rec);
  }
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
  };
  return { intel, stats };
}

/** Fixed key order + schema caps + served coordinates for corpus defs. */
function finalizeSymbol(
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
