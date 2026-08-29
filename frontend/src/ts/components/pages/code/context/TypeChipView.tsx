// SPDX-License-Identifier: AGPL-3.0-only
import { JSXElement, Show } from "solid-js";

import { TypeChip } from "../../../../test/code/context/cards";
import { cn } from "../../../../utils/cn";

/**
 * A type reference as a chip. Drillable (button) when the head type resolves
 * to a symbol; nested resolvable `parts` are clickable spans inside the text.
 * `selected` = the in-card keyboard selection (ring). tabIndex −1 + mousedown
 * prevented so a click never steals the keyboard focus from the trainer.
 */
export function TypeChipView(props: {
  chip: TypeChip;
  drillKey?: string;
  selected: boolean;
  onOpen: (key: string) => void;
  onOpenSymbol: (symbol: number, label: string) => void;
  class?: string;
}): JSXElement {
  const drillable = (): boolean => props.drillKey !== undefined && props.chip.symbol !== undefined;
  const text = (): JSXElement => {
    const parts = props.chip.parts;
    if (parts.length === 0) return props.chip.text;
    // split the text around the parts (sorted by offset)
    const nodes: JSXElement[] = [];
    let cursor = 0;
    for (const p of parts) {
      if (p.at[0] > cursor) nodes.push(props.chip.text.slice(cursor, p.at[0]));
      nodes.push(
        <Show when={p.symbol !== undefined} fallback={<span>{p.text}</span>}>
          <span
            class="cursor-pointer underline decoration-dotted underline-offset-2 hover:text-text"
            data-type-part={p.text}
            onClick={(e) => {
              e.stopPropagation();
              if (p.symbol !== undefined) props.onOpenSymbol(p.symbol, p.text);
            }}
          >
            {p.text}
          </span>
        </Show>,
      );
      cursor = p.at[1];
    }
    if (cursor < props.chip.text.length) nodes.push(props.chip.text.slice(cursor));
    return nodes;
  };
  return (
    <Show
      when={drillable()}
      fallback={
        <span
          class={cn("inline-flex max-w-full rounded bg-sub-alt px-1.5 py-0.5 font-mono text-[0.75rem] break-all text-code-type", props.class)}
          data-type-chip={props.chip.text}
        >
          {text()}
        </span>
      }
    >
      <button
        type="button"
        tabIndex={-1}
        class={cn(
          "inline-flex max-w-full cursor-pointer items-center gap-1 rounded bg-sub-alt px-1.5 py-0.5 font-mono text-[0.75rem] break-all text-code-type hover:ring-1 hover:ring-main/60",
          props.selected && "ring-1 ring-main",
          props.class,
        )}
        title="open (alt + enter)"
        data-type-chip={props.chip.text}
        data-drill-key={props.drillKey}
        data-selected={props.selected ? "true" : "false"}
        onMouseDown={(e) => e.preventDefault()}
        onClick={() => {
          if (props.drillKey !== undefined) props.onOpen(props.drillKey);
        }}
      >
        {text()}
        <span class="text-[0.6rem] text-text/50" aria-hidden="true">
          ↗
        </span>
      </button>
    </Show>
  );
}
