// SPDX-License-Identifier: AGPL-3.0-only
import { CodeXpBreakdown } from "@monkeytype/schemas/codebases";
import { For, JSXElement, Show, createSignal, onMount } from "solid-js";

import { fileStreakMultiplier } from "../../../test/code/streak";
import { Anime } from "../../common/anime";
import { Fa } from "../../common/Fa";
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
    gained: number;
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
};

const fmtSeconds = (s: number): string =>
  s >= 60
    ? `${Math.floor(s / 60)}m ${Math.round(s % 60)}s`
    : `${s.toFixed(1)}s`;

/**
 * Full-screen celebratory takeover shown when a file is completed. Reports the
 * run's stats, the score it added (codebase + language), XP earned with its
 * breakdown + level, the active streaks, and what's next — and offers the
 * advance control (the Enter/Esc keys are handled by CodeTrainer's listener).
 */
export function CodeCompletionScreen(props: {
  summary: CodeCompletionSummary;
  onNext: () => void;
  onStay: () => void;
}): JSXElement {
  // Punch the numbers in: render 0 first, then the real values one frame later
  // so PunchNumber sees a change and stamps them.
  const [revealed, setRevealed] = createSignal(false);
  onMount(() => requestAnimationFrame(() => setRevealed(true)));
  const v = (value: number): number => (revealed() ? value : 0);

  const s = (): CodeCompletionSummary => props.summary;

  const tile = (label: string, value: JSXElement): JSXElement => (
    <div class="flex flex-col items-center gap-1 rounded-lg bg-bg px-4 py-3 text-center">
      <div class="text-xs text-sub uppercase">{label}</div>
      <div class="text-2xl font-semibold text-text">{value}</div>
    </div>
  );

  return (
    <div
      data-code-complete
      class="fixed inset-0 z-[60] flex items-center justify-center overflow-y-auto bg-bg/95 p-6 backdrop-blur-sm"
    >
      <Anime
        class="w-full max-w-2xl"
        initial={{ opacity: 0, scale: 0.97, translateY: 12 }}
        animate={{ opacity: 1, scale: 1, translateY: 0, duration: 280 }}
      >
        <div class="flex flex-col gap-6 rounded-2xl bg-sub-alt p-8 shadow-2xl">
          {/* header */}
          <div class="flex flex-col items-center gap-2 text-center">
            <div class="flex h-14 w-14 items-center justify-center rounded-full bg-success/15 text-3xl text-success">
              <Fa icon="fa-check" />
            </div>
            <div class="text-xl font-semibold text-text">File complete</div>
            <div class="flex items-center gap-2 font-mono text-sm text-sub">
              <span class="truncate text-sub/60">{s().fileDir}</span>
              <span class="text-text">{s().fileName}</span>
              <Show when={s().githubUrl}>
                <a
                  href={s().githubUrl}
                  target="_blank"
                  rel="noopener"
                  class="text-sub transition-colors hover:text-text"
                  aria-label="open the original file on GitHub"
                >
                  <Fa icon="fa-github" variant="brand" fixedWidth />
                </a>
              </Show>
            </div>
            <div class="flex items-center gap-2 text-sm text-sub">
              <span class="flex items-center gap-1.5">
                <Fa icon="fa-code" class="text-main" fixedWidth />
                {s().languageLabel}
              </span>
              <span class="text-sub/40">/</span>
              <span class="flex items-center gap-1.5 font-mono text-text">
                <Fa icon="fa-box" class="text-sub" fixedWidth />
                {s().codebase}
              </span>
            </div>
          </div>

          {/* stat tiles */}
          <div class="grid grid-cols-2 gap-3 sm:grid-cols-5">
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
            <div class="text-xs text-sub uppercase">lines of code</div>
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
            <div class="flex items-center justify-center gap-2 rounded-lg bg-bg p-4 text-sm text-sub">
              <Fa icon="fa-check" class="text-success" />
              already earned · retype for practice
            </div>
          </Show>
          <Show when={!s().alreadyCredited && s().xp}>
            {(xp) => (
              <div class="flex flex-col gap-3 rounded-lg bg-bg p-4">
                <div class="flex items-baseline justify-between">
                  <div class="flex items-center gap-2 text-success">
                    <Fa icon="fa-bolt" />
                    <span class="text-2xl font-bold">
                      +<PunchNumber value={v(xp().gained)} /> XP
                    </span>
                  </div>
                  <Show
                    when={xp().leveledUp}
                    fallback={
                      <span class="text-sm text-sub">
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
                <div class="flex flex-wrap gap-2 text-xs text-sub">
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
                <Show when={!s().persisted}>
                  <div class="text-xs text-sub">
                    {s().signedIn
                      ? "couldn't reach the server — XP not saved"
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
              <span class="text-sub">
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

          {/* next up */}
          <Show when={s().nextFiles.length > 0}>
            <div class="flex flex-col gap-1.5">
              <div class="text-xs text-sub uppercase">next up</div>
              <For each={s().nextFiles}>
                {(f) => (
                  <div class="flex items-center gap-2 rounded bg-bg px-3 py-1.5 font-mono text-xs">
                    <Fa icon="fa-file-code" class="text-sub" fixedWidth />
                    <span class="shrink-0 text-main">{s().codebase}</span>
                    <span class="text-sub/40">/</span>
                    <span class="truncate text-sub/60">{f.dir}</span>
                    <span class="text-text">{f.name}</span>
                  </div>
                )}
              </For>
            </div>
          </Show>

          {/* actions */}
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
              class="flex items-center gap-2 rounded-lg bg-bg px-5 py-2.5 text-sub transition-colors hover:text-text"
            >
              Stay
              <kbd class="rounded bg-sub-alt px-1.5 py-0.5 text-xs text-text">
                esc
              </kbd>
            </button>
          </div>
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
    <div class="flex items-center justify-between gap-3 rounded-lg bg-bg px-4 py-2.5">
      <span class="flex items-center gap-2 text-sm text-sub">
        {props.label}
        <span class="font-mono text-xs text-sub/60">{props.name}</span>
      </span>
      <div class="flex items-center gap-3 text-sm tabular-nums">
        <Show when={props.note}>
          <span class="text-xs text-sub">{props.note}</span>
        </Show>
        <span class="text-sub">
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
