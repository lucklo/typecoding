// SPDX-License-Identifier: AGPL-3.0-only
import { createSignal } from "solid-js";
import {
  ActiveBundles,
  projectKey,
  readActiveBundles,
  writeActiveBundles,
} from "../test/code/active-bundle";

/**
 * Module-level, localStorage-backed signal for the per-project active bundle
 * selection (mirrors states/code-project.ts). Shared source of truth so the
 * trainer, sidebar and completion screen stay in sync, and the selection
 * persists across reloads. `null` = the user explicitly chose free play; an
 * ABSENT key = never chosen (drives the first-open auto-select).
 *
 * Deliberately does NOT import sync.ts (sync merges the server map back in via
 * {@link adoptServerActiveBundles}, so importing it here would be a cycle);
 * callers of {@link setActiveBundle} schedule queueCodeProgressSync themselves.
 */

const [activeBundles, setActiveBundlesSignal] =
  createSignal<ActiveBundles>(readActiveBundles());

/**
 * The active bundle id for a project: a string id, `null` for explicit free
 * play, or `undefined` when never set.
 */
export function activeBundleIdFor(
  language: string,
  codebase: string,
): string | null | undefined {
  const rec = activeBundles();
  const key = projectKey(language, codebase);
  return key in rec ? rec[key] : undefined;
}

/**
 * Persists the selection and updates the shared signal. The active-bundle map
 * rides on the synced progress doc — the caller schedules
 * queueCodeProgressSync() after this (see the module note on the cycle).
 */
export function setActiveBundle(
  language: string,
  codebase: string,
  id: string | null,
): void {
  const rec = readActiveBundles();
  rec[projectKey(language, codebase)] = id;
  writeActiveBundles(rec);
  setActiveBundlesSignal(rec);
}

/**
 * Merges the server's active-bundle map in on login: server-only keys are
 * adopted; any local explicit entry (including `null` = free play) wins — the
 * local device's choice is the freshest.
 */
export function adoptServerActiveBundles(server: ActiveBundles): void {
  const rec = readActiveBundles();
  let changed = false;
  for (const [key, id] of Object.entries(server)) {
    if (!(key in rec)) {
      rec[key] = id;
      changed = true;
    }
  }
  if (!changed) return;
  writeActiveBundles(rec);
  setActiveBundlesSignal(rec);
}
