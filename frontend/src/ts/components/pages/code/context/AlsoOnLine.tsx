// SPDX-License-Identifier: AGPL-3.0-only
import { For, JSXElement, Show } from "solid-js";

import { AlsoChip } from "../../../../test/code/context/cards";
import { OriginDot } from "./Origin";

/**
 * "also on this line": the other resolved symbols of the active line, each
 * with its origin dot; clicking one selects that element (the focus card
 * follows). Hidden when there is nothing else.
 */
export function AlsoOnLine(props: {
  chips: AlsoChip[];
  onPick: (elementIndex: number) => void;
}): JSXElement {
  return (
    <Show when={props.chips.length > 0}>
      <div class="grid min-w-0 gap-1 rounded-lg bg-bg p-2" data-also-on-line>
        <div class="text-[0.65rem] tracking-wide text-text/50 uppercase">also on this line</div>
        <div class="flex min-w-0 flex-wrap gap-1">
          <For each={props.chips}>
            {(c) => (
              <button
                type="button"
                tabIndex={-1}
                class="flex cursor-pointer items-center gap-1 rounded bg-sub-alt px-1.5 py-0.5 font-mono text-xs text-text/80 hover:text-text"
                title={`${c.text} — ${c.kind} · ${c.origin.label}`}
                data-also-chip={c.elementIndex}
                onMouseDown={(e) => e.preventDefault()}
                onClick={() => props.onPick(c.elementIndex)}
              >
                <OriginDot where={c.origin.where} />
                <span>{c.text}</span>
                <span class="text-[0.6rem] text-text/50">{c.kind}</span>
              </button>
            )}
          </For>
        </div>
      </div>
    </Show>
  );
}
