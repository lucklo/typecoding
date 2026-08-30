// SPDX-License-Identifier: AGPL-3.0-only
import { z } from "zod";

/**
 * Code-typing trainer data contract.
 *
 * Tiers:
 *  - codebase/                          raw repos (gitignored, local build input)
 *  - curation/<lang>/<codebase>/        editorial layer: order.json + chunks.json
 *  - frontend/static/code_sequential/   generated, served assets (this schema)
 *
 * A file is split into CodeChunks (substantial uninterrupted code blocks).
 * A chunk is the unit of completion. Within a chunk the user types every
 * real-code character (incl. indentation/newlines that are part of the code);
 * comments and trailing whitespace are non-typeable visual cues. Between chunks
 * there is a visual gap and the caret jumps (no inter-chunk whitespace typed).
 */

/** Highlight class for a run of characters (drives syntax coloring). */
export const CodeTokenTypeSchema = z.enum([
  "keyword",
  "type",
  "function",
  "variable",
  "constant",
  "string",
  "number",
  "operator",
  "punctuation",
  "comment",
  "whitespace",
  "plain",
]);
export type CodeTokenType = z.infer<typeof CodeTokenTypeSchema>;

/**
 * A contiguous run of characters sharing one highlight class.
 * `typeable: false` => skipped by the engine (comments, trailing whitespace).
 */
export const CodeSegmentSchema = z.object({
  text: z.string(),
  tokenType: CodeTokenTypeSchema,
  typeable: z.boolean(),
  /** number of lexical language tokens in this segment (0 for whitespace/comments) */
  tokens: z.number().int().nonnegative(),
});
export type CodeSegment = z.infer<typeof CodeSegmentSchema>;

export const CodeLineSchema = z.object({
  /** false => blank line or comment-only line (auto-skipped) */
  typeable: z.boolean(),
  /** true => line has >=1 language token (counts toward lines-of-code score) */
  hasCode: z.boolean(),
  tokenCount: z.number().int().nonnegative(),
  segments: z.array(CodeSegmentSchema),
});
export type CodeLine = z.infer<typeof CodeLineSchema>;

export const CodeChunkKindSchema = z.enum([
  "function",
  "method",
  "type",
  "const",
  "var",
  "import",
  "other",
]);
export type CodeChunkKind = z.infer<typeof CodeChunkKindSchema>;

export const CodeChunkSchema = z.object({
  id: z.string(),
  kind: CodeChunkKindSchema,
  order: z.number().int().nonnegative(),
  tokenCount: z.number().int().nonnegative(),
  /** lines containing >=1 language token */
  lineCount: z.number().int().nonnegative(),
  /** doc/leading comment lines rendered dim above the chunk (never typed) */
  docComment: z.array(z.string()).optional(),
  /**
   * 1-based source line of `lines[0]` (emitted by buildChunks for every chunk;
   * absent on files built before the field existed — auto-chunked files are
   * contiguous, so Σ previous chunk line counts + 1 reconstructs it exactly).
   */
  startLine: z.number().int().positive().optional(),
  lines: z.array(CodeLineSchema).min(1),
});
export type CodeChunk = z.infer<typeof CodeChunkSchema>;

export const CodeFileLengthSchema = z.object({
  tokens: z.number().int().nonnegative(),
  codeLines: z.number().int().nonnegative(),
  totalLines: z.number().int().nonnegative(),
});

export const CodeFileSchema = z.object({
  order: z.number().int().nonnegative(),
  fileId: z.string(),
  original: z.object({
    path: z.string(),
    repo: z.string(),
    commit: z.string(),
  }),
  license: z.string(),
  length: CodeFileLengthSchema,
  chunks: z.array(CodeChunkSchema).min(1),
});
export type CodeFile = z.infer<typeof CodeFileSchema>;

export const CodebaseManifestFileSchema = z.object({
  order: z.number().int().nonnegative(),
  fileId: z.string(),
  path: z.string(),
  tokens: z.number().int().nonnegative(),
  codeLines: z.number().int().nonnegative(),
  chunkCount: z.number().int().nonnegative(),
  /** 0..1 relative difficulty */
  difficulty: z.number().min(0).max(1).optional(),
  /**
   * true => a tokenized `files/<fileId>.json` is published and the file is
   * typeable now. false => listed in the tree for navigation but not yet
   * ingested (counts are cheap estimates); shown as "not yet available".
   * Defaults true for back-compat with manifests written before this field.
   */
  tokenized: z.boolean().default(true),
  /**
   * true => the file is one of the project's tests (see {@link isTestFile}).
   * Optional: absent on manifests/spines written before this field, in which
   * case the loader derives it from the path. Consumers test `isTest === true`.
   */
  isTest: z.boolean().optional(),
});
export type CodebaseManifestFile = z.infer<typeof CodebaseManifestFileSchema>;

export const CodebaseManifestSchema = z.object({
  language: z.string(),
  codebase: z.string(),
  repo: z.string(),
  commit: z.string(),
  license: z.string(),
  totals: z.object({
    tokens: z.number().int().nonnegative(),
    codeLines: z.number().int().nonnegative(),
    files: z.number().int().nonnegative(),
  }),
  /** ordered by logical progression (dependency/topological from entrypoints) */
  files: z.array(CodebaseManifestFileSchema),
});
export type CodebaseManifest = z.infer<typeof CodebaseManifestSchema>;

/* ----------------------------- served index ------------------------------- */

/**
 * Lightweight per-file entry in the served spine: just enough to render the
 * file tree, drive sequence navigation and resolve the queue. Heavy per-file
 * counts live in `files/<fileId>.json` and are read when a file is opened, so
 * they are deliberately absent here (keeps the spine small + cacheable).
 */
export const CodeIndexEntrySchema = z.object({
  order: z.number().int().nonnegative(),
  fileId: z.string(),
  path: z.string(),
  /**
   * true => a test file (baked in by the build from the file's category).
   * Optional with NO default: spines written before this field parse to
   * `undefined`, which is distinguishable from an explicit `false` and lets the
   * loader fall back to deriving the flag from the path via {@link isTestFile}.
   */
  isTest: z.boolean().optional(),
});
export type CodeIndexEntry = z.infer<typeof CodeIndexEntrySchema>;

/* --------------------------- test-file detection -------------------------- */

type TestRule = { dirs?: string[]; regexes?: RegExp[] };

/**
 * Per-language test-file detection, keyed by the served language code (e.g.
 * "go"). A file is a test if any path segment matches `dirs` or the whole
 * repo-relative path matches a `regex`. Keyed by extension so a regex can't
 * misfire across languages.
 *
 * This is the single source of truth shared by the browser (the manifest loader
 * derives `isTest` from the path when the served spine predates the baked flag)
 * and the build pipeline (`frontend/scripts/codebases/categories.ts` delegates
 * its "tests" classification here). Keep it pure + node-free.
 */
const TEST_RULES: Record<string, TestRule> = {
  c: { dirs: ["test", "tests"], regexes: [/_test\.(c|h)$/] },
  cpp: { dirs: ["test", "tests"], regexes: [/_test\.(cc|cpp|cxx|hpp|hh|h)$/] },
  csharp: { dirs: ["test", "tests"], regexes: [/Tests?\.cs$/] },
  go: { regexes: [/_test\.go$/] },
  java: {
    dirs: ["test", "tests"],
    regexes: [/Test\.java$/, /Tests\.java$/, /IT\.java$/],
  },
  javascript: {
    dirs: ["test", "tests", "__tests__"],
    regexes: [/\.(test|spec)\.(js|jsx|mjs|cjs|ts|tsx|mts|cts)$/],
  },
  kotlin: { dirs: ["test", "tests"], regexes: [/Test\.kt$/, /Tests\.kt$/] },
  php: { dirs: ["test", "tests"], regexes: [/Test\.php$/] },
  python: {
    dirs: ["test", "tests"],
    regexes: [/(^|\/)test_[^/]*\.pyi?$/, /_test\.pyi?$/],
  },
  rust: { dirs: ["tests"] },
  swift: { dirs: ["test", "tests", "Tests"], regexes: [/Tests?\.swift$/] },
  typescript: {
    dirs: ["test", "tests", "__tests__"],
    regexes: [/\.(test|spec)\.(js|jsx|mjs|cjs|ts|tsx|mts|cts)$/],
  },
  // Zig mostly uses inline `test "…" {}` blocks (which stay in their core file),
  // but standalone test files and behaviour-test dirs also exist.
  zig: {
    dirs: ["test", "tests"],
    regexes: [/_test\.zig$/, /(^|\/)tests?\.zig$/],
  },
};

