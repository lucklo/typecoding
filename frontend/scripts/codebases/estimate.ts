// SPDX-License-Identifier: AGPL-3.0-only
/**
 * Cheap, WASM-free structural estimate of a Go file's size, used for manifest
 * entries of files NOT in the tokenized subset (`tokenized: false`). These
 * counts are display-only and become exact once the file is tokenized on-open
 * (in-browser tokenization, fast-follow). Not byte-accurate — strings that
 * contain `//` or `/*` may be slightly miscounted; acceptable for an estimate.
 */

export type GoEstimate = {
  totalLines: number;
  codeLines: number;
  chunkCount: number;
  tokens: number;
};

/** Unindented top-level declarations that start a logical chunk. */
const DECL = /^(func|type|const|var|import|package)\b/;
/** Word identifiers, numbers, or single punctuation chars (≈ lexical tokens). */
const TOKEN = /[A-Za-z_]\w*|\d+|[^\s\w]/g;

export function estimateGo(source: string): GoEstimate {
  const lines = source.split("\n");
  let codeLines = 0;
  let chunkCount = 0;
  let tokens = 0;
  let inBlock = false;

  for (const raw of lines) {
    let s = raw;

    if (inBlock) {
      const end = s.indexOf("*/");
      if (end === -1) continue; // whole line is still inside a block comment
      s = s.slice(end + 2);
      inBlock = false;
    }
    // A block comment that opens (and does not close) on this line.
    const open = s.lastIndexOf("/*");
    if (open !== -1 && !s.includes("*/", open)) {
      inBlock = true;
      s = s.slice(0, open);
    }
    // Line comment.
    const lc = s.indexOf("//");
    if (lc !== -1) s = s.slice(0, lc);

    const t = s.trim();
    if (t.length === 0) continue;

    codeLines++;
    if (DECL.test(t)) chunkCount++;
    const m = t.match(TOKEN);
    if (m !== null) tokens += m.length;
  }

  return {
    totalLines: lines.length,
    codeLines,
    chunkCount: Math.max(1, chunkCount),
    tokens,
  };
}
