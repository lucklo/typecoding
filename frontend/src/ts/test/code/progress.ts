// SPDX-License-Identifier: AGPL-3.0-only
import {
  aggregateCodeProfileStats,
  CodebaseHistoryEntry,
  CodebaseHistoryEntrySchema,
  CodebaseManifest,
  CodebaseProgress,
  CodebaseProgressSchema,
  CodeProfileStats,
  hasFileActivity,
  isCodeFinishPartial,
  isFileFinished,
} from "@monkeytype/schemas/codebases";
import { z } from "zod";
import { LocalStorageWithSchema } from "../../utils/local-storage-with-schema";

/**
 * Per-codebase progress persistence (localStorage), keyed by language×codebase.
 *
 * Scoring is monotonic: per-file credited tokens/lines only ever increase and
 * are capped at the file's totals, so re-typing a file never inflates the
 * score. Codebase-level typedTokens/typedLines are recomputed as the sum across
 * files after every credit.
 */

function storeKey(language: string, codebase: string): string {
  return `codeProgress_${language}_${codebase}`;
}

const stores = new Map<string, LocalStorageWithSchema<CodebaseProgress>>();

function getStore(
  language: string,
  codebase: string,
): LocalStorageWithSchema<CodebaseProgress> {
  const key = storeKey(language, codebase);
  let store = stores.get(key);
  if (store === undefined) {
    store = new LocalStorageWithSchema<CodebaseProgress>({
      key,
      // CodebaseProgressSchema has .default()ed fields, so its Zod *input* type
      // has them optional while the *output* (CodebaseProgress) requires them.
      // LocalStorageWithSchema models the schema as Zod.Schema<T> (input ==
      // output); cast to the output-typed schema. .parse() still applies the
      // defaults at runtime — back-compat for progress saved before these
      // fields existed (it backfills instead of wiping).
      schema: CodebaseProgressSchema as unknown as Zod.Schema<CodebaseProgress>,
      fallback: emptyProgress(language, codebase),
    });
    stores.set(key, store);
  }
  return store;
}

function emptyProgress(language: string, codebase: string): CodebaseProgress {
  return {
    language,
    codebase,
    totalTokens: 0,
    totalLines: 0,
    typedTokens: 0,
    typedLines: 0,
    files: {},
    completedBundles: [],
  };
}

/**
 * Loads (or initializes) progress for a codebase, syncing totals and the set of
 * known files from the manifest. Missing per-file entries are created at zero;
 * codebase totals are taken from the manifest. Persists any changes made.
 */
export function getProgress(
  language: string,
  codebase: string,
  manifest: CodebaseManifest,
): CodebaseProgress {
  const store = getStore(language, codebase);
  const progress = store.get();

  progress.language = language;
  progress.codebase = codebase;
  progress.totalTokens = manifest.totals.tokens;
  progress.totalLines = manifest.totals.codeLines;

  // Per-file entries are created lazily on first credit (the manifest now lists
  // the whole repo — thousands of files — so pre-seeding zero entries would
  // bloat localStorage). A missing entry means "untouched". Prune any untouched
  // entries on load so progress saved by an older build that DID pre-seed every
  // file self-heals back down to only the files actually typed.
  progress.files = pruneUntouched(progress.files);

  recomputeTotals(progress);
  store.set(progress);
  return progress;
}

/** Drops fully-untouched file entries (all-zero, not completed, no resume). */
function pruneUntouched(
  files: CodebaseProgress["files"],
): CodebaseProgress["files"] {
  const kept: CodebaseProgress["files"] = {};
  for (const [fileId, f] of Object.entries(files)) {
    // hasFileActivity covers every "the user did something here" signal —
    // including a file with only time on the clock, whose entry must survive or
    // its accumulated minutes silently restart on the next load. A fully-
    // skipped file can be all-zero (nothing credited) yet finished; dropping it
    // would let the queue auto-serve it again, hence the finish flags too.
    if (hasFileActivity(f) || f.completed || f.skipped === true) {
      kept[fileId] = f;
    }
  }
  return kept;
}