/**
 * Whether a repo-relative `path` is one of `language`'s test files. Unknown
 * languages (no rule) are never tests. Pure — safe in the browser and the build.
 */
export function isTestFile(language: string, path: string): boolean {
  const rule = TEST_RULES[language];
  if (rule === undefined) return false;
  const parts = path.split("/");
  for (const d of rule.dirs ?? []) {
    if (parts.includes(d)) return true;
  }
  for (const re of rule.regexes ?? []) {
    if (re.test(path)) return true;
  }
  return false;
}

/** The file spine: every file's lightweight entry, in manifest order. Served as
 *  a content-hashed, immutable `*.spine.json` (cached forever; re-fetched only
 *  when its hash changes). */
export const CodebaseSpineSchema = z.array(CodeIndexEntrySchema);
export type CodebaseSpine = z.infer<typeof CodebaseSpineSchema>;

/* --------------------------------- intel ---------------------------------- */

/**
 * Per-file "intel" sidecar (`files/<fileId>.intel.json`): deterministic,
 * ingest-time, per-line contextual metadata (what each identifier is, its
 * signature + doc, where it is defined). Produced in the SAME build pass as
 * `files/<fileId>.json` so the (chunkIndex, lineIndex, segmentIndex)
 * coordinates are authoritative. Lazily fetched by the context panel; an
 * absent sidecar simply means "no metadata" — the UI never guesses.
 */
export const CodeIntelKindSchema = z.enum([
  "function",
  "method",
  "type",
  "struct",
  "interface",
  "class",
  "enum",
  "field",
  "variable",
  "constant",
  "parameter",
  "package",
  "module",
  "unknown",
]);
export type CodeIntelKind = z.infer<typeof CodeIntelKindSchema>;

/** `precise` = a real indexer (SCIP/LSP) with dependencies resolved;
 *  `fallback` = build-time tree-sitter name resolution (always marked). */
export const CodeIntelTierSchema = z.enum(["precise", "fallback"]);
export type CodeIntelTier = z.infer<typeof CodeIntelTierSchema>;

export const CodeIntelRoleSchema = z.enum([
  "def",
  "call",
  "ref",
  "type",
  "field",
  "import",
  "local",
]);
export type CodeIntelRole = z.infer<typeof CodeIntelRoleSchema>;

/* ---- v2: structured signatures, type shapes (intel-spec-v2 §1) ---------- */

/**
 * A type as written at a definition site, resolvable to a symbol when known.
 * `symbol` indexes the file's `symbols[]` (the HEAD type of `text`). Records
 * that live in the shared per-codebase doc (§2) cannot carry per-file indices
 * and use `symbolId` (the symbol's canonical id) instead; the loader resolves
 * `symbolId` to a per-file index when materialising the shared doc. A
 * per-file record may carry either (or both, if consistent).
 */
export const CodeIntelTypeRefSchema = z.object({
  /** "*os.File", "Optional[str]", "Vec<u8>", "Promise<Response>" */
  text: z.string(),
  /** index into symbols[] of the HEAD type when resolvable (corpus/stdlib/external) */
  symbol: z.number().int().nonnegative().optional(),
  /** shared-doc form of `symbol`: the referenced symbol's id */
  symbolId: z.string().optional(),
  /** nested resolvable types inside `text`, e.g. map[string]*Program →
   *  [{text:"Program", symbol:12, at:[12,19]}] (UTF-16 offsets into text);
   *  sorted by offset */
  parts: z
    .array(
      z.object({
        text: z.string(),
        symbol: z.number().int().nonnegative().optional(),
        symbolId: z.string().optional(),
        at: z.tuple([z.number().int(), z.number().int()]),
      }),
    )
    .optional(),
});
export type CodeIntelTypeRef = z.infer<typeof CodeIntelTypeRefSchema>;

export const CodeIntelParamSchema = z.object({
  /** unnamed allowed (Go interface methods, TS callbacks, Rust `_`) */
  name: z.string().optional(),
  type: CodeIntelTypeRefSchema.optional(),
  /** default value text as written */
  default: z.string().optional(),
  variadic: z.boolean().optional(),
  optional: z.boolean().optional(),
  /** per-parameter doc when the language/doc convention has it (@param,
   *  Args:, `x` – …) */
  doc: z.string().optional(),
});
export type CodeIntelParam = z.infer<typeof CodeIntelParamSchema>;

export const CodeIntelSignatureSchema = z.object({
  /** "func" | "def" | "fn" | "function" | "async def" … as written */
  keyword: z.string().optional(),
  /** pub, export, static, async, unsafe, const, abstract … */
  modifiers: z.array(z.string()).optional(),
  /** Go receiver / Python self,cls / Rust self / TS `this` param */
  receiver: CodeIntelParamSchema.optional(),
  /** "T any", "T: Clone + Send", "E extends Env" */
  typeParams: z.array(z.string()).optional(),
  params: z.array(CodeIntelParamSchema),
  /** named returns allowed; [] = none/void */
  returns: z.array(CodeIntelParamSchema),
});
export type CodeIntelSignature = z.infer<typeof CodeIntelSignatureSchema>;

export const CodeIntelMemberKindSchema = z.enum([
  "field",
  "method",
  "variant",
  "constant",
  "property",
  "constructor",
  "type",
  "embedded",
]);
export type CodeIntelMemberKind = z.infer<typeof CodeIntelMemberKindSchema>;

export const CodeIntelMemberSchema = z.object({
  name: z.string(),
  kind: CodeIntelMemberKindSchema,
  /** field/property/variant payload type */
  type: CodeIntelTypeRefSchema.optional(),
  /** methods/constructors */
  sig: CodeIntelSignatureSchema.optional(),
  /** one-line fallback */
  sigText: z.string().max(200).optional(),
  /** first doc line */
  doc: z.string().optional(),
  /** index into symbols[] when the member is itself a symbol (so it can be
   *  drilled into); `symbolId` in shared-doc records */
  symbol: z.number().int().nonnegative().optional(),
  symbolId: z.string().optional(),
  exported: z.boolean().optional(),
  static: z.boolean().optional(),
});
export type CodeIntelMember = z.infer<typeof CodeIntelMemberSchema>;

export const CodeIntelTypeShapeSchema = z.enum([
  "struct",
  "interface",
  "class",
  "enum",
  "alias",
  "union",
  "trait",
  "primitive",
  "function",
  "protocol",
  "record",
  "other",
]);
export type CodeIntelTypeShape = z.infer<typeof CodeIntelTypeShapeSchema>;

/** Members are capped at this many per type; `memberTotal` carries the true count. */
export const CODE_INTEL_MEMBER_CAP = 60;

export const CodeIntelTypeInfoSchema = z.object({
  shape: CodeIntelTypeShapeSchema,
  /** alias/newtype/defined-type target: "int", "map[string]string", "str" */
  underlying: CodeIntelTypeRefSchema.optional(),
  /** base classes, embedded interfaces/structs, supertraits */
  extends: z.array(CodeIntelTypeRefSchema).optional(),
  /** declared implements (TS/Java/…); Go/Rust only when the indexer says so */
  implements: z.array(CodeIntelTypeRefSchema).optional(),
  typeParams: z.array(z.string()).optional(),
  /** exported first, then by name; grouped by kind in the UI. Capped at
   *  CODE_INTEL_MEMBER_CAP; memberTotal carries the true count. */
  members: z.array(CodeIntelMemberSchema).max(CODE_INTEL_MEMBER_CAP),
  memberTotal: z.number().int().nonnegative().optional(),
});
export type CodeIntelTypeInfo = z.infer<typeof CodeIntelTypeInfoSchema>;

