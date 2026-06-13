// SPDX-License-Identifier: AGPL-3.0-only
import { createSignal } from "solid-js";

/**
 * The teleprompter's auto-fit code font, shared so the file header above the
 * editor can reproduce the column's `em`-based horizontal padding and line its
 * path up with the line-number gutter, while keeping its own text size. (The
 * column + header are both full-width left-aligned in the same section, so they
 * match width intrinsically — no shared width signal needed.)
 */
const [getCodeColumnFont, setCodeColumnFont] = createSignal<number>(18);

export { getCodeColumnFont, setCodeColumnFont };
