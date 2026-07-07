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
});
export type CodebaseIndex = z.infer<typeof CodebaseIndexSchema>;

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
   * The file's own totals, captured from the opened file. Stored on progress so
   * the file tree / panels can show completion-% without the manifest carrying
   * per-file counts (the served spine omits them for cacheability). 0 until the
   * file is first opened/credited.
   */
  totalTokens: z.number().int().nonnegative().default(0),
  totalLines: z.number().int().nonnegative().default(0),
});
export type CodebaseFileProgress = z.infer<typeof CodebaseFileProgressSchema>;

export const CodebaseProgressSchema = z.object({
  language: z.string(),
  codebase: z.string(),
  totalTokens: z.number().int().nonnegative(),
  totalLines: z.number().int().nonnegative(),
  typedTokens: z.number().int().nonnegative(),
  typedLines: z.number().int().nonnegative(),
  files: z.record(z.string(), CodebaseFileProgressSchema),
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
const MAX_REPORTED_SECONDS = 86_400; // 24h
const MAX_REPORTED_FILE_STREAK = 100;
const MAX_ID_LEN = 120;
const MAX_FILE_ID_LEN = 256;

export const CodeCompleteRequestSchema = z.object({
  language: z.string().min(1).max(MAX_ID_LEN),
  codebase: z.string().min(1).max(MAX_ID_LEN),
  fileId: z.string().min(1).max(MAX_FILE_ID_LEN),
  tokens: z.number().int().nonnegative().max(MAX_REPORTED_TOKENS),
  lines: z.number().int().nonnegative().max(MAX_REPORTED_LINES),
  accuracy: z.number().min(0).max(100),
  seconds: z.number().nonnegative().max(MAX_REPORTED_SECONDS),
  fileStreak: z.number().int().min(1).max(MAX_REPORTED_FILE_STREAK),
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
});
export type CodeCompleteResponseData = z.infer<
  typeof CodeCompleteResponseDataSchema
>;

/* ------------------------ login XP reconciliation ------------------------- */

/**
 * One claimed-completed file in a login reconcile batch. The server awards XP
 * only for files it can confirm are `completed` in the persisted progress doc
 * and not already in the XP ledger; `tokens`/`lines`/`accuracy` drive the
 * (bound-checked) XP for newly-credited files.
 */
export const CodeReconcileItemSchema = z.object({
  language: z.string().min(1).max(MAX_ID_LEN),
  codebase: z.string().min(1).max(MAX_ID_LEN),
  fileId: z.string().min(1).max(MAX_FILE_ID_LEN),
  tokens: z.number().int().nonnegative().max(MAX_REPORTED_TOKENS),
  lines: z.number().int().nonnegative().max(MAX_REPORTED_LINES),
  accuracy: z.number().min(0).max(100),
});
export type CodeReconcileItem = z.infer<typeof CodeReconcileItemSchema>;

export const CodeReconcileRequestSchema = z.object({
  /** every file the client believes is completed but may not be XP-credited yet */
  items: z.array(CodeReconcileItemSchema).max(5000),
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
    .map((cb) => ({
      language: cb.language,
      codebase: cb.codebase,
      typedTokens: cb.typedTokens,
      totalTokens: cb.totalTokens,
      typedLines: cb.typedLines,
      totalLines: cb.totalLines,
      filesCompleted: Object.values(cb.files).filter((f) => f.completed).length,
    }))
    // Only codebases the user has actually engaged with. A synced snapshot can
    // carry a zeroed entry for EVERY catalogued codebase (older clients built
    // the doc from the full project list), which would otherwise flood the
    // profile with empty 0/0 cards. Untouched entries contribute 0 to the
    // totals below, so dropping them here leaves the aggregate sums unchanged.
    .filter(
      (c) => c.typedTokens > 0 || c.typedLines > 0 || c.filesCompleted > 0,
    );

  return {
    typedTokens: codebases.reduce((sum, c) => sum + c.typedTokens, 0),
    typedLines: codebases.reduce((sum, c) => sum + c.typedLines, 0),
    totalTokens: codebases.reduce((sum, c) => sum + c.totalTokens, 0),
    totalLines: codebases.reduce((sum, c) => sum + c.totalLines, 0),
    filesCompleted: codebases.reduce((sum, c) => sum + c.filesCompleted, 0),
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
        codebases: [],
      };
      byLanguage.set(cb.language, lang);
    }
    lang.typedTokens += cb.typedTokens;
    lang.totalTokens += cb.totalTokens;
    lang.typedLines += cb.typedLines;
    lang.totalLines += cb.totalLines;
    lang.filesCompleted += cb.filesCompleted;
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