export const CodeIntelDefSchema = z.object({
  where: z.enum(["corpus", "stdlib", "external"]),
  /** corpus: repo-relative path; stdlib: "<pkg or module>/<file>" as reported
   *  by the indexer; external: "<module>@<version>/<path>" */
  path: z.string(),
  /** 1-based source line at the definition */
  line: z.number().int().positive().optional(),
  /** corpus only: served file id of the defining file */
  fileId: z.string().optional(),
  /** corpus only, when the defining line is inside a served chunk */
  chunkIndex: z.number().int().nonnegative().optional(),
  lineIndex: z.number().int().nonnegative().optional(),
  /** "fmt", "github.com/charmbracelet/x/term", "httpx._client", "npm:hono" */
  pkg: z.string().optional(),
  /** external module version ("v0.2.1", "3.22.4"), or the toolchain for
   *  stdlib ("go1.27.0") */
  version: z.string().optional(),
  /** pkg.go.dev / docs.rs / GitHub permalink — deterministic from
   *  (pkg, version, name) */
  url: z.string().optional(),
  /** the module/package root ("github.com/charmbracelet/x/term", "httpcore",
   *  "std") so the UI can label origin: corpus → "this codebase", stdlib →
   *  "standard library · <version>", external → "external · <module>@<version>" */
  module: z.string().optional(),
});
export type CodeIntelDef = z.infer<typeof CodeIntelDefSchema>;

export const CodeIntelSymbolSchema = z.object({
  /** canonical, stable across builds: SCIP symbol string, or
   *  "ts:<path>#<container>.<name>" for the fallback tier */
  id: z.string(),
  kind: CodeIntelKindSchema,
  name: z.string(),
  /** "fmt.Errorf", "(*Program).releaseTerminal", "Client.request" */
  qualifiedName: z.string().optional(),
  /** one line, whitespace-collapsed, language-idiomatic (as an IDE hover) */
  signature: z.string().max(200),
  /** marker-stripped lines; first paragraph first */
  doc: z.array(z.string()).max(12).optional(),
  def: CodeIntelDefSchema,
  tier: CodeIntelTierSchema,
  /** fallback tier only: 0..1 confidence of the name-based resolution */
  confidence: z.number().min(0).max(1).optional(),
  /** v2: structured signature for function/method/constructor symbols */
  sig: CodeIntelSignatureSchema.optional(),
  /** v2: shape + members for type/struct/interface/class/enum symbols */
  type: CodeIntelTypeInfoSchema.optional(),
  /** v2: declared type for variable/constant/parameter/field symbols */
  declaredType: CodeIntelTypeRefSchema.optional(),
  exported: z.boolean().optional(),
});
export type CodeIntelSymbol = z.infer<typeof CodeIntelSymbolSchema>;

/**
 * v2 shared-table stub (intel-spec-v2 §2): a per-file `symbols[i]` entry whose
 * full record lives in the codebase's shared doc under `id`. All other fields
 * are absent. The loader materialises stubs before the panel sees the sidecar.
 */
export const CodeIntelSymbolStubSchema = z
  .object({
    id: z.string(),
    shared: z.literal(true),
  })
  .strict();
export type CodeIntelSymbolStub = z.infer<typeof CodeIntelSymbolStubSchema>;

export const CodeIntelSymbolEntrySchema = z.union([
  CodeIntelSymbolStubSchema,
  CodeIntelSymbolSchema,
]);
export type CodeIntelSymbolEntry = z.infer<typeof CodeIntelSymbolEntrySchema>;

export function isCodeIntelSymbolStub(
  entry: CodeIntelSymbolEntry,
): entry is CodeIntelSymbolStub {
  return (entry as CodeIntelSymbolStub).shared === true;
}

export const CodeIntelLineSchema = z.object({
  /** chunkIndex */
  c: z.number().int().nonnegative(),
  /** lineIndex (raw index into chunk.lines) */
  l: z.number().int().nonnegative(),
  /** index into symbols: function/method/type containing this line */
  enclosing: z.number().int().nonnegative().optional(),
  /** [segmentIndex, symbolIndex, role]; sorted by segmentIndex; at most one
   *  entry per segment */
  refs: z.array(
    z.tuple([
      z.number().int().nonnegative(),
      z.number().int().nonnegative(),
      CodeIntelRoleSchema,
    ]),
  ),
});
export type CodeIntelLine = z.infer<typeof CodeIntelLineSchema>;

export const CodeFileIntelSchema = z.object({
  version: z.literal(1),
  fileId: z.string(),
  language: z.string(),
  codebase: z.string(),
  commit: z.string(),
  /** exact tool + versions that produced this file, e.g.
   *  "scip-go v0.1.24 / go1.27.0 / scip 0.5.2" or
   *  "tree-sitter-go 0.25.0 tags (web-tree-sitter 0.25.10)" */
  tool: z.string(),
  /** file-level tier; a precise file may still contain fallback symbols
   *  (marked per symbol) */
  tier: CodeIntelTierSchema,
  /** per-file symbol table (dedup), sorted by first use in (c, l, segment);
   *  v2: an entry may be a shared-table stub (`{ id, shared: true }`) */
  symbols: z.array(CodeIntelSymbolEntrySchema),
  /** one record per TYPEABLE line that has ≥1 ref or an enclosing symbol;
   *  sorted by (c, l) */
  lines: z.array(CodeIntelLineSchema),
  /**
   * v3 (intel-spec-v2 §1.1): the names THIS FILE binds a symbol to when they
   * are not the symbol's own name — `import numpy as np`, `import okio.Socket
   * as OkioSocket`, `using Json = System.Text.Json`, `use foo::Bar as Baz`.
   * `[symbolIndex, aliasName]`, sorted by (symbolIndex, aliasName); a symbol
   * may be bound more than once. The symbol record keeps its REAL name — an
   * alias is a property of the FILE, never of the symbol (the record is
   * shared across files) — so the panel can show both ("Socket, imported as
   * OkioSocket") and `--check-intel` accepts a ref whose segment text is a
   * declared alias instead of the symbol's name.
   */
  aliases: z
    .array(z.tuple([z.number().int().nonnegative(), z.string()]))
    .optional(),
});
export type CodeFileIntel = z.infer<typeof CodeFileIntelSchema>;

/** A sidecar after the loader materialised every shared stub (no stubs, and
 *  every `symbolId` reference resolved to a per-file `symbol` index). */
export type CodeFileIntelResolved = Omit<CodeFileIntel, "symbols"> & {
  symbols: CodeIntelSymbol[];
};

/**
 * v2 shared per-codebase symbol table (`<hash>.intel-shared.json`, pointed at
 * by `index.intelShared`): stdlib/external symbols WITH `type.members` or
 * `sig`, keyed by symbol id, so they are not duplicated in every file that
 * references them. Type refs / members inside these records reference other
 * symbols by `symbolId` (per-file indices are meaningless here). Content-
 * hashed and immutable.
 *
 * v3: SHARDED once the single document would exceed
 * {@link CODE_INTEL_SHARED_MAX_BYTES} (intel-spec-v2 §2). A shard is a
 * complete document of this shape holding a contiguous RANGE of the sorted
 * symbol ids; `shard` says which one it is, and `index.intelShared` carries
 * the {@link CodeIntelSharedManifestSchema} that maps a symbol id to its
 * shard. Unsharded codebases are unchanged (one file, no `shard`).
 */
