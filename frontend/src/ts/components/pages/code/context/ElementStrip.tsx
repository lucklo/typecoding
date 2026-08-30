// SPDX-License-Identifier: AGPL-3.0-only
import { For, JSXElement, Show } from "solid-js";

import { ElementContext, ElementRole } from "../../../../test/code/context/types";
import { cn } from "../../../../utils/cn";
import { tokenColorClass } from "../../../test/code/types";
import { OriginDot } from "./Origin";

/** Short role glyphs for the chips (title carries the full word). */
const ROLE_GLYPH: Record<ElementRole, string> = {
  call: "()",
  member: ".",
  type: "T",
  definition: "def",
  keyword: "kw",
  identifier: "id",
  literal: "lit",
  parameter: "param",
  local: "local",
  field: "field",
  package: "pkg",
};

/**
 * One chip per element of the active line, in the editor's token colours.
 * The selected chip follows the caret (ring); hovering overrides the
 * selection; a dot marks chips that HAVE sidecar data, so gaps are visible —
 * coloured by origin (corpus = accent, stdlib = blue, external = purple).
 * Buttons are tabIndex=-1 + mousedown-prevented so a click never moves the
 * keyboard focus off the page (Enter/Space must keep feeding the engine).
 */
export function ElementStrip(props: {
  elements: ElementContext[];
  selected: number;
  onHover: (index: number | undefined) => void;
  onPick: (index: number) => void;
}): JSXElement {
  return (
    <div
      class="flex min-w-0 flex-wrap gap-1"
      data-element-strip
      onMouseLeave={() => props.onHover(undefined)}
    >
      <For each={props.elements}>
        {(ec, i) => (
          <button
            type="button"
            tabIndex={-1}
            data-element-index={i()}
            data-has-data={ec.candidates.length > 0 ? "true" : "false"}
            title={`${ec.element.text} — ${ec.element.role}`}
            class={cn(
              "flex cursor-pointer items-center gap-1 rounded bg-bg px-1.5 py-0.5 font-mono text-xs",
              i() === props.selected ? "ring-1 ring-main" : "opacity-80 hover:opacity-100",
            )}
            onMouseDown={(e) => e.preventDefault()}
            onMouseEnter={() => props.onHover(i())}
            onClick={() => props.onPick(i())}
          >
            <span class={tokenColorClass(ec.element.tokenType)}>
              {ec.element.text}
            </span>
            <span class="text-[0.6rem] text-text/50">
              {ROLE_GLYPH[ec.element.role]}
            </span>
            <Show when={ec.candidates[0]}>
              {(c) => <OriginDot where={c().def.where} />}
            </Show>
          </button>
        )}
      </For>
    </div>
  );
}
