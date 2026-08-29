// SPDX-License-Identifier: AGPL-3.0-only
/**
 * Source -> CodeLine[] using web-tree-sitter (WASM) + a grammar's highlights.scm.
 * Native node bindings are intentionally avoided.
 *
 * Grammar selection, wasm/query resolution and the capture->token-type map live
 * in ./languages. Each grammar is initialised once and cached. Highlight capture
 * names are mapped onto our CodeTokenType enum; every tokenized character range
 * becomes a CodeSegment and gaps between captures are emitted as
 * `whitespace`/`plain`/`punctuation` filler so the concatenation of all segment
 * texts reproduces the original source line char-for-char.
 *
 * IMPORTANT: web-tree-sitter reports node `startIndex`/`endIndex` as UTF-16
 * code-unit offsets (it parses a JS string), so we index the source *string*
 * directly (`String.slice`, which is UTF-16-code-unit based). We must NOT convert
 * to a UTF-8 byte array and slice by byte offset — a single non-ASCII character
 * (em-dash, ©, curly quote, accent) makes the two offset spaces diverge and
 * garbles every following segment in the file. For pure-ASCII source the two
 * spaces coincide, so this only matters once non-ASCII appears.
 */
import { readFile } from "node:fs/promises";
import { createRequire } from "node:module";
import { fileURLToPath } from "node:url";
import { dirname, join } from "node:path";
import {
  type CodeLine,
  type CodeSegment,
  type CodeTokenType,
} from "@monkeytype/schemas/codebases";
import type { Language, Node, Parser, Query, Tree } from "web-tree-sitter";
import {
  GRAMMARS,
  CAPTURE_MAP,
  type GrammarKey,
  type WasmSource,
  type HighlightSource,
} from "./languages";

const require = createRequire(import.meta.url);
const thisDir = dirname(fileURLToPath(import.meta.url));

/** Resolve a file inside an installed package via its package.json dir (robust
 *  to "exports" restrictions that can block deep require.resolve paths). */
function pkgFile(pkg: string, rel: string): string {
  return join(dirname(require.resolve(`${pkg}/package.json`)), rel);
}
function resolveWasm(w: WasmSource): string {
  return "vendored" in w ? join(thisDir, w.vendored) : pkgFile(w.pkg, w.file);
}
async function resolveHighlights(sources: HighlightSource[]): Promise<string> {
  const parts: string[] = [];
  for (const h of sources) {
    const p =
      "vendored" in h ? join(thisDir, h.vendored) : pkgFile(h.pkg, h.query);
    parts.push(await readFile(p, "utf8"));
  }
  return parts.join("\n");
}

/** Token types that count as one lexical language token. */
const COUNTS_AS_TOKEN: ReadonlySet<CodeTokenType> = new Set<CodeTokenType>([
  "keyword",
  "type",
  "function",
  "variable",
  "constant",
  "string",
  "number",
  "operator",
  "punctuation",
  "plain",
]);

type RawSegment = {
  start: number; // UTF-16 code-unit offset (matches String.slice / tree-sitter)
  end: number; // UTF-16 code-unit offset
  tokenType: CodeTokenType;
};

// web-tree-sitter is loaded lazily (dynamic import) so consumers can guard on
// init failure (e.g. WASM unavailable in a sandbox) without importing it at
// module load. Only its TYPES are imported statically.
type TreeSitter = typeof import("web-tree-sitter");

type GrammarCache = {
  language: Language;
  /** one parser per grammar, reused for every file (a per-file `new Parser()`
   *  leaked WASM-side memory and kept no tree around for anyone else) */
  parser: Parser;
  query: Query;
  /** Optional query matching documentation strings (e.g. Python docstrings) whose
   *  ranges are demoted from `string` to non-typeable `comment`. */
  docQuery?: Query;
};

let ts: TreeSitter | undefined;
const caches = new Map<GrammarKey, GrammarCache>();

async function ensureCore(): Promise<TreeSitter> {
  if (ts !== undefined) return ts;
  const mod = await import("web-tree-sitter");
  const coreWasm = require.resolve("web-tree-sitter/tree-sitter.wasm");
  await mod.Parser.init({ locateFile: () => coreWasm });
  ts = mod;
  return mod;
}

/**
 * Initialise one grammar (wasm + highlights query) once. Idempotent per key.
 * Throws if the WASM assets cannot be loaded.
 */