export const CodeIntelSharedSchema = z.object({
  version: z.literal(1),
  language: z.string(),
  codebase: z.string(),
  commit: z.string(),
  tool: z.string(),
  symbols: z.record(z.string(), CodeIntelSymbolSchema),
  /** v3: present only in a sharded document; `from`/`to` are the first and
   *  last symbol id this shard holds (inclusive), `index` is 0-based. */
  shard: z
    .object({
      index: z.number().int().nonnegative(),
      of: z.number().int().positive(),
      from: z.string(),
      to: z.string(),
    })
    .optional(),
});
export type CodeIntelShared = z.infer<typeof CodeIntelSharedSchema>;

/**
 * intel-spec-v2 §2: a shared document is split once it would exceed this many
 * bytes, so no single request carries a codebase's whole dependency graph
 * (python/sqlalchemy was 73 MB, kotlin/okhttp 30 MB, go/caddy 15 MB in one
 * file). The cap is on the RAW json bytes of one shard.
 */
export const CODE_INTEL_SHARED_MAX_BYTES = 8 * 1024 * 1024;

/**
 * v3 shard directory (intel-spec-v2 §2). Shards partition the sorted symbol
 * ids into contiguous ranges: shard `i` holds every id in `[from_i, from_i+1)`
 * — a PREFIX partition of the sorted id space, so ids that share a package
 * prefix stay in one shard and a file's stubs usually need one or two
 * requests. Sorted by `from`, which is unique across shards.
 */
export const CodeIntelSharedShardRefSchema = z.object({
  /** smallest symbol id in the shard (its lower bound) */
  from: z.string(),
  /** content-hashed filename, e.g. "a1b2….intel-shared.json" */
  file: z.string(),
  /** number of records in the shard (informational; loaders ignore it) */
  symbols: z.number().int().nonnegative(),
});
export type CodeIntelSharedShardRef = z.infer<
  typeof CodeIntelSharedShardRefSchema
>;

export const CodeIntelSharedManifestSchema = z.object({
  version: z.literal(1),
  shards: z.array(CodeIntelSharedShardRefSchema).min(1),
});
export type CodeIntelSharedManifest = z.infer<
  typeof CodeIntelSharedManifestSchema
>;

/** `index.intelShared`: one filename (unsharded) or a shard manifest. */
export const CodeIntelSharedRefSchema = z.union([
  z.string(),
  CodeIntelSharedManifestSchema,
]);
export type CodeIntelSharedRef = z.infer<typeof CodeIntelSharedRefSchema>;

/** Every shared-doc file a codebase serves, in manifest order. */
export function intelSharedFiles(ref: CodeIntelSharedRef | undefined): string[] {
  if (ref === undefined) return [];
  if (typeof ref === "string") return [ref];
  return ref.shards.map((s) => s.file);
}

/**
 * The shared-doc file that WOULD hold `id` — the last shard whose `from` is
 * `<= id` (binary search over the sorted manifest). The shard may not actually
 * carry the id (nothing does), which is exactly what makes one fetch enough to
 * decide. `undefined` when the codebase has no shared doc at all.
 */
export function intelSharedFileFor(
  ref: CodeIntelSharedRef | undefined,
  id: string,
): string | undefined {
  if (ref === undefined) return undefined;
  if (typeof ref === "string") return ref;
  let lo = 0;
  let hi = ref.shards.length - 1;
  let hit = 0;
  while (lo <= hi) {
    const mid = (lo + hi) >> 1;
    const s = ref.shards[mid];
    if (s === undefined) break;
    if (s.from <= id) {
      hit = mid;
      lo = mid + 1;
    } else {
      hi = mid - 1;
    }
  }
  return ref.shards[hit]?.file;
}

/**
 * The bootstrap document (`index.json`): tiny + revalidated. Carries codebase
 * meta + totals and points at the content-hashed `spine` file. Splitting the
 * heavy file list into an immutable spine keeps this document a few hundred
 * bytes so a CDN serves it cheaply and new commits are picked up promptly.
 */
export const CodebaseIndexSchema = z.object({
  /** bumps if the on-disk layout changes (loader can branch / reject) */
  version: z.literal(1),
  language: z.string(),
  codebase: z.string(),
  repo: z.string(),
  commit: z.string(),
  license: z.string(),
  totals: z.object({
    tokens: z.number().int().nonnegative(),
    codeLines: z.number().int().nonnegative(),
    files: z.number().int().nonnegative(),
  }),
  /** content-hashed filename of the spine, e.g. "a1b2c3d4e5f6a7b8.spine.json" */
  spine: z.string(),
  /**
   * Content-hashed filename of the bundles doc, e.g. "a1b2….bundles.json".
   * Absent when the codebase has no curated bundles (or a sample build).
   */
  bundles: z.string().optional(),
  /**
   * Present when the build produced per-file intel sidecars
   * (`files/<fileId>.intel.json`, see {@link CodeFileIntelSchema}). `tool`
   * records the pinned indexer versions; `tier` is the codebase-level tier.
   */
  intel: z
    .object({
      tool: z.string(),
      tier: CodeIntelTierSchema,
      files: z.number().int().nonnegative(),
      /**
       * v3 (C1): the commit of THIS repo that produced the sidecars, with a
       * `-dirty` suffix when the tree that built them was not clean. `tool`
       * pins the indexers; this pins the build + extractor code, so "is this
       * corpus current?" is a string comparison instead of an mtime
       * archaeology exercise. Optional: a corpus built before the field
       * existed carries none, and `--check-intel` warns about that.
       */
      builtCommit: z.string().optional(),
    })
    .optional(),
  /**
   * v2: content-hashed filename of the shared symbol table,
   * e.g. "a1b2….intel-shared.json" (see {@link CodeIntelSharedSchema}).
   * Absent when no symbol was moved to the shared doc.
   *
   * v3: a {@link CodeIntelSharedManifestSchema} instead of a bare filename
   * once the table is larger than {@link CODE_INTEL_SHARED_MAX_BYTES} and had
   * to be sharded. Use {@link intelSharedFiles} / {@link intelSharedFileFor}
   * rather than branching on the type at each call site.
   */
  intelShared: CodeIntelSharedRefSchema.optional(),
});
export type CodebaseIndex = z.infer<typeof CodebaseIndexSchema>;

/* -------------------------------- bundles --------------------------------- */

/** Generic id-length caps shared by the request schemas further down. */
const MAX_ID_LEN = 120;
const MAX_FILE_ID_LEN = 256;

/**
 * Language/codebase slugs as they appear in served asset paths and XP-ledger
 * keys ("go", "gh-cli", …). Constraining request fields to this shape
 * guarantees a file ledger key `<language>/<codebase>/<fileId>` can never
 * collide with the `bundle:`-prefixed bundle-ledger namespace (no `:`
 * possible).
 */
export const CODE_SLUG_REGEX = /^[a-z0-9][a-z0-9-]*$/;
export const CodeSlugSchema = z
  .string()
  .min(1)
  .max(MAX_ID_LEN)
  .regex(CODE_SLUG_REGEX);

/**
 * Stable bundle id: kebab slug, minted once at curation time and never renamed
 * or reused for a different flow (the backend one-time award ledger keys on
 * `bundle:<language>/<codebase>/<id>`).
 */
export const CODE_BUNDLE_ID_REGEX = /^[a-z0-9](?:[a-z0-9-]{0,62}[a-z0-9])?$/;

/**
 * One member of a bundle, resolved against the CURRENT spine at build time.
 * `tokens`/`codeLines` are exact (from tokenization) so bundle progress bars
 * need no per-file payload fetches (spine entries carry no counts).
 */
export const CodeBundleMemberSchema = z.object({
  fileId: z.string(),
  path: z.string(),
  /**
   * true => typed only when codeIncludeTestFiles is on; never required for
   * bundle completion. Optional (absent = false) to keep the doc small.
   */
  isTest: z.boolean().optional(),
  tokens: z.number().int().nonnegative(),
  codeLines: z.number().int().nonnegative(),
});
export type CodeBundleMember = z.infer<typeof CodeBundleMemberSchema>;

