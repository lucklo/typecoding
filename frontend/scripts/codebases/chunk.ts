// SPDX-License-Identifier: AGPL-3.0-only
/**
 * Apply the editorial curation layer (chunks.json) onto tokenized lines,
 * producing schema CodeChunks. Lines are 1-based and inclusive, matching the
 * curation format authored by hand / LLM.
 */
import {
  type CodeChunk,
  type CodeChunkKind,
  type CodeLine,
} from "@monkeytype/schemas/codebases";
import { type DeclRule } from "./languages";

/** One curated chunk boundary for a file (1-based inclusive line range). */
export type CurationChunk = {
  kind: CodeChunkKind;
  startLine: number;
  endLine: number;
  /** optional doc/leading comment lines rendered dim above the chunk */
  docComment?: string[];
};

/** Per-file curation entry inside chunks.json. */
export type CurationFile = {
  path: string;
  chunks: CurationChunk[];
};

/**
 * Build CodeChunks for one file. `fileId` namespaces chunk ids.
 * `lines` is the full tokenized file (0-based array, line N = lines[N-1]).
 */
export function buildChunks(
  fileId: string,
  lines: CodeLine[],
  curated: CurationChunk[],
): CodeChunk[] {
  return curated.map((c, order) => {
    const slice = lines.slice(c.startLine - 1, c.endLine);
    if (slice.length === 0) {
      throw new Error(
        `chunk ${fileId} #${order} has empty line range ${c.startLine}-${c.endLine}`,
      );
    }
    const tokenCount = slice.reduce((n, l) => n + l.tokenCount, 0);
    const lineCount = slice.filter((l) => l.hasCode).length;
    const id = `${fileId}::${slugifyKind(c.kind, order)}`;
    const chunk: CodeChunk = {
      id,
      kind: c.kind,
      order,
      tokenCount,
      lineCount,
      // 1-based source line of lines[0]: lets consumers (intel sidecar join,
      // "declared at line N" wording) map served coordinates back to source
      // lines even for curated, non-contiguous files.
      startLine: c.startLine,
      lines: slice,
    };
    if (c.docComment !== undefined && c.docComment.length > 0) {
      chunk.docComment = c.docComment;
    }
    return chunk;
  });
}

function slugifyKind(kind: CodeChunkKind, order: number): string {
  return `${kind}_${order}`;
}

/** Soft cap: once a chunk passes this many code lines, break at the next blank. */
const SOFT_CAP_LINES = 40;
/** Hard cap: break regardless (avoids a pathological single giant chunk). */
const HARD_CAP_LINES = 150;

/**
 * Default chunker used when no curation exists for a file: split on top-level
 * declarations (per the grammar's `rules`), with a size cap so no chunk grows
 * unbounded. Heuristic only — real progression uses the curation layer.
 */
export function autoChunk(
  lines: CodeLine[],
  rules: Record<string, DeclRule>,
): CurationChunk[] {
  const out: CurationChunk[] = [];
  let start = 1;
  let kind: CodeChunkKind = "other";
  let codeLines = 0;
  const flush = (end: number): void => {
    if (end >= start) out.push({ kind, startLine: start, endLine: end });
  };
  for (let i = 0; i < lines.length; i++) {
    const line = lines[i];
    if (line === undefined) continue;
    const decl = declKindForLine(line, rules);
    const overSoft = codeLines >= SOFT_CAP_LINES && !line.hasCode;
    const overHard = codeLines >= HARD_CAP_LINES;
    if ((decl !== undefined || overSoft || overHard) && i + 1 > start) {
      flush(i);
      start = i + 1;
      kind = decl ?? "other";
      codeLines = 0;
    } else if (decl !== undefined) {
      kind = decl;
    }
    if (line.hasCode) codeLines++;
  }
  flush(lines.length);
  return out;
}

/**
 * Decide whether a line starts a new chunk, and of what kind. Scans the first
 * few code tokens for declaration keywords; with multiple matches the highest
 * `priority` wins (so "public class" -> type, not the public member-modifier).
 * `anyIndent: false` rules only fire at column 0 (so a `const` inside a body
 * doesn't fragment the chunk).
 */
function declKindForLine(
  line: CodeLine,
  rules: Record<string, DeclRule>,
): CodeChunkKind | undefined {
  const segs = line.segments;
  const indented = segs[0]?.tokenType === "whitespace";
  let best: DeclRule | undefined;
  let scanned = 0;
  for (const s of segs) {
    if (s.tokens <= 0) continue; // skip whitespace / comments
    // Object.hasOwn guards inherited keys (e.g. token text "constructor"/"toString").
    const rule = Object.hasOwn(rules, s.text) ? rules[s.text] : undefined;
    if (rule !== undefined && (rule.anyIndent || !indented)) {
      if (best === undefined || rule.priority > best.priority) best = rule;
    }
    if (++scanned >= 5) break;
  }
  return best?.kind;
}
