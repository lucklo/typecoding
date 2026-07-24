// SPDX-License-Identifier: AGPL-3.0-only
import {
  CodeBundle,
  CodeXpBreakdown,
  CodebaseManifest,
  CodebaseProgress,
} from "@monkeytype/schemas/codebases";
import {
  For,
  JSXElement,
  Show,
  createMemo,
  createSignal,
  onCleanup,
  onMount,
} from "solid-js";

import { BundleProgress } from "../../../test/code/bundle-progress";
import { fileStreakMultiplier } from "../../../test/code/streak";
import { cn } from "../../../utils/cn";
import { Anime } from "../../common/anime";
import { Fa } from "../../common/Fa";
import { LanguageIcon } from "../../common/LanguageIcon";
import { Bar } from "./Bar";
import { BUNDLE_EXPLAINER, BundleCard } from "./BundleCard";
import { BundleDetails } from "./BundleDetails";
import { PunchNumber } from "./PunchNumber";

/** Everything the success screen renders, assembled by CodeTrainer on completion. */
export type CodeCompletionSummary = {
  fileName: string;
  fileDir: string;
  githubUrl?: string;
  /** Which language + codebase (project) the completed file belongs to. */
  language: string; // id, e.g. "python"
  languageLabel: string; // pretty, e.g. "Python"
  codebase: string; // slug / project name, e.g. "fastapi"
  stats: {
    accuracy: number; // 0..100
    seconds: number;
    tokens: number;
    lines: number;
    tokensPerMin: number;
  };
  /**
   * How the run finished. "skipped" = below the 90%-of-lines completion
   * threshold — the file advanced the queue but was NOT recorded completed
   * (the headline + a badge say so explicitly).
   */
  finish: {
    status: "completed" | "skipped";
    typedLines: number;
    totalLines: number;
    skippedLines: number;
    /** % of code lines actually typed (0..100) */
    pctTyped: number;
  };
  score: {
    codebasePct: number; // after, 0..100
    codebasePctDelta: number;
    filesCompleted: number;
    languagePct: number; // after, 0..100
    languagePctDelta: number;
  };
  /**
   * Lines-of-code progress (post-credit) for the codebase (project) and the
   * whole language. `*Typed` = cumulative LoC typed; `*Total` = LoC in the whole
   * codebase/language (0 if unknown → % hidden); `*Delta` = LoC this file added
   * (drives the precise +% gain).
   */
  loc: {
    projectTyped: number;
    projectTotal: number;
    projectDelta: number;
    languageTyped: number;
    languageTotal: number;
    languageDelta: number;
  };
  xp?: {
    /** NET XP applied (earned − skip penalty − prior partial); may be negative */
    gained: number;
    /** flat skip penalty charged (0 = no skips; drives the penalty row) */
    penalty: number;
    /** partial XP previously paid for this file, deducted on the upgrade */
    priorPartialXp: number;
    /** upgrade retype awaiting the server's exact prior-partial deduction */
    upgradePending: boolean;
    breakdown: CodeXpBreakdown;
    levelBefore: number;
    levelAfter: number;
    leveledUp: boolean;
    progressPercent: number; // 0..100 within the new level
  };
  fileStreak: number;
  dailyStreak?: number;
  nextFiles: { name: string; dir: string }[];
  /** true => XP was persisted to the profile server-side; false => local estimate */
  persisted: boolean;
  /** whether the user is signed in (drives the "not saved" hint wording) */
  signedIn: boolean;
  /**
   * true => this file's XP was already credited (a retype); the XP block shows
   * an "already earned" note instead of "+0 XP" + breakdown.
   */
  alreadyCredited?: boolean;
  /** Active-bundle strip / celebration data (absent when no bundle is active). */
  bundle?: {
    id: string;
    name: string;
    /** completed / total CODE files (post-credit) */
    filesCompleted: number;
    filesTotal: number;
    pct: number; // 0..100 over code files
    /** code files THIS completion added to the bundle (0 for retypes/tests) */
    filesDelta: number;
    /**
     * The completed file is one of the bundle's TEST members — bonus practice
     * that never advances bundle completion.
     */
    memberIsTest: boolean;
    /** the active bundle was newly completed by this file (celebration) */
    justCompleted: boolean;
  };
  /** names of OTHER bundles this file also newly completed (multi-membership) */
  alsoCompletedBundles?: string[];
  /** the next incomplete bundle to start; present only when celebrating */
  nextBundle?: { id: string; name: string };
  /**
   * One-time bundle completion bonus (present when ≥1 bundle was newly
   * completed). `gained` starts as a local estimate and is patched to the
   * server-confirmed value; mirrors the file XP persisted/alreadyCredited flags.
   */
  bundleXp?: {
    gained: number;
    persisted: boolean;
    alreadyCredited: boolean;
  };
};

