// SPDX-License-Identifier: AGPL-3.0-only
/**
 * Multi-language registry for the ingestion pipeline.
 *
 * One place describing, per language: the tree-sitter grammar (wasm + highlight
 * queries), which source files to select, how to exclude generated/vendored/
 * minified code, how a file extension maps to a grammar, and the top-level
 * declaration keywords used to auto-chunk a file. (Test-file detection now lives
 * in categories.ts — tests are selectable and tiered, not excluded.)
 *
 * Grammars: 10 are official `tree-sitter-*` npm packages shipping a prebuilt
 * `.wasm` + `queries/highlights.scm`; Swift and Kotlin have no npm wasm so we
 * vendor a locally-built one under `wasm/` (their highlight queries still come
 * from the npm package). Zig has no npm grammar at all, so BOTH its `wasm/` and
 * its `highlights.scm` are vendored (from tree-sitter-grammars/tree-sitter-zig,
 * MIT — see queries/zig/LICENSE), built with the pinned tree-sitter-cli.
 */
import {
  type CodeChunkKind,
  type CodeTokenType,
} from "@monkeytype/schemas/codebases";

/** Catalog language code (matches curation/sources.json keys). */
export type LanguageId =
  | "c"
  | "cpp"
  | "csharp"
  | "go"
  | "java"
  | "javascript"
  | "kotlin"
  | "php"
  | "python"
  | "rust"
  | "swift"
  | "typescript"
  | "zig";

/** A tree-sitter grammar (one per parser wasm). `.tsx` needs its own grammar. */
export type GrammarKey =
  | "c"
  | "cpp"
  | "csharp"
  | "go"
  | "java"
  | "javascript"
  | "typescript"
  | "tsx"
  | "php"
  | "python"
  | "rust"
  | "swift"
  | "kotlin"
  | "zig";

/** A highlights.scm source: an npm package query file, or a vendored path. */
export type HighlightSource =
  | { pkg: string; query: string }
  | { vendored: string };

/** Grammar wasm: an npm package file, or a vendored path (relative to this dir). */
export type WasmSource = { pkg: string; file: string } | { vendored: string };

export type GrammarSpec = {
  wasm: WasmSource;
  /** highlights.scm sources, concatenated in order (base grammar first). */
  highlights: HighlightSource[];
  /**
   * Optional tree-sitter query (inline .scm) whose captures mark string ranges
   * that are really DOCUMENTATION, not code — so the tokenizer demotes them to
   * non-typeable `comment`. Needed for languages (Python) whose doc convention is
   * a bare string literal, not a comment node; comment-based doc (Rust ///, JSDoc,
   * PHPDoc) is already captured as `@comment` by the highlights query.
   */
  docstrings?: string;
};

/**
 * The grammar table. cpp inherits c, and typescript/tsx inherit javascript, so
 * their highlights concatenate the base query first (needed so comments/strings
 * are captured → marked non-typeable, not just for color).
 */