/**
 * A curated, named set of connected files with a pedagogical typing order
 * (dependencies first; each test file directly after the code file it tests).
 * Typing a whole bundle should teach one core-functionality flow of the
 * codebase.
 */
export const CodeBundleSchema = z.object({
  id: z.string().regex(CODE_BUNDLE_ID_REGEX),
  name: z.string().min(1).max(80),
  shortDescription: z.string().min(1).max(200),
  longDescription: z.string().min(1).max(2000),
  /** ids of EARLIER bundles this one builds on (UI hint; forward refs invalid) */
  buildsOn: z.array(z.string()).optional(),
  members: z.array(CodeBundleMemberSchema).min(2),
});
export type CodeBundle = z.infer<typeof CodeBundleSchema>;

/**
 * Served `<hash>.bundles.json`: content-hashed + immutable (like the spine),
 * referenced from index.json's optional `bundles` pointer. Array order IS the
 * relevancy order — bundles[0] is auto-selected for fresh projects.
 */
export const CodebaseBundlesSchema = z.object({
  version: z.literal(1),
  language: z.string(),
  codebase: z.string(),
  commit: z.string(),
  bundles: z.array(CodeBundleSchema).min(1),
});
export type CodebaseBundles = z.infer<typeof CodebaseBundlesSchema>;

/* ------------------------------- catalog ---------------------------------- */

/**
 * Project picker catalog (`code_catalog.json`): the flat list of languages and
 * their codebases, with an `available` flag indicating whether a tokenized
 * `index.json` is actually published (built) yet. Derived from
 * `curation/sources.json` at build time; lets the UI list every catalogued
 * project while disabling the ones not yet ingested.
 */
export const CodeCatalogCodebaseSchema = z.object({
  slug: z.string(),
  repo: z.string(),
  available: z.boolean(),
  /**
   * Whole-codebase totals (from its built index.json), embedded here so the UI
   * can show project/language-wide scale (e.g. total lines of code) WITHOUT
   * opening each codebase. Zeroed for not-yet-built codebases; defaulted so
   * catalogs written before this field still parse.
   */
  totals: z
    .object({
      tokens: z.number().int().nonnegative(),
      codeLines: z.number().int().nonnegative(),
      files: z.number().int().nonnegative(),
    })
    .default({ tokens: 0, codeLines: 0, files: 0 }),
  /**
   * Number of curated bundles (from the committed curation bundles.json).
   * Advisory — the served index.json is authoritative (a not-yet-re-ingested
   * deployment may briefly serve no bundles pointer). Defaulted so catalogs
   * written before this field still parse.
   */
  bundles: z.number().int().nonnegative().default(0),
});
export type CodeCatalogCodebase = z.infer<typeof CodeCatalogCodebaseSchema>;

export const CodeCatalogLanguageSchema = z.object({
  code: z.string(),
  displayName: z.string(),
  codebases: z.array(CodeCatalogCodebaseSchema),
});
export type CodeCatalogLanguage = z.infer<typeof CodeCatalogLanguageSchema>;

export const CodeCatalogSchema = z.object({
  languages: z.array(CodeCatalogLanguageSchema),
});
export type CodeCatalog = z.infer<typeof CodeCatalogSchema>;

/* ------------------------------- persistence ------------------------------ */

/** Monotonic per-file credit. Re-typing never increases these. */
export const CodebaseFileProgressSchema = z.object({
  tokens: z.number().int().nonnegative(),
  lines: z.number().int().nonnegative(),
  completed: z.boolean(),
  /** monotonic count of fully-typed chunks (drives the in-progress bar) */
  chunksCompleted: z.number().int().nonnegative().default(0),
  /** chunk to start at when this file is reopened (resume cursor, not monotonic) */
  resumeChunkIndex: z.number().int().nonnegative().default(0),
  /**
   * CHUNK-LOCAL raw line index within `resumeChunkIndex` to resume at — the
   * second half of the resume cursor, in the same coordinate system as
   * `skippedLineKeys` (`"<chunkIndex>:<lineIndex>"`, an index into
   * `chunk.lines` with non-typeable lines included). Without it a reload
   * rewound to the top of the chunk, and a chunk is a whole function: up to 102
   * lines on the corpus files measured.
   *
   * The pair is compared lexicographically and the engine lands on the first
   * TYPEABLE line at or after it, so a value pointing at a blank/comment line —
   * or one left over from a corpus re-ingest that reshaped the chunk — degrades
   * to "the next line down" instead of anywhere wild. Callers clamp it into the
   * chunk; there is deliberately no `.max()` here, because one bad value would
   * fail the whole codebase's parse, which WIPES its localStorage (see
   * LocalStorageWithSchema.get) and 422s every sync.
   *
   * Optional rather than `.default(0)` because absent and 0 mean the same thing
   * (start of the chunk = the old behaviour), so 0 is stored as ABSENT and the
   * field stays off the overwhelming majority of entries.
   *
   * MUST be written and merged together with `resumeChunkIndex` and
   * `skippedLineKeys`: a cursor paired with the wrong key list lets the resume
   * seek mark a SKIPPED line correct and credit it (score laundering).
   */
  resumeLineIndex: z.number().int().nonnegative().optional(),
  /**
   * The file's own totals, captured from the opened file. Stored on progress so
   * the file tree / panels can show completion-% without the manifest carrying
   * per-file counts (the served spine omits them for cacheability). 0 until the
   * file is first opened/credited.
   */
  totalTokens: z.number().int().nonnegative().default(0),
  totalLines: z.number().int().nonnegative().default(0),
  /**
   * Finished with under CODE_COMPLETION_TYPED_RATIO of its code lines actually
   * typed: never auto-served again, but NOT completed (doesn't tick bundles or
   * the XP ledger). Mutually exclusive with `completed` — completed wins, and a
   * completed finish clears this (the "upgrade retype"). Optional (not
   * .default) so the field stays absent — and the synced doc small — for the
   * overwhelming majority of files that were never skip-finished.
   */
  skipped: z.boolean().optional(),
  /**
   * `"<chunkIndex>:<lineIndex>"` keys of lines skipped and not yet un-skipped.
   * Resume state only — re-applied (not credited) when the file is reopened
   * mid-way, and cleared on any finish, so it exists only for in-flight files.
   * Bounded by the per-file line cap (see MAX_REPORTED_LINES below).
   */
  skippedLineKeys: z.array(z.string().max(16)).max(6_000).optional(),
  /**
   * Lifetime ACTIVE typing time on this file, whole ms. Gaps longer than the
   * engine's idle timeout are excluded, so a tab left open overnight adds
   * nothing. Monotonic: max-merged across devices, never summed (the login
   * merge re-runs on every login and has to stay idempotent).
   *
   * Optional rather than `.default(0)` so 0 is stored as ABSENT — the synced
   * doc stays the same size for the files that were typed before this existed.
   * Deliberately unbounded: a `.max()` here would fail the whole codebase's
   * parse over one bad value, which wipes its localStorage (see
   * LocalStorageWithSchema.get) and 422s every sync. Callers clamp instead.
   */
  timeMs: z.number().int().nonnegative().optional(),
  /**
   * Epoch ms of the last keystroke on this file — how "which file was I in the
   * middle of" is answered on reload/login. Resume state, so it is cleared on
   * finish like `skippedLineKeys`: a finished file is never resumed, and
   * dropping it keeps the field off the overwhelming majority of entries.
   */
  lastTypedAt: z.number().int().nonnegative().optional(),
});
export type CodebaseFileProgress = z.infer<typeof CodebaseFileProgressSchema>;

/**
 * Finished = completed OR skip-finished: never auto-served again by the queue
 * or the bundle next-member preference. A skipped file stays manually
 * re-openable (that IS the upgrade path) — this predicate only gates the
 * automatic paths.
 */