/** Per-file entry with the resume/chunk fields defaulted (for new files). */
function emptyFile(): CodebaseProgress["files"][string] {
  return {
    tokens: 0,
    lines: 0,
    completed: false,
    chunksCompleted: 0,
    resumeChunkIndex: 0,
    totalTokens: 0,
    totalLines: 0,
  };
}

/**
 * Recomputes codebase-level typedTokens/typedLines as the sum across files.
 * Mutates the passed progress object.
 */
function recomputeTotals(progress: CodebaseProgress): void {
  let tokens = 0;
  let lines = 0;
  for (const file of Object.values(progress.files)) {
    tokens += file.tokens;
    lines += file.lines;
  }
  progress.typedTokens = tokens;
  progress.typedLines = lines;
}

export type FileCredit = {
  tokens: number;
  lines: number;
  totalTokens: number;
  totalLines: number;
  /** count of fully-typed chunks so far (monotonic) */
  chunksCompleted?: number;
  /** chunk to resume at next time this file is opened (cursor, not monotonic) */
  resumeChunkIndex?: number;
  /**
   * Chunk-local line within `resumeChunkIndex`. Only read when the chunk is
   * also supplied — the two are one cursor, never carried independently.
   */
  resumeLineIndex?: number;
  /** currently-skipped line keys (cursor semantics like resumeChunkIndex) */
  skippedLineKeys?: string[];
  /** cumulative ACTIVE typing time on the file, ms (monotonic) */
  timeMs?: number;
  /** epoch ms of the keystroke that produced this credit (monotonic) */
  lastTypedAt?: number;
};

/**
 * Applies a monotonic credit for a single file: per-file credited tokens/lines/
 * chunksCompleted only ever increase, capped at the file totals. The file is
 * flagged completed once fully credited — and `completed` itself is monotonic
 * (OR'd with the existing flag): a finish that reached the typed-lines
 * threshold WITH skips sets completed=true while tokens < totalTokens, and a
 * later credit must not derive it back to false. `resumeChunkIndex` and
 * `skippedLineKeys` are cursors (may move back/shrink, e.g. on un-skip) and
 * the former is also recorded as the codebase-level `position`. Safe to call
 * repeatedly (e.g. on every chunk completion). Returns the updated progress.
 */
export function creditFile(
  language: string,
  codebase: string,
  fileId: string,
  credit: FileCredit,
): CodebaseProgress {
  const store = getStore(language, codebase);
  const progress = store.get();

  const totalTokens = Math.max(0, credit.totalTokens);
  const totalLines = Math.max(0, credit.totalLines);

  const existing = progress.files[fileId] ?? emptyFile();

  const tokens = clamp(Math.max(existing.tokens, credit.tokens), totalTokens);
  const lines = clamp(Math.max(existing.lines, credit.lines), totalLines);
  const chunksCompleted = Math.max(
    existing.chunksCompleted,
    credit.chunksCompleted ?? 0,
  );
  // The cursor is a PAIR. A caller supplying only `resumeChunkIndex` means
  // "start of that chunk" (the pre-line-resume contract), so the line resets to
  // absent rather than surviving from the PREVIOUS chunk — a stale line under a
  // moved-on chunk would make the next seek consume lines the user never typed,
  // with no matching skip keys, i.e. permanent over-credit. A caller supplying
  // neither leaves both untouched, so a plain credit can't clobber the cursor.
  const resumeChunkIndex = credit.resumeChunkIndex ?? existing.resumeChunkIndex;
  const resumeLineIndex =
    credit.resumeChunkIndex !== undefined
      ? normalizeLine(credit.resumeLineIndex)
      : existing.resumeLineIndex;
  const completed =
    existing.completed || (tokens >= totalTokens && lines >= totalLines);

  progress.files[fileId] = {
    tokens,
    lines,
    completed,
    chunksCompleted,
    resumeChunkIndex,
    resumeLineIndex,
    totalTokens,
    totalLines,
    skipped: completed ? undefined : existing.skipped,
    skippedLineKeys: normalizeKeys(
      credit.skippedLineKeys ?? existing.skippedLineKeys,
    ),
    // This object is rebuilt from scratch (not spread from `existing`), so the
    // time fields MUST be carried explicitly — otherwise every chunk credit
    // would silently reset the file's clock.
    timeMs: maxOptional(existing.timeMs, credit.timeMs),
    lastTypedAt: maxOptional(existing.lastTypedAt, credit.lastTypedAt),
  };
  progress.position = { fileId, chunkIndex: resumeChunkIndex };

  recomputeTotals(progress);
  store.set(progress);
  return progress;
}