export const GRAMMARS: Record<GrammarKey, GrammarSpec> = {
  c: {
    wasm: { pkg: "tree-sitter-c", file: "tree-sitter-c.wasm" },
    highlights: [{ pkg: "tree-sitter-c", query: "queries/highlights.scm" }],
  },
  cpp: {
    wasm: { pkg: "tree-sitter-cpp", file: "tree-sitter-cpp.wasm" },
    highlights: [
      { pkg: "tree-sitter-c", query: "queries/highlights.scm" },
      { pkg: "tree-sitter-cpp", query: "queries/highlights.scm" },
    ],
  },
  csharp: {
    wasm: { pkg: "tree-sitter-c-sharp", file: "tree-sitter-c_sharp.wasm" },
    highlights: [
      { pkg: "tree-sitter-c-sharp", query: "queries/highlights.scm" },
    ],
  },
  go: {
    wasm: { pkg: "tree-sitter-go", file: "tree-sitter-go.wasm" },
    highlights: [{ pkg: "tree-sitter-go", query: "queries/highlights.scm" }],
  },
  java: {
    wasm: { pkg: "tree-sitter-java", file: "tree-sitter-java.wasm" },
    highlights: [{ pkg: "tree-sitter-java", query: "queries/highlights.scm" }],
  },
  javascript: {
    wasm: {
      pkg: "tree-sitter-javascript",
      file: "tree-sitter-javascript.wasm",
    },
    highlights: [
      { pkg: "tree-sitter-javascript", query: "queries/highlights.scm" },
    ],
  },
  typescript: {
    wasm: {
      pkg: "tree-sitter-typescript",
      file: "tree-sitter-typescript.wasm",
    },
    highlights: [
      { pkg: "tree-sitter-javascript", query: "queries/highlights.scm" },
      { pkg: "tree-sitter-typescript", query: "queries/highlights.scm" },
    ],
  },
  tsx: {
    wasm: { pkg: "tree-sitter-typescript", file: "tree-sitter-tsx.wasm" },
    highlights: [
      { pkg: "tree-sitter-javascript", query: "queries/highlights.scm" },
      { pkg: "tree-sitter-typescript", query: "queries/highlights.scm" },
    ],
  },
  php: {
    wasm: { pkg: "tree-sitter-php", file: "tree-sitter-php.wasm" },
    highlights: [{ pkg: "tree-sitter-php", query: "queries/highlights.scm" }],
  },
  python: {
    wasm: { pkg: "tree-sitter-python", file: "tree-sitter-python.wasm" },
    highlights: [
      { pkg: "tree-sitter-python", query: "queries/highlights.scm" },
    ],
    // Any bare string-literal statement is documentation / a no-op, never code to
    // type: PEP 257 module/class/function docstrings, attribute docstrings (a string
    // right after an attribute — a Sphinx/autodoc convention, heavy in Pydantic), and
    // any other standalone string. These ranges are demoted to non-typeable `comment`
    // in the tokenizer. A string that is real code (`x = "..."`, `f("...")`,
    // `return "..."`, `help="""..."""`) is nested under an assignment/call/argument
    // and is therefore NOT a direct child of `expression_statement`, so it is not
    // matched here and stays typeable. `[(string) (concatenated_string)]` also covers
    // a doc written as implicitly-concatenated adjacent string literals.
    docstrings: `
      (expression_statement [(string) (concatenated_string)] @docstring)
    `,
  },
  rust: {
    wasm: { pkg: "tree-sitter-rust", file: "tree-sitter-rust.wasm" },
    highlights: [{ pkg: "tree-sitter-rust", query: "queries/highlights.scm" }],
  },
  swift: {
    wasm: { vendored: "wasm/swift.wasm" },
    highlights: [{ pkg: "tree-sitter-swift", query: "queries/highlights.scm" }],
  },
  kotlin: {
    wasm: { vendored: "wasm/kotlin.wasm" },
    highlights: [
      { pkg: "tree-sitter-kotlin", query: "queries/highlights.scm" },
    ],
  },
  // No npm grammar exists for Zig; both the wasm and the highlights query are
  // vendored from tree-sitter-grammars/tree-sitter-zig (MIT, queries/zig/LICENSE).
  zig: {
    wasm: { vendored: "wasm/zig.wasm" },
    highlights: [{ vendored: "queries/zig/highlights.scm" }],
  },
};

/**
 * highlights.scm capture name (before the first dot) -> our token type. Shared
 * across grammars; capture names that aren't here fall through to the filler
 * classifier (punctuation/plain), so an unmapped capture just loses some color.
 *
 * Deliberately does NOT map `punctuation`/`delimiter`: leaving punctuation to the
 * filler pass keeps token counts identical to the original Go pipeline (adjacent
 * brackets count as one run, not one token each) and consistent across languages.
 */
export const CAPTURE_MAP: Record<string, CodeTokenType> = {
  keyword: "keyword",
  type: "type",
  function: "function",
  property: "function",
  variable: "variable",
  constant: "constant",
  string: "string",
  escape: "string",
  number: "number",
  operator: "operator",
  comment: "comment",
};

/* ----------------------------- file selection ----------------------------- */

