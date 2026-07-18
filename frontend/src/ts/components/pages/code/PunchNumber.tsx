// SPDX-License-Identifier: AGPL-3.0-only
import { JSXElement, createEffect } from "solid-js";

import { cn } from "../../../utils/cn";

/**
 * Renders a numeric value that "punches" — a quick typewriter-style stamp
 * (scale + drop + brightness flash) — every time the value changes. Uses the
 * Web Animations API so the animation reliably restarts on each change (CSS
 * keyframes don't re-trigger when only the text content updates). `tabular-nums`
 * keeps the width stable so neighbouring stats don't jitter. `punch={false}`
 * renders the value without the stamp — for continuously ticking values (a
 * flowing clock) where a per-change animation would pulse nonstop.
 */
export function PunchNumber(props: {
  value: string | number;
  class?: string;
  punch?: boolean;
}): JSXElement {
  let el: HTMLSpanElement | undefined;

  // The effect re-runs whenever `value` changes (it reads it). `prev` is
  // undefined on the first run, so the initial render does not animate.
  createEffect((prev: string | number | undefined) => {
    const value = props.value;
    const node = el;
    if (
      (props.punch ?? true) &&
      node !== undefined &&
      prev !== undefined &&
      value !== prev
    ) {
      if (typeof node.animate === "function") {
        node.animate(
          [
            {
              transform: "translateY(-0.14em) scale(1.35)",
              filter: "brightness(1.7)",
              offset: 0,
            },
            {
              transform: "translateY(0) scale(1)",
              filter: "brightness(1)",
              offset: 1,
            },
          ],
          { duration: 170, easing: "cubic-bezier(.2,.8,.2,1)" },
        );
      }
    }
    return value;
  }, undefined);

  return (
    <span
      ref={(node) => (el = node)}
      class={cn("inline-block tabular-nums", props.class)}
    >
      {props.value}
    </span>
  );
}

export default PunchNumber;