export type FinishStatus = "completed" | "skipped";

/**
 * Records the finish event for a file — the ONLY place completed-vs-skipped is
 * decided (from the typed/skipped code-line ratio, never from token totals: a
 * completion WITH skips leaves credited tokens below the file total forever).
 * `completed` stays monotonic; a "completed" finish clears the `skipped` flag
 * (the upgrade retype). `skippedLineKeys` are cleared either way — they are
 * resume state, and a finished file never resumes mid-way: completed files
 * reopen at the end, skipped files reopen fresh (resumeChunkIndex 0).
 * Returns the decided status, whether the file is completed AFTER this finish
 * (a partial retype of an already-completed file leaves it completed — the
 * run's status and the file's state can differ), plus the updated progress.
 */
export function markFinished(
  language: string,
  codebase: string,
  fileId: string,
  finish: { typedLines: number; skippedLines: number; fileChunks: number },
): {
  status: FinishStatus;
  fileCompleted: boolean;
  progress: CodebaseProgress;
} {
  const store = getStore(language, codebase);
  const progress = store.get();
  const existing = progress.files[fileId] ?? emptyFile();

  const status: FinishStatus = isCodeFinishPartial(
    finish.typedLines,
    finish.skippedLines,
  )
    ? "skipped"
    : "completed";
  const completed = existing.completed || status === "completed";

  progress.files[fileId] = {
    ...existing,
    completed,
    skipped: completed ? undefined : true,
    skippedLineKeys: undefined,
    resumeChunkIndex: completed ? Math.max(0, finish.fileChunks) : 0,
    // The line half of the cursor, cleared for the same reason — and a stale
    // line paired with the reset chunk would seek into chunk 0.
    resumeLineIndex: undefined,
    // Resume state, like skippedLineKeys: a finished file is never resumed, so
    // the pointer is cleared (which also keeps it off most stored entries).
    // `timeMs` is a lifetime stat and survives.
    lastTypedAt: undefined,
  };
  progress.position = {
    fileId,
    chunkIndex: progress.files[fileId].resumeChunkIndex,
  };
  store.set(progress);
  return { status, fileCompleted: completed, progress };
}

/**
 * Resets a previously skip-finished file for the upgrade retype: fresh run
 * from chunk 0 with no restored skips. Keeps `skipped: true` — the badge (and
 * finished-eligibility) persists until a completed finish clears it.
 */
export function resetFileForRetype(
  language: string,
  codebase: string,
  fileId: string,
): CodebaseProgress {
  const store = getStore(language, codebase);
  const progress = store.get();
  const existing = progress.files[fileId];
  if (existing !== undefined) {
    progress.files[fileId] = {
      ...existing,
      resumeChunkIndex: 0,
      // MUST be cleared with the chunk: the retype has no restored skips, so a
      // surviving line index would seek that far into chunk 0 and mark every
      // line on the way correct — crediting them on the very retype whose whole
      // point is to earn the completion honestly.
      resumeLineIndex: undefined,
      skippedLineKeys: undefined,
    };
    store.set(progress);
  }
  return progress;
}

