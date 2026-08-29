// SPDX-License-Identifier: AGPL-3.0-only
import { cleanup, render } from "@solidjs/testing-library";
import { createStore } from "solid-js/store";
import { afterEach, describe, expect, it, vi } from "vitest";
import { CodeFile, CodeFileIntel, CodeIntelShared } from "@monkeytype/schemas/codebases";

import { ContextPanel } from "../../../../../src/ts/components/pages/code/context/ContextPanel";
import { CodeEngineState } from "../../../../../src/ts/components/test/code/types";
import { emitContextCommand, setContextOpen } from "../../../../../src/ts/states/code-context";
import { ContextProvider, ProviderMeta } from "../../../../../src/ts/test/code/context/provider";
import { IntelProvider } from "../../../../../src/ts/test/code/context/providers/intel";
import { materialiseIntel } from "../../../../../src/ts/test/code/context/shared";
import ttyFile from "../../../../fixtures/intel/v2/0026_tty.json";
import ttyIntel from "../../../../fixtures/intel/v2/0026_tty.intel.json";
import ttyShared from "../../../../fixtures/intel/v2/bubbletea.intel-shared.json";

// what the loader hands the provider: the served sidecar with the shared doc merged in
const RESOLVED = materialiseIntel(ttyIntel as unknown as CodeFileIntel, ttyShared as unknown as CodeIntelShared).intel;
vi.mock("../../../../../src/ts/controllers/codebase-controller", () => ({
  getFileIntel: async () => RESOLVED,
}));

const FILE = ttyFile as unknown as CodeFile;
const META: ProviderMeta = { language: "go", codebase: "bubbletea", fileId: "0026_tty", path: "tty.go" };

/** chunk 5 line 2 = `if err := term.Restore(p.ttyInput.Fd(), p.previousTtyInputState); err != nil {`
 *  elements: if(0) err(1) term(2) Restore(3) p(4) ttyInput(5) Fd(6) p(7) previousTtyInputState(8) err(9) nil(10) */
function state(over: Partial<CodeEngineState> = {}): CodeEngineState {
  return {
    activeChunkIndex: 5,
    activeLineIndex: 2,
    lineOrdinal: 40,
    caretCharIndex: 0,
    caretSegmentIndex: 9, // Restore
    status: {},
    skippedLineKeys: {},
    completedChunks: [],
    done: false,
    stats: { typedTokens: 0, totalTokens: 0, typedLines: 0, totalLines: 0, skippedLines: 0, skippedTokens: 0, correctKeystrokes: 0, totalKeystrokes: 0, accuracy: 100, elapsedMs: 0 },
    ...over,
  };
}

function spyProvider(): { provider: ContextProvider; calls: () => number } {
  const inner = new IntelProvider();
  let n = 0;
  const provider: ContextProvider = {
    id: "intel",
    label: "intel (test double)",
    prepare: (f, m, s) => inner.prepare(f, m, s),
    contextFor: (req) => {
      n++;
      return inner.contextFor(req);
    },
    symbol: (i) => inner.symbol(i),
    packageCounts: (p) => inner.packageCounts(p),
    stats: () => inner.stats(),
  };
  return { provider, calls: () => n };
}

const tick = async (): Promise<void> => {
  await new Promise((r) => setTimeout(r, 0));
  await new Promise((r) => setTimeout(r, 0));
};
const panel = (c: HTMLElement): HTMLElement => c.querySelector("[data-context-panel]") as HTMLElement;
const card = (p: HTMLElement): HTMLElement => p.querySelector("[data-symbol-card]") as HTMLElement;

