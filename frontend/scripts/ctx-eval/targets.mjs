// SPDX-License-Identifier: AGPL-3.0-only
// Shared target enumeration for the ground-truth scripts (truth.mjs,
// truth-ts.mjs, truth-lsp.mjs). For one eval line (lines.json entry) it
// locates the served line in the corpus JSON, maps it to the clone's source
// line (contiguous files, or chunk.startLine when present), asserts the text
// matches the clone byte-for-byte, and lists the identifier-shaped segments
// (design-runtimeEval §4.2): tokenType ∈ {function,type,variable,constant,plain},
// /^[A-Za-z_]\w*$/ (Zig additionally `@builtin`), minus the language's keywords.
//
// Every truth script writes the same record shape into results/truth.json:
//   truth[id] = { ...line, text, sourceLine, targets: [{ segmentIndex, text, col,
//                 truth: { where, defPath, defLine, signature, doc, kind, pkg?, by } | null, error? }] }
import fs from "node:fs";
import path from "node:path";

export const KEYWORDS = {
  go: new Set(
    "break case chan const continue default defer else fallthrough for func go goto if import interface map package range return select struct switch type var nil true false iota _".split(
      " ",
    ),
  ),
  python: new Set(
    "False None True and as assert async await break class continue def del elif else except finally for from global if import in is lambda nonlocal not or pass raise return try while with yield self cls".split(
      " ",
    ),
  ),
  typescript: new Set(
    "abstract any as asserts async await boolean break case catch class const constructor continue debugger declare default delete do else enum export extends false finally for from function get if implements import in infer instanceof interface is keyof let module namespace never new null number object of override package private protected public readonly require return satisfies set static string super switch symbol this throw true try type typeof undefined unique unknown var void while with yield bigint".split(
      " ",
    ),
  ),
  rust: new Set(
    "as async await break const continue crate dyn else enum extern false fn for if impl in let loop match mod move mut pub ref return self Self static struct super trait true type unsafe use where while".split(
      " ",
    ),
  ),
  csharp: new Set(
    "abstract as base bool break byte case catch char checked class const continue decimal default delegate do double else enum event explicit extern false finally fixed float for foreach goto if implicit in int interface internal is lock long namespace new null object operator out override params private protected public readonly ref return sbyte sealed short sizeof stackalloc static string struct switch this throw true try typeof uint ulong unchecked unsafe ushort using var virtual void volatile while add and alias ascending async await by descending dynamic equals from get global group init into join let managed nameof nint not notnull nuint on or orderby partial record remove required scoped select set unmanaged value when where with yield".split(
      " ",
    ),
  ),
  java: new Set(
    "abstract assert boolean break byte case catch char class const continue default do double else enum extends final finally float for goto if implements import instanceof int interface long native new package private protected public return short static strictfp super switch synchronized this throw throws transient try void volatile while var record sealed permits yield true false null".split(
      " ",
    ),
  ),
  kotlin: new Set(
    "abstract actual annotation as break by catch class companion const constructor continue crossinline data do dynamic else enum expect external false final finally for fun get if import in infix init inline inner interface internal is lateinit noinline null object open operator out override package private protected public reified return sealed set super suspend tailrec this throw true try typealias typeof val var vararg when where while field it".split(
      " ",
    ),
  ),
  swift: new Set(
    "actor any as associatedtype async await borrowing break case catch class consuming continue convenience default defer deinit didSet do dynamic else enum extension fallthrough false fileprivate final for func get guard if import in indirect infix init inout internal is lazy let macro mutating nil nonisolated nonmutating open operator optional override package postfix precedencegroup prefix private protocol public repeat required rethrows return self Self set some static struct subscript super switch throw throws true try typealias unowned var weak where while willSet".split(
      " ",
    ),
  ),
  c: new Set(
    "auto break case char const continue default do double else enum extern float for goto if inline int long register restrict return short signed sizeof static struct switch typedef union unsigned void volatile while _Bool _Alignas _Alignof _Atomic _Generic _Noreturn _Static_assert _Thread_local bool true false NULL".split(
      " ",
    ),
  ),
  cpp: new Set(
    "alignas alignof and and_eq asm auto bitand bitor bool break case catch char char8_t char16_t char32_t class compl concept const consteval constexpr constinit const_cast continue co_await co_return co_yield decltype default delete do double dynamic_cast else enum explicit export extern false float for friend goto if inline int long mutable namespace new noexcept not not_eq nullptr operator or or_eq private protected public register reinterpret_cast requires return short signed sizeof static static_assert static_cast struct switch template this thread_local throw true try typedef typeid typename union unsigned using virtual void volatile wchar_t while xor xor_eq override final".split(
      " ",
    ),
  ),
  zig: new Set(
    "addrspace align allowzero and anyframe anytype asm async await break callconv catch comptime const continue defer else enum errdefer error export extern fn for if inline linksection noalias noinline nosuspend opaque or orelse packed pub resume return linksection struct suspend switch test threadlocal try union unreachable usingnamespace var volatile while true false null undefined void bool".split(
      " ",
    ),
  ),
};
// v3: the JavaScript corpus repos are scored with the same oracle (tsserver)
// and the same identifier rules as TypeScript (`this` stays a receiver, like
// Go's `_` and Python's `self`).
KEYWORDS.javascript = KEYWORDS.typescript;

