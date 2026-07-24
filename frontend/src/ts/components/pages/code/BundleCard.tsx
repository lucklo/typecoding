// SPDX-License-Identifier: AGPL-3.0-only
import { CodeBundle } from "@monkeytype/schemas/codebases";
import { JSXElement, Show } from "solid-js";

import { BundleProgress } from "../../../test/code/bundle-progress";
import { cn } from "../../../utils/cn";
import { Fa } from "../../common/Fa";
import { Bar } from "./Bar";

/**
 * Two-sentence "what is a bundle" copy, shown behind the info icons on the
 * sidebar selector and the completion-screen picker.
 */
export const BUNDLE_EXPLAINER =
  "A bundle is a curated set of connected files that together walk one flow " +
  "of this codebase, ordered so each file builds on the last. Complete all " +
  "its code files to finish the bundle and earn a one-time XP bonus.";

/**
 * Compact bundle box shared by the sidebar selector and the completion-screen
 * picker: name, one-line short description, a mini completion bar with its
 * x/y code-file count, a completed badge, and an active-selection ring.
 * `onInfo` (optional) adds the affordance that opens BundleDetails.
 */
export function BundleCard(props: {
  bundle: CodeBundle;
  progress?: BundleProgress;
  active?: boolean;
  onClick: () => void;
  onInfo?: () => void;
}): JSXElement {
  const completed = (): boolean => props.progress?.completed === true;
  return (
    <div
      data-bundle-id={props.bundle.id}
      class={cn(
        "flex min-w-0 items-start gap-1 rounded-lg bg-bg p-3",
        props.active === true && "ring-1 ring-main",
        // Completed bundles read as "done": dimmed but still fully selectable
        // (a practice retype). The active one stays at full strength.
        completed() && props.active !== true && "opacity-60",
      )}
    >
      <button
        type="button"
        class="flex min-w-0 flex-1 cursor-pointer flex-col items-stretch justify-start gap-1.5 bg-transparent text-left"
        title={props.bundle.shortDescription}
        onClick={() => props.onClick()}
      >
        <span class="flex items-center gap-2">
          <Fa
            icon="fa-layer-group"
            class={cn(
              "shrink-0",
              props.active === true ? "text-main" : "text-text/70",
            )}
            fixedWidth
          />
          <span
            class={cn(
              "min-w-0 truncate text-sm font-medium",
              props.active === true ? "text-main" : "text-text",
            )}
          >
            {props.bundle.name}
          </span>
          <Show when={completed()}>
            <span class="ml-auto grid size-3.5 shrink-0 place-items-center rounded-[3px] bg-success text-[0.6rem] text-bg">
              <Fa icon="fa-check" />
            </span>
          </Show>
        </span>
        {/* min-h-8 reserves both clamped lines so every card is the same
            height — the completion-screen picker caps its viewport at exactly
            two grid rows and needs uniform rows for the cut to land cleanly. */}
        <span class="line-clamp-2 min-h-8 min-w-0 text-xs text-text/80">
          {props.bundle.shortDescription}
        </span>
        <Show when={props.progress}>
          {(bp) => (
            <span class="flex items-center gap-2">
              <span class="min-w-0 flex-1">
                <Bar
                  value={bp().pct}
                  size="sm"
                  fill={completed() ? "success" : "main"}
                />
              </span>
              <span class="shrink-0 font-mono text-[0.65rem] text-text/70 tabular-nums">
                {bp().codeFilesCompleted}/{bp().codeFilesTotal}
              </span>
            </span>
          )}
        </Show>
      </button>
      <Show when={props.onInfo}>
        <button
          type="button"
          class="shrink-0 cursor-pointer bg-transparent px-1 text-xs text-text/70 hover:text-text"
          title="bundle details"
          onClick={() => props.onInfo?.()}
        >
          <Fa icon="fa-info-circle" fixedWidth />
        </button>
      </Show>
    </div>
  );
}

export default BundleCard;
