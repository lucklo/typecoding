// SPDX-License-Identifier: AGPL-3.0-only
import { For, JSXElement } from "solid-js";

import { FaSolidIcon } from "../../../types/font-awesome";
import { cn } from "../../../utils/cn";
import { Fa } from "../../common/Fa";
import { PunchNumber } from "./PunchNumber";

/** Live session stats shape. All optional with sensible defaults. */
export type SessionStatsData = {
  typedTokens: number;
  typedLines: number;
  /** 0..100 */
  accuracy: number;
  elapsedMs: number;
};

const DEFAULT_STATS: SessionStatsData = {
  typedTokens: 0,
  typedLines: 0,
  accuracy: 100,
  elapsedMs: 0,
};

/** tokens-per-minute, derived from typed tokens over elapsed time. */
function tokensPerMinute(stats: SessionStatsData): number {
  if (stats.elapsedMs <= 0) return 0;
  return Math.round((stats.typedTokens / stats.elapsedMs) * 60000);
}

function formatElapsed(ms: number): string {
  const totalSeconds = Math.floor(ms / 1000);
  const minutes = Math.floor(totalSeconds / 60);
  const seconds = totalSeconds % 60;
  return `${minutes}:${seconds.toString().padStart(2, "0")}`;
}

export function SessionStats(props: {
  stats?: SessionStatsData;
  /** Slimmed-down inline variant for the header ribbon (no card chrome). */
  compact?: boolean;
}): JSXElement {
  const stats = (): SessionStatsData => props.stats ?? DEFAULT_STATS;

  const items = (): {
    icon: FaSolidIcon;
    label: string;
    value: string;
  }[] => [
    {
      icon: "fa-stopwatch",
      label: "time",
      value: formatElapsed(stats().elapsedMs),
    },
    {
      icon: "fa-code",
      label: "tokens",
      value: `${stats().typedTokens}`,
    },
    {
      icon: "fa-align-left",
      label: "lines",
      value: `${stats().typedLines}`,
    },
    {
      icon: "fa-bullseye",
      label: "acc",
      value: `${Math.round(stats().accuracy)}%`,
    },
    {
      icon: "fa-tachometer-alt",
      label: "tpm",
      value: `${tokensPerMinute(stats())}`,
    },
  ];

  // Horizontal strip (sits at the top of the page). Each number "punches" in as
  // it updates (typewriter-style stamp). The `compact` variant drops the card
  // chrome and tightens spacing for the header ribbon.
  return (
    <div
      class={cn(
        "flex flex-wrap items-center gap-y-2",
        props.compact ? "gap-x-4" : "gap-x-7 rounded-xl bg-sub-alt px-4 py-2.5",
      )}
    >
      <For each={items()}>
        {(item) => (
          <span class="flex items-baseline gap-2">
            <Fa icon={item.icon} class="self-center text-sub" fixedWidth />
            <PunchNumber
              value={item.value}
              class={cn(
                "font-mono text-main",
                props.compact ? "text-sm" : "text-xl",
              )}
            />
            <span class="text-xs text-sub">{item.label}</span>
          </span>
        )}
      </For>
    </div>
  );
}
