// SPDX-License-Identifier: AGPL-3.0-only
import { JSXElement, Show } from "solid-js";

import { ChunkContext } from "../../../../test/code/context/types";
import { cn } from "../../../../utils/cn";
import { Fa } from "../../../common/Fa";
import { SignatureCode } from "./SignatureCode";

/**
 * "in: function IsNotFound" — the enclosing symbol from the sidecar (name +
 * signature + doc) or, without one, only the chunk kind (a served fact) and
 * the curated docComment. `accent` marks the first code line of a chunk.
 */
export function ChunkCard(props: {
  chunk: ChunkContext;
  accent: boolean;
  docExpanded: boolean;
}): JSXElement {
  return (
    <div
      class={cn(
        "grid min-w-0 gap-1 rounded-lg bg-bg p-3",
        props.accent && "ring-1 ring-main",
      )}
      data-chunk-card
    >
      <div class="flex min-w-0 items-center gap-2 text-xs text-text/70">
        <Fa icon="fa-layer-group" fixedWidth />
        <span>in</span>
        <span class="rounded bg-sub-alt px-1.5 py-0.5 font-mono text-[0.7rem] text-text/80">
          {props.chunk.kind}
        </span>
        <Show when={props.chunk.name}>
          {(n) => (
            <span class="truncate font-mono text-sm font-medium text-main">
              {n()}
            </span>
          )}
        </Show>
      </div>
      <Show when={props.chunk.signature}>
        {(s) => <SignatureCode text={s()} />}
      </Show>
      <Show when={props.chunk.doc}>
        {(d) => (
          <p
            class={cn(
              "min-w-0 text-xs leading-relaxed break-words whitespace-pre-line text-text/80 [overflow-wrap:anywhere]",
              !props.docExpanded && "line-clamp-3",
            )}
          >
            {d()}
          </p>
        )}
      </Show>
    </div>
  );
}
