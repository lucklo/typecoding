// SPDX-License-Identifier: AGPL-3.0-only
import { JSXElement, Show } from "solid-js";

import { FaSolidIcon } from "../../../types/font-awesome";
import { cn } from "../../../utils/cn";
import { Fa } from "../../common/Fa";

const fillClassMap: Record<"main" | "success" | "text", string> = {
  main: "bg-main",
  success: "bg-success",
  text: "bg-text",
};

/**
 * A labelled (or bare) progress bar. `value` is 0..100. With `size="sm"` and no
 * label/icon it renders as a thin bare bar (used inline in the file tree/queue);
 * the labelled variant is used in the progress panel. `fill` picks the fill
 * colour (defaults to the brand `main`) — e.g. to distinguish project vs
 * current-file bars in the progress panel. Pure CSS width transition (no JS
 * animation), so it stays cheap when `value` updates live per keystroke.
 */
export function Bar(props: {
  value: number;
  icon?: FaSolidIcon;
  label?: string;
  size?: "sm" | "md";
  fill?: "main" | "success" | "text";
}): JSXElement {
  const size = (): "sm" | "md" => props.size ?? "md";
  const hasHeader = (): boolean =>
    props.label !== undefined || props.icon !== undefined;

  return (
    <div class="grid gap-1">
      <Show when={hasHeader()}>
        <div class="flex items-center justify-between text-xs text-text/70">
          <span class="flex items-center gap-1">
            <Show when={props.icon !== undefined}>
              <Fa icon={props.icon as FaSolidIcon} fixedWidth />
            </Show>
            {props.label}
          </span>
          <span class="font-mono text-text">{props.value}%</span>
        </div>
      </Show>
      <div
        class={cn(
          "overflow-hidden rounded-full bg-bg",
          size() === "sm" ? "h-1" : "h-2",
        )}
      >
        <div
          class={cn(
            "h-full rounded-full transition-[width] duration-200",
            fillClassMap[props.fill ?? "main"],
          )}
          style={{ width: `${props.value}%` }}
        ></div>
      </div>
    </div>
  );
}

export default Bar;
