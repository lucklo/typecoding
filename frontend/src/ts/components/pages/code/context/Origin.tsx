// SPDX-License-Identifier: AGPL-3.0-only
import { JSXElement } from "solid-js";

import { OriginWhere } from "../../../../test/code/context/cards";
import { FaSolidIcon } from "../../../../types/font-awesome";
import { cn } from "../../../../utils/cn";

/**
 * Origin colours (fixed, intel-spec-v2 §4): corpus = accent (`main`),
 * stdlib = blue, external = purple. Kept as literal hex so the three stay
 * distinguishable on every theme (the accent already follows the theme).
 */
export const ORIGIN_DOT_CLASS: Record<OriginWhere, string> = {
  corpus: "bg-main",
  stdlib: "bg-[#5aa9ff]",
  external: "bg-[#c78bff]",
};
export const ORIGIN_TEXT_CLASS: Record<OriginWhere, string> = {
  corpus: "text-main",
  stdlib: "text-[#5aa9ff]",
  external: "text-[#c78bff]",
};
export const ORIGIN_ICON: Record<OriginWhere, FaSolidIcon> = {
  corpus: "fa-file-code",
  stdlib: "fa-book",
  external: "fa-cube",
};

/** The small dot on chips. */
export function OriginDot(props: { where: OriginWhere; class?: string }): JSXElement {
  return (
    <span
      class={cn("inline-block h-1.5 w-1.5 shrink-0 rounded-full", ORIGIN_DOT_CLASS[props.where], props.class)}
      data-origin={props.where}
      aria-hidden="true"
    ></span>
  );
}
