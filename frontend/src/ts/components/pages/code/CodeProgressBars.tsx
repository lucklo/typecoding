// SPDX-License-Identifier: AGPL-3.0-only
import { For, JSXElement } from "solid-js";

import { cn } from "../../../utils/cn";

type BarDef = { label: string; value: number; color: string };

const clamp = (n: number): number => Math.max(0, Math.min(100, n));

/**
 * Three ultra-thin progress lines pinned to the very top of the viewport, top to
 * bottom — each a DIFFERENT metric with its own colour:
 *   1. current FILE      — by tokens   (bg-main)
 *   2. current PROJECT    — by lines    (bg-success)
 *   3. whole LANGUAGE     — by lines    (bg-error)
 * No text until hover, when the line thickens and a small label/"dialog" shows
 * what it is + %. Fixed-position + only a few px tall, so it never blocks the page.
 */
export function CodeProgressBars(props: {
  file: number;
  project: number;
  language: number;
}): JSXElement {
  const bars = (): BarDef[] => [
    { label: "current file (tokens)", value: props.file, color: "bg-main" },
    { label: "project (lines)", value: props.project, color: "bg-success" },
    { label: "language (lines)", value: props.language, color: "bg-error" },
  ];

  return (
    <div class="fixed inset-x-0 top-0 z-50 flex flex-col">
      <For each={bars()}>
        {(b) => (
          <div class="group relative h-[3px] w-full bg-sub-alt/40 transition-[height] duration-150 hover:h-2">
            <div
              class={cn("h-full transition-[width] duration-300", b.color)}
              style={{ width: `${clamp(b.value)}%` }}
            ></div>
            <div class="pointer-events-none absolute top-3 left-2 z-10 hidden rounded bg-bg px-2 py-1 font-mono text-xs whitespace-nowrap text-text shadow-lg group-hover:block">
              {b.label} — {Math.round(clamp(b.value))}%
            </div>
          </div>
        )}
      </For>
    </div>
  );
}

export default CodeProgressBars;
