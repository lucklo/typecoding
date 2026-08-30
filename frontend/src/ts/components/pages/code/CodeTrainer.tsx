// SPDX-License-Identifier: AGPL-3.0-only
import {
  CodeBundle,
  CodebaseManifest,
  CodebaseManifestFile,
  CodebaseProgress,
  CodeFile,
  CodeQueue as CodeQueueData,
  codeBundleBonusXp,
  codeBundleMemberBase,
  codeSkipPenalty,
  isFileFinished,
  MAX_REPORTED_SECONDS,
} from "@monkeytype/schemas/codebases";
import {
  JSXElement,
  Show,
  createEffect,
  createMemo,
  createResource,
  createSignal,
  on,
  onCleanup,
  onMount,
  untrack,
} from "solid-js";
import { createStore, reconcile } from "solid-js/store";

import { getConfig } from "../../../config/store";
import {
  getBundles,
  getCatalog,
  getFile,
  getManifest,
  getNextFile,
} from "../../../controllers/codebase-controller";
import * as SoundController from "../../../controllers/sound-controller";
import { applyCodeCompletionReward } from "../../../db";
import {
  activeBundleIdFor,
  setActiveBundle,
} from "../../../states/code-bundle";
import {
  applyContextUrlParam,
  handleContextHotkey,
} from "../../../states/code-context";
import { project } from "../../../states/code-project";
import { setCodeSession } from "../../../states/code-session";
import { codeProgressRevision } from "../../../states/code-sync";
import { getActivePage, isAuthenticated } from "../../../states/core";
import { showSuccessNotification } from "../../../states/notifications";
import { getSnapshot } from "../../../states/snapshot";
import { setFocus } from "../../../states/test";
import {
  buildIsTestById,
  computeBundleProgress,
  firstBundleFile,
  getNextBundleFile,
} from "../../../test/code/bundle-progress";
import { CodeEngine, CodeKeyOutcome } from "../../../test/code/engine";
import * as keystrokeProfiler from "../../../test/code/profiler";
import {
  backfillTotals,
  creditFile,
  creditFileTime,
  findResumeFileId,
  type FinishStatus,
  getProgress,
  languageLinePercent,
  languageLineTotals,
  languageTokenPercent,
  linePercent,
  markFinished,
  readProgress,
  recordCompletedBundle,
  recordHistory,
  resetFileForRetype,
  tokenPercent,
} from "../../../test/code/progress";
import { CODE_PROJECTS, languageLabel } from "../../../test/code/projects";
import {
  ensureQueueHasNext,
  enqueue,
  getQueue,
  removeFromQueue,
} from "../../../test/code/queue";
import {
  bumpFileStreak,
  fileStreakMultiplier,
  resetFileStreak,
} from "../../../test/code/streak";
import {
  awardBundleCompletion,
  awardCompletion,
  flushCodeProgressSync,
  hasProgress,
  pushHistory,
  queueCodeProgressSync,
} from "../../../test/code/sync";
import { CodeEngineState } from "../../../test/code/types";
import { getLevelFromTotalXp, getXpDetails } from "../../../utils/levels";
import { CodeView } from "../../test/code/CodeView";
import { BundleBrowser } from "./BundleBrowser";
import {
  CodeCompletionScreen,
  CodeCompletionSummary,
} from "./CodeCompletionScreen";
import { CodePage } from "./CodePage";
import { CodeProgressBars } from "./CodeProgressBars";
import { ContextPanel } from "./context/ContextPanel";

/** Empty engine state used to initialise/reset the store between files. */
function emptyState(): CodeEngineState {
  return {
    activeChunkIndex: 0,
    activeLineIndex: 0,
    lineOrdinal: 0,
    caretCharIndex: 0,
    caretSegmentIndex: -1,
    status: {},
    skippedLineKeys: {},
    completedChunks: [],
    done: false,
    stats: {
      typedTokens: 0,
      totalTokens: 0,
      typedLines: 0,
      totalLines: 0,
      skippedLines: 0,
      skippedTokens: 0,
      correctKeystrokes: 0,
      totalKeystrokes: 0,
      accuracy: 100,
      elapsedMs: 0,
    },
  };
}

/**
 * Container: loads codebase files, wires the typing engine to keyboard input,
 * and renders the IDE shell (file tree + queue + teleprompter). Files are opened
 * from the tree or queue; reopening a partially-typed file resumes at the saved
 * chunk. Progress is credited incrementally on every chunk completion (monotonic
 * localStorage, debounced backend sync), and the queue auto-advances on
 * completion / "next file".
 */
