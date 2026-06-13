// SPDX-License-Identifier: AGPL-3.0-only
import { JSXElement, onCleanup, onMount } from "solid-js";

import { getIsScreenshotting } from "../../../states/core";
import { getFocus } from "../../../states/test";
import { cn } from "../../../utils/cn";
import { Logo } from "./Logo";
import { Nav } from "./Nav";

export function Header(): JSXElement {
  let headerEl: HTMLElement | undefined;

  // Publish the live header height so the #app grid can size the main row to
  // (viewport - header), keeping the footer just below the fold. Measured (not
  // hardcoded) so it tracks logged-in/out header variants and mobile wrapping.
  onMount(() => {
    if (headerEl === undefined) return;
    const el = headerEl;
    const setHeight = (): void => {
      document.documentElement.style.setProperty(
        "--header-height",
        `${el.offsetHeight}px`,
      );
    };
    setHeight();
    const ro = new ResizeObserver(setHeight);
    ro.observe(el);
    onCleanup(() => ro.disconnect());
  });

  return (
    <header
      ref={(el) => (headerEl = el)}
      class={cn("flex place-items-center gap-2", {
        "opacity-0": getIsScreenshotting(),
      })}
      data-ui-element="header"
      data-focused={getFocus() ? "" : undefined}
    >
      <Logo />
      <Nav />
    </header>
  );
}