export function isFileFinished(f: CodebaseFileProgress | undefined): boolean {
  return f?.completed === true || f?.skipped === true;
}

/**
 * The user has DONE something in this file — any evidence at all, including
 * evidence that carries no score (a resume cursor, a skipped line, or just time
 * on the clock before the first chunk landed). Says nothing about whether the
 * file is finished; callers that care add their own `completed`/`skipped` test.
 *
 * Single definition on purpose: storage pruning, the sync gate and the resume
 * selector must agree about what "touched" means, and they were drifting.
 */
export function hasFileActivity(f: CodebaseFileProgress | undefined): boolean {
  if (f === undefined) return false;
  return (
    f.tokens > 0 ||
    f.lines > 0 ||
    f.chunksCompleted > 0 ||
    f.resumeChunkIndex > 0 ||
    // Typing inside chunk 0 never moves resumeChunkIndex off 0, so without this
    // the line cursor alone would not count as activity and pruneUntouched
    // would drop the entry — losing the resume point for the first chunk of
    // every file (a skip costs no active time, so timeMs can't cover it).
    (f.resumeLineIndex ?? 0) > 0 ||
    (f.skippedLineKeys?.length ?? 0) > 0 ||
    (f.timeMs ?? 0) > 0 ||
    (f.lastTypedAt ?? 0) > 0
  );
}

export const CodebaseProgressSchema = z.object({
  language: z.string(),
  codebase: z.string(),
  totalTokens: z.number().int().nonnegative(),
  totalLines: z.number().int().nonnegative(),
  typedTokens: z.number().int().nonnegative(),
  typedLines: z.number().int().nonnegative(),
  files: z.record(z.string(), CodebaseFileProgressSchema),
  /**
   * Ids of bundles the user has completed in this codebase. Client-maintained
   * (derived from per-file completion × the served bundle definitions; the
   * server never writes it) and feeds profile stats only — the backend
   * `awarded[]` ledger, not this list, is what makes the one-time bundle XP
   * award idempotent. Defaulted so docs written before this field parse.
   */
  completedBundles: z
    .array(z.string().min(1).max(MAX_ID_LEN))
    .max(200)
    .default([]),
  position: z
    .object({
      fileId: z.string(),
      chunkIndex: z.number().int().nonnegative(),
    })
    .optional(),
});
export type CodebaseProgress = z.infer<typeof CodebaseProgressSchema>;

export const CodebaseHistoryEntrySchema = z.object({
  language: z.string(),
  codebase: z.string(),
  fileId: z.string(),
  /** Repo-relative file path (e.g. "fastapi/concurrency.py"). Optional for
   * back-compat with entries recorded before paths were persisted. */
  path: z.string().optional(),
  /** Permalink to the original source on GitHub (repo + pinned commit + path).
   * Constrained to an absolute https URL so a stored value can never be a
   * `javascript:`/`data:` URI rendered into an anchor href. */
  githubUrl: z.string().url().max(2048).startsWith("https://").optional(),
  chunksCompleted: z.number().int().nonnegative(),
  tokens: z.number().int().nonnegative(),
  lines: z.number().int().nonnegative(),
  accuracy: z.number().min(0).max(100),
  seconds: z.number().nonnegative(),
  /** code lines / tokens skipped in this run (absent = 0, pre-skip entries) */
  skippedLines: z.number().int().nonnegative().optional(),
  skippedTokens: z.number().int().nonnegative().optional(),
  /** how the run finished (absent = "completed", pre-skip entries) */
  status: z.enum(["completed", "skipped"]).optional(),
  /** epoch millis */
  timestamp: z.number().int().nonnegative(),
});
export type CodebaseHistoryEntry = z.infer<typeof CodebaseHistoryEntrySchema>;

/* ---------------------------- queue + projects ---------------------------- */

/** A language-scoped ordered list of files to type next (per language×codebase). */
export const CodeQueueSchema = z.object({
  language: z.string(),
  codebase: z.string(),
  fileIds: z.array(z.string()),
});
export type CodeQueue = z.infer<typeof CodeQueueSchema>;

/** The (language, codebase) the user last typed in. */
export const CodeLastProjectSchema = z.object({
  language: z.string(),
  codebase: z.string(),
});
export type CodeLastProject = z.infer<typeof CodeLastProjectSchema>;

/* ------------------------------ backend sync ------------------------------ */

/**
 * Server-side per-user code-typing state (one document per user).
 * `codebases` and `queues` are keyed by `"<language>/<codebase>"`. Progress is
 * merged monotonically; queues/lastProject use last-write-wins by `updatedAt`.
 */
export const CodeProgressDocSchema = z.object({
  codebases: z.record(z.string(), CodebaseProgressSchema),
  queues: z.record(z.string(), z.array(z.string())),
  lastProject: CodeLastProjectSchema.optional(),
  /**
   * Active bundle per project, keyed `"<language>/<codebase>"`. `null` = the
   * user explicitly chose free play; an ABSENT key = never chosen (drives
   * first-open auto-select). Last-write-wins like queues/lastProject.
   */
  activeBundles: z.record(z.string(), z.string().nullable()).optional(),
  /** epoch millis of the last client write that produced this doc */
  updatedAt: z.number().int().nonnegative(),
});
export type CodeProgressDoc = z.infer<typeof CodeProgressDocSchema>;

export const PartialCodeProgressDocSchema = CodeProgressDocSchema.partial();
export type PartialCodeProgressDoc = z.infer<
  typeof PartialCodeProgressDocSchema
>;

/* --------------------------- completion rewards --------------------------- */

/**
 * XP breakdown for a completed file. The multipliers stack on top of `base`
 * (base × accuracy × fileStreak × dailyStreak); shown on the success screen.
 */
export const CodeXpBreakdownSchema = z.object({
  base: z.number().int().nonnegative(),
  accuracyMult: z.number().nonnegative(),
  fileStreakMult: z.number().nonnegative(),
  dailyStreakMult: z.number().nonnegative(),
});
export type CodeXpBreakdown = z.infer<typeof CodeXpBreakdownSchema>;

/**
 * Client-reported completion of a file. The server validates the (client-
 * reported, bound-checked) work, awards XP, and advances the daily streak.
 * `fileStreak` is the session run length (consecutive completions); the server
 * caps it before applying the multiplier.
 */
// Upper bounds on the client-reported work that drives XP. A single source file
// realistically has far fewer tokens/lines than these; the caps exist so a
// forged request cannot claim absurd values (defense-in-depth — the controller
// also re-clamps and enforces a daily XP cap). NOTE: these are not a substitute
// for validating the file against an authoritative server-side manifest, which
// the backend cannot currently reach (the codebase manifest is a frontend
// static asset). See backend/src/api/controllers/code-progress.ts.
const MAX_REPORTED_TOKENS = 20_000;
const MAX_REPORTED_LINES = 6_000;
/** Exported: the client clamps the reported duration to exactly this bound.
 *  `seconds` is now cumulative active time on the file (persisted, max-merged
 *  across devices and never reset), so a single bad value would otherwise 422
 *  every future completion of that file — silently costing the user the XP. */
export const MAX_REPORTED_SECONDS = 86_400; // 24h
const MAX_REPORTED_FILE_STREAK = 100;

/* ------------------------------ line skipping ----------------------------- */

/**
 * Fraction of a file's code lines that must be actually typed for a finish to
 * count as completed; below it the finish is recorded as "skipped" (partial).
 */
export const CODE_COMPLETION_TYPED_RATIO = 0.9;
/** Ratio of the skipped content's base XP charged as the skip penalty. */
export const CODE_SKIP_PENALTY_RATIO = 0.5;

/**
 * Whether a finish is partial ("skipped"), decided from typed vs skipped code
 * lines at the finish event. Pure and shared by the backend award (which
 * recomputes it from the reported counts — the client never sends a status
 * flag) and the client estimate, so both always agree. A file with no code
 * lines at all is never partial.
 */