const fmtSeconds = (s: number): string =>
  s >= 60
    ? `${Math.floor(s / 60)}m ${Math.round(s % 60)}s`
    : `${s.toFixed(1)}s`;

/** Which face of the card is showing. Both live in the same card, but it widens
 *  for the two-column summary and narrows back to max-w-2xl for the details
 *  prose. */
type View = { kind: "summary" } | { kind: "details"; bundleId: string };

/**
 * Full-screen celebratory takeover shown when a file is completed. Reports the
 * run's stats, the score it added (codebase + language), XP earned with its
 * breakdown + level, the active streaks, bundle progress (with a celebration
 * when one completes), the ALWAYS-VISIBLE bundle picker (boxes, per spec — no
 * button to reach it), and what's next.
 *
 * LAYOUT: landscape from md (849px) — a full-width header band, then two
 * columns ("this run" left, "what's next" right), then a full-width action row;
 * one column below that. The split is not decoration: stacked, these blocks run
 * ~1300px tall and no laptop viewport can show them, and because the overlay
 * centres its card the overflowing top was unreachable rather than merely
 * off-screen. Two columns plus a compact header band bring it to ~658px, which
 * fits every viewport down to 1280x720 — measured with kubernetes' deepest
 * paths, which wrap the header to two lines. Keep new content balanced across
 * the two columns rather than appending to one, or the screen grows back out of
 * the viewport.
 *
 * CONTRAST: this surface deliberately does NOT use the `sub` colour for text.
 * On the default dark theme `text-sub` measures 2.36:1 against the card and
 * `text-sub/60` only 1.68:1 — under even the 3.0 large-text floor, which on a
 * screen this dense reads as grey-on-grey and is tiring. Secondary text is
 * `text-text/70` (5.1:1), recessive text `text-text/60` (4.2:1), and pure
 * separators `text-text/50`; the values that matter stay full `text-text`
 * (8.8:1). Opacity steps of the FOREGROUND keep the hierarchy while staying
 * theme-agnostic, so this holds on light themes too. Don't reintroduce
 * `text-sub` here.
 *
 * The screen OWNS the keyboard while up
 * (a capture-phase listener; CodeTrainer swallows everything else): summary —
 * Enter/Space advance (or start the next bundle when celebrating), Esc stays;
 * details — Enter types the bundle, Esc goes back.
 */
