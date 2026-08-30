// SPDX-License-Identifier: AGPL-3.0-only
import { For, JSXElement } from "solid-js";

import { DrillFrame } from "../../../../test/code/context/drill";
import { cn } from "../../../../utils/cn";

/**
 * Drill-down breadcrumb above the focus card: `← restoreInput → *Program →
 * ttyInput`. The root is the selected line element; the leading `←` pops one
 * frame, clicking a crumb pops back to it (tabIndex −1, no focus steal).
 * Rendered only while drilled.
 */
export function Breadcrumb(props: {
  root: string;
  frames: DrillFrame[];
  onBackTo: (depth: number) => void;
  onBack: () => void;
}): JSXElement {
  const crumb = (label: string, depth: number, last: boolean): JSXElement => (
    <button
      type="button"
      tabIndex={-1}
      class={cn(
        // block + text-left: the legacy SCSS `button` rule is a centred flex
        // box, which clips an overflowing label on BOTH sides and never shows
        // the ellipsis (text-overflow needs a block container)
        "block max-w-[10rem] cursor-pointer truncate rounded px-1 text-left font-mono text-xs",
        last ? "bg-bg text-main" : "text-text/70 hover:text-text",
      )}
      data-crumb={depth}
      title={last ? label : `back to ${label} (alt + backspace)`}
      onMouseDown={(e) => e.preventDefault()}
      onClick={() => {
        if (!last) props.onBackTo(depth);
      }}
    >
      {label}
    </button>
  );
  return (
    <div class="flex min-w-0 flex-wrap items-center gap-0.5 text-xs text-text/50" data-breadcrumb>
      <button
        type="button"
        tabIndex={-1}
        class="cursor-pointer rounded bg-transparent px-1 py-0 text-text/70 hover:bg-transparent hover:text-text"
        data-crumb-back
        title="back (alt + backspace)"
        aria-label="back"
        onMouseDown={(e) => e.preventDefault()}
        onClick={() => props.onBack()}
      >
        ←
      </button>
      {crumb(props.root, 0, props.frames.length === 0)}
      <For each={props.frames}>
        {(f, i) => (
          <>
            <span aria-hidden="true">→</span>
            {crumb(f.label, i() + 1, i() === props.frames.length - 1)}
          </>
        )}
      </For>
      <span class="ml-auto shrink-0 text-[0.65rem]">alt + ⌫ back</span>
    </div>
  );
}