export function isCodeFinishPartial(
  typedLines: number,
  skippedLines: number,
): boolean {
  const total = typedLines + skippedLines;
  return total > 0 && typedLines / total < CODE_COMPLETION_TYPED_RATIO;
}

/**
 * Flat XP penalty for skipped content: a fixed share of the base XP that
 * content would have earned (same tokens + 2×lines shape as file base).
 * Deliberately NO accuracy/streak multipliers — accuracy would perversely
 * shrink the penalty as accuracy drops, and streaks must not amplify it.
 * Shared by backend and client like {@link isCodeFinishPartial}.
 */
export function codeSkipPenalty(
  skippedTokens: number,
  skippedLines: number,
): number {
  return Math.round(
    CODE_SKIP_PENALTY_RATIO *
      (Math.min(Math.max(0, skippedTokens), MAX_REPORTED_TOKENS) +
        2 * Math.min(Math.max(0, skippedLines), MAX_REPORTED_LINES)),
  );
}

export const CodeCompleteRequestSchema = z.object({
  language: CodeSlugSchema,
  codebase: CodeSlugSchema,
  fileId: z.string().min(1).max(MAX_FILE_ID_LEN),
  tokens: z.number().int().nonnegative().max(MAX_REPORTED_TOKENS),
  lines: z.number().int().nonnegative().max(MAX_REPORTED_LINES),
  accuracy: z.number().min(0).max(100),
  seconds: z.number().nonnegative().max(MAX_REPORTED_SECONDS),
  fileStreak: z.number().int().min(1).max(MAX_REPORTED_FILE_STREAK),
  // Skipped-content counts (see isCodeFinishPartial/codeSkipPenalty). There is
  // deliberately NO client-sent partial/status flag: the server recomputes the
  // finish status from these counts — one less forgeable input.
  skippedTokens: z
    .number()
    .int()
    .nonnegative()
    .max(MAX_REPORTED_TOKENS)
    .default(0),
  skippedLines: z
    .number()
    .int()
    .nonnegative()
    .max(MAX_REPORTED_LINES)
    .default(0),
});
export type CodeCompleteRequest = z.infer<typeof CodeCompleteRequestSchema>;

export const CodeCompleteResponseDataSchema = z.object({
  xpGained: z.number().int().nonnegative(),
  breakdown: CodeXpBreakdownSchema,
  /** the user's daily-activity streak length after this completion */
  dailyStreak: z.number().int().nonnegative(),
  /**
   * true => this file had already been XP-credited (a retype); xpGained is 0 and
   * the daily streak was NOT advanced. Lets the success screen show "already
   * earned" instead of "+0 XP". Defaults false for back-compat.
   */
  alreadyCredited: z.boolean().default(false),
  /** how the server judged the finish (defaulted for back-compat) */
  status: z.enum(["completed", "skipped"]).default("completed"),
  /** flat skip penalty charged (0 when nothing was skipped) */
  penalty: z.number().int().nonnegative().default(0),
  /**
   * Signed XP actually applied to the profile: earned − penalty (− previously
   * paid partial XP on an upgrade). May be negative — the profile total is
   * floored at 0 server-side. `xpGained` stays max(0, netXp) for back-compat.
   */
  netXp: z.number().int().default(0),
  /** a previously-skipped file was upgraded to completed this request */
  upgraded: z.boolean().default(false),
  /** cumulative partial XP previously paid for this file (upgrade deduction) */
  priorPartialXp: z.number().int().default(0),
});
export type CodeCompleteResponseData = z.infer<
  typeof CodeCompleteResponseDataSchema
>;

/* --------------------------- bundle completion ---------------------------- */

export const MAX_BUNDLE_MEMBER_FILES = 100;

/** Ratio of the summed member base XP granted as the one-time bundle bonus. */
export const CODE_BUNDLE_BONUS_RATIO = 0.25;
/** Hard per-claim clamp on the bundle bonus (applied before the daily cap). */
export const MAX_CODE_BUNDLE_XP = 20_000;

/**
 * Base XP mass of a bundle's members (same per-file clamps as file XP). Pure;
 * shared by the backend award (fed from the stored progress doc) and the
 * client (anonymous estimate fed from local progress).
 */
export function codeBundleMemberBase(
  members: Array<{ tokens: number; lines: number }>,
): number {
  let base = 0;
  for (const m of members) {
    base += Math.round(
      Math.min(m.tokens, MAX_REPORTED_TOKENS) +
        2 * Math.min(m.lines, MAX_REPORTED_LINES),
    );
  }
  return base;
}

/**
 * One-time bundle completion bonus: a fixed share of the member base, clamped.
 * No accuracy/streak multipliers — those already applied to each member file's
 * own XP, and a once-ever milestone shouldn't vary with a volatile daily
 * multiplier.
 */
export function codeBundleBonusXp(memberBase: number): number {
  return Math.min(
    Math.round(CODE_BUNDLE_BONUS_RATIO * memberBase),
    MAX_CODE_BUNDLE_XP,
  );
}

/**
 * A claimed-completed bundle. The server verifies every claimed (non-test)
 * member file is completed — via the persisted progress doc or the per-file XP
 * ledger — before reserving `bundle:<language>/<codebase>/<bundleId>` in the
 * ledger and awarding the bonus.
 */
export const CodeBundleClaimSchema = z.object({
  language: CodeSlugSchema,
  codebase: CodeSlugSchema,
  bundleId: z.string().regex(CODE_BUNDLE_ID_REGEX),
  /** the bundle's NON-TEST member fileIds, per the served bundles.json */
  memberFileIds: z
    .array(z.string().min(1).max(MAX_FILE_ID_LEN))
    .min(1)
    .max(MAX_BUNDLE_MEMBER_FILES),
});
export type CodeBundleClaim = z.infer<typeof CodeBundleClaimSchema>;

export const CodeBundleCompleteRequestSchema = CodeBundleClaimSchema;
export type CodeBundleCompleteRequest = CodeBundleClaim;

export const CodeBundleCompleteResponseDataSchema = z.object({
  /** XP actually granted (after the daily cap) */
  xpGained: z.number().int().nonnegative(),
  /** pre-daily-cap bonus (post ratio + clamp); equals xpGained unless capped */
  bonusXp: z.number().int().nonnegative(),
  /** Σ member base (tokens + 2·lines from stored progress) the ratio applied to */
  memberBase: z.number().int().nonnegative(),
  /** true => bundle already in the ledger; xpGained is 0 */
  alreadyCredited: z.boolean().default(false),
});
export type CodeBundleCompleteResponseData = z.infer<
  typeof CodeBundleCompleteResponseDataSchema
>;

/* ------------------------ login XP reconciliation ------------------------- */

/**
 * One claimed-completed file in a login reconcile batch. The server awards XP
 * only for files it can confirm are `completed` in the persisted progress doc
 * and not already in the XP ledger; `tokens`/`lines`/`accuracy` drive the
 * (bound-checked) XP for newly-credited files.
 */
export const CodeReconcileItemSchema = z.object({
  language: CodeSlugSchema,
  codebase: CodeSlugSchema,
  fileId: z.string().min(1).max(MAX_FILE_ID_LEN),
  tokens: z.number().int().nonnegative().max(MAX_REPORTED_TOKENS),
  lines: z.number().int().nonnegative().max(MAX_REPORTED_LINES),
  accuracy: z.number().min(0).max(100),
  // Skip counts of the completing run (from local history), so reconciled
  // completions-with-skips pay the same flat penalty as live ones. Defaulted
  // for older clients (which then behave exactly as before).
  skippedTokens: z
    .number()
    .int()
    .nonnegative()
    .max(MAX_REPORTED_TOKENS)
    .default(0),
  skippedLines: z
    .number()
    .int()
    .nonnegative()
    .max(MAX_REPORTED_LINES)
    .default(0),
});
export type CodeReconcileItem = z.infer<typeof CodeReconcileItemSchema>;