export function CodeCompletionScreen(props: {
  summary: CodeCompletionSummary;
  bundles: CodeBundle[];
  bundleProgress: BundleProgress[];
  manifest?: CodebaseManifest;
  progress?: CodebaseProgress;
  includeTests: boolean;
  /** LIVE active-bundle id (string) / free play (null) — drives card rings */
  activeBundleId?: string | null;
  /**
   * LIVE "next up" preview — follows the CURRENT selection while the popup is
   * open (picking another bundle updates it to that bundle's next file).
   * Falls back to the frozen summary list when absent.
   */
  liveNextFiles?: { name: string; dir: string }[];
  onNext: () => void;
  onStay: () => void;
  onSelectBundle: (id: string | null) => void;
  onTypeBundle: (id: string) => void;
  onStartNextBundle: (id: string) => void;
}): JSXElement {
  // Punch the numbers in: render 0 first, then the real values one frame later
  // so PunchNumber sees a change and stamps them.
  const [revealed, setRevealed] = createSignal(false);
  onMount(() => requestAnimationFrame(() => setRevealed(true)));
  const v = (value: number): number => (revealed() ? value : 0);

  const s = (): CodeCompletionSummary => props.summary;
  const partial = (): boolean => s().finish.status === "skipped";

  const [view, setView] = createSignal<View>({ kind: "summary" });
  const detailsBundle = (): CodeBundle | undefined => {
    const cur = view();
    if (cur.kind !== "details") return undefined;
    return props.bundles.find((b) => b.id === cur.bundleId);
  };
  const progressFor = (id: string): BundleProgress | undefined =>
    props.bundleProgress.find((bp) => bp.bundleId === id);

  const celebrating = (): boolean => s().bundle?.justCompleted === true;
  /** Primary action: start the next bundle when celebrating, else next file. */
  const primary = (): void => {
    const nb = s().nextBundle;
    if (celebrating() && nb !== undefined) {
      props.onStartNextBundle(nb.id);
    } else {
      props.onNext();
    }
  };

  // Capture-phase so this wins over CodeTrainer's (bubble-phase) listener; only
  // HANDLED keys are consumed — everything else falls through to the trainer,
  // which swallows it while the screen is up.
  const onKeyDown = (e: KeyboardEvent): void => {
    // OS auto-repeat of a held key, or the Ctrl/Cmd+Enter skip chord bleeding
    // past the file boundary (the final skip mounts this screen while the
    // chord is still down), must not trigger screen actions — the user would
    // blow straight past the partial-finish warning / penalty. Only a fresh,
    // unmodified press acts.
    if (
      e.repeat ||
      ((e.ctrlKey || e.metaKey || e.altKey) && e.key === "Enter")
    ) {
      e.preventDefault();
      e.stopPropagation();
      return;
    }
    const cur = view();
    let handled = true;
    if (cur.kind === "summary") {
      if (e.key === "Enter" || e.key === " ") {
        primary();
      } else if (e.key === "Escape") {
        // Mirror the visible esc-labelled action: in the celebration variant
        // that button is "Free play" (select null + stay), otherwise "Stay".
        if (celebrating() && s().nextBundle !== undefined) {
          props.onSelectBundle(null);
        }
        props.onStay();
      } else {
        handled = false;
      }
    } else {
      if (e.key === "Enter") {
        props.onTypeBundle(cur.bundleId);
      } else if (e.key === "Escape") {
        setView({ kind: "summary" });
      } else {
        handled = false;
      }
    }
    if (handled) {
      e.preventDefault();
      e.stopPropagation();
    }
  };
  onMount(() => {
    window.addEventListener("keydown", onKeyDown, { capture: true });
    onCleanup(() => {
      window.removeEventListener("keydown", onKeyDown, { capture: true });
    });
  });

  const tile = (label: string, value: JSXElement): JSXElement => (
    <div class="flex flex-col items-center gap-0.5 rounded-lg bg-bg px-2 py-2 text-center">
      <div class="text-xs text-text/70 uppercase">{label}</div>
      <div class="text-xl font-semibold text-text">{value}</div>
    </div>
  );

  // Incomplete first (relevancy order preserved), completed last — mirrors
  // the sidebar selector so the two pickers read the same.
  const sortedBundles = createMemo<CodeBundle[]>(() => {
    const done: CodeBundle[] = [];
    const open: CodeBundle[] = [];
    for (const b of props.bundles) {
      (progressFor(b.id)?.completed === true ? done : open).push(b);
    }
    return [...open, ...done];
  });
  const [explain, setExplain] = createSignal(false);

  /** The LIVE current bundle — click-selection roams while the popup is up. */
  const liveActive = (): CodeBundle | undefined =>
    typeof props.activeBundleId === "string"
      ? props.bundles.find((b) => b.id === props.activeBundleId)
      : undefined;

  /** Always-visible bundle flow (spec: the popup OFFERS other bundles — never
   *  hidden behind a button). The "continue typing" slot is PERMANENT: it
   *  holds the current bundle (click = unselect), or the whole-project /
   *  free-play row when no bundle is selected. The grid below offers every
   *  OTHER bundle; clicking one moves it up into the slot. */
  const pickerSection = (): JSXElement => (
    <div class="flex flex-col gap-1.5">
      <div class="text-xs text-text/70 uppercase">
        {liveActive() !== undefined
          ? "continue typing your current bundle"
          : "continue typing the whole project"}
      </div>
      <Show
        when={liveActive()}
        fallback={
          <div class="mb-2 flex w-full items-center gap-2 rounded-lg border border-dashed border-main bg-transparent p-3 text-left text-sm text-main">
            <Fa icon="fa-globe" class="shrink-0" fixedWidth />
            <span class="min-w-0 truncate">whole project — free play</span>
          </div>
        }
      >
        {(b) => (
          <button
            type="button"
            class="mb-2 flex w-full cursor-pointer items-center gap-3 rounded-lg bg-bg px-4 py-2.5 text-left ring-1 ring-main"
            title="unselect — switch to free play"
            onClick={() => props.onSelectBundle(null)}
          >
            <Fa icon="fa-layer-group" class="shrink-0 text-main" fixedWidth />
            <span class="min-w-0 truncate text-sm font-medium text-text">
              {b().name}
            </span>
            <span class="min-w-0 flex-1">
              <Bar value={progressFor(b().id)?.pct ?? 0} size="sm" />
            </span>
            <span class="shrink-0 font-mono text-xs text-text/70 tabular-nums">
              {progressFor(b().id)?.codeFilesCompleted ?? 0}/
              {progressFor(b().id)?.codeFilesTotal ?? 0} files
            </span>
            <Show
              when={
                b().id === s().bundle?.id && (s().bundle?.filesDelta ?? 0) > 0
              }
            >
              <span class="flex shrink-0 items-center gap-1 text-xs text-success">
                <Fa icon="fa-arrow-up" fixedWidth />+{s().bundle?.filesDelta}
              </span>
            </Show>
            <Show
              when={
                b().id === s().bundle?.id && s().bundle?.memberIsTest === true
              }
            >
              <span class="shrink-0 text-xs text-text/70">
                test file — bonus practice
              </span>
            </Show>
            <Fa icon="fa-times" class="shrink-0 text-text/70" fixedWidth />
          </button>
        )}
      </Show>
      <div class="flex items-center gap-2">
        <div class="text-xs text-text/70 uppercase">
          {liveActive() !== undefined
            ? "or pick another bundle"
            : "or pick a bundle"}
        </div>
        <button
          type="button"
          class={cn(
            "cursor-pointer bg-transparent px-0.5 text-xs text-text/70 hover:text-text",
            explain() && "text-text",
          )}
          title="what is a bundle?"
          onClick={() => setExplain((e) => !e)}
        >
          <Fa icon="fa-info-circle" fixedWidth />
        </button>
      </div>
      <Show when={explain()}>
        <div class="rounded-lg bg-bg px-3 py-2 text-xs leading-relaxed text-text/80">
          {BUNDLE_EXPLAINER}
        </div>
      </Show>
      {/* Scrolls within the card: projects can curate dozens of bundles.
          15.625rem shows exactly two rows of the 2-col grid (4 bundles) —
          BundleCard is uniform-height, so the cap = 2 cards + gap + p-1 edges.
          p-1/-m-1 keeps card rings from being clipped at the scroll edges.
          The CURRENT bundle is not offered here — it lives in the strip.

          The `min()` gives this list back to the viewport on SHORT screens: it
          is the one block on the screen that already scrolls, so it is the
          right place to absorb pressure rather than letting the whole card
          overflow. Above ~50rem of viewport height nothing changes (the 2-row
          cap wins); below it the list shrinks toward one row + a peek of the
          next, which also signals that it scrolls. */}
      <div class="-m-1 grid max-h-[min(15.625rem,calc(100dvh-34rem))] grid-cols-1 gap-2 overflow-y-auto p-1 sm:grid-cols-2">
        <For
          each={sortedBundles().filter((b) => b.id !== props.activeBundleId)}
        >
          {(bundle) => (
            <BundleCard
              bundle={bundle}
              progress={progressFor(bundle.id)}
              onClick={() => props.onSelectBundle(bundle.id)}
              onInfo={() => setView({ kind: "details", bundleId: bundle.id })}
            />
          )}
        </For>
        {/* free play is a different KIND of choice than the bundle boxes —
            dashed outline, no card background. Offered here only while a
            bundle is selected; otherwise it IS the "continue typing" slot. */}
        <Show when={liveActive()}>
          <button
            type="button"
            class="flex min-w-0 cursor-pointer items-center justify-start gap-2 rounded-lg border border-dashed border-sub/50 bg-transparent p-3 text-left text-sm text-text"
            title="no bundle — type the whole project in its own order"
            onClick={() => props.onSelectBundle(null)}
          >
            <Fa icon="fa-globe" class="shrink-0 text-text/70" fixedWidth />
            <span class="min-w-0 truncate">whole project — free play</span>
          </button>
        </Show>
      </div>
      {/* retyping a completed bundle is fine but earns less — nudge onward */}
      <Show
        when={
          liveActive() !== undefined &&
          progressFor(liveActive()?.id ?? "")?.completed === true
        }
      >
        <div class="mt-1 flex items-start gap-2 rounded-lg bg-main/10 px-3 py-2 text-xs text-main">
          <Fa icon="fa-exclamation-triangle" fixedWidth />
          <span>
            you&apos;ve already completed this bundle — retyping it earns less
            XP. consider picking another bundle, or another project.
          </span>
        </div>
      </Show>
    </div>
  );

  /** Bundle-completion celebration — the progress strip lives in pickerSection.
   *  Lives in the "what's next" column beside the picker it refers to. */
  const celebrationSection = (): JSXElement => (
    <Show when={celebrating() ? s().bundle : undefined}>
      {(b) => (
        <div class="flex flex-col gap-3 rounded-lg bg-success/10 p-4">
          <div class="flex items-center gap-2 text-success">
            <Fa icon="fa-trophy" />
            <span class="text-lg font-semibold">
              Bundle complete — {b().name}
            </span>
          </div>
          <Show when={s().bundleXp}>
            {(bxp) => (
              <Show
                when={!bxp().alreadyCredited}
                fallback={
                  <div class="flex items-center gap-2 text-sm text-text">
                    <Fa icon="fa-check" class="text-success" />
                    bonus already earned
                  </div>
                }
              >
                <div class="flex items-baseline gap-2 text-success">
                  <Fa icon="fa-bolt" />
                  <span class="text-xl font-bold">
                    +<PunchNumber value={v(bxp().gained)} /> XP
                  </span>
                  <span class="text-xs text-text">one-time bonus</span>
                </div>
                <Show when={!bxp().persisted}>
                  <div class="text-xs text-text">
                    {s().signedIn
                      ? "couldn't reach the server — bonus XP not saved"
                      : "sign in to save your bonus XP to your profile"}
                  </div>
                </Show>
              </Show>
            )}
          </Show>
          <Show when={(s().alsoCompletedBundles?.length ?? 0) > 0}>
            <div class="flex flex-wrap items-center gap-2 text-xs text-text">
              also completed:
              <For each={s().alsoCompletedBundles}>
                {(name) => (
                  <span class="rounded bg-bg px-2 py-1 font-mono text-text">
                    {name}
                  </span>
                )}
              </For>
            </div>
          </Show>
        </div>
      )}
    </Show>
  );

  const summaryView = (): JSXElement => (
    // Landscape from md (849px): a full-width header band, two balanced columns
    // — left "this run", right "what's next" — and a full-width action row. The
    // single column below md is the original portrait stack. The split exists so
    // the screen FITS the viewport instead of being clipped: stacked, these
    // blocks run ~1300px tall, which loses its top half on any laptop.
    // min-w-0 on both tracks: the file-path and bundle-name rows truncate, and
    // without it their content would force the tracks wider than the card.
    <div class="grid gap-3 md:grid-cols-2 md:gap-x-6">
      {/* header band — a partial (sub-threshold) finish is unmistakably NOT a
          completion: error-tinted mark, explicit headline + ratio subline.
          Laid out as a row (disc beside the text, not above it) purely to buy
          vertical room; every element of the old centred stack is still here. */}
      <div class="flex min-w-0 flex-col gap-1 md:col-span-2">
        {/* Outcome on the left, PROJECT identity pinned top-right. The project
            used to trail the file path on one shared line, where "…/v1/
            types.go Go / kubernetes" read as one run-on string with no visible
            boundary between file and project. Pinning it to the opposite corner
            makes them two distinct things and hands the entire next line to the
            path, which for a repo like kubernetes is long enough to wrap. */}
        <div class="flex min-w-0 flex-wrap items-center gap-x-3 gap-y-1">
          <div
            class={cn(
              "flex h-10 w-10 shrink-0 items-center justify-center rounded-full text-xl",
              partial()
                ? "bg-error/15 text-error"
                : "bg-success/15 text-success",
            )}
          >
            <Fa icon={partial() ? "fa-forward" : "fa-check"} />
          </div>
          <span class="text-xl font-semibold text-text">
            {partial() ? "File finished — partially typed" : "File complete"}
          </span>
          {/* penalty-gated: a no-credit retype skips lines but charges nothing
              — claiming "penalty applied" there would be false */}
          <Show
            when={
              !partial() &&
              s().finish.skippedLines > 0 &&
              (s().xp?.penalty ?? 0) > 0
            }
          >
            <span class="flex items-center gap-1.5 rounded bg-error/10 px-2 py-1 text-xs text-error">
              <Fa icon="fa-forward" />
              {s().finish.skippedLines}{" "}
              {s().finish.skippedLines === 1 ? "line" : "lines"} skipped —
              penalty applied
            </span>
          </Show>
          <span class="ml-auto flex shrink-0 items-center gap-1.5 rounded-lg bg-bg px-2.5 py-1 text-sm">
            <LanguageIcon language={s().language} class="size-3.5 shrink-0" />
            <span class="text-text/70">{s().languageLabel}</span>
            <span class="text-text/50">/</span>
            <Fa icon="fa-box" class="text-text/70" fixedWidth />
            <span class="font-mono text-text">{s().codebase}</span>
          </span>
        </div>
        {/* The path owns this line outright. It WRAPS rather than truncates —
            deep monorepo paths (kubernetes: staging/src/k8s.io/apimachinery/…)
            do not fit one line at any card width, and a truncated middle hides
            exactly the part that identifies the file. wrap-anywhere only breaks
            when a segment genuinely cannot fit. The directory stays dim and the
            FILENAME is bright + semibold, so the eye lands on the file even
            when the path runs to two lines. pl-13 = the 10-disc + gap-3 above,
            so the path hangs under the headline rather than the icon. */}
        <div class="flex min-w-0 items-baseline gap-1.5 font-mono text-sm md:pl-13">
          <span class="wrap-anywhere text-text/60">{s().fileDir}</span>
          <span class="font-semibold wrap-anywhere text-text">
            {s().fileName}
          </span>
          <Show when={s().githubUrl}>
            <a
              href={s().githubUrl}
              target="_blank"
              rel="noopener"
              class="shrink-0 text-text/70 transition-colors hover:text-text"
              aria-label="open the original file on GitHub"
            >
              <Fa icon="fa-github" variant="brand" fixedWidth />
            </a>
          </Show>
        </div>
        <Show when={partial()}>
          <div class="text-sm text-error md:pl-13">
            {s().finish.typedLines} of {s().finish.totalLines} lines typed (
            {s().finish.pctTyped}%) — below 90%, so this file is{" "}
            <span class="font-semibold">not counted as completed</span>. Reopen
            it later for a full retype to upgrade it.
          </div>
        </Show>
      </div>

      {/* LEFT COLUMN — "this run": what you just did and what it earned. */}
      <div class="flex min-w-0 flex-col gap-3">
        {/* stat tiles — five across only from lg: in a half-width column the
            row has ~490px, so at md they wrap to 3+2 rather than being crushed. */}
        <div class="grid grid-cols-2 gap-2 sm:grid-cols-3 lg:grid-cols-5">
          {tile(
            "accuracy",
            <PunchNumber value={`${v(s().stats.accuracy).toFixed(2)}%`} />,
          )}
          {tile(
            "time",
            <PunchNumber value={fmtSeconds(v(s().stats.seconds))} />,
          )}
          {tile("tokens", <PunchNumber value={v(s().stats.tokens)} />)}
          {tile("lines", <PunchNumber value={v(s().stats.lines)} />)}
          {tile(
            "tok/min",
            <PunchNumber value={Math.round(v(s().stats.tokensPerMin))} />,
          )}
        </div>

        {/* lines of code: cumulative LoC typed + precise completion % of the
            whole codebase / language. Denominators run to millions of lines, so
            the % (and this file's gain) are shown to 4 decimals to stay visible. */}
        <div class="grid gap-2">
          <div class="text-xs text-text/70 uppercase">lines of code</div>
          <LocRow
            label="codebase"
            name={s().codebase}
            typed={s().loc.projectTyped}
            total={s().loc.projectTotal}
            delta={s().loc.projectDelta}
            note={`${s().score.filesCompleted} files done`}
          />
          <LocRow
            label="language"
            name={s().languageLabel}
            typed={s().loc.languageTyped}
            total={s().loc.languageTotal}
            delta={s().loc.languageDelta}
          />
        </div>

        {/* XP — or an "already earned" note when this is an un-credited retype */}
        <Show when={s().alreadyCredited}>
          <div class="flex items-center justify-center gap-2 rounded-lg bg-bg p-4 text-sm text-text/70">
            <Fa icon="fa-check" class="text-success" />
            already earned · retype for practice
          </div>
        </Show>
        <Show when={!s().alreadyCredited && s().xp}>
          {(xp) => (
            <div class="flex flex-col gap-3 rounded-lg bg-bg p-4">
              <div class="flex items-baseline justify-between">
                {/* NET XP: negative when the skip penalty (+ any prior-partial
                  deduction) outweighs what the typed content earned. */}
                <div
                  class={cn(
                    "flex items-center gap-2",
                    xp().gained < 0 ? "text-error" : "text-success",
                  )}
                >
                  <Fa icon="fa-bolt" />
                  <span class="text-2xl font-bold">
                    {xp().gained < 0 ? "−" : "+"}
                    <PunchNumber value={Math.abs(v(xp().gained))} /> XP
                  </span>
                </div>
                <Show
                  when={xp().leveledUp}
                  fallback={
                    <span class="text-sm text-text/70">
                      level {xp().levelAfter}
                    </span>
                  }
                >
                  <span class="flex items-center gap-1 rounded bg-success/15 px-2 py-0.5 text-sm font-semibold text-success">
                    <Fa icon="fa-arrow-up" fixedWidth />
                    level {xp().levelAfter}
                  </span>
                </Show>
              </div>
              {/* level progress bar */}
              <div class="h-2 w-full overflow-hidden rounded-full bg-sub-alt">
                <div
                  class="h-full rounded-full bg-main transition-[width] duration-700 ease-out"
                  style={{
                    width: `${revealed() ? xp().progressPercent : 0}%`,
                  }}
                ></div>
              </div>
              {/* breakdown chips */}
              <div class="flex flex-wrap gap-2 text-xs text-text/70">
                <Chip label={`base ${xp().breakdown.base}`} />
                <Chip
                  label={`acc x${xp().breakdown.accuracyMult.toFixed(2)}`}
                />
                <Chip
                  label={`streak x${xp().breakdown.fileStreakMult.toFixed(1)}`}
                />
                <Chip
                  label={`daily x${xp().breakdown.dailyStreakMult.toFixed(1)}`}
                />
              </div>
              {/* skip penalty + upgrade deduction — spelled out so the net
                headline is never a mystery */}
              <Show when={xp().penalty > 0}>
                <div class="flex items-center gap-2 text-sm text-error">
                  <Fa icon="fa-forward" fixedWidth />
                  <span>
                    skip penalty −
                    <PunchNumber
                      value={v(xp().penalty)}
                      class="font-semibold"
                    />{" "}
                    XP
                  </span>
                </div>
              </Show>
              <Show when={xp().priorPartialXp !== 0}>
                <div class="text-xs text-text/70">
                  previously earned partial XP deducted: −{xp().priorPartialXp}
                </div>
              </Show>
              <Show when={xp().upgradePending}>
                <div class="text-xs text-text/70">
                  upgrading a partially-typed file — the XP already earned for
                  it will be deducted once the server confirms
                </div>
              </Show>
              <Show when={!s().persisted}>
                <div class="text-xs text-text/70">
                  {s().signedIn
                    ? "couldn't reach the server — XP not saved"
                    : partial()
                      ? // Reconcile only claims COMPLETED files — a partial run's
                        // XP can never materialize on sign-in; don't promise it.
                        "partial XP is only awarded while signed in — sign in, then fully retype this file to earn XP for it"
                      : "sign in to save your XP to your profile"}
                </div>
              </Show>
            </div>
          )}
        </Show>

        {/* streaks */}
        <div class="flex flex-wrap items-center justify-center gap-3">
          <span class="flex items-center gap-2 rounded-full bg-bg px-3 py-1.5 text-sm text-text">
            <Fa icon="fa-fire" class="text-main" />
            {s().fileStreak} in a row
            <span class="text-text/70">
              x{fileStreakMultiplier(s().fileStreak).toFixed(1)}
            </span>
          </span>
          <Show when={s().dailyStreak}>
            {(d) => (
              <span class="flex items-center gap-2 rounded-full bg-bg px-3 py-1.5 text-sm text-text">
                <Fa icon="fa-calendar-check" class="text-success" />
                {d()}-day streak
              </span>
            )}
          </Show>
        </div>
      </div>

      {/* RIGHT COLUMN — "what's next": where to go from here. */}
      <div class="flex min-w-0 flex-col gap-3">
        {celebrationSection()}

        {/* next up — live: follows the popup's current bundle selection */}
        <Show when={(props.liveNextFiles ?? s().nextFiles).length > 0}>
          <div class="flex flex-col gap-1.5">
            <div class="text-xs text-text/70 uppercase">next up</div>
            <For each={props.liveNextFiles ?? s().nextFiles}>
              {(f) => (
                <div class="flex items-center gap-2 rounded bg-bg px-3 py-1.5 font-mono text-xs">
                  <Fa icon="fa-file-code" class="text-text/70" fixedWidth />
                  <span class="shrink-0 text-main">{s().codebase}</span>
                  <span class="text-text/50">/</span>
                  {/* dir yields (min-w-0) before the name truncates */}
                  <span class="min-w-0 truncate text-text/60">{f.dir}</span>
                  <span class="max-w-full shrink-0 truncate text-text">
                    {f.name}
                  </span>
                </div>
              )}
            </For>
          </div>
        </Show>

        {/* continue-typing strip + bundle boxes — always on screen when the
            project curates any bundles */}
        <Show when={props.bundles.length > 0}>{pickerSection()}</Show>
      </div>

      {/* actions — celebration offers the bundle flow, else next-file/stay.
          Full width across the foot of both columns so the primary action sits
          in one predictable place regardless of how tall either column ran. */}
      <div class="md:col-span-2">
        <Show
          when={celebrating() && s().nextBundle}
          fallback={
            <div class="flex items-center justify-center gap-3">
              <button
                type="button"
                onClick={() => props.onNext()}
                class="flex items-center gap-2 rounded-lg bg-main px-5 py-2.5 font-semibold text-bg transition-colors hover:opacity-90"
              >
                Next file
                <kbd class="rounded bg-bg/30 px-1.5 py-0.5 text-xs">enter</kbd>
              </button>
              <button
                type="button"
                onClick={() => props.onStay()}
                class="flex items-center gap-2 rounded-lg bg-bg px-5 py-2.5 text-text/70 transition-colors hover:text-text"
              >
                Stay
                <kbd class="rounded bg-sub-alt px-1.5 py-0.5 text-xs text-text">
                  esc
                </kbd>
              </button>
            </div>
          }
        >
          {(nb) => (
            <div class="flex flex-wrap items-center justify-center gap-3">
              <button
                type="button"
                onClick={() => props.onStartNextBundle(nb().id)}
                class="flex items-center gap-2 rounded-lg bg-main px-5 py-2.5 font-semibold text-bg transition-colors hover:opacity-90"
              >
                Start next bundle
                <span class="max-w-40 truncate font-mono text-xs opacity-80">
                  {nb().name}
                </span>
                <kbd class="rounded bg-bg/30 px-1.5 py-0.5 text-xs">enter</kbd>
              </button>
              <button
                type="button"
                onClick={() => {
                  props.onSelectBundle(null);
                  props.onStay();
                }}
                class="flex items-center gap-2 rounded-lg bg-bg px-5 py-2.5 text-text/70 transition-colors hover:text-text"
              >
                Free play
                <kbd class="rounded bg-sub-alt px-1.5 py-0.5 text-xs text-text">
                  esc
                </kbd>
              </button>
            </div>
          )}
        </Show>
      </div>
    </div>
  );

  return (
    // z-200: above the nav (z-100) so the takeover covers ALL chrome uniformly
    // (logo included), below the modal tier (z-1000+).
    //
    // The BACKDROP must not be the scroller. It centres with `items-center`, and
    // a too-tall item in a centred scroll container overflows in BOTH directions
    // — browsers create no scrollable overflow above the start edge, so the top
    // of the card (status disc, headline, partial warning) becomes unreachable.
    // Instead the CARD caps itself against the viewport and scrolls. With the
    // two-column layout below it never actually overflows at supported sizes, so
    // no scrollbar renders; this is the safety net that keeps content reachable
    // when it does (very short window, every conditional block at once).
    <div
      data-code-complete
      class="fixed inset-0 z-[200] flex items-center justify-center bg-bg/95 p-6 backdrop-blur-sm"
    >
      <Anime
        // Landscape on wide screens (summary face only — the details face reads
        // better narrow). Breakpoints are this project's own: md 849 / lg 1105 /
        // xl 1361 (frontend/src/styles/tailwind.css), NOT Tailwind's defaults.
        class={cn(
          "w-full",
          detailsBundle() !== undefined
            ? "max-w-2xl"
            : "max-w-2xl md:max-w-4xl lg:max-w-5xl xl:max-w-6xl",
        )}
        initial={{ opacity: 0, scale: 0.97, translateY: 12 }}
        animate={{ opacity: 1, scale: 1, translateY: 0, duration: 280 }}
      >
        {/* max-h is viewport-relative, not `max-h-full`: the Anime wrapper has
            auto height, so a percentage max-height would resolve to none. 3rem =
            the backdrop's p-6 on both edges. */}
        <div class="max-h-[calc(100dvh-3rem)] overflow-y-auto overscroll-contain rounded-2xl bg-sub-alt p-5 shadow-2xl">
          <Show when={detailsBundle()} fallback={summaryView()}>
            {(b) => (
              <BundleDetails
                bundle={b()}
                manifest={props.manifest}
                progress={props.progress}
                includeTests={props.includeTests}
                onBack={() => setView({ kind: "summary" })}
                onType={() => props.onTypeBundle(b().id)}
              />
            )}
          </Show>
        </div>
      </Anime>
    </div>
  );
}