export function CodeTrainer(): JSXElement {
  const language = (): string => project().language;
  const codebase = (): string => project().codebase;
  const codebasesOf = (lang: string): string[] =>
    CODE_PROJECTS.filter((p) => p.language === lang).map((p) => p.codebase);

  // Mutable engine state lives in a store so per-keystroke updates only notify
  // the leaves that changed; reconcile() patches in place. `engine`/`activeFile`
  // are plain reassignable locals (imperative refs) so the single keydown
  // listener keeps driving the current engine across file swaps.
  const [state, setState] = createStore<CodeEngineState>(emptyState());
  const [ready, setReady] = createSignal(false);
  const [fileData, setFileData] = createSignal<CodeFile>();
  const [progress, setProgress] = createSignal<CodebaseProgress>();
  const [manifest, setManifest] = createSignal<CodebaseManifest>();
  const [queue, setQueue] = createSignal<CodeQueueData>();
  const [selectedFileId, setSelectedFileId] = createSignal<string>();
  const [error, setError] = createSignal<string>();
  // Curated bundles of the current codebase ([] when it has none).
  const [bundles, setBundles] = createSignal<CodeBundle[]>([]);
  // The completion success screen: set on file `done`, gates auto-advance.
  const [completion, setCompletion] = createSignal<CodeCompletionSummary>();
  // "Stay" hides the success screen WITHOUT discarding its summary. The file is
  // finished, so there is nothing left to type behind it — dropping the summary
  // outright left the user with no way back to it short of reloading the page or
  // picking another file from the sidebar. Kept here, Enter re-opens the very
  // same frozen snapshot (same numbers, nothing recomputed).
  const [completionHidden, setCompletionHidden] = createSignal(false);
  /** The screen the user can actually see (hidden => nothing). */
  const visibleCompletion = (): CodeCompletionSummary | undefined =>
    completionHidden() ? undefined : completion();
  /** Retire the success screen for good: drop the summary AND clear the hidden
   *  flag, so it can't suppress the next file's screen. */
  const dismissCompletion = (): void => {
    setCompletion(undefined);
    setCompletionHidden(false);
  };
  // Project catalog (cached): carries whole-codebase totals so the completion
  // screen can show real codebase/language-wide line totals (and a precise %)
  // without opening every codebase.
  const [catalog] = createResource(getCatalog);

  let engine: CodeEngine | undefined;
  let activeFile: CodebaseManifestFile | undefined;
  let lastCreditedChunkCount = 0;
  // `done` is sticky on the engine state, so the credit callback sees it on
  // every subsequent keystroke. Guard so the completion side-effects (history
  // entry, success screen, XP award) fire exactly once per file-open — without
  // it, dismissing the screen with Esc and typing again re-records the run.
  let firedFileDone = false;
  // Baseline codebase/language % captured when the active file opened, so the
  // success screen can report how much THIS file added (crediting is otherwise
  // incremental per chunk).
  let openCodebasePct = 0;
  let openLanguagePct = 0;
  // Same baseline, in absolute typed LoC (codebase + language-wide), so the
  // screen can show the precise lines-of-code gain this file contributed.
  let openProjectLines = 0;
  let openLanguageLines = 0;
  // Whether the active file was already completed (hence already XP-credited)
  // BEFORE this session — a retype earns no XP for a signed-in user.
  let openWasCompleted = false;
  // Whether the active file was skip-finished (partial) before this open: the
  // run in progress is the upgrade retype, and a completed finish will deduct
  // the previously paid partial XP server-side.
  let openWasSkipped = false;
  // Bundle baselines captured when the active file opened: which bundles were
  // already complete (so onFileDone can spot the false→true flips) and how many
  // of the ACTIVE bundle's code files were done (drives the +N delta chip).
  let openCompletedBundleIds = new Set<string>();
  let openActiveBundleFilesDone = 0;
  // Monotonic load token: a rapid project re-switch bumps this so a stale
  // in-flight loadProject bails after its awaits instead of clobbering state.
  let loadSeq = 0;

  // Last elapsed the HUD saw — lets the interval tick below skip pushes while
  // the clock is frozen (before the first keystroke / after the file is done).
  let hudElapsedMs = -1;
  // Last isRunning() the HUD saw. The clock freezing IS a state change the HUD
  // must hear about even though elapsedMs stopped moving, or the colon would
  // keep blinking on a halted timer.
  let hudRunning = false;

  // Everything a time flush needs, captured at file-open. It must NOT read
  // language()/codebase(): on a project switch those signals already point at
  // the NEW project by the time openFile runs, so a flush of the outgoing
  // file's time would be written into the incoming codebase.
  // `baseMs` is the STORAGE baseline (the file's stored lifetime total at open)
  // and is captured even for a fresh retype, whose displayed clock starts at 0
  // while the stored total keeps growing.
  let timeCtx:
    | { lang: string; cb: string; fileId: string; baseMs: number }
    | undefined;
  // Last (time | cursor | skip keys) written for the active file — makes a
  // no-op flush free. A plain time comparison is not enough any more: a skip
  // moves the cursor without adding active time.
  let lastFlushedStamp: string | undefined;
  // Date.now() of the last backend push a TIME flush asked for (see flushTime).
  let lastTimeSyncAt = 0;
  // The user did something this session that a post-login re-pick must not
  // stomp. Keystrokes alone are not enough: a file opened from the tree and
  // being READ has none, and yanking it away would be worse than the bug.
  let sessionTouched = false;
  // The in-flight loadProject, so the post-login handler can follow it instead
  // of racing it.
  let currentLoad: Promise<void> = Promise.resolve();

  /** Worst-case time lost to a crash / kill / discarded tab. */
  const TIME_FLUSH_MS = 5_000;
  /** Floor between backend pushes asked for by a TIME flush (see flushTime). */
  const TIME_SYNC_MIN_MS = 60_000;

  /**
   * Persist the active file's accumulated typing time AND its live resume
   * cursor (chunk, line and the skipped-line keys that must travel with them).
   * The cursor rides this flush rather than `creditFile` because crediting only
   * happens on chunk boundaries: a chunk is a whole function — up to 102 lines
   * on the corpus files measured — so a cursor that only moved there rewound the
   * user to the top of whatever function they were inside. Here the worst case
   * is TIME_FLUSH_MS of typing.
   *
   * `sync` requests a backend push, throttled: `codeProgressUpdate` allows
   * 500/hour, and the pathological "type one char, pause 11s, repeat" pattern
   * would otherwise fire an idle-transition push every 11 seconds. localStorage
   * is the durable store; the server is a mirror that converges by max-merge, so
   * under-syncing is safe and over-syncing is not.
   *
   * Deliberately does NOT setProgress(): nothing renders time or the cursor, and
   * republishing that signal every 5s would re-run the bundle-progress memo and
   * the language-percent localStorage scan for no visible change.
   *
   * Every caller runs flushPendingCredit() FIRST, and that order is now
   * load-bearing: creditNow writes a SNAPSHOT cursor while this writes the LIVE
   * one, so reversing them would let a stale snapshot win.
   */
  const flushTime = (opts?: { sync?: boolean }): void => {
    const ctx = timeCtx;
    if (ctx === undefined || engine === undefined) return;
    const session = Math.round(engine.getSessionActiveMs());
    // undefined once the file is done — a finished file never resumes, and
    // markFinished has already cleared its cursor.
    const cursor = engine.getResumeCursor();
    // Nothing to record at all (a file opened and only READ): create nothing.
    // Time alone is not the right gate any more — a skip moves the cursor
    // without ever starting the clock.
    const cursorMoved =
      cursor !== undefined &&
      (cursor.chunkIndex > 0 ||
        cursor.lineIndex > 0 ||
        cursor.skippedLineKeys.length > 0);
    if (session <= 0 && !cursorMoved) return;
    const total = ctx.baseMs + session;
    const stamp = `${total}|${cursor?.chunkIndex ?? -1}:${
      cursor?.lineIndex ?? -1
    }|${cursor?.skippedLineKeys.join(",") ?? ""}`;
    if (stamp === lastFlushedStamp) return;
    lastFlushedStamp = stamp;
    creditFileTime(ctx.lang, ctx.cb, ctx.fileId, total, Date.now(), cursor);
    if (opts?.sync !== true) return;
    const at = Date.now();
    if (at - lastTimeSyncAt < TIME_SYNC_MIN_MS) return;
    lastTimeSyncAt = at;
    queueCodeProgressSync();
  };

  /** Publish the live session stats to the global header HUD. */
  const pushSession = (s: CodeEngineState["stats"]): void => {
    hudElapsedMs = s.elapsedMs;
    hudRunning = engine?.isRunning() ?? false;
    setCodeSession({
      paused: engine?.isPaused() ?? false,
      typedTokens: s.typedTokens,
      typedLines: s.typedLines,
      skippedLines: s.skippedLines,
      accuracy: s.accuracy,
      elapsedMs: s.elapsedMs,
      running: hudRunning,
    });
  };

  /** Tear down the current engine and open `file`, resuming at its saved chunk. */
  const openFile = async (
    file: CodebaseManifestFile,
    opts?: { resume?: boolean },
  ): Promise<void> => {
    // Land any deferred credit for the outgoing file before we read progress()
    // for the new file's resume point / score baselines. Time is flushed here
    // too — while timeCtx still names the OUTGOING file, and before the await,
    // so that reopening the same file sees its own time.
    flushPendingCredit();
    flushTime({ sync: true });
    // Opening ANY file retires the previous file's success screen — including a
    // "Stay"-hidden one, which outlives its own dismissal (see completionHidden).
    // Without this a hidden summary would survive into the new file and the
    // keydown handler, which treats a live `completion()` as "the screen owns the
    // keyboard", would swallow every keystroke. Anchored here rather than in each
    // caller so retype / bundle-jump / next-file all get it.
    dismissCompletion();
    const resume = opts?.resume ?? true;
    const lang = language();
    const cb = codebase();
    const m = manifest();
    try {
      const data = await getFile(lang, cb, file.fileId);
      const prog =
        progress() ?? (m !== undefined ? getProgress(lang, cb, m) : undefined);
      const entry = prog?.files[file.fileId];
      // A skip-finished file always reopens FRESH (the upgrade retype): reset
      // its persisted cursor/keys, then start at chunk 0 with no restored
      // skips. The `skipped` flag itself stays until a completed finish.
      const wasSkipped = entry?.skipped === true;
      if (wasSkipped) resetFileForRetype(lang, cb, file.fileId);
      // A COMPLETED file also reopens fresh, never resume-pinned at the end:
      // a completion WITH skips has no skippedLineKeys left (cleared at
      // finish), so an end-of-file seek would mark the skipped lines correct
      // and the next credit would launder them into typed score. Fresh reopen
      // matches handleTypeBundle's "completed targets reopen from scratch".
      const resumeMidFile = resume && !wasSkipped && entry?.completed !== true;
      const startChunkIndex = resumeMidFile
        ? (entry?.resumeChunkIndex ?? 0)
        : 0;
      // Clamp the stored line INTO the named chunk. The schema deliberately
      // carries no .max() (one bad value would fail the whole codebase's parse
      // and wipe its localStorage), so the bound is enforced here, where the
      // CodeFile is in hand. A re-ingest that shortened this chunk then degrades
      // to "at most its last line" instead of overshooting into the next one.
      const chunkLineCount = data.chunks[startChunkIndex]?.lines.length ?? 0;
      const startLineIndex = resumeMidFile
        ? Math.min(
            Math.max(0, entry?.resumeLineIndex ?? 0),
            Math.max(0, chunkLineCount - 1),
          )
        : 0;
      // Restore mid-file skips so the resumed prefix re-applies them instead of
      // crediting them. A key is LIVE iff the seek will actually walk its line,
      // i.e. its (chunk, line) pair is strictly BEFORE the cursor; keys at or
      // after it are stale, because that line is about to be retyped. The
      // lexicographic test is what makes a line-exact cursor safe: the old
      // `chunkIndex < startChunkIndex` rule would drop a line skipped EARLIER IN
      // THE RESUME CHUNK as stale, and the seek would then mark it correct and
      // credit it — exactly the laundering the cursor/keys pairing prevents.
      const restoredSkipKeys = resumeMidFile
        ? (entry?.skippedLineKeys ?? []).filter((k) => {
            const parts = k.split(":");
            const ck = Number(parts[0]);
            const lk = Number(parts[1]);
            if (!Number.isInteger(ck) || !Number.isInteger(lk)) return false;
            return (
              ck < startChunkIndex ||
              (ck === startChunkIndex && lk < startLineIndex)
            );
          })
        : [];
      // Read the stored time from the STORE, not the progress() signal: the
      // signal deliberately lags the periodic time flushes. Clamped so one bad
      // stored value can't poison the clock (and then the completion request).
      const storedTimeMs = Math.min(
        readProgress(lang, cb).files[file.fileId]?.timeMs ?? 0,
        MAX_REPORTED_SECONDS * 1000,
      );

      // Reset the store BEFORE swapping the file so reconcile has no stale keys
      // and the renderer's <For> over chunks rebuilds against the new file.
      setState(reconcile(emptyState()));
      engine = new CodeEngine(data, {
        startChunkIndex,
        startLineIndex,
        skippedLineKeys: restoredSkipKeys,
        // A resumed file continues its clock; a retype / completed / skipped
        // reopen starts at 0:00 (its credited prefix restarts too, so a carried
        // clock would only make tok/min lie).
        baseElapsedMs: resumeMidFile ? storedTimeMs : 0,
      });
      activeFile = file;
      // Storage baseline is the stored total REGARDLESS of resumeMidFile: a
      // retype's clock displays from 0 while the file's lifetime total grows.
      timeCtx = { lang, cb, fileId: file.fileId, baseMs: storedTimeMs };
      lastFlushedStamp = undefined;
      // The resumed prefix is already credited; don't re-credit on first render.
      lastCreditedChunkCount = engine.getState().completedChunks.length;
      firedFileDone = false;
      setFileData(engine.getFile());
      const opened = engine.getState();
      setState(reconcile(opened));
      setSelectedFileId(file.fileId);
      setError(undefined);
      setReady(true);

      // Heal a stale progress entry (one credited before per-file totals were
      // stored): fill in its totals from the opened file so completion-% shows
      // a real value. No-op for untouched files (never creates an entry).
      const healed = backfillTotals(
        lang,
        cb,
        file.fileId,
        opened.stats.totalTokens,
        opened.stats.totalLines,
      );
      setProgress({ ...healed });
      // Baseline for the success screen's "score added" delta (this file's
      // prior credit is already in `healed`, so the delta = this session's gain).
      openCodebasePct = tokenPercent(healed);
      openLanguagePct = languageTokenPercent(lang, codebasesOf(lang));
      openProjectLines = healed.typedLines;
      openLanguageLines = languageLineTotals(lang, codebasesOf(lang)).typed;
      openWasCompleted = healed.files[file.fileId]?.completed === true;
      openWasSkipped = healed.files[file.fileId]?.skipped === true;
      // Bundle baselines (see the declarations above): completed set + the
      // active bundle's code-files-done count as of this open.
      openCompletedBundleIds = new Set(
        bundles()
          .map((b) => computeBundleProgress(b, healed, isTestById()))
          .filter((bp) => bp.completed)
          .map((bp) => bp.bundleId),
      );
      const ab = activeBundle();
      openActiveBundleFilesDone =
        ab !== undefined
          ? computeBundleProgress(ab, healed, isTestById()).codeFilesCompleted
          : 0;
      pushSession(opened.stats);
    } catch (e) {
      setError(e instanceof Error ? e.message : "Failed to load file.");
    }
  };

  /**
   * The queue/sequence couldn't resolve a next file. Re-derive the truth from
   * progress before deciding what that means — "no resolvable target" is NOT the
   * same as "codebase complete" (a stale queue head, a re-ingested fileId, etc.
   * also land here). So:
   *   - if ANY file is still incomplete (getNextFile finds one), just open it —
   *     do NOT claim completion;
   *   - only when EVERY typeable file is genuinely completed do we celebrate and
   *     loop back to the first file for practice (scoring is monotonic);
   *   - return false only when the codebase has no typeable files at all (the
   *     caller then shows a hard error).
   */
  // Whether test files join the auto-proposal sequence (the file tree always
  // lists them; this only gates auto-selection). Read live so a settings change
  // takes effect on the very next advance without a restart.
  const includeTests = (): boolean => getConfig.codeIncludeTestFiles;
  /** Selectable = published, and not a test unless the pref includes tests. */
  const isSelectable = (f: CodebaseManifestFile): boolean =>
    f.tokenized && (includeTests() || f.isTest !== true);

  // fileId → isTest for the manifest's tokenized files; presence in the map is
  // what the bundle helpers treat as "still exists and is typeable".
  const isTestById = createMemo(() => {
    const m = manifest();
    return m !== undefined ? buildIsTestById(m) : new Map<string, boolean>();
  });
  // Session-only IMPLICIT default: bundles[0], set at load for a fresh
  // never-chosen project. Deliberately NOT persisted or synced — persisting an
  // auto-pick would race the login merge and overwrite the user's explicit
  // synced choice (e.g. free-play null) with our guess. An explicit choice
  // (locally or arriving via the server merge) always wins; a fresh device
  // derives the same deterministic default on its own.
  const [implicitBundleId, setImplicitBundleId] = createSignal<string>();
  /** Explicit record value when present, else the session-implicit default. */
  const effectiveBundleId = (): string | null | undefined => {
    const explicit = activeBundleIdFor(language(), codebase());
    return explicit !== undefined ? explicit : implicitBundleId();
  };
  // The active bundle resolved against the loaded definitions. undefined covers
  // free play (explicit null), never-chosen, AND an id that no longer resolves
  // (a curation rename) — in every case no bundle drives the sequence.
  const activeBundle = (): CodeBundle | undefined => {
    const id = effectiveBundleId();
    return typeof id === "string"
      ? bundles().find((b) => b.id === id)
      : undefined;
  };
  const bundleProgressList = createMemo(() =>
    bundles().map((b) => computeBundleProgress(b, progress(), isTestById())),
  );

  /**
   * The file the user was in the middle of, resolved against the manifest.
   *
   * Only `tokenized` is required — NOT the isTest filter: `codeIncludeTestFiles`
   * gates auto-proposing untouched tests, not the memory of work already begun.
   * An id that no longer resolves (a corpus re-ingest renumbers fileIds) simply
   * yields undefined and the caller falls through to its usual ordering.
   */
  const resumeTargetFor = (
    m: CodebaseManifest,
    prog: CodebaseProgress | undefined,
  ): CodebaseManifestFile | undefined => {
    const id = findResumeFileId(prog);
    if (id === undefined) return undefined;
    return m.files.find((f) => f.fileId === id && f.tokenized);
  };

  const openNextOrComplete = (m: CodebaseManifest): boolean => {
    const next = getNextFile(m, progress(), includeTests());
    if (next !== undefined) {
      // Not actually done — an unresolved/stale target sent us here. Open the
      // next incomplete file without any "completed everything" message.
      void openFile(next, { resume: true });
      return true;
    }
    // Every file is FINISHED, but finished ≠ completed: files skip-finished
    // below the completion threshold don't count. Reopen the first of those
    // for the upgrade retype instead of celebrating a completion that isn't.
    const prog = progress();
    const firstSkipped = [...m.files]
      .filter(isSelectable)
      .sort((a, b) => a.order - b.order)
      .find(
        (f) =>
          prog?.files[f.fileId]?.skipped === true &&
          prog.files[f.fileId]?.completed !== true,
      );
    if (firstSkipped !== undefined) {
      showSuccessNotification(
        `Every remaining file in ${codebase()} was finished with skips — reopening ${firstSkipped.path} for a full retype to complete it.`,
      );
      void openFile(firstSkipped, { resume: false });
      return true;
    }
    const firstFile = [...m.files]
      .filter(isSelectable)
      .sort((a, b) => a.order - b.order)[0];
    if (firstFile === undefined) return false; // genuinely no typeable files
    showSuccessNotification(
      `You've completed every file in ${codebase()} — looping back to the start for more practice.`,
    );
    void openFile(firstFile, { resume: false });
    return true;
  };

  /**
   * The next file by manifest order strictly after `afterOrder` — the next file
   * in the codebase sequence, NOT skipping already-completed files (re-typing is
   * allowed; scoring stays monotonic) but excluding SKIP-finished ones (they are
   * never auto-served; the upgrade retype is a manual act, and a completed
   * finish clears the flag so completed retypes still pass through). Undefined
   * past the last file.
   */
  const nextInSequenceAfter = (
    afterOrder: number,
  ): CodebaseManifestFile | undefined => {
    const m = manifest();
    if (m === undefined) return undefined;
    const prog = progress();
    return [...m.files]
      .filter(
        (f) =>
          f.order > afterOrder &&
          (includeTests() || f.isTest !== true) &&
          prog?.files[f.fileId]?.skipped !== true,
      )
      .sort((a, b) => a.order - b.order)[0];
  };

  /** Move on from the current file (completed or skipped) to the next one. */
  const advanceToNext = (): void => {
    const lang = language();
    const cb = codebase();
    const m = manifest();
    if (m === undefined) return;
    // Moving forward is a deliberate act — a later login merge must not drag
    // the user back to the file they just left. Note that "next" deliberately
    // does NOT consult the resume selector: if it did, a half-typed file could
    // never be left behind.
    sessionTouched = true;

    if (activeFile !== undefined) removeFromQueue(lang, cb, activeFile.fileId);

    let q = getQueue(lang, cb);
    const headId = q.fileIds[0];
    // Queue takes precedence — but only if its head still exists in the manifest.
    // getQueue does NOT prune stale ids (only ensureQueueHasNext does), so a head
    // left over from a corpus re-ingest / backend sync can point at a fileId that
    // no longer exists; treat that as "no head" and fall through, NOT as the end
    // of the codebase.
    let target =
      headId !== undefined
        ? m.files.find((f) => f.fileId === headId)
        : undefined;
    if (target === undefined) {
      // The active bundle's next member first (its pedagogical order beats
      // manifest order), then the next file in sequence after the selected one,
      // else the first still-incomplete file. Enqueue it so the active file
      // stays the head.
      const b = activeBundle();
      target =
        (b !== undefined
          ? getNextBundleFile(b, m, progress(), includeTests())
          : undefined) ??
        nextInSequenceAfter(activeFile?.order ?? 0) ??
        getNextFile(m, progress(), includeTests());
      if (target !== undefined) q = enqueue(lang, cb, target.fileId);
    }

    setQueue({ ...q });
    queueCodeProgressSync();
    if (target !== undefined) {
      void openFile(target, { resume: true });
    } else {
      // Nothing resolvable after the current file. openNextOrComplete re-checks
      // progress: it only declares the codebase complete (+ loops) if every file
      // is genuinely done — otherwise it opens the next incomplete file.
      openNextOrComplete(m);
    }
  };

  /** Advance to the next file from the success screen, dismissing it. */
  const handleNext = (): void => {
    dismissCompletion();
    advanceToNext();
  };

  const splitPath = (path: string): { dir: string; name: string } => {
    const i = path.lastIndexOf("/");
    return i >= 0
      ? { dir: path.slice(0, i + 1), name: path.slice(i + 1) }
      : { dir: "", name: path };
  };

  /** Up to 3 upcoming files (queue, else active-bundle members, else
   *  next-in-sequence) for the screen. */
  const nextPreview = (): { name: string; dir: string }[] => {
    const m = manifest();
    if (m === undefined) return [];
    const ids = getQueue(language(), codebase())
      .fileIds.filter((id) => id !== activeFile?.fileId)
      .slice(0, 3);
    let list = ids;
    if (list.length === 0) {
      // Queue empty + a bundle active: preview its upcoming members in
      // pedagogical order (present, tokenized, test-filtered, not completed).
      const b = activeBundle();
      if (b !== undefined) {
        const byId = new Map(m.files.map((f) => [f.fileId, f]));
        list = b.members
          .filter((mm) => {
            const f = byId.get(mm.fileId);
            return (
              f !== undefined &&
              f.tokenized &&
              (includeTests() || (mm.isTest ?? f.isTest) !== true) &&
              mm.fileId !== activeFile?.fileId &&
              !isFileFinished(progress()?.files[mm.fileId])
            );
          })
          .slice(0, 3)
          .map((mm) => mm.fileId);
      }
    }
    if (list.length === 0) {
      const n = nextInSequenceAfter(activeFile?.order ?? 0);
      list = n !== undefined ? [n.fileId] : [];
    }
    return list
      .map((id) => m.files.find((f) => f.fileId === id))
      .filter((f): f is CodebaseManifestFile => f !== undefined)
      .map((f) => splitPath(f.path));
  };

  /**
   * File finished: record history, bump the session file-streak, build + show
   * the success screen with a local XP estimate, then ask the server to award
   * authoritative XP and patch the screen / persist the profile when it returns.
   * Auto-advance is intentionally NOT called here — the user advances from the
   * screen (Enter / button).
   */
  const onFileDone = (
    next: CodeEngineState,
    finish: FinishStatus,
    fileCompleted: boolean,
  ): void => {
    if (activeFile === undefined) return;
    const lang = language();
    const cb = codebase();
    const file = activeFile;
    // Partial = finished below the typed-lines completion threshold (decided
    // by markFinished in creditNow, from the same shared ratio the server
    // recomputes) — UNLESS the file is completed anyway (a skip-heavy practice
    // retype of an already-completed file: nothing to upgrade, the file stays
    // completed, so the screen/streak/history must not claim otherwise).
    const partial = finish === "skipped" && !fileCompleted;
    const skippedLines = next.stats.skippedLines;
    const skippedTokens = next.stats.skippedTokens;

    // Persist the repo-relative path + a GitHub permalink on the run so the
    // recent-runs table can show the real file (not the bare sequence id).
    const m = manifest();
    const githubUrl =
      m !== undefined && m.repo !== ""
        ? `https://${m.repo}/blob/${m.commit}/${file.path}`
        : undefined;

    const entry = {
      language: lang,
      codebase: cb,
      fileId: file.fileId,
      path: file.path,
      githubUrl,
      chunksCompleted: next.completedChunks.length,
      tokens: next.stats.typedTokens,
      lines: next.stats.typedLines,
      accuracy: next.stats.accuracy,
      seconds: next.stats.elapsedMs / 1000,
      // Skip fields only when skips happened — keeps entries (synced to the
      // server) compact; absent = a clean completed run.
      ...(skippedLines > 0 || skippedTokens > 0
        ? {
            skippedLines,
            skippedTokens,
            status: partial ? ("skipped" as const) : ("completed" as const),
          }
        : {}),
      timestamp: Date.now(),
    };
    recordHistory(entry);
    pushHistory([entry]);

    // The file streak is a run of consecutive COMPLETIONS — a partial finish
    // breaks it (otherwise skipping through files would keep a ×2 multiplier
    // alive on the sliver of XP each one still earns).
    let streak: number;
    if (partial) {
      resetFileStreak();
      streak = 1;
    } else {
      streak = bumpFileStreak(Date.now());
    }
    setFocus(false); // reveal the chrome behind the full-screen success overlay

    const tokens = next.stats.typedTokens;
    const lines = next.stats.typedLines;
    const acc = next.stats.accuracy;
    const seconds = next.stats.elapsedMs / 1000;

    // A signed-in retype of an already-completed file earns no XP (the file is
    // already in the server ledger). Show "already earned" instead of an
    // estimate, avoiding a "+150 XP" → "already earned" flash when the server
    // confirms. Anonymous retypes still show the estimate (they reconcile once
    // on login).
    const retypeNoCredit = openWasCompleted && isAuthenticated();

    // Local XP estimate (mirrors the backend formula; dailyStreakMult stays 1
    // until the server confirms the daily-streak bonus). Skipped content earns
    // nothing (typed counts exclude it) AND charges a flat penalty — never
    // multiplied — so the net can go negative. A partial finish gets no
    // file-streak multiplier (the streak was just reset).
    const base = Math.round(tokens + lines * 2);
    const accuracyMult = 0.5 + 0.5 * (acc / 100);
    const fsMult = partial ? 1 : fileStreakMultiplier(streak);
    const penalty = retypeNoCredit
      ? 0
      : codeSkipPenalty(skippedTokens, skippedLines);
    const estEarned = retypeNoCredit
      ? 0
      : Math.max(0, Math.round(base * accuracyMult * fsMult));
    const estXp = estEarned - penalty; // signed; profile floors at 0
    const xpBefore = getSnapshot()?.xp ?? 0;
    const levelBefore = getLevelFromTotalXp(xpBefore);
    // A completed finish of a previously skip-finished file: the server will
    // deduct the partial XP it already paid — flag the estimate as provisional.
    const upgradePending = openWasSkipped && !partial && isAuthenticated();

    const { dir, name } = splitPath(file.path);

    const afterCodebasePct = projectPct();
    const afterLanguagePct = languageTokenPercent(lang, codebasesOf(lang));
    const filesCompleted = Object.values(progress()?.files ?? {}).filter(
      (f) => f.completed,
    ).length;
    // LoC progress. typed: project = this codebase (post-credit progress),
    // language = summed across the language's codebases. Totals (denominator for
    // the % and the per-file gain) come from the catalog — whole-repo line counts
    // for EVERY codebase, available without opening them — so the language total
    // spans all its codebases, not just the ones typed. Fall back to stored
    // progress when the catalog isn't loaded yet (e.g. the dev mock).
    const proj = progress();
    const projectTyped = proj?.typedLines ?? 0;
    const langLines = languageLineTotals(lang, codebasesOf(lang));
    const catCodebases = catalog()?.languages.find(
      (l) => l.code === lang,
    )?.codebases;
    const languageTotalLines =
      catCodebases?.reduce((n, c) => n + c.totals.codeLines, 0) ?? 0;
    const projectTotalLines =
      catCodebases?.find((c) => c.slug === cb)?.totals.codeLines ?? 0;

    // Bundle after-state: which bundles did THIS file's completion newly finish
    // (completed flipped false→true vs the open baseline)? A file can belong to
    // several bundles, so one completion may finish more than one.
    const bundleList = bundles();
    const testMap = isTestById();
    const afterBundleProgress = bundleList.map((b) =>
      computeBundleProgress(b, proj, testMap),
    );
    const newlyCompleted = bundleList.filter((b, i) => {
      return (
        afterBundleProgress[i]?.completed === true &&
        !openCompletedBundleIds.has(b.id) &&
        b.members.some((mm) => mm.fileId === file.fileId)
      );
    });

    const ab = activeBundle();
    const abProgress =
      ab !== undefined
        ? afterBundleProgress[bundleList.findIndex((b) => b.id === ab.id)]
        : undefined;
    const abMember = ab?.members.find((mm) => mm.fileId === file.fileId);
    const abJustCompleted =
      ab !== undefined && newlyCompleted.some((b) => b.id === ab.id);

    // Local bonus estimate mirroring the backend formula: Σ member base (from
    // the curated per-member counts, non-test members only) × the bonus ratio,
    // clamped — summed across every newly completed bundle.
    const nonTestMemberIds = (b: CodeBundle): string[] =>
      b.members
        .filter(
          (mm) =>
            testMap.has(mm.fileId) &&
            (mm.isTest ?? testMap.get(mm.fileId)) !== true,
        )
        .map((mm) => mm.fileId);
    const estBundleXp = newlyCompleted.reduce((sum, b) => {
      const memberIds = new Set(nonTestMemberIds(b));
      return (
        sum +
        codeBundleBonusXp(
          codeBundleMemberBase(
            b.members
              .filter((mm) => memberIds.has(mm.fileId))
              .map((mm) => ({ tokens: mm.tokens, lines: mm.codeLines })),
          ),
        )
      );
    }, 0);

    // Record newly completed bundles (feeds profile stats) before deriving the
    // "next bundle" proposal, and sync the updated doc.
    if (newlyCompleted.length > 0) {
      for (const b of newlyCompleted) recordCompletedBundle(lang, cb, b.id);
      queueCodeProgressSync();
    }
    // Finishing the ACTIVE bundle moves the user onward automatically: the
    // next incomplete bundle in relevancy order starting AFTER the finished
    // one (wrapping), or — every bundle done — simply the next in sequence,
    // treated as if it were fresh (a practice retype; the screen shows a
    // less-XP warning for completed selections). Auto-select is a real,
    // persisted selection: the completion IS the user's interaction.
    let nextBundle: CodeBundle | undefined;
    if (abJustCompleted) {
      const i = bundleList.findIndex((b) => b.id === ab.id);
      const rotated = [
        ...bundleList.slice(i + 1),
        ...bundleList.slice(0, i + 1),
      ];
      nextBundle =
        rotated.find((b) => {
          const bp = computeBundleProgress(b, proj, testMap);
          return bp.codeFilesTotal > 0 && !bp.completed;
        }) ?? rotated[0];
      if (nextBundle !== undefined) handleSelectBundle(nextBundle.id);
    }

    setCompletion({
      fileName: name,
      fileDir: dir,
      githubUrl,
      language: lang,
      languageLabel: languageLabel(lang),
      codebase: cb,
      stats: {
        accuracy: acc,
        seconds,
        tokens,
        lines,
        tokensPerMin: seconds > 0 ? (tokens / seconds) * 60 : 0,
      },
      finish: {
        status: partial ? ("skipped" as const) : ("completed" as const),
        typedLines: lines,
        totalLines: next.stats.totalLines,
        skippedLines,
        // floor, not round: a 89.6% run is partial but would round to 90 and
        // the headline would read "(90%) — below 90%", contradicting itself.
        pctTyped:
          next.stats.totalLines > 0
            ? Math.floor((lines / next.stats.totalLines) * 100)
            : 100,
      },
      score: {
        codebasePct: afterCodebasePct,
        codebasePctDelta: Math.max(0, afterCodebasePct - openCodebasePct),
        filesCompleted,
        languagePct: afterLanguagePct,
        languagePctDelta: Math.max(0, afterLanguagePct - openLanguagePct),
      },
      loc: {
        projectTyped,
        projectTotal: projectTotalLines || (proj?.totalLines ?? 0),
        projectDelta: Math.max(0, projectTyped - openProjectLines),
        languageTyped: langLines.typed,
        languageTotal: languageTotalLines || langLines.total,
        languageDelta: Math.max(0, langLines.typed - openLanguageLines),
      },
      xp: {
        gained: estXp,
        penalty,
        priorPartialXp: 0,
        upgradePending,
        breakdown: {
          base,
          accuracyMult,
          fileStreakMult: fsMult,
          dailyStreakMult: 1,
        },
        levelBefore,
        levelAfter: getLevelFromTotalXp(Math.max(0, xpBefore + estXp)),
        leveledUp:
          getLevelFromTotalXp(Math.max(0, xpBefore + estXp)) > levelBefore,
        progressPercent: getXpDetails(Math.max(0, xpBefore + estXp))
          .levelProgressPercent,
      },
      fileStreak: streak,
      dailyStreak: undefined,
      nextFiles: nextPreview(),
      // Nothing to persist for a retype (already credited); otherwise the award
      // call below flips this to true once the server confirms.
      persisted: retypeNoCredit,
      signedIn: isAuthenticated(),
      alreadyCredited: retypeNoCredit,
      bundle:
        ab !== undefined && abProgress !== undefined
          ? {
              id: ab.id,
              name: ab.name,
              filesCompleted: abProgress.codeFilesCompleted,
              filesTotal: abProgress.codeFilesTotal,
              pct: abProgress.pct,
              filesDelta: Math.max(
                0,
                abProgress.codeFilesCompleted - openActiveBundleFilesDone,
              ),
              memberIsTest:
                abMember !== undefined &&
                (abMember.isTest ?? testMap.get(file.fileId)) === true,
              justCompleted: abJustCompleted,
            }
          : undefined,
      alsoCompletedBundles: newlyCompleted
        .filter((b) => b.id !== ab?.id)
        .map((b) => b.name),
      nextBundle:
        nextBundle !== undefined
          ? { id: nextBundle.id, name: nextBundle.name }
          : undefined,
      bundleXp:
        newlyCompleted.length > 0
          ? {
              gained: estBundleXp,
              // Estimate until every claim below resolves; nothing to persist
              // when signed out (reconciles once on login).
              persisted: false,
              alreadyCredited: false,
            }
          : undefined,
    });

    // Claim the one-time bonus for each newly completed bundle, then patch the
    // screen with the server-confirmed XP (mirrors the awardCompletion patch
    // below). A null award (signed out / failed) keeps the local estimate.
    // The claim MUST wait for the local doc to land on the server first:
    // /complete-bundle validates members against the server-side doc, and the
    // regular push is debounced 1.5s — claiming immediately would 403 on every
    // ordinary completion (or shrink the bonus to the ledger-only mass).
    if (newlyCompleted.length > 0) {
      void flushCodeProgressSync()
        .then(async () =>
          Promise.all(
            newlyCompleted.map(async (b) =>
              awardBundleCompletion({
                language: lang,
                codebase: cb,
                bundleId: b.id,
                memberFileIds: nonTestMemberIds(b),
              }),
            ),
          ),
        )
        .then((awards) => {
          const confirmed = awards.filter((a) => a !== null);
          if (confirmed.length === 0) return;
          const gained = confirmed.reduce((sum, a) => sum + a.xpGained, 0);
          if (gained > 0) applyCodeCompletionReward(gained);
          setCompletion((prev) =>
            prev === undefined
              ? prev
              : {
                  ...prev,
                  bundleXp: {
                    gained,
                    persisted: true,
                    alreadyCredited: confirmed.every((a) => a.alreadyCredited),
                  },
                },
          );
        });
    }

    void awardCompletion({
      language: lang,
      codebase: cb,
      fileId: file.fileId,
      tokens,
      lines,
      accuracy: acc,
      // `seconds` is now cumulative active time on the file — persisted,
      // max-merged across devices and never reset — so clamp to the request's
      // bound. Exceeding it 422s the whole award and the user silently earns
      // nothing; the backend never reads the field, so clamping costs nothing.
      seconds: Math.min(seconds, MAX_REPORTED_SECONDS),
      fileStreak: streak,
      skippedTokens,
      skippedLines,
    }).then((award) => {
      if (award === null) return; // signed out / failed → keep the local estimate
      // Runtime guard: the ts-rest client does no response validation, so the
      // schema defaults never run — a pre-skip backend (deploy skew) omits
      // these fields entirely and `xpBefore + undefined` would NaN the
      // snapshot. xpGained exists in every backend version.
      const netXp = award.netXp ?? award.xpGained ?? 0;
      // netXp is signed (penalty / prior-partial deduction can outweigh the
      // earned XP); the snapshot and the level math floor at 0 like the server.
      applyCodeCompletionReward(netXp, award.dailyStreak);
      const xpAfter = Math.max(0, xpBefore + netXp);
      const levelAfter = getLevelFromTotalXp(xpAfter);
      setCompletion((prev) =>
        prev === undefined
          ? prev
          : {
              ...prev,
              xp: {
                gained: netXp,
                penalty: award.penalty ?? 0,
                priorPartialXp: award.priorPartialXp ?? 0,
                upgradePending: false,
                breakdown: award.breakdown,
                levelBefore,
                levelAfter,
                leveledUp: levelAfter > levelBefore,
                progressPercent: getXpDetails(xpAfter).levelProgressPercent,
              },
              dailyStreak: award.alreadyCredited
                ? undefined
                : award.dailyStreak,
              persisted: true,
              alreadyCredited: award.alreadyCredited,
            },
      );
    });
  };

  // Persisting a chunk credit is heavy (Zod parse + JSON.stringify + a
  // synchronous localStorage write). On a MID-FILE chunk completion the user
  // keeps typing immediately, so it's run on the next animation frame — AFTER the
  // completing keystroke has painted — rather than blocking that keystroke. Only
  // the latest pending state is kept (coalesced), and it is flushed synchronously
  // before any file swap / navigation so nothing is lost or credited to the wrong
  // file (the captured fileId/lang/cb make the deferred write self-contained).
  // Everything the persist needs, captured at completion time so a deferred write
  // stays correct even across a file swap (it never re-reads `activeFile`/signals).
  type CreditArgs = {
    file: CodebaseManifestFile;
    lang: string;
    cb: string;
    fileChunks: number;
    next: CodeEngineState;
    /** cumulative active time on the file, captured at scheduling time */
    timeMs: number;
    lastTypedAt: number;
  };
  let pendingCreditArgs: CreditArgs | undefined;
  let pendingCreditRaf: number | undefined;

  const creditNow = (a: CreditArgs): void => {
    let updated = creditFile(a.lang, a.cb, a.file.fileId, {
      tokens: a.next.stats.typedTokens,
      lines: a.next.stats.typedLines,
      totalTokens: a.next.stats.totalTokens,
      totalLines: a.next.stats.totalLines,
      chunksCompleted: a.next.completedChunks.length,
      resumeChunkIndex: a.next.done ? a.fileChunks : a.next.activeChunkIndex,
      // The line half of the cursor MUST ride the same call as the chunk —
      // creditFile resets the line whenever a chunk is supplied, so omitting it
      // here would pin every resume back to the start of the chunk.
      resumeLineIndex: a.next.done ? 0 : a.next.activeLineIndex,
      // Cursor semantics: an un-skip that reopened a chunk re-persists the
      // shrunken key list (and the moved-back resume cursor above).
      skippedLineKeys: Object.keys(a.next.skippedLineKeys),
      // Ride along on the same write rather than costing a second Zod parse +
      // stringify on the completing keystroke.
      timeMs: a.timeMs,
      lastTypedAt: a.lastTypedAt,
    });
    // creditNow just persisted the same triple; clear the stamp so the next
    // flush re-derives it from the LIVE engine rather than trusting a snapshot
    // (creditFileTime's own early-out still makes an unchanged write free).
    lastFlushedStamp = undefined;
    let finishStatus: FinishStatus | undefined;
    let finishedFileCompleted = true;
    if (a.next.done) {
      // The finish event: decide completed-vs-skipped from the typed/skipped
      // line ratio and normalise the entry (clear keys, set the reopen cursor).
      const finished = markFinished(a.lang, a.cb, a.file.fileId, {
        typedLines: a.next.stats.typedLines,
        skippedLines: a.next.stats.skippedLines,
        fileChunks: a.fileChunks,
      });
      finishStatus = finished.status;
      finishedFileCompleted = finished.fileCompleted;
      updated = finished.progress;
      // A finished file (completed OR skip-finished) must not linger as the
      // persisted queue head: loadProject/advanceToNext serve the head with no
      // finished check, so it would be auto-served again on reload / Next /
      // another device (the sync below pushes the corrected queue). A manual
      // re-enqueue of a skipped file (the upgrade path) stays possible —
      // this removes it only at the moment IT finishes.
      setQueue({ ...removeFromQueue(a.lang, a.cb, a.file.fileId) });
    }
    setProgress({ ...updated });
    queueCodeProgressSync();
    if (a.next.done && !firedFileDone) {
      firedFileDone = true;
      onFileDone(a.next, finishStatus ?? "completed", finishedFileCompleted);
    }
  };

  // Persist a pending (deferred) credit now. Runs untracked: it intentionally
  // reads the latest signal values once (in onFileDone) without subscribing.
  const flushPendingCredit = (): void => {
    if (pendingCreditRaf !== undefined) {
      cancelAnimationFrame(pendingCreditRaf);
      pendingCreditRaf = undefined;
    }
    const args = pendingCreditArgs;
    pendingCreditArgs = undefined;
    if (args !== undefined) untrack(() => creditNow(args));
  };

  /** Credit progress when a chunk completes (or the file is done), persist resume. */
  const maybeCreditProgress = (next: CodeEngineState): void => {
    if (activeFile === undefined) return;
    const completedCount = next.completedChunks.length;
    if (completedCount === lastCreditedChunkCount && !next.done) return;
    lastCreditedChunkCount = completedCount;

    // Totals come from the opened file (engine stats), not the manifest: the
    // served spine omits per-file counts for cacheability.
    const args: CreditArgs = {
      file: activeFile,
      lang: language(),
      cb: codebase(),
      fileChunks: engine?.getFile().chunks.length ?? 0,
      next,
      // Captured now, like lang/cb, so a deferred write stays self-contained.
      timeMs:
        (timeCtx?.baseMs ?? 0) + Math.round(engine?.getSessionActiveMs() ?? 0),
      lastTypedAt: Date.now(),
    };

    if (next.done) {
      // Completion: the success screen takes over the keyboard so the persist
      // latency is invisible, and onFileDone must run after the credit lands —
      // flush any deferred mid-file credit and run synchronously.
      flushPendingCredit();
      creditNow(args);
      return;
    }

    // Mid-file: persist on the next frame (after the completing keystroke paints),
    // coalescing to the latest state so an earlier write can't clobber a newer one.
    pendingCreditArgs = args;
    pendingCreditRaf ??= requestAnimationFrame(() => {
      pendingCreditRaf = undefined;
      const a = pendingCreditArgs;
      pendingCreditArgs = undefined;
      if (a !== undefined) untrack(() => creditNow(a));
    });
  };

  /**
   * Skip the active line — shared by the Ctrl/Cmd+Enter shortcut and the
   * skip button next to the editor. Runs the exact keydown state pipeline so
   * chunk persistence and completion detection behave identically. Only the
   * keyboard path enters focus mode: a mouse click implies the pointer is in
   * use, and pointer movement is what reveals the chrome again.
   */
  const performSkip = (fromKeyboard: boolean): void => {
    if (engine === undefined || completion() !== undefined) return;
    engine.handleSkipLine(performance.now());
    if (fromKeyboard) setFocus(true);
    const next = engine.getState();
    setState(reconcile(next));
    pushSession(next.stats);
    maybeCreditProgress(next);
  };

  const onKeyDown = (e: KeyboardEvent): void => {
    if (engine === undefined) return;
    // This is a window-level listener and the page stays mounted (hidden) when
    // inactive, so only act when the code trainer is the visible page —
    // otherwise it would swallow keystrokes on /login, /settings, etc.
    if (getActivePage() !== "code") return;
    // Never hijack typing into form fields (login/register/search inputs).
    const target = e.target as HTMLElement | null;
    if (
      target !== null &&
      (target.isContentEditable ||
        target.tagName === "INPUT" ||
        target.tagName === "TEXTAREA" ||
        target.tagName === "SELECT")
    ) {
      return;
    }
    // When the success screen is up it owns the keyboard (its own capture-phase
    // listener handles Enter/Space/Esc across the summary/picker/details views);
    // here we only swallow whatever it left unhandled so keys never feed the
    // engine or move focus to the page behind the overlay.
    if (completion() !== undefined) {
      // "Stay" hid the screen but kept its summary. The file behind it is
      // finished, so every key here would be a no-op against a dead engine —
      // Enter/Space bring the same screen back instead of stranding the user
      // (the only ways out used to be a reload or the sidebar). Ignore
      // auto-repeat so a held key doesn't flicker it.
      if (completionHidden() && (e.key === "Enter" || e.key === " ")) {
        e.preventDefault();
        if (!e.repeat) setCompletionHidden(false);
        return;
      }
      e.preventDefault();
      return;
    }
    // Skip line: Ctrl+Enter (Cmd+Enter on mac) — IDE "complete statement /
    // insert line below" muscle memory. Must run BEFORE the modifier bail
    // below, which drops every other modified key. `repeat` is ignored so a
    // held chord doesn't machine-gun through the file — one press, one skip.
    if (
      (e.ctrlKey || e.metaKey) &&
      !e.altKey &&
      !e.shiftKey &&
      e.key === "Enter"
    ) {
      e.preventDefault();
      if (!e.repeat) performSkip(true);
      return;
    }
    // Context panel chords (Alt+I / Alt+←/→ / Alt+D): consumed here, BEFORE
    // the modifier bail below. No setFocus(), no engine call, no profiler
    // stamp — the panel reacts to its own signals.
    if (handleContextHotkey(e)) {
      e.preventDefault();
      return;
    }
    if (e.ctrlKey || e.metaKey || e.altKey) return;
    if (typeof e.key !== "string") return;
    // Only these keys feed the engine; bail before preventDefault/profiling on
    // modifier and navigation keys we don't handle.
    const handled =
      e.key === "Backspace" ||
      e.key === "Enter" ||
      e.key === "Tab" ||
      e.key.length === 1;
    if (!handled) return;

    // Per-keystroke profiling. DEV-ONLY: import.meta.env.DEV is a build-time
    // literal, so in production this is `null` and the whole keystrokeProfiler
    // reference sits in a dead branch — the module is tree-shaken out entirely
    // (no window.__codeProfiler, no observers, no cost). Each stamp?.stage()
    // splits the handler so we can see *which* stage spikes — see profiler.ts.
    const stamp = import.meta.env.DEV ? keystrokeProfiler.start(e.key) : null;
    const now = performance.now();
    let outcome: CodeKeyOutcome;
    if (e.key === "Backspace") {
      outcome = engine.handleBackspace(now);
    } else if (e.key === "Enter") {
      outcome = engine.handleEnter(now);
    } else if (e.key === "Tab") {
      // Tab fills whitespace in one press: one indent level of leading
      // indentation (4 spaces in Python, 2 in 2-space langs, or a real \t), or
      // a mid-line alignment gap (e.g. gofmt struct column padding) up to the
      // next token — instead of forcing the user to press space N times.
      outcome = engine.handleTab(now);
    } else {
      outcome = engine.handleChar(e.key, now);
    }
    stamp?.stage("handle");
    // Typing sounds, master semantics (test-ui afterAnyTestInput): click on an
    // accepted keystroke; error REPLACES click on a wrong one — unless the
    // error sound is off, then wrong input clicks too. Fire-and-forget: the
    // only awaited work (sample-pack init/load) defers to a microtask that
    // runs after this handler and the synchronous render flush, so the
    // keystroke budget is untouched. e.code feeds the note-mode packs' pitch
    // mapping. "ignored" outcomes (done, caret past line end) stay silent.
    if (outcome === "correct") {
      void SoundController.playClick(e.code);
    } else if (outcome === "incorrect") {
      if (getConfig.playSoundOnError === "off") {
        void SoundController.playClick(e.code);
      } else {
        void SoundController.playError();
      }
    }
    stamp?.stage("sound");
    e.preventDefault();
    // Enter focus mode: typing hides the surrounding chrome (sidebar, header
    // nav, footer links) so only the code, top stats, and bottom shortcuts
    // remain. A mouse move / tap (listeners below) brings everything back.
    setFocus(true);
    stamp?.stage("focus");
    const next = engine.getState();
    stamp?.stage("getState");
    // Solid store writes flush effects synchronously here, so this stage
    // captures the full re-render (caret sync, char restyle, centering).
    setState(reconcile(next));
    stamp?.stage("render");
    pushSession(next.stats);
    stamp?.stage("session");
    maybeCreditProgress(next);
    stamp?.stage("credit");
    stamp?.end();
  };

  const handleOpenFile = (file: CodebaseManifestFile): void => {
    // A deliberate choice — a later login merge must not re-pick over it, even
    // though the user hasn't typed a character yet.
    sessionTouched = true;
    void openFile(file, { resume: true });
  };
  const handleEnqueue = (file: CodebaseManifestFile): void => {
    const q = enqueue(language(), codebase(), file.fileId, progress());
    setQueue({ ...q });
    queueCodeProgressSync();
  };
  const handleRemove = (fileId: string): void => {
    const q = removeFromQueue(language(), codebase(), fileId);
    setQueue({ ...q });
    queueCodeProgressSync();
  };
  /** Retype a file from the start. Monotonic crediting keeps score + completed
   *  unchanged; only the live session (and the file top-bar) update. */
  const handleRetype = (fileId: string): void => {
    const f = manifest()?.files.find((x) => x.fileId === fileId);
    sessionTouched = true;
    if (f !== undefined) void openFile(f, { resume: false });
  };
  /** Choose the active bundle (null = explicit free play) for this project.
   *  setActiveBundle persists locally; the sync ride-along is scheduled here
   *  (the state module can't import sync — see states/code-bundle.ts). */
  const handleSelectBundle = (id: string | null): void => {
    setActiveBundle(language(), codebase(), id);
    queueCodeProgressSync();
  };
  /** Select a bundle and jump into it: its next incomplete member, else (all
   *  done — a practice retype) its first file, skipping the file just typed so
   *  re-selecting a bundle can't loop back into the same file. Dismisses the
   *  success screen. Completed targets reopen from scratch (a full retype, not
   *  a resume pinned at the end); crediting is monotonic so nothing double-
   *  counts. */
  const handleTypeBundle = (id: string): void => {
    const m = manifest();
    const b = bundles().find((x) => x.id === id);
    if (m === undefined || b === undefined) return;
    sessionTouched = true;
    handleSelectBundle(id);
    dismissCompletion();
    const target =
      getNextBundleFile(b, m, progress(), includeTests()) ??
      firstBundleFile(b, m, includeTests(), selectedFileId());
    if (target !== undefined) {
      const alreadyCompleted =
        progress()?.files[target.fileId]?.completed === true;
      void openFile(target, { resume: !alreadyCompleted });
    }
  };
  /** From the celebration: make `id` active and advance into it. */
  const handleStartNextBundle = (id: string): void => {
    handleSelectBundle(id);
    handleNext();
  };
  // Bundle whose full-screen information pane (BundleBrowser) is open —
  // requested from the sidebar selector's info affordance. Never shown on top
  // of the completion screen (that screen hosts its own details view).
  const [browserBundleId, setBrowserBundleId] = createSignal<string>();
  const browserBundle = (): CodeBundle | undefined =>
    bundles().find((b) => b.id === browserBundleId());
  const handleShowBundleDetails = (id: string): void => {
    // Gate on what's VISIBLE, not on whether a summary exists: after "Stay" the
    // summary is still held (Enter re-opens it) but nothing is on screen, so the
    // sidebar's info affordance must keep working.
    if (visibleCompletion() !== undefined) return;
    setBrowserBundleId(id);
  };

  // Codebase TOKEN completion — the primary scoring dimension shown on the
  // completion screen (compared against the token baseline `openCodebasePct`).
  const projectPct = (): number => {
    const p = progress();
    return p !== undefined ? tokenPercent(p) : 0;
  };

  // Top progress bars (three distinct metrics):
  //  1. current FILE by tokens, 2. current PROJECT by lines, 3. LANGUAGE by lines.
  const filePct = (): number =>
    state.stats.totalTokens > 0
      ? Math.round((state.stats.typedTokens / state.stats.totalTokens) * 100)
      : 0;
  const projectLinePct = (): number => {
    const p = progress();
    return p !== undefined ? linePercent(p) : 0;
  };
  const languageLinePct = (): number => {
    // Read progress() as a dependency so this recomputes when the codebase
    // progress changes (languageLinePercent reads localStorage, not a signal).
    const lang = progress()?.language ?? language();
    return languageLinePercent(
      lang,
      CODE_PROJECTS.filter((p) => p.language === lang).map((p) => p.codebase),
    );
  };

  /**
   * Load the manifest/progress/queue and open the first/queue-head file for the
   * current project. Re-runnable on project switch; a stale-load guard (loadSeq)
   * bails after each await if a newer load has started.
   */
  const loadProject = async (): Promise<void> => {
    const seq = ++loadSeq;
    lastCreditedChunkCount = 0;
    sessionTouched = false;
    // A project switch ends the session run and dismisses any open screen.
    resetFileStreak();
    dismissCompletion();
    try {
      const lang = language();
      const cb = codebase();
      // Bundles load alongside the manifest (both behind the same staleness
      // guard); getBundles never rejects — no bundles is just [].
      const [loadedManifest, loadedBundles] = await Promise.all([
        getManifest(lang, cb),
        getBundles(lang, cb),
      ]);
      if (seq !== loadSeq) return;
      setManifest(loadedManifest);
      setBundles(loadedBundles);
      const loaded = getProgress(lang, cb, loadedManifest);
      setProgress(loaded);

      // First open of a bundled project: default to the most relevant bundle
      // (bundles[0] — array order IS relevancy) as a session-only IMPLICIT
      // choice. Only when the user has never chosen (absent key; an explicit
      // free-play null sticks) and the project is untouched (returning users
      // keep their own flow). Never persisted — see implicitBundleId.
      setImplicitBundleId(undefined);
      const firstBundle = loadedBundles[0];
      if (
        firstBundle !== undefined &&
        activeBundleIdFor(lang, cb) === undefined &&
        !hasProgress(loaded)
      ) {
        setImplicitBundleId(firstBundle.id);
      }

      // The active bundle's next member steers the auto-filled queue and the
      // first-open fallback so a bundle-led session opens IN the bundle.
      const explicitId = activeBundleIdFor(lang, cb);
      const activeId =
        explicitId !== undefined ? explicitId : implicitBundleId();
      const active =
        typeof activeId === "string"
          ? loadedBundles.find((b) => b.id === activeId)
          : undefined;
      const preferred =
        active !== undefined
          ? getNextBundleFile(active, loadedManifest, loaded, includeTests())
          : undefined;

      // A file the user started but never finished outranks everything: it is
      // the only candidate backed by real, unfinished work. The queue head, by
      // contrast, is frequently just ensureQueueHasNext's auto-fill, and the
      // costs are asymmetric — opening the resume target when the user wanted
      // the queue head is visible and one click to undo, while the reverse
      // silently orphans half-typed work with nothing on screen to hint at it.
      const resumeTarget = resumeTargetFor(loadedManifest, loaded);

      const q = ensureQueueHasNext(
        lang,
        cb,
        loadedManifest,
        loaded,
        includeTests(),
        // Only consulted for an EMPTY queue (see ensureQueueHasNext), where it
        // keeps the auto-filled head agreeing with what we actually open. A
        // non-empty queue is never reordered — it stays the user's list.
        resumeTarget ?? preferred,
      );
      setQueue({ ...q });

      const headId = q.fileIds[0];
      // Then the queue head, falling back to the active bundle's next file and
      // the next openable file if the head is missing/stale (e.g. a persisted
      // queue from a previous ingest whose fileIds were re-numbered) so a stale
      // queue can't dead-end load.
      const first =
        resumeTarget ??
        (headId !== undefined
          ? loadedManifest.files.find((f) => f.fileId === headId)
          : undefined) ??
        preferred ??
        getNextFile(loadedManifest, loaded, includeTests());
      if (first === undefined) {
        // No next file. openNextOrComplete re-checks progress: it only claims the
        // codebase is complete (loop back to the first file for practice) when
        // every file is genuinely done; if some file is still incomplete it opens
        // that instead, and it returns false only when there are no typeable files
        // at all — then we show the hard error. Don't dead-end on a blank screen.
        if (!openNextOrComplete(loadedManifest)) {
          setError("This codebase has no typeable files yet.");
        }
        return;
      }
      await openFile(first, { resume: true });
      if (seq !== loadSeq) return;
    } catch (e) {
      setError(e instanceof Error ? e.message : "Failed to load codebase.");
    }
  };

  /**
   * A server progress document just merged into localStorage (login, or a later
   * sync). The file pick ran once at boot, BEFORE auth resolved, so on a fresh
   * browser or a second machine it chose from an empty local store — re-pick
   * now that the real progress is here.
   *
   * Strictly a no-op unless the session is untouched: nothing here may interrupt
   * a run, or steal a file the user opened and is reading.
   */
  const onServerProgressMerged = async (): Promise<void> => {
    // Follow the in-flight load rather than competing with it.
    await currentLoad;
    if (sessionTouched) return;
    if ((engine?.getState().stats.totalKeystrokes ?? 0) > 0) return;
    // Gate on the summary EXISTING, not on it being visible: after "Stay" the
    // screen is hidden but Enter brings the same one back.
    if (completion() !== undefined) return;
    const m = manifest();
    if (m === undefined) return; // the initial load failed or never ran
    const seq = loadSeq;
    const lang = language();
    const cb = codebase();
    const merged = getProgress(lang, cb, m);
    setProgress({ ...merged });
    const b = activeBundle();
    const bundleNext =
      b !== undefined
        ? getNextBundleFile(b, m, merged, includeTests())
        : undefined;
    const resumeTarget = resumeTargetFor(m, merged);
    setQueue({
      ...ensureQueueHasNext(
        lang,
        cb,
        m,
        merged,
        includeTests(),
        resumeTarget ?? bundleNext,
      ),
    });
    // A project switch (or another load) started while we awaited.
    if (seq !== loadSeq) return;
    if (
      resumeTarget !== undefined &&
      resumeTarget.fileId !== selectedFileId()
    ) {
      await openFile(resumeTarget, { resume: true });
    }
  };

  onMount(() => {
    currentLoad = loadProject();
    void currentLoad;
    // `?ctx=on|off` opens/closes the context panel (persisted, like the rail
    // button). The code page has no urlParamsSchema, so read it here.
    applyContextUrlParam();

    // Per-keystroke profiling. Splits each keydown into handler stages (User
    // Timing) and folds in the Event Timing processing/presentation split and
    // Long Animation Frame attribution. Active in dev or via ?profile=1; the
    // raw data + aggregates are on window.__codeProfiler. See profiler.ts and
    // scripts/code-typing-profile.mjs.
    if (import.meta.env.DEV) keystrokeProfiler.init();

    // Preload the configured sound packs (howler module + samples) off the
    // keystroke path, so the first click isn't silent while they fetch.
    if (
      getConfig.playSoundOnClick !== "off" ||
      getConfig.playSoundOnError !== "off"
    ) {
      void SoundController.init();
    }

    window.addEventListener("keydown", onKeyDown);
    // Reveal the chrome again on any pointer activity. pointerdown covers a
    // mouse click and a touch/tap (tablets); mousemove covers nudging the
    // mouse. setFocus(false) is a no-op when already false (signal equality),
    // so the high-frequency mousemove handler stays cheap.
    const revealUi = (): void => {
      setFocus(false);
    };
    window.addEventListener("mousemove", revealUi, { passive: true });
    window.addEventListener("pointerdown", revealUi, { passive: true });
    // The engine clock only advances on keystrokes; tick it so the HUD's
    // time/tpm flow continuously during a run. Elapsed stops moving on its own
    // once the clock idles or the file is done, so the guards below stop the
    // pushes without needing to know which of those happened.
    const hudTicker = window.setInterval(() => {
      if (engine === undefined) return;
      // Sampled BEFORE pushSession, which updates hudRunning itself — reading
      // it afterwards would always find the new value and the edge below could
      // never fire.
      const wasRunning = hudRunning;
      const s = engine.tick(performance.now());
      const running = engine.isRunning();
      // The running flag must be pushed on its own: at the idle boundary
      // elapsedMs stops changing, and without this the colon would keep
      // blinking on a halted clock instead of handing over to the paused pulse.
      if (s.elapsedMs !== hudElapsedMs || running !== wasRunning) {
        pushSession(s);
      }
      // The running -> idle edge: the value is final until the user types
      // again, which makes it the one moment where a backend push is both
      // cheap and maximally useful (and it is ≥10s apart by construction).
      if (!running && wasRunning) flushTime({ sync: true });
      hudRunning = running;
    }, 100);
    // Persist time periodically so a crash / kill / discarded tab loses at most
    // TIME_FLUSH_MS. Local only — a 5s sync would be 720 requests/hour on its
    // own, well past the 500/hour limit.
    const timeFlusher = window.setInterval(() => flushTime(), TIME_FLUSH_MS);
    // Attention demonstrably left: park the clock rather than letting it bank
    // the 10s idle tail.
    const onHide = (): void => {
      if (document.visibilityState !== "hidden") return;
      engine?.pauseClock(performance.now());
      // requestAnimationFrame does NOT fire in a hidden tab, so a mid-file
      // chunk credit deferred by maybeCreditProgress would otherwise sit
      // unwritten until the user returns — or be lost if the tab is discarded.
      flushPendingCredit();
      flushTime({ sync: true });
      if (engine !== undefined) pushSession(engine.getState().stats);
    };
    document.addEventListener("visibilitychange", onHide);
    // pagehide, not beforeunload: bfcache-friendly and it actually fires on
    // mobile. No sync — a debounced fetch cannot complete during unload, while
    // the localStorage write is synchronous and does.
    const onPageHide = (): void => {
      engine?.pauseClock(performance.now());
      flushPendingCredit();
      flushTime();
    };
    window.addEventListener("pagehide", onPageHide);
    onCleanup(() => {
      window.clearInterval(hudTicker);
      window.clearInterval(timeFlusher);
      window.removeEventListener("keydown", onKeyDown);
      window.removeEventListener("mousemove", revealUi);
      window.removeEventListener("pointerdown", revealUi);
      document.removeEventListener("visibilitychange", onHide);
      window.removeEventListener("pagehide", onPageHide);
      // Persist any chunk credit deferred to the next frame before unmount drops
      // the rAF (otherwise the last completed chunk wouldn't be saved).
      flushPendingCredit();
      flushTime();
      // Don't leave the chrome hidden after navigating away from /code.
      setFocus(false);
      setCodeSession(undefined);
    });
  });

  // Leaving /code parks the clock. This component is mounted once at boot and
  // NEVER unmounts — navigating away only detaches the DOM node, and the header
  // keeps rendering this session on every page — so without this, reading the
  // settings page for an hour is the same bug as leaving the tab hidden.
  createEffect(
    on(
      getActivePage,
      (page) => {
        if (page === "code" || engine === undefined) return;
        engine.pauseClock(performance.now());
        flushPendingCredit();
        flushTime({ sync: true });
        pushSession(engine.getState().stats);
      },
      { defer: true },
    ),
  );

  // A server progress doc merged in (login / later sync) — re-pick the file if
  // the session is still untouched. See onServerProgressMerged.
  createEffect(
    on(
      codeProgressRevision,
      () => {
        void onServerProgressMerged();
      },
      { defer: true },
    ),
  );

  // Reload manifest/progress/queue/first-file when the shared project changes.
  createEffect(
    on(
      project,
      () => {
        currentLoad = loadProject();
        void currentLoad;
      },
      { defer: true },
    ),
  );

  return (
    <>
      <CodeProgressBars
        file={filePct()}
        project={projectLinePct()}
        language={languageLinePct()}
      />
      <Show
        when={ready() && fileData()}
        fallback={
          <div class="grid h-full place-items-center text-sub">
            {error() ?? "Loading codebase…"}
          </div>
        }
      >
        {(file) => (
          <CodePage
            manifest={manifest()}
            selectedFileId={selectedFileId()}
            progress={progress()}
            // The live engine stats store NODE (not a copy), threaded by
            // reference to the sidebar's "current file" panel so only the changed
            // leaves re-render per keystroke. Don't spread/destructure it on the
            // way down or fine-grained reactivity breaks (re-renders the panel).
            currentFile={state.stats}
            queue={queue()}
            bundles={bundles()}
            bundleProgress={bundleProgressList()}
            activeBundleId={effectiveBundleId()}
            includeTests={includeTests()}
            onOpenFile={handleOpenFile}
            onEnqueueFile={handleEnqueue}
            onRemoveFromQueue={handleRemove}
            onAdvance={advanceToNext}
            onRetypeFile={handleRetype}
            onSelectBundle={handleSelectBundle}
            onTypeBundle={handleTypeBundle}
            onShowBundleDetails={handleShowBundleDetails}
            // The context panel reads the same store NODE (by reference) and
            // subscribes only to line-identity leaves + caretSegmentIndex.
            contextPanel={() => (
              <ContextPanel
                file={file()}
                state={state}
                meta={{
                  language: language(),
                  codebase: codebase(),
                  fileId: file().fileId,
                  path: file().original.path,
                }}
              />
            )}
          >
            <CodeView
              file={file()}
              state={state}
              onSkipLine={() => performSkip(false)}
            />
          </CodePage>
        )}
      </Show>
      <Show when={visibleCompletion() === undefined && browserBundle()}>
        {(b) => (
          <BundleBrowser
            bundle={b()}
            manifest={manifest()}
            progress={progress()}
            includeTests={includeTests()}
            onType={(id) => {
              setBrowserBundleId(undefined);
              handleTypeBundle(id);
            }}
            onClose={() => setBrowserBundleId(undefined)}
          />
        )}
      </Show>
      <Show when={visibleCompletion()}>
        {(summary) => (
          <CodeCompletionScreen
            summary={summary()}
            bundles={bundles()}
            bundleProgress={bundleProgressList()}
            manifest={manifest()}
            progress={progress()}
            includeTests={includeTests()}
            activeBundleId={effectiveBundleId()}
            liveNextFiles={nextPreview()}
            onNext={handleNext}
            onStay={() => setCompletionHidden(true)}
            onSelectBundle={handleSelectBundle}
            onTypeBundle={handleTypeBundle}
            onStartNextBundle={handleStartNextBundle}
          />
        )}
      </Show>
    </>
  );
}

export default CodeTrainer;
