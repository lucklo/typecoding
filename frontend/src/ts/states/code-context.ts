// SPDX-License-Identifier: AGPL-3.0-only
/**
 * Context panel state: open/closed (localStorage-backed, `codeContextOpen`),
 * the `?ctx=on|off` URL switch, the Alt chords and a command signal the panel
 * consumes. Module-level signals, same idiom as states/code-session.ts.
 */
import { createSignal } from "solid-js";
import { z } from "zod";

import { LocalStorageWithSchema } from "../utils/local-storage-with-schema";

export const CODE_CONTEXT_OPEN_KEY = "codeContextOpen";
/** Open by default during the prototype round (product default: open question). */
export const CONTEXT_DEFAULT_OPEN = true;

const openStore = new LocalStorageWithSchema<boolean>({
  key: CODE_CONTEXT_OPEN_KEY,
  schema: z.boolean(),
  fallback: CONTEXT_DEFAULT_OPEN,
});

const [isContextOpen, setOpenSignal] = createSignal<boolean>(openStore.get());
export { isContextOpen };

export function setContextOpen(open: boolean): void {
  openStore.set(open);
  setOpenSignal(open);
}

export function toggleContextOpen(): void {
  setContextOpen(!isContextOpen());
}

export type ContextCommandInput =
  | { kind: "cycle"; delta: 1 | -1 }
  | { kind: "toggleDoc" }
  /** v2 drill-down: Alt+↑/↓ move the in-card selection, Alt+Enter opens the
   *  selected chip/member, Alt+Backspace goes back up the breadcrumb */
  | { kind: "select"; delta: 1 | -1 }
  | { kind: "drill" }
  | { kind: "back" };
export type ContextCommand = ContextCommandInput & { seq: number };

let seq = 0;
const [contextCommand, setContextCommand] = createSignal<
  ContextCommand | undefined
>(undefined);
export { contextCommand };

export function emitContextCommand(cmd: ContextCommandInput): void {
  seq++;
  setContextCommand({ ...cmd, seq });
}

/**
 * `?ctx=on` (or `?ctx=intel`) opens the panel, `?ctx=off` closes it; the
 * choice persists like a click on the rail button. Anything else is ignored.
 */
export function applyContextUrlParam(
  search: string = window.location.search,
): void {
  const ctx = new URLSearchParams(search).get("ctx");
  if (ctx === null) return;
  const v = ctx.toLowerCase();
  if (v === "off" || v === "0" || v === "false") {
    setContextOpen(false);
  } else if (v === "on" || v === "1" || v === "true" || v === "intel") {
    setContextOpen(true);
  }
}

/**
 * Alt chords (no Ctrl/Meta): Alt+I toggle · Alt+←/→ previous/next element ·
 * Alt+D expand/collapse doc · Alt+↑/↓ in-card selection · Alt+Enter drill ·
 * Alt+Backspace back. Matched on `e.code` (macOS Option+letter yields a dead
 * key in `e.key`) with an `e.key` fallback for synthetic events. Returns true
 * when consumed (the caller preventDefaults and returns).
 */
export function handleContextHotkey(e: KeyboardEvent): boolean {
  if (!e.altKey || e.ctrlKey || e.metaKey) return false;
  const code = e.code;
  const key = typeof e.key === "string" ? e.key : "";
  const is = (c: string, k: string): boolean =>
    code === c || (code === "" && key.toLowerCase() === k.toLowerCase());
  if (is("KeyI", "i")) {
    if (!e.repeat) toggleContextOpen();
    return true;
  }
  if (!isContextOpen()) return false;
  if (is("ArrowLeft", "ArrowLeft")) {
    emitContextCommand({ kind: "cycle", delta: -1 });
    return true;
  }
  if (is("ArrowRight", "ArrowRight")) {
    emitContextCommand({ kind: "cycle", delta: 1 });
    return true;
  }
  if (is("KeyD", "d")) {
    if (!e.repeat) emitContextCommand({ kind: "toggleDoc" });
    return true;
  }
  if (is("ArrowUp", "ArrowUp")) {
    emitContextCommand({ kind: "select", delta: -1 });
    return true;
  }
  if (is("ArrowDown", "ArrowDown")) {
    emitContextCommand({ kind: "select", delta: 1 });
    return true;
  }
  if (is("Enter", "Enter") || is("NumpadEnter", "Enter")) {
    if (!e.repeat) emitContextCommand({ kind: "drill" });
    return true;
  }
  if (is("Backspace", "Backspace")) {
    if (!e.repeat) emitContextCommand({ kind: "back" });
    return true;
  }
  return false;
}