export const CodeReconcileRequestSchema = z.object({
  /** every file the client believes is completed but may not be XP-credited yet */
  items: z.array(CodeReconcileItemSchema).max(5000),
  /**
   * Bundles the client believes are complete but possibly uncredited.
   * Validated AFTER file crediting (so members credited in this very request
   * count as completion evidence). Defaulted for requests from older clients.
   */
  bundles: z.array(CodeBundleClaimSchema).max(100).default([]),
});
export type CodeReconcileRequest = z.infer<typeof CodeReconcileRequestSchema>;

export const CodeReconcileResponseDataSchema = z.object({
  /** total XP awarded across the batch (0 if nothing was newly credited) */
  xpGained: z.number().int().nonnegative(),
  /** number of files newly credited (added to the ledger) */
  creditedCount: z.number().int().nonnegative(),
  /** representative/aggregate breakdown (multipliers applied to the batch) */
  breakdown: CodeXpBreakdownSchema,
  /** the user's daily-activity streak length after the (single) batch advance */
  dailyStreak: z.number().int().nonnegative(),
  /** number of bundles newly credited in this batch */
  bundlesCredited: z.number().int().nonnegative().default(0),
  /** bundle bonus XP included in `xpGained` */
  bundleXpGained: z.number().int().nonnegative().default(0),
});
export type CodeReconcileResponseData = z.infer<
  typeof CodeReconcileResponseDataSchema
>;

/* ------------------------------ profile stats ----------------------------- */

/**
 * Per-codebase code-typing summary shown on a user profile. Derived from a
 * CodeProgressDoc. `filesTotal` is intentionally absent: the progress doc only
 * stores TOUCHED files and there is no server-side manifest, so the true file
 * count per codebase is unknown where this is built.
 */
export const CodeProfileCodebaseSummarySchema = z.object({
  language: z.string(),
  codebase: z.string(),
  typedTokens: z.number().int().nonnegative(),
  totalTokens: z.number().int().nonnegative(),
  typedLines: z.number().int().nonnegative(),
  totalLines: z.number().int().nonnegative(),
  filesCompleted: z.number().int().nonnegative(),
  /** bundles completed in this codebase (defaulted for pre-bundle summaries) */
  bundlesCompleted: z.number().int().nonnegative().default(0),
  completedBundleIds: z.array(z.string()).default([]),
});
export type CodeProfileCodebaseSummary = z.infer<
  typeof CodeProfileCodebaseSummarySchema
>;

/** Aggregate code-typing stats for a user profile (sums + per-codebase list). */
export const CodeProfileStatsSchema = z.object({
  typedTokens: z.number().int().nonnegative(),
  typedLines: z.number().int().nonnegative(),
  totalTokens: z.number().int().nonnegative(),
  totalLines: z.number().int().nonnegative(),
  filesCompleted: z.number().int().nonnegative(),
  bundlesCompleted: z.number().int().nonnegative().default(0),
  codebases: z.array(CodeProfileCodebaseSummarySchema),
});
export type CodeProfileStats = z.infer<typeof CodeProfileStatsSchema>;

/**
 * Aggregates a (partial) code-progress document into profile stats: one summary
 * per codebase plus codebase-spanning totals. Pure; no I/O. Reused by the
 * backend (public profile) and the frontend (own account page, built from local
 * progress).
 */
export function aggregateCodeProfileStats(
  doc: PartialCodeProgressDoc,
): CodeProfileStats {
  const codebases: CodeProfileCodebaseSummary[] = Object.values(
    doc.codebases ?? {},
  )
    .map((cb) => {
      // Guarded despite the schema default: stored docs written before the
      // field (and never re-parsed) reach here without it at runtime.
      const completedBundleIds = cb.completedBundles ?? [];
      return {
        language: cb.language,
        codebase: cb.codebase,
        typedTokens: cb.typedTokens,
        totalTokens: cb.totalTokens,
        typedLines: cb.typedLines,
        totalLines: cb.totalLines,
        filesCompleted: Object.values(cb.files).filter((f) => f.completed)
          .length,
        bundlesCompleted: completedBundleIds.length,
        completedBundleIds,
      };
    })
    // Only codebases the user has actually engaged with. A synced snapshot can
    // carry a zeroed entry for EVERY catalogued codebase (older clients built
    // the doc from the full project list), which would otherwise flood the
    // profile with empty 0/0 cards. Untouched entries contribute 0 to the
    // totals below, so dropping them here leaves the aggregate sums unchanged.
    .filter(
      (c) =>
        c.typedTokens > 0 ||
        c.typedLines > 0 ||
        c.filesCompleted > 0 ||
        c.bundlesCompleted > 0,
    );

  return {
    typedTokens: codebases.reduce((sum, c) => sum + c.typedTokens, 0),
    typedLines: codebases.reduce((sum, c) => sum + c.typedLines, 0),
    totalTokens: codebases.reduce((sum, c) => sum + c.totalTokens, 0),
    totalLines: codebases.reduce((sum, c) => sum + c.totalLines, 0),
    filesCompleted: codebases.reduce((sum, c) => sum + c.filesCompleted, 0),
    bundlesCompleted: codebases.reduce((sum, c) => sum + c.bundlesCompleted, 0),
    codebases,
  };
}

/**
 * Per-language code-typing summary: the per-codebase summaries for one language,
 * summed, with the contributing codebases ("projects") nested for drill-down.
 */
export const CodeLanguageSummarySchema = z.object({
  language: z.string(),
  typedTokens: z.number().int().nonnegative(),
  totalTokens: z.number().int().nonnegative(),
  typedLines: z.number().int().nonnegative(),
  totalLines: z.number().int().nonnegative(),
  filesCompleted: z.number().int().nonnegative(),
  bundlesCompleted: z.number().int().nonnegative().default(0),
  /** codebases (projects) contributing to this language, sorted by typedTokens desc */
  codebases: z.array(CodeProfileCodebaseSummarySchema),
});
export type CodeLanguageSummary = z.infer<typeof CodeLanguageSummarySchema>;

/**
 * Groups per-codebase profile summaries by language: sums tokens/lines/files and
 * nests the contributing codebases as `codebases`. Languages, and the projects
 * within each, are sorted by typed tokens desc (tie-break typed lines). Pure; no
 * I/O. Drives the profile "languages" widget; the popularity share is left to the
 * caller (language.typedTokens / grand-total typed tokens) so this stays
 * integer-only and float-free.
 */
export function aggregateByLanguage(
  codebases: CodeProfileCodebaseSummary[],
): CodeLanguageSummary[] {
  const byLanguage = new Map<string, CodeLanguageSummary>();
  for (const cb of codebases) {
    let lang = byLanguage.get(cb.language);
    if (lang === undefined) {
      lang = {
        language: cb.language,
        typedTokens: 0,
        totalTokens: 0,
        typedLines: 0,
        totalLines: 0,
        filesCompleted: 0,
        bundlesCompleted: 0,
        codebases: [],
      };
      byLanguage.set(cb.language, lang);
    }
    lang.typedTokens += cb.typedTokens;
    lang.totalTokens += cb.totalTokens;
    lang.typedLines += cb.typedLines;
    lang.totalLines += cb.totalLines;
    lang.filesCompleted += cb.filesCompleted;
    lang.bundlesCompleted += cb.bundlesCompleted;
    lang.codebases.push(cb);
  }

  const byTypedDesc = (
    a: { typedTokens: number; typedLines: number },
    b: { typedTokens: number; typedLines: number },
  ): number => b.typedTokens - a.typedTokens || b.typedLines - a.typedLines;

  const languages = [...byLanguage.values()];
  for (const lang of languages) lang.codebases.sort(byTypedDesc);
  languages.sort(byTypedDesc);
  return languages;
}