/**
 * Backfills a file's own totals (totalTokens/totalLines) onto an EXISTING
 * progress entry whose totals are still 0 — e.g. an entry credited by an older
 * build before these fields existed (it kept correct typed counts but lost the
 * totals on reload). Only updates entries that already exist (never creates one,
 * so browsing files does not bloat storage) and only fills in zero totals
 * (monotonic-safe). Lets the file tree / panels show a real completion-% without
 * re-typing. Returns the updated progress.
 */
export function backfillTotals(
  language: string,
  codebase: string,
  fileId: string,
  totalTokens: number,
  totalLines: number,
): CodebaseProgress {
  const store = getStore(language, codebase);
  const progress = store.get();
  const existing = progress.files[fileId];
  if (
    existing !== undefined &&
    (existing.totalTokens <= 0 || existing.totalLines <= 0)
  ) {
    progress.files[fileId] = {
      ...existing,
      totalTokens: Math.max(existing.totalTokens, Math.max(0, totalTokens)),
      totalLines: Math.max(existing.totalLines, Math.max(0, totalLines)),
    };
    store.set(progress);
  }
  return progress;
}

/**
 * Records where to resume a file (start-of-chunk) without crediting progress.
 * Also updates the codebase-level `position`. Returns the updated progress.
 */
export function setResume(
  language: string,
  codebase: string,
  fileId: string,
  chunkIndex: number,
  lineIndex = 0,
): CodebaseProgress {
  const store = getStore(language, codebase);
  const progress = store.get();
  const existing = progress.files[fileId] ?? emptyFile();
  // Both halves always, never one: see the pair note in creditFile.
  progress.files[fileId] = {
    ...existing,
    resumeChunkIndex: chunkIndex,
    resumeLineIndex: normalizeLine(lineIndex),
  };
  progress.position = { fileId, chunkIndex };
  store.set(progress);
  return progress;
}

/**
 * Accumulates a file's ACTIVE typing time and, on the SAME storage write, the
 * live resume cursor. Separate from `creditFile` because it runs on a timer (and
 * on idle / tab-hide / unload), not on chunk boundaries: it creates the entry
 * lazily and deliberately does NOT recompute codebase totals or move `position`
 * — time and position are not score, and chunk-granular CREDITING is
 * load-bearing elsewhere. Time is monotonic, so a stale caller can never lower
 * the stored value; the cursor is not (an un-skip moves it back), which is why
 * it rides here rather than through `creditFile`'s monotonic merge.
 *
 * The cursor's three parts travel together by construction: writing the chunk
 * without its line, or either without the skipped-line keys, is what would let a
 * later resume seek across a line the user skipped and credit it.
 * Returns the updated progress.
 */
export function creditFileTime(
  language: string,
  codebase: string,
  fileId: string,
  timeMs: number,
  lastTypedAt: number,
  resume?: {
    chunkIndex: number;
    lineIndex: number;
    skippedLineKeys: readonly string[];
  },
): CodebaseProgress {
  const store = getStore(language, codebase);
  const progress = store.get();
  const existing = progress.files[fileId];
  const nextTime = maxOptional(existing?.timeMs, timeMs);
  const nextTyped = maxOptional(existing?.lastTypedAt, lastTypedAt);
  const nextLine =
    resume !== undefined ? normalizeLine(resume.lineIndex) : undefined;
  const nextKeys =
    resume !== undefined
      ? normalizeKeys([...resume.skippedLineKeys])
      : undefined;
  // Never create an entry for a file that accrued nothing (a browse, or a
  // sub-millisecond touch): untouched files stay absent from storage.
  if (
    existing === undefined &&
    nextTime === undefined &&
    resume === undefined
  ) {
    return progress;
  }
  // Nothing moved — skip the Zod parse + stringify entirely. This is what makes
  // the periodic flush free while the user is idle. Extended to the cursor,
  // which can move while the clock does not: a skip never starts the clock.
  if (
    existing !== undefined &&
    nextTime === existing.timeMs &&
    nextTyped === existing.lastTypedAt &&
    (resume === undefined ||
      (resume.chunkIndex === existing.resumeChunkIndex &&
        nextLine === existing.resumeLineIndex &&
        sameKeys(nextKeys, existing.skippedLineKeys)))
  ) {
    return progress;
  }
  progress.files[fileId] = {
    ...(existing ?? emptyFile()),
    timeMs: nextTime,
    lastTypedAt: nextTyped,
    // The cursor triple, written atomically or not at all.
    ...(resume !== undefined
      ? {
          resumeChunkIndex: resume.chunkIndex,
          resumeLineIndex: nextLine,
          skippedLineKeys: nextKeys,
        }
      : {}),
  };
  store.set(progress);
  return progress;
}

