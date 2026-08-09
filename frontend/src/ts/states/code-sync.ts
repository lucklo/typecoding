// SPDX-License-Identifier: AGPL-3.0-only
import { createSignal } from "solid-js";

/**
 * Bumped once a server code-progress document has been merged into
 * localStorage (login, or any later sync). Carries no data: consumers re-read
 * the merged localStorage themselves.
 *
 * This exists because the trainer picks its file exactly once, from `onMount`,
 * which runs BEFORE authentication resolves — so a signed-in user on a fresh
 * browser would otherwise sit on the default project's first file while their
 * real progress lands in storage moments later, unread.
 */
const [codeProgressRevision, setCodeProgressRevision] = createSignal(0);

export { codeProgressRevision };

/** Called by the sync layer after a server doc has been merged in. */
export function notifyServerProgressMerged(): void {
  setCodeProgressRevision((n) => n + 1);
}
