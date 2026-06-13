// SPDX-License-Identifier: AGPL-3.0-only
import { createSignal } from "solid-js";
import type { SessionStatsData } from "../components/pages/code/SessionStats";

/**
 * Module-level signal holding the live code-typing session stats, or `undefined`
 * when no session is active. Lets the global header render a session HUD that
 * mirrors the active trainer.
 */

const [getCodeSession, setCodeSession] = createSignal<
  SessionStatsData | undefined
>(undefined);

export { getCodeSession, setCodeSession };