const IDENT_TOKEN = /^(function|type|variable|constant|plain)$/;

export const argOf = (argv, n, d) => {
  const a = argv.find((x) => x.startsWith(`--${n}=`));
  return a === undefined ? d : a.slice(n.length + 3);
};

export const DEFAULT_RESULTS =
  process.env.RESULTS ??
  "/private/tmp/claude-501/-Users-lukasz-Repos-typecoding/3fc05b7d-e845-4b18-9775-6b643b6d99f6/scratchpad/results";
export const DEFAULT_CORPUS =
  "/Users/lukasz/Repos/typecoding-ctx-corpus/code_sequential";
export const DEFAULT_CLONES =
  "/Users/lukasz/Repos/typecoding-ctx-corpus/codebase";

/** Cap hover docs (a package doc can be 10 KB): first 1500 chars, whole paragraphs. */
export function capDoc(doc, max = 1500) {
  const s = String(doc ?? "").trim();
  if (s.length <= max) return s;
  const cut = s.lastIndexOf("\n\n", max);
  return `${s.slice(0, cut > 200 ? cut : max).trim()}\n…`;
}

/**
 * Resolve one eval line against the corpus + clone. Returns
 * { ok: true, file, line, text, srcLine0, abs, clone, targets } or { ok: false, error }.
 * `targets[i].col` is the 0-based UTF-16 column of the segment start.
 */
export function resolveLine(
  L,
  { corpus = DEFAULT_CORPUS, clones = DEFAULT_CLONES } = {},
) {
  const filePath = path.join(
    corpus,
    L.language,
    L.codebase,
    "files",
    `${L.fileId}.json`,
  );
  if (!fs.existsSync(filePath)) {
    return { ok: false, error: `no served file at ${filePath}` };
  }
  const file = JSON.parse(fs.readFileSync(filePath, "utf8"));
  const chunk = file.chunks[L.chunkIndex];
  const line = chunk?.lines[L.lineIndex];
  if (!line) return { ok: false, error: "line missing in served file" };
  const srcLine0 =
    (chunk.startLine !== undefined
      ? chunk.startLine - 1
      : file.chunks
          .slice(0, L.chunkIndex)
          .reduce((a, c) => a + c.lines.length, 0)) + L.lineIndex;
  const text = line.segments.map((s) => s.text).join("");
  const clone = path.join(clones, L.codebase);
  const abs = path.join(clone, file.original.path);
  if (!fs.existsSync(abs)) {
    return { ok: false, error: `no clone file ${abs}`, text, srcLine0 };
  }
  const real = fs.readFileSync(abs, "utf8").split("\n")[srcLine0];
  if (real !== text) {
    return {
      ok: false,
      text,
      srcLine0,
      error: `line text mismatch: served ${JSON.stringify(text)} vs clone ${JSON.stringify(real)}`,
    };
  }
  const kw = KEYWORDS[L.language] ?? new Set();
  const ident = L.language === "zig" ? /^@?[A-Za-z_]\w*$/ : /^[A-Za-z_]\w*$/;
  const targets = [];
  let col = 0;
  line.segments.forEach((s, segmentIndex) => {
    const start = col;
    col += s.text.length;
    if (!IDENT_TOKEN.test(s.tokenType)) return;
    if (!ident.test(s.text) || kw.has(s.text)) return;
    targets.push({ segmentIndex, text: s.text, col: start });
  });
  return { ok: true, file, line, text, srcLine0, abs, clone, targets };
}

/** Load lines.json, optionally filtered by language. */
export function loadLines(linesPath, only) {
  const lines = JSON.parse(fs.readFileSync(linesPath, "utf8"));
  return only === undefined ? lines : lines.filter((l) => l.language === only);
}

/** Read the existing truth.json (merge target) or {}. */
export function loadTruth(outPath) {
  return fs.existsSync(outPath)
    ? JSON.parse(fs.readFileSync(outPath, "utf8"))
    : {};
}

export function saveTruth(outPath, truth) {
  fs.mkdirSync(path.dirname(outPath), { recursive: true });
  const sorted = Object.fromEntries(
    Object.keys(truth)
      .sort()
      .map((k) => [k, truth[k]]),
  );
  fs.writeFileSync(outPath, `${JSON.stringify(sorted, null, 2)}\n`);
}

/** Per-language coverage summary: { lang: { lines, targets, withTruth, by: { gopls: n, … } } }. */
export function coverage(truth) {
  const out = {};
  for (const rec of Object.values(truth)) {
    const c = (out[rec.language] ??= {
      lines: 0,
      targets: 0,
      withTruth: 0,
      by: {},
    });
    c.lines++;
    for (const t of rec.targets ?? []) {
      c.targets++;
      if (t.truth) {
        c.withTruth++;
        c.by[t.truth.by] = (c.by[t.truth.by] ?? 0) + 1;
      }
    }
  }
  for (const c of Object.values(out)) {
    c.ratio =
      c.targets === 0 ? 0 : Number((c.withTruth / c.targets).toFixed(3));
  }
  return out;
}
