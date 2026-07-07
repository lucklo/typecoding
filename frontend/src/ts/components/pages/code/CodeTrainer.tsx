// SPDX-License-Identifier: AGPL-3.0-only
import {
  CodebaseManifest,
  CodebaseManifestFile,
  CodebaseProgress,
  CodeFile,
  CodeQueue as CodeQueueData,
} from "@monkeytype/schemas/codebases";
import {
  JSXElement,
  Show,
  createEffect,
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
  getCatalog,
  getFile,
  getManifest,
  getNextFile,
} from "../../../controllers/codebase-controller";
import { applyCodeCompletionReward } from "../../../db";
import { project } from "../../../states/code-project";
import { setCodeSession } from "../../../states/code-session";
import { getActivePage, isAuthenticated } from "../../../states/core";
import { showSuccessNotification } from "../../../states/notifications";
import { getSnapshot } from "../../../states/snapshot";
import { setFocus } from "../../../states/test";
import { CodeEngine } from "../../../test/code/engine";
import * as keystrokeProfiler from "../../../test/code/profiler";
import {
  backfillTotals,
  creditFile,
  getProgress,
  languageLinePercent,
  languageLineTotals,
  languageTokenPercent,
  linePercent,
  recordHistory,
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
  awardCompletion,
  pushHistory,
  queueCodeProgressSync,
} from "../../../test/code/sync";
import { CodeEngineState } from "../../../test/code/types";
import { getLevelFromTotalXp, getXpDetails } from "../../../utils/levels";
import { CodeView } from "../../test/code/CodeView";
import {
  CodeCompletionScreen,
  CodeCompletionSummary,
} from "./CodeCompletionScreen";
import { CodePage } from "./CodePage";
import { CodeProgressBars } from "./CodeProgressBars";

