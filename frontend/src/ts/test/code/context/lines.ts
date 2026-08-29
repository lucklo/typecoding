// SPDX-License-Identifier: AGPL-3.0-only
/**
 * Served coordinates ↔ 1-based source lines. Uses `chunk.startLine` when the
 * build emitted it; else cumulative Σ previous chunk line counts + 1 (exact for
 * auto-chunked files, which are contiguous; wrong only for curated files built
 * before `startLine` existed). Twin of scripts/codebases/intel/join.ts
 * `locateSourceLine`, kept separate on purpose (src/ never imports scripts/).
 */
import type { CodeFile } from "@monkeytype/schemas/codebases";

/** 1-based start line per chunk. */
export function chunkStartLines(file: CodeFile): number[] {
  const out: number[] = [];
  let next = 1;
  for (const chunk of file.chunks) {
    const start = chunk.startLine ?? next;
    out.push(start);
    next = start + chunk.lines.length;
  }
  return out;
}

/** 1-based source line of (chunkIndex, lineIndex); undefined off the file. */
export function sourceLineOf(
  file: CodeFile,
  chunkIndex: number,
  lineIndex: number,
): number | undefined {
  const chunk = file.chunks[chunkIndex];
  if (chunk === undefined || lineIndex < 0 || lineIndex >= chunk.lines.length) {
    return undefined;
  }
  const start = chunkStartLines(file)[chunkIndex];
  return start === undefined ? undefined : start + lineIndex;
}

/** Served coordinates of a 1-based source line; undefined in a curated gap. */
export function locateSourceLine(
  file: CodeFile,
  sourceLine: number,
): { chunkIndex: number; lineIndex: number } | undefined {
  const starts = chunkStartLines(file);
  for (let ci = 0; ci < file.chunks.length; ci++) {
    const start = starts[ci];
    const chunk = file.chunks[ci];
    if (start === undefined || chunk === undefined) continue;
    if (sourceLine >= start && sourceLine < start + chunk.lines.length) {
      return { chunkIndex: ci, lineIndex: sourceLine - start };
    }
  }
  return undefined;
}
