// SPDX-License-Identifier: AGPL-3.0-only
import { JSXElement } from "solid-js";

// The X (formerly Twitter) logo as an inline SVG. This project pins
// FontAwesome 5.15.4, which predates the `x-twitter` glyph (added in FA 6.4.2),
// so the mark is shipped inline. Sizes to 1em and inherits `currentColor`.
export function XLogo(props: { class?: string }): JSXElement {
  return (
    <svg
      class={props.class ?? "h-[1em] w-[1em]"}
      viewBox="0 0 24 24"
      fill="currentColor"
      aria-hidden="true"
    >
      <path d="M18.244 2.25h3.308l-7.227 8.26 8.502 11.24h-6.66l-5.214-6.817L4.99 21.75H1.68l7.73-8.835L1.254 2.25H8.08l4.713 6.231zm-1.161 17.52h1.833L7.084 4.126H5.117z"></path>
    </svg>
  );
}