/**
 * The fileId of the most recently typed UNFINISHED file — what the trainer
 * reopens on reload/login so work in progress is never silently orphaned.
 *
 * Finished files (completed OR skip-finished) are excluded: both reopen fresh
 * everywhere else, and the skip-upgrade retype is a deliberately manual act.
 * Ranked by `lastTypedAt`; on a tie — which includes progress written before
 * that field existed, where every candidate reads 0 — the codebase-level
 * `position` cursor breaks it if it names a candidate, and otherwise the caller
 * falls back to its usual ordering.
 */
export function findResumeFileId(
  progress: CodebaseProgress | undefined,
): string | undefined {
  if (progress === undefined) return undefined;
  let bestId: string | undefined;
  let bestAt = -1;
  let tied = false;
  for (const [fileId, f] of Object.entries(progress.files)) {
    if (isFileFinished(f) || !hasFileActivity(f)) continue;
    const at = f.lastTypedAt ?? 0;
    if (bestId === undefined || at > bestAt) {
      bestId = fileId;
      bestAt = at;
      tied = false;
    } else if (at === bestAt) {
      tied = true;
    }
  }
  if (bestId === undefined) return undefined;
  if (tied) {
    const pos = progress.position?.fileId;
    const posEntry = pos !== undefined ? progress.files[pos] : undefined;
    if (
      pos !== undefined &&
      posEntry !== undefined &&
      !isFileFinished(posEntry) &&
      hasFileActivity(posEntry) &&
      (posEntry.lastTypedAt ?? 0) === bestAt
    ) {
      return pos;
    }
  }
  return bestId;
}

/**
 * The project holding the most recently typed unfinished file across every
 * stored codebase — used once, on a device that has never had a project picked
 * in it, so a login lands on the work in progress instead of the default
 * project. Legacy entries (no `lastTypedAt`) can't establish cross-project
 * recency and are ignored: staying put is the honest answer.
 */
export function findResumeProject(
  all: readonly CodebaseProgress[],
): { language: string; codebase: string } | undefined {
  let best: { language: string; codebase: string } | undefined;
  let bestAt = 0;
  for (const p of all) {
    for (const f of Object.values(p.files)) {
      if (isFileFinished(f)) continue;
      const at = f.lastTypedAt ?? 0;
      if (at > bestAt) {
        bestAt = at;
        best = { language: p.language, codebase: p.codebase };
      }
    }
  }
  return best;
}

function clamp(value: number, max: number): number {
  return Math.min(Math.max(0, value), max);
}

/**
 * Monotonic merge of an optional counter. Absent == 0, and 0 stays absent
 * (keeps entries — and the synced doc — compact). Rounds: `performance.now()`
 * deltas are fractional and the schema is `.int()`, and a validation failure
 * there blocks the write AND the sync.
 */
function maxOptional(
  a: number | undefined,
  b: number | undefined,
): number | undefined {
  const m = Math.round(Math.max(a ?? 0, b ?? 0, 0));
  return m > 0 ? m : undefined;
}

