// SPDX-License-Identifier: AGPL-3.0-only
import { For, JSXElement, Show } from "solid-js";

import { useCustomThemesLiveQuery } from "../../../collections/custom-themes";
import { setConfig } from "../../../config/setters";
import { Config } from "../../../config/store";
import {
  getThemeIndicator,
  isAuthenticated,
  setCommandlineSubgroup,
} from "../../../states/core";
import { showModal } from "../../../states/modals";
import { showNoticeNotification } from "../../../states/notifications";
import { getTheme } from "../../../states/theme";
import { Fa } from "../../common/Fa";

// Footer theme switcher. Mirrors the color-swatch preview shown in the theme
// command line (commandline.ts `.themeBubbles`): a pill in the theme bg with a
// dot per key colour. Click opens the theme picker; shift-click toggles the
// custom theme (same behaviour as the old compact indicator).
export function ThemeSwitcher(): JSXElement {
  const themes = useCustomThemesLiveQuery();

  const handleClick = (e: MouseEvent): void => {
    if (e.shiftKey) {
      if (Config.customTheme) {
        setConfig("customTheme", false);
        return;
      }
      if (isAuthenticated() && themes().length < 1) {
        showNoticeNotification("No custom themes!");
        setConfig("customTheme", false);
        return;
      }
      setConfig("customTheme", true);
      return;
    }
    setCommandlineSubgroup(Config.customTheme ? "customTheme" : "themes");
    showModal("Commandline");
  };

  // The visible palette: matches the command-line preview, plus caret/error so
  // the swatch reads as a real theme fingerprint.
  const bubbles = (): string[] => {
    const t = getTheme();
    return [t.main, t.sub, t.text, t.caret, t.error];
  };

  return (
    <button
      type="button"
      class="group flex w-fit cursor-pointer flex-col items-start gap-2.5 border-0 bg-transparent p-0 text-left"
      aria-label="Change theme (shift-click toggles custom theme)"
      data-balloon-pos="up"
      onClick={handleClick}
    >
      <span class="flex items-center gap-2 text-base font-medium text-text transition-colors group-hover:text-main">
        <Fa icon="fa-palette" fixedWidth />
        <span class="flex items-center gap-1.5">
          {getThemeIndicator().text}
          <Show when={getThemeIndicator().isFavorite}>
            <Fa icon="fa-star" size={0.7} class="text-main" />
          </Show>
        </span>
      </span>
      <span
        class="flex items-center gap-2 rounded-full border border-sub/30 px-2.5 py-2 transition-transform group-hover:scale-105"
        style={{ "background-color": getTheme().bg }}
      >
        <For each={bubbles()}>
          {(color) => (
            <span
              class="size-3.5 rounded-full"
              style={{ "background-color": color }}
            ></span>
          )}
        </For>
      </span>
    </button>
  );
}