describe("ContextPanel v2", () => {
  afterEach(() => {
    cleanup();
    setContextOpen(true);
  });

  it("renders the function card for term.Restore as a parameter table with origin band, chips, returns, doc", async () => {
    const [st, setSt] = createStore<CodeEngineState>(state());
    const { provider, calls } = spyProvider();
    const { container } = render(() => <ContextPanel file={FILE} state={st} meta={META} makeProvider={() => provider} />);
    await tick();
    const p = panel(container);
    expect(p.getAttribute("data-state")).toBe("ready");
    expect(p.getAttribute("data-selected-element")).toBe("3");
    const c = card(p);
    expect(c.getAttribute("data-card")).toBe("function");
    expect(c.querySelector("[data-card-name]")?.textContent).toBe("term.Restore");
    expect(c.querySelector("[data-origin-band]")?.getAttribute("data-origin-band")).toBe("external");
    expect(c.querySelector("[data-origin-label]")?.textContent).toBe("external · github.com/charmbracelet/x/term@v0.2.2");
    expect(c.querySelector("[data-origin-band] a")?.getAttribute("href")).toBe("https://pkg.go.dev/github.com/charmbracelet/x/term@v0.2.2#Restore");
    const rows = [...c.querySelectorAll("[data-param-row]")].map((r) => [r.getAttribute("data-row-kind"), r.getAttribute("data-param-row"), r.querySelector("[data-type-chip]")?.getAttribute("data-type-chip")]);
    expect(rows).toEqual([["param", "fd", "uintptr"], ["param", "oldState", "*State"], ["return", "0", "error"]]);
    // uintptr is not drillable (no symbol); *State and error are
    expect(c.querySelector('[data-param-row="fd"] button[data-drill-key]')).toBeNull();
    expect(c.querySelector('[data-param-row="oldState"] button[data-drill-key]')?.getAttribute("data-drill-key")).toBe("p1");
    expect(p.getAttribute("data-drill-selection")).toBe("p1");
    expect(c.textContent).toContain("Restore restores the terminal connected to the given file descriptor");
    // origin dots on the chips: err (corpus) · term (external) · nil (stdlib)
    const dots = [...p.querySelectorAll("[data-element-strip] [data-origin]")].map((d) => d.getAttribute("data-origin"));
    expect(dots).toEqual(["corpus", "external", "external", "corpus", "corpus", "external", "corpus", "corpus", "corpus", "stdlib"]);
    // also on this line + line facts
    expect(p.querySelector("[data-also-on-line]")?.textContent).toContain("ttyInput");
    expect(p.querySelector("[data-line-facts]")?.textContent).toBe("calls term.Restore (external), File.Fd (external) · reads 2 fields · declares err");
    // mid-token keystrokes: nothing re-runs, nothing re-renders
    const html = p.innerHTML;
    setSt("caretCharIndex", 5);
    setSt("caretCharIndex", 6);
    await tick();
    expect(calls()).toBe(1);
    expect(p.innerHTML).toBe(html);
  });

  it("drills with the chords: Alt+↓ selects the return chip, Alt+Enter opens the error interface card, Alt+Backspace returns", async () => {
    const [st, setSt] = createStore<CodeEngineState>(state());
    const { provider, calls } = spyProvider();
    const { container } = render(() => <ContextPanel file={FILE} state={st} meta={META} makeProvider={() => provider} />);
    await tick();
    const p = panel(container);
    emitContextCommand({ kind: "select", delta: 1 });
    await tick();
    expect(p.getAttribute("data-drill-selection")).toBe("r0");
    expect(card(p).querySelector('[data-drill-key="r0"]')?.getAttribute("data-selected")).toBe("true");
    emitContextCommand({ kind: "drill" });
    await tick();
    expect(p.getAttribute("data-drill-depth")).toBe("1");
    expect(p.querySelector("[data-breadcrumb]")?.textContent).toContain("Restore→error");
    const c = card(p);
    expect(c.getAttribute("data-card")).toBe("type");
    expect(c.querySelector("[data-card-badge]")?.textContent).toBe("interface");
    expect(c.querySelector("[data-origin-label]")?.textContent).toBe("standard library · go1.27.0 · builtin");
    expect(c.querySelector('[data-member-row="Error"]')?.textContent).toContain("() → string");
    // keystrokes while drilled: no re-render either
    const html = p.innerHTML;
    setSt("caretCharIndex", 7);
    await tick();
    expect(p.innerHTML).toBe(html);
    expect(calls()).toBe(1);
    emitContextCommand({ kind: "back" });
    await tick();
    expect(p.getAttribute("data-drill-depth")).toBe("0");
    expect(p.getAttribute("data-drill-selection")).toBe("r0"); // restored
    expect(card(p).getAttribute("data-card")).toBe("function");
    // moving to another element resets the drill
    emitContextCommand({ kind: "drill" });
    await tick();
    expect(p.getAttribute("data-drill-depth")).toBe("1");
    emitContextCommand({ kind: "cycle", delta: 1 });
    await tick();
    expect(p.getAttribute("data-drill-depth")).toBe("0");
    expect(p.getAttribute("data-selected-element")).toBe("4");
  });

  it("p → *Program → member: variable card with type preview, struct card grouped + capped, mouse drill on a member (no focus steal)", async () => {
    const [st] = createStore<CodeEngineState>(state({ caretSegmentIndex: 11 })); // p
    const { container } = render(() => <ContextPanel file={FILE} state={st} meta={META} />);
    await tick();
    const p = panel(container);
    let c = card(p);
    expect(c.getAttribute("data-card")).toBe("variable");
    expect(c.querySelector("[data-card-badge]")?.textContent).toBe("parameter");
    expect(c.querySelector("[data-declared-type-row] [data-type-chip]")?.getAttribute("data-type-chip")).toBe("*Program");
    expect(c.querySelector("[data-declared-at]")?.textContent).toContain("declared at line 41 · parameter of restoreInput");
    expect(c.querySelector("[data-type-preview]")?.getAttribute("data-type-preview")).toBe("Program");
    expect([...c.querySelectorAll("[data-type-preview] [data-member-row]")].map((m) => m.getAttribute("data-member-row"))).toEqual(["Kill", "Printf", "Println", "Quit", "ReleaseTerminal"]);
    // DEV hook drives the same reducer
    const cur = window.__codeContext!.drill(["enter"]);
    await tick();
    expect(cur?.drill.stack.map((f) => f.label)).toEqual(["*Program"]);
    expect(cur?.focus?.card).toBe("type");
    c = card(p);
    expect(c.querySelector("[data-card-badge]")?.textContent).toBe("struct");
    expect(c.querySelector("[data-origin-label]")?.textContent).toBe("this codebase · tea.go:426");
    expect([...c.querySelectorAll("[data-member-group]")].map((g) => g.getAttribute("data-member-group"))).toEqual(["field", "method"]);
    expect(c.querySelector("[data-members-more]")?.textContent).toContain("63 more (alt + d)");
    // Alt+D expands the member list to everything the sidecar carries
    emitContextCommand({ kind: "toggleDoc" });
    await tick();
    c = card(p);
    expect(c.querySelectorAll("[data-member-row]").length).toBe(60);
    expect(c.querySelector("[data-members-more]")?.textContent).toContain("15 more in the source");
    // click the `input io.Reader` field row → drills into the field symbol (a variable card)
    const active = document.activeElement;
    (c.querySelector('[data-member-row="input"]') as HTMLElement).click();
    await tick();
    expect(document.activeElement).toBe(active);
    expect(p.getAttribute("data-drill-depth")).toBe("2");
    expect(p.querySelector("[data-breadcrumb]")?.textContent).toContain("p→*Program→input");
    c = card(p);
    expect(c.getAttribute("data-card")).toBe("variable");
    expect(c.querySelector("[data-card-badge]")?.textContent).toBe("field");
    expect(c.querySelector("[data-declared-type-row] [data-type-chip]")?.getAttribute("data-type-chip")).toBe("io.Reader");
    expect(c.querySelector("[data-type-preview] [data-member-row]")?.textContent).toContain("Read");
    // chip click → the stdlib interface card (appended from the shared doc)
    (c.querySelector("[data-declared-type-row] button[data-drill-key]") as HTMLElement).click();
    await tick();
    c = card(p);
    expect(c.querySelector("[data-origin-label]")?.textContent).toBe("standard library · go1.27.0 · io");
    expect(c.querySelector('[data-member-row="Read"]')?.textContent).toContain("(p []byte) → (n int, err error)");
    // breadcrumb click pops back to the root
    (p.querySelector('[data-crumb="0"]') as HTMLElement).click();
    await tick();
    expect(p.getAttribute("data-drill-depth")).toBe("0");
    expect(window.__codeContext?.current()?.focus?.card).toBe("variable");
  });

  it("OpenTTY: returns *os.File chips that open the stdlib struct card with its methods", async () => {
    const [st] = createStore<CodeEngineState>(state({ activeChunkIndex: 10, activeLineIndex: 0, caretSegmentIndex: 2 }));
    const { container } = render(() => <ContextPanel file={FILE} state={st} meta={META} />);
    await tick();
    const p = panel(container);
    expect(card(p).textContent).toContain("you are typing the definition of OpenTTY");
    const cur = window.__codeContext!.drill(["select:*os.File", "enter", "doc"]); // doc = Alt+D: every carried member
    await tick();
    expect(cur?.focus?.card).toBe("type");
    const c = card(p);
    expect(c.querySelector("[data-card-name]")?.textContent).toBe("os.File");
    expect(c.querySelector("[data-origin-label]")?.textContent).toBe("standard library · go1.27.0 · os");
    const names = [...c.querySelectorAll('[data-member-group="method"] [data-member-row]')].map((m) => m.getAttribute("data-member-row"));
    expect(names).toContain("Fd");
    expect(names).toContain("Read");
    expect(names).toContain("Write");
    expect(names).toContain("Close");
    expect(c.querySelector('[data-member-row="Fd"]')?.textContent).toContain("() → uintptr");
  });
});