/** Empty skip-key lists are stored as ABSENT (keeps entries/doc compact). */
function normalizeKeys(keys: string[] | undefined): string[] | undefined {
  return keys !== undefined && keys.length > 0 ? keys : undefined;
}

/**
 * 0 == "the start of the chunk" == absent, which is exactly what an entry
 * written before line-exact resume existed means. Storing it as absent keeps
 * every such entry — and the synced doc — the size it is today.
 */
function normalizeLine(n: number | undefined): number | undefined {
  const v = Math.max(0, Math.round(n ?? 0));
  return v > 0 ? v : undefined;
}

/** Order-sensitive equality for two optional key lists. */
function sameKeys(a: string[] | undefined, b: string[] | undefined): boolean {
  if (a === undefined || b === undefined) return a === b;
  return a.length === b.length && a.every((k, i) => k === b[i]);
}

/** Order-preserving union of two optional key lists (undefined when empty). */
function unionKeys(
  a: string[] | undefined,
  b: string[] | undefined,
): string[] | undefined {
  if (a === undefined || a.length === 0) return b;
  if (b === undefined || b.length === 0) return a;
  const out = [...a];
  for (const k of b) if (!out.includes(k)) out.push(k);
  return out;
}

/** Cap on stored bundle ids per codebase (mirrors the schema's .max(200)). */
const MAX_COMPLETED_BUNDLES = 200;

/**
 * Records a completed bundle id (append-only, deduped, bounded so the stored
 * doc always passes the schema's cap). Client-maintained: this list feeds
 * profile stats; the backend's award ledger — not this — makes the one-time
 * bundle XP idempotent. Returns the updated progress.
 */
export function recordCompletedBundle(
  language: string,
  codebase: string,
  bundleId: string,
): CodebaseProgress {
  const store = getStore(language, codebase);
  const progress = store.get();
  // Guarded despite the schema default: docs written before the field (and
  // never re-parsed) reach here without it at runtime.
  const list = progress.completedBundles ?? [];
  if (!list.includes(bundleId) && list.length < MAX_COMPLETED_BUNDLES) {
    progress.completedBundles = [...list, bundleId];
    store.set(progress);
  }
  return progress;
}

/* ------------------------------- sync helpers ----------------------------- */

/** The raw stored progress for a codebase (no manifest sync). */
export function readProgress(
  language: string,
  codebase: string,
): CodebaseProgress {
  return getStore(language, codebase).get();
}

/** Persists a progress object as-is. */
export function writeProgress(progress: CodebaseProgress): void {
  getStore(progress.language, progress.codebase).set(progress);
}

/**
 * Monotonically merges a server-side progress snapshot into the stored local
 * progress: per-file tokens/lines/chunksCompleted take the max, `completed` is
 * OR'd, and `resumeChunkIndex` takes the furthest. Recomputes totals and
 * persists. Used on login to reconcile localStorage with the backend.
 */
