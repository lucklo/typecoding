// SPDX-License-Identifier: AGPL-3.0-only
import { createSignal } from "solid-js";

/**
 * Which tab the settings page shows. The account-settings page was merged into
 * /settings as a second tab; the tab is driven by the `?tab=` query param and
 * set from the /settings route load (which runs on every navigation, including
 * same-path query changes), so deep links and in-app links both work.
 */
export type SettingsTab = "settings" | "account";

export const [settingsTab, setSettingsTab] =
  createSignal<SettingsTab>("settings");

/** Resolve a raw `?tab=` value to a valid tab (defaults to "settings"). */
export function settingsTabFromParam(value: string | null): SettingsTab {
  return value === "account" ? "account" : "settings";
}
