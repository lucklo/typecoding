// SPDX-License-Identifier: AGPL-3.0-only
import { For, JSXElement, Show } from "solid-js";

/**
 * The comment lines sitting directly above the active line (literal file
 * content), dim + italic like CodeChunkView's docComment.
 */
export function LeadIn(props: { lines: string[] }): JSXElement {
  return (
    <Show when={props.lines.length > 0}>
      <div
        class="border-l-2 border-sub pl-2 text-xs leading-relaxed text-code-comment italic"
        data-lead-in
      >
        <For each={props.lines}>{(l) => <div>{l}</div>}</For>
      </div>
    </Show>
  );
}