export async function initTokenizer(key: GrammarKey): Promise<void> {
  if (caches.has(key)) return;
  const mod = await ensureCore();
  const spec = GRAMMARS[key];
  const language = await mod.Language.load(resolveWasm(spec.wasm));
  const scm = await resolveHighlights(spec.highlights);
  const query = new mod.Query(language, scm);
  const docQuery =
    spec.docstrings === undefined
      ? undefined
      : new mod.Query(language, spec.docstrings);
  const parser = new mod.Parser();
  parser.setLanguage(language);
  caches.set(key, { language, parser, query, docQuery });
}

/** True once {@link initTokenizer} has succeeded for the grammar (default go). */
export function isTokenizerReady(key: GrammarKey = "go"): boolean {
  return caches.has(key);
}

function cacheFor(key: GrammarKey): GrammarCache {
  const cache = caches.get(key);
  if (cache === undefined) {
    throw new Error(
      `tokenizer not initialised for '${key}'; call initTokenizer`,
    );
  }
  return cache;
}

/** The loaded grammar (for callers compiling their own queries, e.g. the
 *  intel fallback extractor). Undefined until {@link initTokenizer} ran. */
export function languageFor(key: GrammarKey): Language | undefined {
  return caches.get(key)?.language;
}

/** Compile a query against an initialised grammar (`new Query(language, scm)`). */
export function compileQuery(key: GrammarKey, scm: string): Query {
  const mod = ts;
  if (mod === undefined) throw new Error("tree-sitter core not initialised");
  return new mod.Query(cacheFor(key).language, scm);
}

/**
 * Parse only. The caller OWNS the tree and MUST call `tree.delete()` when done
 * (kubernetes-scale builds hold one tree at a time; a leaked tree is WASM heap
 * that never comes back). Use {@link tokenize} unless you need the tree.
 */
export function parseFile(key: GrammarKey, source: string): Tree {
  const parsed = cacheFor(key).parser.parse(source);
  if (parsed === null) throw new Error("parse failed");
  return parsed;
}

function mapCapture(name: string): CodeTokenType | undefined {
  const base = name.split(".")[0] ?? name;
  // Object.hasOwn guards against inherited keys (e.g. a "constructor" capture
  // resolving to Object.prototype.constructor — a function, not a token type).
  return Object.hasOwn(CAPTURE_MAP, base) ? CAPTURE_MAP[base] : undefined;
}

/** Classify a non-captured punctuation/identifier run. */
function fallbackType(text: string): CodeTokenType {
  if (text.trim().length === 0) return "whitespace";
  // any non-alphanumeric, non-underscore -> punctuation, else plain identifier
  return /^[A-Za-z0-9_]+$/.test(text) ? "plain" : "punctuation";
}

/** Claimed (captured) UTF-16 code-unit ranges, non-overlapping, in source order. */
function claimedSegments(key: GrammarKey, root: Node): RawSegment[] {
  const cache = cacheFor(key);
  // Documentation string ranges (e.g. Python docstrings): captured by a separate
  // query so we can demote them from typeable `string` to non-typeable `comment`.
  const docRanges =
    cache.docQuery === undefined
      ? []
      : cache.docQuery
          .captures(root)
          .map((c) => [c.node.startIndex, c.node.endIndex] as const);
  const inDocstring = (start: number, end: number): boolean =>
    docRanges.some(([ds, de]) => start >= ds && end <= de);
  const caps = cache.query.captures(root);
  // Keep the first (outermost/earliest) capture per code-unit range; tree-sitter
  // emits captures in source order, deeper patterns later — first wins.
  const claimed: RawSegment[] = [];
  let lastEnd = 0;
  for (const c of caps) {
    const { startIndex, endIndex } = c.node;
    if (startIndex < lastEnd) continue; // overlaps an already-claimed range
    let tokenType = mapCapture(c.name);
    if (tokenType === undefined) continue;
    // A string that is really a docstring is documentation, not code to type —
    // treat it exactly like a comment (non-typeable, 0 tokens).
    if (tokenType === "string" && inDocstring(startIndex, endIndex)) {
      tokenType = "comment";
    }
    claimed.push({ start: startIndex, end: endIndex, tokenType });
    lastEnd = endIndex;
  }
  return claimed;
}

/**
 * Tokenize source into highlighted, char-accurate CodeLine[] using `key`'s
 * grammar. Build dense segments (claimed captures + filler) over the whole
 * source, then split them at line boundaries. All offsets are UTF-16 code units
 * (see the file header) so the source string is sliced directly.
 */
