// SPDX-License-Identifier: AGPL-3.0-only
import { createSignal } from "solid-js";
import { CommandlineSubgroupKey } from "../commandline/types";
import { PageName } from "../pages/page";
import { showModal } from "./modals";

export const [getActivePage, setActivePage] = createSignal<PageName>("loading");

export const [getThemeIndicator, setThemeIndicator] = createSignal<{
  /**
   * human readable display name, this is not the ThemeName.
   * e.g. the display is `serika dark` for the ThemeName `serika_dark`
   */
  text: string;
  isFavorite: boolean;
}>({
  text: "serika dark",
  isFavorite: false,
});

export const [getCommandlineSubgroup, setCommandlineSubgroup] = createSignal<
  string | null
>(null);

export const [getGlobalOffsetTop, setGlobalOffsetTop] = createSignal(0);
export const [getIsScreenshotting, setIsScreenshotting] = createSignal(false);

export const [getUserId, setUserId] = createSignal<string | null>(null);
export const isAuthenticated = (): boolean => getUserId() !== null;
export const [isUserVerified, setUserVerified] = createSignal(false);

export const [getSelectedProfileName, setSelectedProfileName] = createSignal<
  string | undefined
>(undefined);

export function showCommandLineForConfig(
  selector: CommandlineSubgroupKey,
): void {
  setCommandlineSubgroup(selector);
  showModal("Commandline");
}

export const [getCustomTextIndicator, setCustomTextIndicator] = createSignal<
  { name: string; isLong: boolean } | undefined
>(undefined);
