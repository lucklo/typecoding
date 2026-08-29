// SPDX-License-Identifier: AGPL-3.0-only
import { beforeEach, describe, expect, it } from "vitest";
import {
  CODE_CONTEXT_OPEN_KEY,
  applyContextUrlParam,
  contextCommand,
  handleContextHotkey,
  isContextOpen,
  setContextOpen,
} from "../../../../src/ts/states/code-context";

function key(init: KeyboardEventInit & { code?: string }): KeyboardEvent {
  return new KeyboardEvent("keydown", { bubbles: true, cancelable: true, ...init });
}

describe("states/code-context", () => {
  beforeEach(() => {
    setContextOpen(true);
  });

  it("persists the open state", () => {
    setContextOpen(false);
    expect(isContextOpen()).toBe(false);
    expect(window.localStorage.getItem(CODE_CONTEXT_OPEN_KEY)).toBe("false");
    setContextOpen(true);
    expect(window.localStorage.getItem(CODE_CONTEXT_OPEN_KEY)).toBe("true");
  });

  it("applies ?ctx=on|off and ignores anything else", () => {
    applyContextUrlParam("?ctx=off");
    expect(isContextOpen()).toBe(false);
    applyContextUrlParam("?ctx=on");
    expect(isContextOpen()).toBe(true);
    applyContextUrlParam("?ctx=0");
    expect(isContextOpen()).toBe(false);
    applyContextUrlParam("?ctx=intel");
    expect(isContextOpen()).toBe(true);
    applyContextUrlParam("?ctx=bogus");
    expect(isContextOpen()).toBe(true);
    applyContextUrlParam("?other=1");
    expect(isContextOpen()).toBe(true);
  });

  it("consumes Alt+I (toggle) matched on e.code, ignoring repeat", () => {
    expect(handleContextHotkey(key({ altKey: true, code: "KeyI", key: "ˆ" }))).toBe(true);
    expect(isContextOpen()).toBe(false);
    expect(handleContextHotkey(key({ altKey: true, code: "KeyI", key: "i", repeat: true }))).toBe(true);
    expect(isContextOpen()).toBe(false); // repeat consumed but not toggled
    expect(handleContextHotkey(key({ altKey: true, code: "KeyI", key: "i" }))).toBe(true);
    expect(isContextOpen()).toBe(true);
    // e.key fallback for synthetic events without a code
    expect(handleContextHotkey(key({ altKey: true, key: "i" }))).toBe(true);
    expect(isContextOpen()).toBe(false);
  });

  it("ignores Ctrl+I, plain i, Alt+Enter and Alt+Shift combos it does not own", () => {
    expect(handleContextHotkey(key({ ctrlKey: true, code: "KeyI", key: "i" }))).toBe(false);
    expect(handleContextHotkey(key({ code: "KeyI", key: "i" }))).toBe(false);
    expect(handleContextHotkey(key({ altKey: true, code: "Enter", key: "Enter" }))).toBe(false);
    expect(handleContextHotkey(key({ altKey: true, metaKey: true, code: "KeyI", key: "i" }))).toBe(false);
    expect(isContextOpen()).toBe(true);
  });

  it("emits cycle/toggleDoc commands only while open", () => {
    expect(handleContextHotkey(key({ altKey: true, code: "ArrowRight", key: "ArrowRight" }))).toBe(true);
    expect(contextCommand()).toMatchObject({ kind: "cycle", delta: 1 });
    const seq1 = contextCommand()?.seq;
    expect(handleContextHotkey(key({ altKey: true, code: "ArrowLeft", key: "ArrowLeft" }))).toBe(true);
    expect(contextCommand()).toMatchObject({ kind: "cycle", delta: -1 });
    expect(contextCommand()?.seq).toBe((seq1 ?? 0) + 1);
    expect(handleContextHotkey(key({ altKey: true, code: "KeyD", key: "d" }))).toBe(true);
    expect(contextCommand()).toMatchObject({ kind: "toggleDoc" });
    setContextOpen(false);
    const before = contextCommand()?.seq;
    expect(handleContextHotkey(key({ altKey: true, code: "ArrowRight", key: "ArrowRight" }))).toBe(false);
    expect(contextCommand()?.seq).toBe(before);
  });
});