/** Source extensions selected per catalog language. */
export const LANGUAGE_EXTENSIONS: Record<LanguageId, string[]> = {
  c: [".c", ".h"],
  cpp: [
    ".cc",
    ".cpp",
    ".cxx",
    ".c++",
    ".hpp",
    ".hh",
    ".hxx",
    ".h++",
    ".ipp",
    ".tpp",
    ".h",
  ],
  csharp: [".cs"],
  go: [".go"],
  java: [".java"],
  // some "javascript" picks are authored in TS (date-fns, cheerio) -> include TS
  javascript: [".js", ".jsx", ".mjs", ".cjs", ".ts", ".tsx", ".mts", ".cts"],
  kotlin: [".kt", ".kts"],
  php: [".php"],
  python: [".py", ".pyi"],
  rust: [".rs"],
  swift: [".swift"],
  typescript: [".ts", ".tsx", ".mts", ".cts", ".js", ".jsx", ".mjs", ".cjs"],
  // Only .zig source; .zon (Zig Object Notation build/manifest data, e.g.
  // build.zig.zon) is data, not code, and is not covered by the grammar.
  zig: [".zig"],
};

/** Extension -> grammar (".h" is resolved by language in grammarKeyForFile). */
const EXT_GRAMMAR: Record<string, GrammarKey> = {
  ".go": "go",
  ".py": "python",
  ".pyi": "python",
  ".rs": "rust",
  ".java": "java",
  ".cs": "csharp",
  ".php": "php",
  ".swift": "swift",
  ".kt": "kotlin",
  ".kts": "kotlin",
  ".js": "javascript",
  ".mjs": "javascript",
  ".cjs": "javascript",
  ".jsx": "javascript",
  ".ts": "typescript",
  ".mts": "typescript",
  ".cts": "typescript",
  ".tsx": "tsx",
  ".c": "c",
  ".cc": "cpp",
  ".cpp": "cpp",
  ".cxx": "cpp",
  ".c++": "cpp",
  ".hpp": "cpp",
  ".hh": "cpp",
  ".hxx": "cpp",
  ".h++": "cpp",
  ".ipp": "cpp",
  ".tpp": "cpp",
  ".zig": "zig",
};

/** Directory path components excluded for every language. */
const GLOBAL_EXCLUDE_DIRS = new Set([
  "node_modules",
  // zig 0.16 fetches packages into the project-local `zig-pkg/` (its node_modules); `zig-out` is the install prefix
  "zig-pkg",
  "zig-out",
  "vendor",
  "vendors",
  "vendored",
  ".git",
  "dist",
  "build",
  "_build",
  "out",
  "bin",
  "obj",
  "target",
  "third_party",
  "third-party",
  "thirdparty",
  "deps",
  "external",
  "externals",
  "generated",
  "__generated__",
  "testdata",
  "test-data",
  "test_data",
  "fixtures",
  "__fixtures__",
  "__snapshots__",
  "snapshots",
  "coverage",
  ".cache",
  ".turbo",
  ".idea",
  ".vscode",
]);

type ExcludeRule = {
  dirs?: string[];
  suffixes?: string[];
  regexes?: RegExp[];
  basenamePrefixes?: string[];
};

/**
 * Per-language exclusions for files that are not typeable hand-written source:
 * generated code (protobuf, deepcopy, designer), minified/bundled output, and
 * type-declaration files. These are dropped at SELECTION time (never candidates).
 *
 * Test files are NOT excluded here — they are selectable and routed to the
 * "tests" category (see categories.ts `classifyBuiltin`), so they can be typed
 * as a deprioritized tier rather than discarded.
 */