/**
 * One "lines of code" row: the cumulative LoC typed in a codebase/language, the
 * precise completion % of the whole (4 decimals — the totals run to millions of
 * lines), and how much THIS file added (also 4 decimals, so a real gain is never
 * rounded to +0.0%). `note` carries an extra hint (e.g. files-completed).
 */
function LocRow(props: {
  label: string;
  name: string;
  typed: number;
  total: number;
  delta: number;
  note?: string;
}): JSXElement {
  const pct = (): number =>
    props.total > 0 ? (props.typed / props.total) * 100 : 0;
  const deltaPct = (): number =>
    props.total > 0 ? (props.delta / props.total) * 100 : 0;
  return (
    <div class="flex items-center justify-between gap-3 rounded-lg bg-bg px-4 py-2">
      <span class="flex items-center gap-2 text-sm text-text/70">
        {props.label}
        <span class="font-mono text-xs text-text/60">{props.name}</span>
      </span>
      <div class="flex items-center gap-3 text-sm tabular-nums">
        <Show when={props.note}>
          <span class="text-xs text-text/70">{props.note}</span>
        </Show>
        <span class="text-text/70">
          <span class="font-semibold text-text">
            {props.typed.toLocaleString()}
          </span>{" "}
          lines
        </span>
        <Show when={props.delta > 0 && props.total > 0}>
          <span class="flex items-center gap-1 text-xs text-success">
            <Fa icon="fa-arrow-up" fixedWidth />+{deltaPct().toFixed(4)}%
          </span>
        </Show>
        <Show when={props.total > 0}>
          <span class="w-24 text-right text-lg font-semibold text-text">
            {pct().toFixed(4)}%
          </span>
        </Show>
      </div>
    </div>
  );
}

function Chip(props: { label: string }): JSXElement {
  return (
    <span class="rounded bg-sub-alt px-2 py-1 font-mono">{props.label}</span>
  );
}

export default CodeCompletionScreen;