/** Empty engine state used to initialise/reset the store between files. */
function emptyState(): CodeEngineState {
  return {
    activeChunkIndex: 0,
    activeLineIndex: 0,
    caretCharIndex: 0,
    status: {},
    completedChunks: [],
    done: false,
    stats: {
      typedTokens: 0,
      totalTokens: 0,
      typedLines: 0,
      totalLines: 0,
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
  // The completion success screen: set on file `done`, gates auto-advance.
  const [completion, setCompletion] = createSignal<CodeCompletionSummary>();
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
  // Monotonic load token: a rapid project re-switch bumps this so a stale
  // in-flight loadProject bails after its awaits instead of clobbering state.
  let loadSeq = 0;

  /** Publish the live session stats to the global header HUD. */
  const pushSession = (s: CodeEngineState["stats"]): void => {
    setCodeSession({
      typedTokens: s.typedTokens,
      typedLines: s.typedLines,
      accuracy: s.accuracy,
      elapsedMs: s.elapsedMs,
    });
  };

  /** Tear down the current engine and open `file`, resuming at its saved chunk. */
  const openFile = async (
    file: CodebaseManifestFile,
    opts?: { resume?: boolean },
  ): Promise<void> => {
    // Land any deferred credit for the outgoing file before we read progress()
    // for the new file's resume point / score baselines.
    flushPendingCredit();
    const resume = opts?.resume ?? true;
    const lang = language();
    const cb = codebase();
    const m = manifest();
    try {
      const data = await getFile(lang, cb, file.fileId);
      const prog =
        progress() ?? (m !== undefined ? getProgress(lang, cb, m) : undefined);
      const startChunkIndex =
        resume && prog !== undefined
          ? (prog.files[file.fileId]?.resumeChunkIndex ?? 0)
          : 0;

      // Reset the store BEFORE swapping the file so reconcile has no stale keys
      // and the renderer's <For> over chunks rebuilds against the new file.
      setState(reconcile(emptyState()));
      engine = new CodeEngine(data, { startChunkIndex });
      activeFile = file;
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

  const openNextOrComplete = (m: CodebaseManifest): boolean => {
    const next = getNextFile(m, progress(), includeTests());
    if (next !== undefined) {
      // Not actually done — an unresolved/stale target sent us here. Open the
      // next incomplete file without any "completed everything" message.
      void openFile(next, { resume: true });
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
   * allowed; scoring stays monotonic). Undefined past the last file.
   */
  const nextInSequenceAfter = (
    afterOrder: number,
  ): CodebaseManifestFile | undefined => {
    const m = manifest();
    if (m === undefined) return undefined;
    return [...m.files]
      .filter(
        (f) => f.order > afterOrder && (includeTests() || f.isTest !== true),
      )
      .sort((a, b) => a.order - b.order)[0];
  };

  /** Move on from the current file (completed or skipped) to the next one. */
  const advanceToNext = (): void => {
    const lang = language();
    const cb = codebase();
    const m = manifest();
    if (m === undefined) return;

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
      // The next file in sequence after the selected one, else the first
      // still-incomplete file. Enqueue it so the active file stays the head.
      target =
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
    setCompletion(undefined);
    advanceToNext();
  };

  const splitPath = (path: string): { dir: string; name: string } => {
    const i = path.lastIndexOf("/");
    return i >= 0
      ? { dir: path.slice(0, i + 1), name: path.slice(i + 1) }
      : { dir: "", name: path };
  };

  /** Up to 3 upcoming files (queue, else next-in-sequence) for the screen. */
  const nextPreview = (): { name: string; dir: string }[] => {
    const m = manifest();
    if (m === undefined) return [];
    const ids = getQueue(language(), codebase())
      .fileIds.filter((id) => id !== activeFile?.fileId)
      .slice(0, 3);
    let list = ids;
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
  const onFileDone = (next: CodeEngineState): void => {
    if (activeFile === undefined) return;
    const lang = language();
    const cb = codebase();
    const file = activeFile;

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
      timestamp: Date.now(),
    };
    recordHistory(entry);
    pushHistory([entry]);

    const streak = bumpFileStreak(Date.now());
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
    // until the server confirms the daily-streak bonus).
    const base = Math.round(tokens + lines * 2);
    const accuracyMult = 0.5 + 0.5 * (acc / 100);
    const fsMult = fileStreakMultiplier(streak);
    const estXp = retypeNoCredit
      ? 0
      : Math.max(0, Math.round(base * accuracyMult * fsMult));
    const xpBefore = getSnapshot()?.xp ?? 0;
    const levelBefore = getLevelFromTotalXp(xpBefore);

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
        breakdown: {
          base,
          accuracyMult,
          fileStreakMult: fsMult,
          dailyStreakMult: 1,
        },
        levelBefore,
        levelAfter: getLevelFromTotalXp(xpBefore + estXp),
        leveledUp: getLevelFromTotalXp(xpBefore + estXp) > levelBefore,
        progressPercent: getXpDetails(xpBefore + estXp).levelProgressPercent,
      },
      fileStreak: streak,
      dailyStreak: undefined,
      nextFiles: nextPreview(),
      // Nothing to persist for a retype (already credited); otherwise the award
      // call below flips this to true once the server confirms.
      persisted: retypeNoCredit,
      signedIn: isAuthenticated(),
      alreadyCredited: retypeNoCredit,
    });

    void awardCompletion({
      language: lang,
      codebase: cb,
      fileId: file.fileId,
      tokens,
      lines,
      accuracy: acc,
      seconds,
      fileStreak: streak,
    }).then((award) => {
      if (award === null) return; // signed out / failed → keep the local estimate
      applyCodeCompletionReward(award.xpGained, award.dailyStreak);
      const levelAfter = getLevelFromTotalXp(xpBefore + award.xpGained);
      setCompletion((prev) =>
        prev === undefined
          ? prev
          : {
              ...prev,
              xp: {
                gained: award.xpGained,
                breakdown: award.breakdown,
                levelBefore,
                levelAfter,
                leveledUp: levelAfter > levelBefore,
                progressPercent: getXpDetails(xpBefore + award.xpGained)
                  .levelProgressPercent,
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
  };
  let pendingCreditArgs: CreditArgs | undefined;
  let pendingCreditRaf: number | undefined;

  const creditNow = (a: CreditArgs): void => {
    const updated = creditFile(a.lang, a.cb, a.file.fileId, {
      tokens: a.next.stats.typedTokens,
      lines: a.next.stats.typedLines,
      totalTokens: a.next.stats.totalTokens,
      totalLines: a.next.stats.totalLines,
      chunksCompleted: a.next.completedChunks.length,
      resumeChunkIndex: a.next.done ? a.fileChunks : a.next.activeChunkIndex,
    });
    setProgress(updated);
    queueCodeProgressSync();
    if (a.next.done && !firedFileDone) {
      firedFileDone = true;
      onFileDone(a.next);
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
    // When the success screen is up it owns the keyboard: Enter/Space advance,
    // Escape dismisses; everything else is swallowed (don't feed the engine or
    // let keys like Tab move focus to the page behind the overlay).
    if (completion() !== undefined) {
      e.preventDefault();
      if (e.key === "Enter" || e.key === " ") {
        handleNext();
      } else if (e.key === "Escape") {
        setCompletion(undefined);
      }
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
    if (e.key === "Backspace") {
      engine.handleBackspace(now);
    } else if (e.key === "Enter") {
      engine.handleEnter(now);
    } else if (e.key === "Tab") {
      // Tab fills whitespace in one press: one indent level of leading
      // indentation (4 spaces in Python, 2 in 2-space langs, or a real \t), or
      // a mid-line alignment gap (e.g. gofmt struct column padding) up to the
      // next token — instead of forcing the user to press space N times.
      engine.handleTab(now);
    } else {
      engine.handleChar(e.key, now);
    }
    stamp?.stage("handle");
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
    if (f !== undefined) void openFile(f, { resume: false });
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
    // A project switch ends the session run and dismisses any open screen.
    resetFileStreak();
    setCompletion(undefined);
    try {
      const lang = language();
      const cb = codebase();
      const loadedManifest = await getManifest(lang, cb);
      if (seq !== loadSeq) return;
      setManifest(loadedManifest);
      const loaded = getProgress(lang, cb, loadedManifest);
      setProgress(loaded);

      const q = ensureQueueHasNext(
        lang,
        cb,
        loadedManifest,
        loaded,
        includeTests(),
      );
      setQueue({ ...q });

      const headId = q.fileIds[0];
      // Prefer the queue head, but fall back to the next openable file if the
      // head is missing/stale (e.g. a persisted queue from a previous ingest
      // whose fileIds were re-numbered) so a stale queue can't dead-end load.
      const first =
        (headId !== undefined
          ? loadedManifest.files.find((f) => f.fileId === headId)
          : undefined) ?? getNextFile(loadedManifest, loaded, includeTests());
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

  onMount(() => {
    void loadProject();

    // Per-keystroke profiling. Splits each keydown into handler stages (User
    // Timing) and folds in the Event Timing processing/presentation split and
    // Long Animation Frame attribution. Active in dev or via ?profile=1; the
    // raw data + aggregates are on window.__codeProfiler. See profiler.ts and
    // scripts/code-typing-profile.mjs.
    if (import.meta.env.DEV) keystrokeProfiler.init();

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
    onCleanup(() => {
      window.removeEventListener("keydown", onKeyDown);
      window.removeEventListener("mousemove", revealUi);
      window.removeEventListener("pointerdown", revealUi);
      // Persist any chunk credit deferred to the next frame before unmount drops
      // the rAF (otherwise the last completed chunk wouldn't be saved).
      flushPendingCredit();
      // Don't leave the chrome hidden after navigating away from /code.
      setFocus(false);
      setCodeSession(undefined);
    });
  });

  // Reload manifest/progress/queue/first-file when the shared project changes.
  createEffect(
    on(
      project,
      () => {
        void loadProject();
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
            onOpenFile={handleOpenFile}
            onEnqueueFile={handleEnqueue}
            onRemoveFromQueue={handleRemove}
            onAdvance={advanceToNext}
            onRetypeFile={handleRetype}
          >
            <CodeView file={file()} state={state} />
          </CodePage>
        )}
      </Show>
      <Show when={completion()}>
        {(summary) => (
          <CodeCompletionScreen
            summary={summary()}
            onNext={handleNext}
            onStay={() => setCompletion(undefined)}
          />
        )}
      </Show>
    </>
  );
}

export default CodeTrainer;