const EXCLUDES: Record<LanguageId, ExcludeRule> = {
  c: {
    regexes: [/\.pb\.(c|h)$/, /_generated\.(c|h)$/],
  },
  cpp: {
    regexes: [/\.pb\.(cc|cpp|h)$/, /_generated\.(cc|cpp|h|hpp)$/],
  },
  csharp: {
    regexes: [/\.Designer\.cs$/, /\.g\.i?\.cs$/, /AssemblyInfo\.cs$/],
  },
  go: {
    basenamePrefixes: ["zz_generated"],
    regexes: [/\.pb\.go$/, /_generated\.go$/],
  },
  java: {},
  javascript: {
    dirs: ["types"],
    suffixes: [".min.js", ".min.mjs", ".bundle.js", ".d.ts"],
  },
  kotlin: {},
  php: {},
  python: {
    regexes: [/_pb2\.pyi?$/],
  },
  rust: {},
  swift: {},
  typescript: {
    suffixes: [".min.js", ".d.ts"],
  },
  // Zig has no standard generated-file naming convention; per-repo generated code
  // (e.g. microzig's SVD-derived registers) is excluded via curation categories.json.
  zig: {},
};

/** Lowercased file extension including the dot, or "" if none. */
function extOf(path: string): string {
  const base = path.split("/").pop() ?? path;
  const dot = base.lastIndexOf(".");
  return dot <= 0 ? "" : base.slice(dot).toLowerCase();
}

/** The grammar to tokenize a given file under a catalog language. */
export function grammarKeyForFile(
  langId: LanguageId,
  path: string,
): GrammarKey | undefined {
  const ext = extOf(path);
  if (ext === ".h") return langId === "c" ? "c" : "cpp";
  return EXT_GRAMMAR[ext];
}

/** True if a repo-relative POSIX path is a typeable, non-excluded source file. */
export function isSelectableFile(langId: LanguageId, relPath: string): boolean {
  const ext = extOf(relPath);
  if (!LANGUAGE_EXTENSIONS[langId].includes(ext)) return false;
  if (grammarKeyForFile(langId, relPath) === undefined) return false;

  const parts = relPath.split("/");
  for (const p of parts) {
    if (GLOBAL_EXCLUDE_DIRS.has(p)) return false;
  }

  const base = parts[parts.length - 1] ?? relPath;
  if (base.includes(".min.")) return false;

  const rule = EXCLUDES[langId];
  for (const d of rule.dirs ?? []) {
    if (parts.includes(d)) return false;
  }
  for (const s of rule.suffixes ?? []) {
    if (base.endsWith(s)) return false;
  }
  for (const p of rule.basenamePrefixes ?? []) {
    if (base.startsWith(p)) return false;
  }
  for (const re of rule.regexes ?? []) {
    if (re.test(relPath)) return false;
  }
  return true;
}

/** True if a directory NAME should never be descended into (any language). */
export function shouldPruneDir(name: string): boolean {
  return name.startsWith(".") || GLOBAL_EXCLUDE_DIRS.has(name);
}

/** Slug used for the emitted file name (after the order prefix). */
export function fileSlug(relPath: string): string {
  const baseFull = relPath.split("/").pop() ?? relPath;
  const ext = extOf(baseFull);
  const base = ext ? baseFull.slice(0, -ext.length) : baseFull;
  return base.replace(/[^A-Za-z0-9]+/g, "_").replace(/^_+|_+$/g, "") || "file";
}

/** Files larger than this are skipped (generated/amalgamated/minified data). */
export const MAX_FILE_BYTES = 100_000;

/* ------------------------------- auto-chunk ------------------------------- */

/**
 * A declaration keyword's chunking behaviour. `priority` resolves multiple
 * keywords on one line (e.g. "public class" -> type wins over the public
 * member-modifier). `anyIndent: false` only starts a chunk at column 0 (so a
 * `const`/`var` inside a body doesn't fragment it); structural decls
 * (function/type/method) start a chunk at any indentation.
 */
export type DeclRule = {
  kind: CodeChunkKind;
  priority: number;
  anyIndent: boolean;
};

const TYPE = (anyIndent: boolean): DeclRule => ({
  kind: "type",
  priority: 5,
  anyIndent,
});
const FUNC: DeclRule = { kind: "function", priority: 4, anyIndent: true };
const METHOD: DeclRule = { kind: "method", priority: 3, anyIndent: true };
const IMPORT: DeclRule = { kind: "import", priority: 6, anyIndent: false };
const CONST: DeclRule = { kind: "const", priority: 2, anyIndent: false };
const VAR: DeclRule = { kind: "var", priority: 1, anyIndent: false };

