// SPDX-License-Identifier: AGPL-3.0-only
import { For, JSXElement } from "solid-js";

import { cn } from "../../../utils/cn";
import { PunchNumber } from "./PunchNumber";

/** Live session stats shape. All optional with sensible defaults. */
export type SessionStatsData = {
  typedTokens: number;
  typedLines: number;
  /** lines skipped via Ctrl/Cmd+Enter (cell shown only when > 0) */
  skippedLines?: number;
  /** 0..100 */
  accuracy: number;
  elapsedMs: number;
  /** Clock is advancing (first keystroke landed, file not finished). */
  running: boolean;
  /** Clock is HALTED mid-file — the run went idle. Mutually exclusive with
   *  `running`; both false before the first keystroke and after the finish. */
  paused?: boolean;
};

const DEFAULT_STATS: SessionStatsData = {
  typedTokens: 0,
  typedLines: 0,
  skippedLines: 0,
  accuracy: 100,
  elapsedMs: 0,
  running: false,
  paused: false,
};

/** tokens-per-minute, one decimal ("12.3") so the flowing clock moves it too. */
function tokensPerMinute(stats: SessionStatsData): string {
  if (stats.elapsedMs <= 0) return "0.0";
  return ((stats.typedTokens / stats.elapsedMs) * 60000).toFixed(1);
}

const CELL_CLASS = "flex flex-col items-center gap-0.5";
// text-center + per-cell min-width reservations (see items) keep every cell —
// and therefore the centered pill — a fixed size while values grow, so nothing
// jitters as digits are added. Reservations cover the common range, not
// extremes: a cell only grows past its floor in outlier sessions.
const VALUE_CLASS = "text-center font-mono text-xl leading-none text-main";
const LABEL_CLASS =
  "text-[10px] leading-none tracking-widest text-text uppercase";

/**
 * Clock readout, "m:ss.t" — tenths included so the continuously ticked elapsed
 * visibly flows. Two pure-CSS animations, mutually exclusive, so the clock's
 * state is readable without looking at the digits:
 *  - running -> the colon blinks on/off each second (a ticking clock);
 *  - paused  -> the WHOLE readout pulses (see --animate-clock-paused). The
 *    timer halts after ten seconds without a keystroke, and the pulse is what
 *    says the frozen number is deliberate rather than a stuck UI.
 * JS only switches the classes; the animation itself never touches the main
 * thread.
 */
function ElapsedTime(props: {
  ms: number;
  running: boolean;
  paused: boolean;
}): JSXElement {
  const minutes = (): number => Math.floor(props.ms / 60000);
  const rest = (): string => {
    const seconds = Math.floor(props.ms / 1000) % 60;
    const tenths = Math.floor(props.ms / 100) % 10;
    return `${seconds.toString().padStart(2, "0")}.${tenths}`;
  };
  return (
    // min-w-[6ch] = "9:59.9": no resize inside a sub-10-minute session; a
    // longer run widens the cell once at the 10-minute mark, which is rare
    // enough (and a one-off, not per-tick jitter).
    <span
      class={cn("inline-block min-w-[6ch] tabular-nums", VALUE_CLASS)}
      classList={{ "animate-clock-paused": props.paused }}
      title={props.paused ? "paused — the clock resumes when you type" : ""}
    >
      {minutes()}
      <span classList={{ "animate-clock-blink": props.running }}>:</span>
      {rest()}
    </span>
  );
}

export function SessionStats(props: { stats?: SessionStatsData }): JSXElement {
  const stats = (): SessionStatsData => props.stats ?? DEFAULT_STATS;

  const items = (): {
    label: string;
    value: string;
    /** Tailwind min-width literal reserving the cell's 95th-percentile width. */
    width: string;
    punch?: boolean;
    /** overrides the value's default text-main (e.g. error for skips) */
    valueClass?: string;
  }[] => [
    {
      label: "tokens",
      value: `${stats().typedTokens}`,
      width: "min-w-[4ch]",
    },
    {
      label: "lines",
      value: `${stats().typedLines}`,
      width: "min-w-[4ch]",
    },
    // Skips are the exception, not a running stat — the cell appears only once
    // a line has actually been skipped, so a clean session shows no trace.
    ...((stats().skippedLines ?? 0) > 0
      ? [
          {
            label: "skipped",
            value: `${stats().skippedLines}`,
            width: "min-w-[3ch]",
            valueClass: "text-error",
          },
        ]
      : []),
    {
      label: "acc",
      value: `${Math.round(stats().accuracy)}%`,
      width: "min-w-[4ch]",
    },
    {
      // punch: false — tpm moves on every clock tick, and the per-change punch
      // stamp would pulse nonstop instead of marking progress.
      label: "tpm",
      value: tokensPerMinute(stats()),
      width: "min-w-[5ch]",
      punch: false,
    },
  ];

  // Scoreboard pill for the header ribbon: the ribbon is starved for width but
  // the tall logo leaves spare height, so each stat stacks its label under a
  // large value. Each number "punches" in as it updates (typewriter-style
  // stamp); the clock cell is special-cased for the blinking colon.
  return (
    <div class="flex flex-wrap items-center gap-x-4 rounded-lg bg-sub-alt px-5 py-2">
      <span class={CELL_CLASS}>
        <ElapsedTime
          ms={stats().elapsedMs}
          running={stats().running}
          paused={stats().paused === true}
        />
        <span class={LABEL_CLASS}>time</span>
      </span>
      <For each={items()}>
        {(item) => (
          <span class={CELL_CLASS}>
            <PunchNumber
              value={item.value}
              punch={item.punch}
              class={cn(VALUE_CLASS, item.width, item.valueClass)}
            />
            <span class={LABEL_CLASS}>{item.label}</span>
          </span>
        )}
      </For>
    </div>
  );
}