export function mergeServerProgress(
  language: string,
  codebase: string,
  server: CodebaseProgress,
): CodebaseProgress {
  const store = getStore(language, codebase);
  const local = store.get();
  const files = { ...local.files };
  for (const [fileId, sf] of Object.entries(server.files)) {
    const lf = files[fileId];
    if (lf === undefined) {
      files[fileId] = sf;
      continue;
    }
    // The resume cursor and its skipped-line keys travel AS A PAIR: taking the
    // furthest cursor with the other side's (shorter) key list would let
    // seekToChunk credit a line one device skipped (laundering). On a tie the
    // keys are unioned — resurrecting a skip UNDER-credits (safe direction),
    // dropping one would over-credit.
    const completed = lf.completed || sf.completed;
    // The cursor is a PAIR, ordered lexicographically on (chunk, line). A tie on
    // the chunk but not the line is NOT a tie: the further line wins whole, keys
    // included — that device demonstrably got past those lines and its own key
    // list is the honest record of how. Only an EXACT tie unions the keys.
    const cursorCmp =
      lf.resumeChunkIndex !== sf.resumeChunkIndex
        ? lf.resumeChunkIndex - sf.resumeChunkIndex
        : (lf.resumeLineIndex ?? 0) - (sf.resumeLineIndex ?? 0);
    const [resumeChunkIndex, resumeLineIndex, skippedLineKeys] =
      cursorCmp > 0
        ? [lf.resumeChunkIndex, lf.resumeLineIndex, lf.skippedLineKeys]
        : cursorCmp < 0
          ? [sf.resumeChunkIndex, sf.resumeLineIndex, sf.skippedLineKeys]
          : [
              lf.resumeChunkIndex,
              lf.resumeLineIndex,
              unionKeys(lf.skippedLineKeys, sf.skippedLineKeys),
            ];
    files[fileId] = {
      tokens: Math.max(lf.tokens, sf.tokens),
      lines: Math.max(lf.lines, sf.lines),
      completed,
      chunksCompleted: Math.max(lf.chunksCompleted, sf.chunksCompleted),
      resumeChunkIndex,
      resumeLineIndex,
      totalTokens: Math.max(lf.totalTokens, sf.totalTokens),
      totalLines: Math.max(lf.totalLines, sf.totalLines),
      skipped:
        (lf.skipped === true || sf.skipped === true) && !completed
          ? true
          : undefined,
      skippedLineKeys,
      // Max, never sum: this merge re-runs on every login, so summing would
      // inflate without bound. Max is the only idempotent rule and matches how
      // tokens/lines already converge.
      timeMs: maxOptional(lf.timeMs, sf.timeMs),
      lastTypedAt: maxOptional(lf.lastTypedAt, sf.lastTypedAt),
    };
  }
  local.files = files;
  // `position` is a single timestamp-less cursor, so there is no principled
  // two-device merge and per-file `lastTypedAt` supersedes it for choosing what
  // to resume. Keep ours; adopt the server's only to fill a HOLE (fresh
  // browser), where for accounts whose progress predates `lastTypedAt` it is
  // the only resume hint there is.
  local.position ??= server.position;
  // Union-merge completed bundle ids (monotonic like per-file `completed`),
  // keeping local order and re-applying the schema cap.
  const mergedBundles = [...(local.completedBundles ?? [])];
  for (const id of server.completedBundles ?? []) {
    if (!mergedBundles.includes(id)) mergedBundles.push(id);
  }
  local.completedBundles = mergedBundles.slice(0, MAX_COMPLETED_BUNDLES);
  recomputeTotals(local);
  store.set(local);
  return local;
}

/** Codebase token completion percent (0..100, integer). */
export function tokenPercent(progress: CodebaseProgress): number {
  return percent(progress.typedTokens, progress.totalTokens);
}

/** Codebase lines-of-code completion percent (0..100, integer). */
export function linePercent(progress: CodebaseProgress): number {
  return percent(progress.typedLines, progress.totalLines);
}

/**
 * Token-completion percent aggregated across every codebase of a language
 * (sum of typed / sum of totals). Reads each codebase's stored progress, so it
 * needs no manifest. `codebases` is the set of codebases registered for the
 * language (e.g. from CODE_PROJECTS). With a single codebase this equals the
 * codebase percent.
 */
export function languageTokenPercent(
  language: string,
  codebases: readonly string[],
): number {
  let typed = 0;
  let total = 0;
  for (const cb of codebases) {
    const p = readProgress(language, cb);
    typed += p.typedTokens;
    total += p.totalTokens;
  }
  return percent(typed, total);
}

/**
 * Lines-of-code totals aggregated across every codebase of a language (sum of
 * typed and sum of totals). Mirrors {@link languageTokenPercent} but returns the
 * absolute counts (not a percent) so callers can show "typed / left". Reads each
 * codebase's stored progress, so it needs no manifest.
 */