/** Top-level declaration keywords per grammar (drives autoChunk boundaries). */
export const DECL_KEYWORDS: Record<GrammarKey, Record<string, DeclRule>> = {
  c: {
    struct: TYPE(false),
    enum: TYPE(false),
    union: TYPE(false),
    typedef: TYPE(false),
  },
  cpp: {
    class: TYPE(false),
    struct: TYPE(false),
    enum: TYPE(false),
    union: TYPE(false),
    namespace: TYPE(false),
    template: TYPE(false),
    typedef: TYPE(false),
    using: IMPORT,
    public: METHOD,
    private: METHOD,
    protected: METHOD,
  },
  csharp: {
    class: TYPE(true),
    struct: TYPE(true),
    interface: TYPE(true),
    enum: TYPE(true),
    record: TYPE(true),
    namespace: TYPE(true),
    using: IMPORT,
    public: METHOD,
    private: METHOD,
    protected: METHOD,
    internal: METHOD,
  },
  go: {
    func: { kind: "function", priority: 4, anyIndent: false },
    type: TYPE(false),
    const: CONST,
    var: VAR,
    import: IMPORT,
    package: IMPORT,
  },
  java: {
    class: TYPE(true),
    interface: TYPE(true),
    enum: TYPE(true),
    record: TYPE(true),
    import: IMPORT,
    package: IMPORT,
    public: METHOD,
    private: METHOD,
    protected: METHOD,
  },
  javascript: {
    function: FUNC,
    class: TYPE(true),
    const: CONST,
    let: VAR,
    var: VAR,
    import: IMPORT,
  },
  typescript: {
    function: FUNC,
    class: TYPE(true),
    interface: TYPE(true),
    enum: TYPE(true),
    namespace: TYPE(true),
    type: TYPE(false),
    const: CONST,
    let: VAR,
    var: VAR,
    import: IMPORT,
  },
  tsx: {
    function: FUNC,
    class: TYPE(true),
    interface: TYPE(true),
    enum: TYPE(true),
    namespace: TYPE(true),
    type: TYPE(false),
    const: CONST,
    let: VAR,
    var: VAR,
    import: IMPORT,
  },
  php: {
    function: FUNC,
    class: TYPE(true),
    interface: TYPE(true),
    trait: TYPE(true),
    enum: TYPE(true),
    namespace: IMPORT,
    use: IMPORT,
    const: CONST,
    public: METHOD,
    private: METHOD,
    protected: METHOD,
  },
  python: {
    def: FUNC,
    class: TYPE(true),
    import: IMPORT,
    from: IMPORT,
  },
  rust: {
    fn: FUNC,
    struct: TYPE(false),
    enum: TYPE(false),
    trait: TYPE(false),
    impl: TYPE(false),
    mod: TYPE(false),
    type: TYPE(false),
    union: TYPE(false),
    const: CONST,
    static: CONST,
    use: IMPORT,
  },
  swift: {
    func: FUNC,
    class: TYPE(true),
    struct: TYPE(true),
    enum: TYPE(true),
    protocol: TYPE(true),
    extension: TYPE(true),
    actor: TYPE(true),
    let: CONST,
    var: VAR,
    import: IMPORT,
  },
  kotlin: {
    fun: FUNC,
    class: TYPE(true),
    object: TYPE(true),
    interface: TYPE(true),
    enum: TYPE(true),
    val: CONST,
    var: VAR,
    import: IMPORT,
    package: IMPORT,
  },
  // Zig has no top-level `class`/`func` keyword: functions are `fn` (often behind
  // `pub`/`export`/`extern`, which precede it on the line), types are declared as
  // `const X = struct|enum|union|opaque {…}` (so `const` and the type keyword both
  // appear — TYPE's higher priority wins), and `test "…" {…}` blocks are functions.
  // fn/test use anyIndent so struct methods (indented) still start chunks.
  zig: {
    fn: FUNC,
    test: FUNC,
    struct: TYPE(false),
    enum: TYPE(false),
    union: TYPE(false),
    opaque: TYPE(false),
    const: CONST,
    var: VAR,
  },
};
