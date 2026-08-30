// SPDX-License-Identifier: AGPL-3.0-only
import { describe, expect, it } from "vitest";
import { Drillable } from "../../../../src/ts/test/code/context/cards";
import {
  DRILL_MAX_DEPTH,
  DRILL_ROOT,
  DrillState,
  reduceDrill,
} from "../../../../src/ts/test/code/context/drill";

const D: Drillable[] = [
  { key: "p1", symbol: 40, label: "*State" },
  { key: "r0", symbol: 20, label: "error" },
  { key: "m3", symbol: 9, label: "Program" },
];

describe("drill reducer", () => {
  it("moves the in-card selection with wrap-around and is a no-op without drillables", () => {
    let s: DrillState = DRILL_ROOT;
    s = reduceDrill(s, { kind: "select", delta: 1 }, D);
    expect(s.selection).toBe(1);
    s = reduceDrill(s, { kind: "select", delta: -1 }, D);
    s = reduceDrill(s, { kind: "select", delta: -1 }, D);
    expect(s.selection).toBe(2); // wrapped
    expect(reduceDrill(DRILL_ROOT, { kind: "select", delta: 1 }, [])).toBe(DRILL_ROOT);
    expect(reduceDrill(s, { kind: "selectKey", key: "r0" }, D).selection).toBe(1);
    expect(reduceDrill(s, { kind: "selectKey", key: "nope" }, D)).toBe(s);
  });

  it("enter pushes the selected drillable and remembers where it came from; back restores it", () => {
    let s = reduceDrill(DRILL_ROOT, { kind: "select", delta: 1 }, D); // r0
    s = reduceDrill(s, { kind: "enter" }, D);
    expect(s.stack).toEqual([{ symbol: 20, label: "error", from: 1 }]);
    expect(s.selection).toBe(0);
    // inside the error card: one drillable, enter again
    const inner: Drillable[] = [{ key: "m0", symbol: 77, label: "Error" }];
    s = reduceDrill(s, { kind: "enter" }, inner);
    expect(s.stack.map((f) => f.symbol)).toEqual([20, 77]);
    s = reduceDrill(s, { kind: "back" }, []);
    expect(s.stack.map((f) => f.symbol)).toEqual([20]);
    s = reduceDrill(s, { kind: "back" }, []);
    expect(s.stack).toEqual([]);
    expect(s.selection).toBe(1); // restored
    expect(reduceDrill(s, { kind: "back" }, D)).toBe(s); // at root: no-op
  });

  it("open/push by key or symbol; never pushes the symbol already on top; caps the depth", () => {
    let s = reduceDrill(DRILL_ROOT, { kind: "open", key: "m3" }, D);
    expect(s.stack[0]?.symbol).toBe(9);
    expect(reduceDrill(s, { kind: "push", symbol: 9, label: "Program" }, D)).toBe(s);
    expect(reduceDrill(s, { kind: "open", key: "zzz" }, D)).toBe(s);
    for (let i = 0; i < DRILL_MAX_DEPTH + 3; i++) {
      s = reduceDrill(s, { kind: "push", symbol: 100 + i, label: `s${i}` }, D);
    }
    expect(s.stack.length).toBe(DRILL_MAX_DEPTH);
  });

  it("treats the root card's own symbol as 'already there' at depth 0, but not deeper", () => {
    // the root type card `Program` (symbol 9): a method's `*Program` receiver chip / the m3 drillable
    expect(reduceDrill(DRILL_ROOT, { kind: "push", symbol: 9, label: "*Program" }, D, 9)).toBe(DRILL_ROOT);
    expect(reduceDrill(DRILL_ROOT, { kind: "open", key: "m3" }, D, 9)).toBe(DRILL_ROOT);
    expect(reduceDrill(DRILL_ROOT, { kind: "enter" }, D, 40)).toBe(DRILL_ROOT); // selection 0 = p1 (*State = 40)
    // other symbols still open, and from a deeper card the root is a different frame again
    const s = reduceDrill(DRILL_ROOT, { kind: "open", key: "r0" }, D, 9);
    expect(s.stack.map((f) => f.symbol)).toEqual([20]);
    expect(reduceDrill(s, { kind: "push", symbol: 9, label: "Program" }, D, 9).stack.map((f) => f.symbol)).toEqual([20, 9]);
    // no root known (a card without a symbol table index): the old top-only rule
    expect(reduceDrill(DRILL_ROOT, { kind: "push", symbol: 9, label: "Program" }, D).stack.length).toBe(1);
  });
});