export function languageLineTotals(
  language: string,
  codebases: readonly string[],
): { typed: number; total: number } {
  let typed = 0;
  let total = 0;
  for (const cb of codebases) {
    const p = readProgress(language, cb);
    typed += p.typedLines;
    total += p.totalLines;
  }
  return { typed, total };
}

/**
 * Lines-of-code completion percent aggregated across every codebase of a
 * language (0..100, integer). The lines counterpart of {@link
 * languageTokenPercent}, built on {@link languageLineTotals}.
 */
export function languageLinePercent(
  language: string,
  codebases: readonly string[],
): number {
  const { typed, total } = languageLineTotals(language, codebases);
  return percent(typed, total);
}

function percent(part: number, total: number): number {
  if (total <= 0) return 0;
  return Math.min(100, Math.round((part / total) * 100));
}

const HISTORY_KEY = "codeHistory";
const HISTORY_LIMIT = 500;
const CodebaseHistorySchema = z.array(CodebaseHistoryEntrySchema);

const historyStore = new LocalStorageWithSchema({
  key: HISTORY_KEY,
  schema: CodebaseHistorySchema,
  fallback: [] as CodebaseHistoryEntry[],
});

/** Appends a completed-run history entry (most recent kept, capped). */
export function recordHistory(entry: CodebaseHistoryEntry): void {
  const parsed = CodebaseHistoryEntrySchema.parse(entry);
  const history = historyStore.get();
  history.push(parsed);
  if (history.length > HISTORY_LIMIT) {
    history.splice(0, history.length - HISTORY_LIMIT);
  }
  historyStore.set(history);
}

/** Returns all stored history entries. */
export function getHistory(): CodebaseHistoryEntry[] {
  return historyStore.get();
}

/**
 * Monotonically merges server-side history into the local store: appends entries
 * not already present (deduped by language/codebase/fileId/timestamp), sorts by
 * timestamp and re-applies the cap. Used on login to reconcile devices.
 */
export function mergeServerHistory(server: CodebaseHistoryEntry[]): void {
  const local = historyStore.get();
  const seen = new Set(
    local.map((e) => `${e.language}/${e.codebase}/${e.fileId}/${e.timestamp}`),
  );
  let changed = false;
  for (const entry of server) {
    const key = `${entry.language}/${entry.codebase}/${entry.fileId}/${entry.timestamp}`;
    if (seen.has(key)) continue;
    seen.add(key);
    local.push(CodebaseHistoryEntrySchema.parse(entry));
    changed = true;
  }
  if (!changed) return;
  local.sort((a, b) => a.timestamp - b.timestamp);
  if (local.length > HISTORY_LIMIT) {
    local.splice(0, local.length - HISTORY_LIMIT);
  }
  historyStore.set(local);
}

/**
 * Reads every codebase's stored progress from localStorage (keys prefixed
 * `codeProgress_`). Manifest-free: enumerates whatever the user has actually
 * touched. Malformed entries are skipped.
 */
export function getAllProgress(): CodebaseProgress[] {
  const out: CodebaseProgress[] = [];
  for (let i = 0; i < localStorage.length; i++) {
    const key = localStorage.key(i);
    if (key === null || !key.startsWith("codeProgress_")) continue;
    const raw = localStorage.getItem(key);
    if (raw === null) continue;
    try {
      out.push(CodebaseProgressSchema.parse(JSON.parse(raw)));
    } catch {
      // ignore malformed/legacy entries
    }
  }
  return out;
}

/**
 * Builds aggregate code-typing profile stats from local progress (for the
 * account page, where no network round-trip is wanted and local state is the
 * freshest). Mirrors the backend's aggregation for public profiles.
 */
export function getLocalCodeStats(): CodeProfileStats {
  const codebases: Record<string, CodebaseProgress> = {};
  for (const p of getAllProgress()) {
    codebases[`${p.language}/${p.codebase}`] = p;
  }
  return aggregateCodeProfileStats({ codebases });
}
