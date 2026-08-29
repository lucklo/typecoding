// SPDX-License-Identifier: AGPL-3.0-only
import { JSXElement, Show } from "solid-js";

import { Fa } from "../../../common/Fa";

/**
 * The explicit "no metadata" state. Three variants, all honest about WHY:
 *  - no sidecar for this file (the build did not produce intel for it);
 *  - the sidecar has no record for this line;
 *  - the line has a record but nothing for the selected element.
 * Never a guess, never a placeholder that looks like data.
 */
export function EmptyCard(props: {
  variant: "file" | "line" | "element" | "error";
  /** selected element text (element variant) */
  element?: string;
  role?: string;
  error?: string;
}): JSXElement {
  return (
    <div
      class="flex items-start gap-2 rounded-lg bg-bg p-3 text-xs text-text/70"
      data-empty-card={props.variant}
    >
      <Fa
        icon={props.variant === "error" ? "fa-exclamation-triangle" : "fa-info-circle"}
        fixedWidth
        class="mt-0.5 shrink-0"
      />
      <div class="min-w-0">
        <Show when={props.variant === "file"}>
          <div class="font-medium text-text/80">no metadata for this file</div>
          <div>the build produced no intel sidecar for it</div>
        </Show>
        <Show when={props.variant === "line"}>
          <div class="font-medium text-text/80">no metadata for this line</div>
          <div>the sidecar has no record at this line</div>
        </Show>
        <Show
          when={
            props.variant === "element" &&
            (props.role === "keyword" || props.role === "literal")
          }
        >
          <div class="font-medium text-text/80">
            <code class="font-mono text-code-plain">{props.element}</code>
            {props.role === "keyword" ? " is a keyword" : " is a literal"}
          </div>
          <div>nothing to look up — keep typing to reach the next symbol</div>
        </Show>
        <Show
          when={
            props.variant === "element" &&
            props.role !== "keyword" &&
            props.role !== "literal"
          }
        >
          <div class="font-medium text-text/80">
            no metadata for{" "}
            <code class="font-mono text-code-plain">{props.element}</code>
            <Show when={props.role}>
              {(r) => <span class="text-text/60"> ({r()})</span>}
            </Show>
          </div>
          <div>the sidecar has no symbol for this segment</div>
        </Show>
        <Show when={props.variant === "error"}>
          <div class="font-medium text-error">metadata unavailable</div>
          <div class="break-words">{props.error}</div>
        </Show>
      </div>
    </div>
  );
}
