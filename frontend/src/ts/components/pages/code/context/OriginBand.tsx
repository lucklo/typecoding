// SPDX-License-Identifier: AGPL-3.0-only
import { JSXElement, Show } from "solid-js";

import { Origin } from "../../../../test/code/context/cards";
import { cn } from "../../../../utils/cn";
import { Fa } from "../../../common/Fa";
import { ORIGIN_ICON, ORIGIN_TEXT_CLASS } from "./Origin";

/**
 * First row of every focus card: the fixed vocabulary label in the origin
 * colour, linked when the sidecar has a url, plus the tier badge.
 */
export function OriginBand(props: {
  origin: Origin;
  tier: "precise" | "fallback";
  confidence: number;
}): JSXElement {
  const label = (): JSXElement => (
    <span class="truncate" data-origin-label>
      {props.origin.label}
    </span>
  );
  return (
    <div
      class="flex min-w-0 items-center gap-1.5 text-[0.72rem]"
      data-origin-band={props.origin.where}
    >
      <Fa icon={ORIGIN_ICON[props.origin.where]} fixedWidth class={ORIGIN_TEXT_CLASS[props.origin.where]} />
      <Show
        when={props.origin.url}
        fallback={<span class={cn("flex min-w-0", ORIGIN_TEXT_CLASS[props.origin.where])}>{label()}</span>}
      >
        {(url) => (
          <a
            href={url()}
            target="_blank"
            rel="noreferrer noopener"
            tabIndex={-1}
            class={cn(
              "flex min-w-0 underline decoration-dotted underline-offset-2 hover:text-text",
              ORIGIN_TEXT_CLASS[props.origin.where],
            )}
            onMouseDown={(e) => e.preventDefault()}
          >
            {label()}
            <Fa icon="fa-external-link-alt" class="ml-1 shrink-0 text-[0.6rem]" />
          </a>
        )}
      </Show>
      <span
        class={cn(
          "ml-auto shrink-0 rounded bg-sub-alt px-1.5 py-0.5 text-[0.65rem]",
          props.tier === "precise" ? "text-text/80" : "text-error",
        )}
        title={
          props.tier === "precise"
            ? "resolved by a precise indexer with dependencies installed"
            : `build-time tree-sitter name resolution (confidence ${props.confidence.toFixed(2)})`
        }
        data-tier={props.tier}
      >
        {props.tier === "precise" ? "exact" : `fallback ${Math.round(props.confidence * 100)}%`}
      </span>
    </div>
  );
}
