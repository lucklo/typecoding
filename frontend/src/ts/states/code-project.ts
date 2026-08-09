// SPDX-License-Identifier: AGPL-3.0-only
import { createSignal } from "solid-js";
import {
  CodeProject,
  DEFAULT_PROJECT,
  CODE_LAST_PROJECT_KEY,
  CodeLastProjectSchema,
} from "../test/code/projects";
import { LocalStorageWithSchema } from "../utils/local-storage-with-schema";

/**
 * Module-level, localStorage-backed signal for the currently selected code
 * project (language × codebase). Shared source of truth so the header project
 * selector and the code trainer stay in sync, and the selection persists across
 * reloads ("resume last project").
 */

const store = new LocalStorageWithSchema<CodeProject>({
  key: CODE_LAST_PROJECT_KEY,
  // CodeLastProjectSchema models the same shape; cast to the output-typed
  // schema (LocalStorageWithSchema treats schema input == output), mirroring
  // progress.ts.
  schema: CodeLastProjectSchema as unknown as Zod.Schema<CodeProject>,
  fallback: DEFAULT_PROJECT,
});

const [project, setProjectSignal] = createSignal<CodeProject>(store.get());

/** Accessor for the current project. */
export { project };

/** Persists the project to localStorage and updates the shared signal. */
export function setProject(p: CodeProject): void {
  store.set(p);
  setProjectSignal(p);
}

/**
 * Whether a project was ever CHOSEN in this browser (vs the default standing
 * in). An absent key is the reliable signal: `LocalStorageWithSchema.get()`
 * returns the fallback without writing, and the only `setProject` callers are
 * the user's own gestures in the project selector. Same idiom as the
 * active-bundle map, where an absent key means "never chosen".
 *
 * Used to decide whether a login may adopt the project holding the user's work
 * in progress — it must never yank someone out of a project they picked here.
 */
export function hasStoredProject(): boolean {
  return window.localStorage.getItem(CODE_LAST_PROJECT_KEY) !== null;
}
