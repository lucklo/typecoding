// SPDX-License-Identifier: AGPL-3.0-only
/**
 * Pure helpers over the served segment arrays (no build changes, no parsing):
 *  - splitLineElements: the identifier-shaped segments of a line, in order —
 *    the anchors every provider joins on. Roles here are only what a segment's
 *    own tokenType justifies (keyword/type/literal/identifier); the intel
 *    provider refines them from the sidecar.
 *  - leadInComments: the comment lines sitting directly above a line (literal
 *    file content — the auto-chunker leaves a declaration's doc comment as the
 *    trailing lines of the previous chunk).
 *  - chunkContextOf: chunk kind + curated docComment (nothing inferred).
 */
import type {
  CodeChunk,
  CodeFile,
  CodeLine,
} from "@monkeytype/schemas/codebases";
import type { ChunkContext, ElementRole, LineElement } from "./types";

/** Identifier-shaped segment text. The optional leading `@` admits Zig
 *  builtins (`@import`, `@intCast`) and Python decorators (`@property`), whose
 *  sidecar symbols are named with the `@` included. */
const IDENT_RE = /^@?[A-Za-z_$][\w$]*$/;
const SEPARATORS = [".", "->", "::"];

function endsWithSeparator(text: string): boolean {
  return SEPARATORS.some((s) => text.endsWith(s));
}

/** Split a line into elements anchored on segment indices. */
export function splitLineElements(line: CodeLine): LineElement[] {
  const out: LineElement[] = [];
  const segs = line.segments;
  for (let i = 0; i < segs.length; i++) {
    const seg = segs[i];
    if (seg === undefined) continue;
    const t = seg.tokenType;
    if (
      t === "whitespace" ||
      t === "punctuation" ||
      t === "operator" ||
      t === "comment"
    ) {
      continue;
    }
    let role: ElementRole;
    if (t === "string" || t === "number") {
      role = "literal";
    } else if (t === "keyword") {
      role = "keyword";
    } else if (t === "type") {
      role = "type";
    } else {
      if (!IDENT_RE.test(seg.text)) continue;
      role = "identifier";
    }
    const el: LineElement = {
      index: out.length,
      segmentIndex: i,
      text: seg.text,
      tokenType: t,
      role,
    };
    if (role !== "literal" && role !== "keyword") {
      const q = qualifierBefore(line, i);
      if (q !== undefined) el.qualifier = q;
    }
    out.push(el);
  }
  return out;
}

/** The dotted chain preceding segment `i` ("a.b" for `a.b.c`), if any. */
function qualifierBefore(line: CodeLine, i: number): string | undefined {
  const segs = line.segments;
  const parts: string[] = [];
  let j = i - 1;
  for (;;) {
    // skip whitespace
    while (j >= 0 && segs[j]?.tokenType === "whitespace") j--;
    const sep = segs[j];
    if (sep === undefined || !endsWithSeparator(sep.text)) break;
    if (sep.text.length > 2 && !SEPARATORS.includes(sep.text)) {
      // punctuation glued to something else (e.g. "])." ) — take the tail only
      break;
    }
    j--;
    while (j >= 0 && segs[j]?.tokenType === "whitespace") j--;
    const id = segs[j];
    if (id === undefined || !IDENT_RE.test(id.text)) break;
    parts.unshift(id.text);
    j--;
  }
  return parts.length > 0 ? parts.join(".") : undefined;
}

const COMMENT_MARKER_RE = /^(\/\/+|#+|\*+\/?|\/\*+|\*\/|--+|;+)\s?/;

/** Strip the comment marker of one comment line ("// x" → "x"). */
export function stripCommentMarker(text: string): string {
  return text
    .trim()
    .replace(COMMENT_MARKER_RE, "")
    .replace(/\s*\*\/$/, "");
}

function commentOnly(line: CodeLine): string | undefined {
  if (line.typeable) return undefined;
  const comments = line.segments.filter((s) => s.tokenType === "comment");
  if (comments.length === 0) return undefined;
  return comments
    .map((s) => stripCommentMarker(s.text))
    .join(" ")
    .trim();
}

/**
 * Consecutive comment-only lines immediately above (chunkIndex, lineIndex),
 * crossing into the previous chunk when the line is a chunk's first line.
 * Stops at a blank line or any typeable line.
 */
export function leadInComments(
  file: CodeFile,
  chunkIndex: number,
  lineIndex: number,
): string[] {
  const out: string[] = [];
  let ci = chunkIndex;
  let li = lineIndex - 1;
  for (;;) {
    if (li < 0) {
      ci--;
      const prev = file.chunks[ci];
      if (prev === undefined) break;
      li = prev.lines.length - 1;
      continue;
    }
    const line = file.chunks[ci]?.lines[li];
    if (line === undefined) break;
    const text = commentOnly(line);
    if (text === undefined) break;
    out.unshift(text);
    li--;
  }
  // drop leading empty comment lines ("//" spacers) at the top of the block
  while (out.length > 0 && (out[0] ?? "").length === 0) out.shift();
  return out;
}

/** Chunk kind + curated docComment only — the enclosing symbol comes from the
 *  sidecar via the provider. */
export function chunkContextOf(
  file: CodeFile,
  chunkIndex: number,
): ChunkContext {
  const chunk: CodeChunk | undefined = file.chunks[chunkIndex];
  if (chunk === undefined) return { kind: "other" };
  const ctx: ChunkContext = { kind: chunk.kind };
  if (chunk.docComment !== undefined && chunk.docComment.length > 0) {
    ctx.doc = chunk.docComment.map(stripCommentMarker).join("\n");
  }
  return ctx;
}

/** All segments joined (typeable + not). */
export function lineTextOf(line: CodeLine): string {
  return line.segments.map((s) => s.text).join("");
}