export function tokenize(key: GrammarKey, source: string): CodeLine[] {
  const tree = parseFile(key, source);
  try {
    return tokenizeTree(key, source, tree);
  } finally {
    tree.delete();
  }
}

/**
 * Tokenize an already-parsed tree of `source` (the tree is NOT deleted here —
 * the caller keeps it, e.g. to run symbol queries over the same parse before
 * releasing it). Same output as {@link tokenize}.
 */
export function tokenizeTree(
  key: GrammarKey,
  source: string,
  tree: Tree,
): CodeLine[] {
  const claimed = claimedSegments(key, tree.rootNode);

  // Fill gaps between claimed ranges; mark filler with captured=false.
  type Span = {
    start: number;
    end: number;
    tokenType: CodeTokenType;
    captured: boolean;
  };
  const dense: Span[] = [];
  let pos = 0;
  for (const seg of claimed) {
    if (seg.start > pos) {
      dense.push({
        start: pos,
        end: seg.start,
        tokenType: "plain",
        captured: false,
      });
    }
    dense.push({ ...seg, captured: true });
    pos = seg.end;
  }
  if (pos < source.length) {
    dense.push({
      start: pos,
      end: source.length,
      tokenType: "plain",
      captured: false,
    });
  }

  // Materialise: captured ranges keep their type as one unit; filler splits into
  // whitespace vs non-whitespace word runs so each segment is uniformly typed.
  type Mat = { text: string; tokenType: CodeTokenType };
  const mats: Mat[] = [];
  for (const seg of dense) {
    const text = source.slice(seg.start, seg.end);
    if (seg.captured) {
      mats.push({ text, tokenType: seg.tokenType });
      continue;
    }
    for (const part of text.match(/\s+|\S+/g) ?? []) {
      mats.push({ text: part, tokenType: fallbackType(part) });
    }
  }

  // Split materialised segments on newlines into per-line segment lists.
  const lines: CodeSegment[][] = [[]];
  const pushSeg = (text: string, tokenType: CodeTokenType): void => {
    if (text.length === 0) return;
    const tokens = COUNTS_AS_TOKEN.has(tokenType) ? 1 : 0;
    lines[lines.length - 1]?.push({ text, tokenType, typeable: true, tokens });
  };
  for (const m of mats) {
    const parts = m.text.split("\n");
    for (let i = 0; i < parts.length; i++) {
      const part = parts[i] ?? "";
      if (m.tokenType === "whitespace" || /^\s*$/.test(part)) {
        pushSeg(part, "whitespace");
      } else {
        pushSeg(part, m.tokenType);
      }
      if (i < parts.length - 1) lines.push([]);
    }
  }

  return lines.map((segs) => finalizeLine(segs));
}

/** Apply typeable rules + per-line aggregates to a raw segment list. */
function finalizeLine(rawSegs: CodeSegment[]): CodeLine {
  const segments = rawSegs.filter((s) => s.text.length > 0);
  // Trailing whitespace (only whitespace/comment after it) is non-typeable.
  // Comments are always non-typeable. In-code whitespace stays typeable.
  for (let i = 0; i < segments.length; i++) {
    const seg = segments[i];
    if (seg === undefined) continue;
    if (seg.tokenType === "comment") {
      seg.typeable = false;
      continue;
    }
    if (seg.tokenType === "whitespace") {
      const restCode = segments
        .slice(i + 1)
        .some((s) => s.tokenType !== "whitespace" && s.tokenType !== "comment");
      if (!restCode) seg.typeable = false;
    }
  }
  const tokenCount = segments.reduce((n, s) => n + s.tokens, 0);
  const hasCode = tokenCount > 0;
  // A line is typeable if it contains any typeable, code-bearing segment.
  const typeable = segments.some((s) => s.typeable && s.tokens > 0);
  return { typeable, hasCode, tokenCount, segments };
}

/* ----------------------- backwards-compatible Go API ---------------------- */

/** @deprecated use {@link initTokenizer}("go"). Kept for existing callers/tests. */
export async function initGoTokenizer(): Promise<void> {
  return initTokenizer("go");
}
/** @deprecated use {@link tokenize}("go", source). Kept for existing callers/tests. */
export function tokenizeGo(source: string): CodeLine[] {
  return tokenize("go", source);
}
