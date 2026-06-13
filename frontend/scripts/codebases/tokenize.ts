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
 * texts is byte-for-byte the original source line.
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
  start: number; // byte offset
  end: number; // byte offset
  tokenType: CodeTokenType;
};

// web-tree-sitter is loaded lazily so consumers can guard on init failure
// (e.g. WASM unavailable in a sandbox) without importing it at module load.
type Parser = {
  setLanguage: (lang: unknown) => void;
  parse: (input: string) => { rootNode: unknown } | null;
};
type TreeSitter = {
  Parser: {
    init: (opts?: { locateFile?: () => string }) => Promise<void>;
    new (): Parser;
  };
  Language: { load: (input: string | Uint8Array) => Promise<unknown> };
  Query: new (
    lang: unknown,
    source: string,
  ) => {
    captures: (node: unknown) => {
      name: string;
      node: { startIndex: number; endIndex: number };
    }[];
  };
};

type GrammarCache = {
  language: unknown;
  query: InstanceType<TreeSitter["Query"]>;
};

let ts: TreeSitter | undefined;
const caches = new Map<GrammarKey, GrammarCache>();

async function ensureCore(): Promise<TreeSitter> {
  if (ts !== undefined) return ts;
  const mod = (await import("web-tree-sitter")) as unknown as TreeSitter;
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
  caches.set(key, { language, query });
}

/** True once {@link initTokenizer} has succeeded for the grammar (default go). */
export function isTokenizerReady(key: GrammarKey = "go"): boolean {
  return caches.has(key);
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

/** Claimed (captured) byte ranges, non-overlapping, in source order. */
function claimedSegments(key: GrammarKey, source: string): RawSegment[] {
  const cache = caches.get(key);
  if (cache === undefined) {
    throw new Error(
      `tokenizer not initialised for '${key}'; call initTokenizer`,
    );
  }
  const parser = new (ts as TreeSitter).Parser();
  parser.setLanguage(cache.language);
  const parsed = parser.parse(source);
  if (parsed === null) throw new Error("parse failed");
  const caps = cache.query.captures(parsed.rootNode);
  // Keep the first (outermost/earliest) capture per byte range; tree-sitter
  // emits captures in source order, deeper patterns later — first wins.
  const claimed: RawSegment[] = [];
  let lastEnd = 0;
  for (const c of caps) {
    const { startIndex, endIndex } = c.node;
    if (startIndex < lastEnd) continue; // overlaps an already-claimed range
    const tokenType = mapCapture(c.name);
    if (tokenType === undefined) continue;
    claimed.push({ start: startIndex, end: endIndex, tokenType });
    lastEnd = endIndex;
  }
  return claimed;
}

const enc = new TextEncoder();
const dec = new TextDecoder();

/** Slice a UTF-8 byte range back to a string. */
function sliceBytes(bytes: Uint8Array, start: number, end: number): string {
  return dec.decode(bytes.subarray(start, end));
}

/**
 * Tokenize source into highlighted, byte-accurate CodeLine[] using `key`'s
 * grammar. Build dense segments (claimed captures + filler) over the whole
 * source, then split them at line boundaries.
 */
export function tokenize(key: GrammarKey, source: string): CodeLine[] {
  const claimed = claimedSegments(key, source);
  const bytes = enc.encode(source);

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
  if (pos < bytes.length) {
    dense.push({
      start: pos,
      end: bytes.length,
      tokenType: "plain",
      captured: false,
    });
  }

  // Materialise: captured ranges keep their type as one unit; filler splits into
  // whitespace vs non-whitespace word runs so each segment is uniformly typed.
  type Mat = { text: string; tokenType: CodeTokenType };
  const mats: Mat[] = [];
  for (const seg of dense) {
    const text = sliceBytes(bytes, seg.start, seg.end);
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
