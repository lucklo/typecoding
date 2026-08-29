// SPDX-License-Identifier: AGPL-3.0-only
/**
 * Drill-down state (intel-spec-v2 §4): a breadcrumb stack of symbol-table
 * indices above the focus card + the in-card selection over the card's
 * drillables. Pure reducer — the panel keeps the state in local signals and
 * resets it whenever the line or the selected element changes.
 */
import type { Drillable } from "./cards";

export type DrillFrame = {
  /** symbol-table index of the card shown at this depth */
  symbol: number;
  /** breadcrumb label (the chip/member text that was opened) */
  label: string;
  /** the in-card selection the frame was entered from (restored on back) */
  from: number;
};

export type DrillState = {
  stack: DrillFrame[];
  /** index into the current card's drillables */
  selection: number;
};

export const DRILL_ROOT: DrillState = { stack: [], selection: 0 };
export const DRILL_MAX_DEPTH = 8;

export type DrillCommand =
  | { kind: "select"; delta: 1 | -1 }
  | { kind: "selectKey"; key: string }
  | { kind: "enter" }
  | { kind: "back" }
  /** mouse: open a specific drillable of the current card */
  | { kind: "open"; key: string }
  /** open a symbol directly (a chip that is not in the drillables list) */
  | { kind: "push"; symbol: number; label: string };

/** `root` = the symbol the depth-0 card shows (the selected element's), so
 *  opening it from one of its own chips (a method's `*Program` receiver on
 *  the `Program` card) is "already there", exactly like re-opening the top
 *  frame. */
export function reduceDrill(
  state: DrillState,
  cmd: DrillCommand,
  drillables: Drillable[],
  root?: number,
): DrillState {
  const n = drillables.length;
  const top = state.stack[state.stack.length - 1];
  const current = top === undefined ? root : top.symbol;
  const push = (symbol: number, label: string): DrillState => {
    if (state.stack.length >= DRILL_MAX_DEPTH) return state;
    if (current === symbol) return state; // already there
    return {
      stack: [...state.stack, { symbol, label, from: state.selection }],
      selection: 0,
    };
  };
  switch (cmd.kind) {
    case "select": {
      if (n === 0) return state;
      const sel = (((state.selection + cmd.delta) % n) + n) % n;
      return sel === state.selection ? state : { ...state, selection: sel };
    }
    case "selectKey": {
      const i = drillables.findIndex((d) => d.key === cmd.key);
      return i < 0 || i === state.selection ? state : { ...state, selection: i };
    }
    case "enter": {
      const d = drillables[state.selection];
      return d === undefined ? state : push(d.symbol, d.label);
    }
    case "open": {
      const d = drillables.find((x) => x.key === cmd.key);
      return d === undefined ? state : push(d.symbol, d.label);
    }
    case "push":
      return push(cmd.symbol, cmd.label);
    case "back": {
      if (top === undefined) return state;
      return { stack: state.stack.slice(0, -1), selection: top.from };
    }
  }
}
