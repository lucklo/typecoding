// SPDX-License-Identifier: AGPL-3.0-only
import { cleanup, fireEvent, render } from "@solidjs/testing-library";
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

/** Does the control cancel its OWN mousedown? Dispatched with the element
 *  moved out of its row for the duration: Solid runs delegated handlers up
 *  the ancestor chain in one walk, so in place the row's `keepFocus` would
 *  mask a control that lost its handler. jsdom never moves focus on
 *  mousedown, so `defaultPrevented` is the assertion that can fail. */
function cancelsMouseDown(el: HTMLElement): boolean {
  const parent = el.parentNode as Node;
  const next = el.nextSibling;
  document.body.appendChild(el);
  const cancelled = !fireEvent.mouseDown(el);
  parent.insertBefore(el, next);
  return cancelled;
}

/** A real pointer click — mousedown, mouseup, click — on a panel control.
 *  The trainer listens on `window`, so the panel must never take the focus:
 *  every control is tabIndex −1 and prevents its mousedown (asserted on the
 *  control alone AND in place), and the body keeps the focus afterwards. */
function press(el: HTMLElement): void {
  if (el.tagName === "BUTTON" || el.tagName === "A") expect(el.getAttribute("tabindex")).toBe("-1");
  expect(cancelsMouseDown(el)).toBe(true);
  expect(fireEvent.mouseDown(el)).toBe(false);
  fireEvent.mouseUp(el);
  fireEvent.click(el);
  expect(document.activeElement).toBe(document.body);
}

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
    // the `input io.Reader` field row is documented → a row click expands it (v2.1);
    // its ↗ button drills into the field symbol (a variable card)
    press(c.querySelector('[data-member-row="input"] [data-member-open]') as HTMLElement);
    await tick();
    expect(p.getAttribute("data-drill-depth")).toBe("2");
    expect(p.querySelector("[data-breadcrumb]")?.textContent).toContain("p→*Program→input");
    c = card(p);
    expect(c.getAttribute("data-card")).toBe("variable");
    expect(c.querySelector("[data-card-badge]")?.textContent).toBe("field");
    expect(c.querySelector("[data-declared-type-row] [data-type-chip]")?.getAttribute("data-type-chip")).toBe("io.Reader");
    expect(c.querySelector("[data-type-preview] [data-member-row]")?.textContent).toContain("Read");
    // chip click → the stdlib interface card (appended from the shared doc)
    press(c.querySelector("[data-declared-type-row] button[data-drill-key]") as HTMLElement);
    await tick();
    c = card(p);
    expect(c.querySelector("[data-origin-label]")?.textContent).toBe("standard library · go1.27.0 · io");
    expect(c.querySelector('[data-member-row="Read"]')?.textContent).toContain("(p []byte) → (n int, err error)");
    // breadcrumb click pops back to the root
    press(p.querySelector('[data-crumb="0"]') as HTMLElement);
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

  it("v2.1 expandable member rows: chevron toggles the detail, expand all, survives Alt+D, DEV hook, resets on element change", async () => {
    const [st] = createStore<CodeEngineState>(state({ caretSegmentIndex: 11 })); // p
    const { container } = render(() => <ContextPanel file={FILE} state={st} meta={META} />);
    await tick();
    const p = panel(container);
    window.__codeContext!.drill(["enter"]); // p → *Program struct card
    await tick();
    expect(card(p).getAttribute("data-card")).toBe("type");
    const row = (name: string): HTMLElement => card(p).querySelector(`[data-member-row="${name}"]`) as HTMLElement;
    // collapsed = today's row: one truncated doc line, no detail; the chevron is a button
    expect(row("Printf").getAttribute("data-member-key")).toBe("method:Printf");
    expect(row("Printf").getAttribute("data-expanded")).toBe("false");
    expect(row("Printf").querySelector("[data-member-detail]")).toBeNull();
    expect(row("Printf").textContent).toContain("Printf prints above the Program");
    // the summary signature of an expandable row is ONE truncated line (the
    // detail block carries the full table); the whole text sits in the title
    const sig = row("Printf").querySelector("[data-member-sig]") as HTMLElement;
    expect(sig.classList.contains("truncate")).toBe(true);
    expect(sig.classList.contains("break-all")).toBe(false);
    expect(sig.getAttribute("title")).toBe(sig.textContent);
    const toggle = row("Printf").querySelector("[data-member-toggle]") as HTMLElement;
    expect(toggle.tagName).toBe("BUTTON");
    expect(toggle.getAttribute("tabindex")).toBe("-1");
    expect(toggle.getAttribute("aria-expanded")).toBe("false");
    expect(toggle.getAttribute("title")).toBe("expand");
    press(toggle);
    await tick();
    expect(row("Printf").getAttribute("data-expanded")).toBe("true");
    expect(toggle.getAttribute("aria-expanded")).toBe("true");
    expect(toggle.getAttribute("title")).toBe("collapse");
    const detail = row("Printf").querySelector("[data-member-detail]") as HTMLElement;
    expect(detail.textContent).toContain("Printf prints above the Program");
    expect(detail.querySelector("[data-receiver-row] [data-type-chip]")?.getAttribute("data-type-chip")).toBe("*Program");
    expect([...detail.querySelectorAll("[data-param-row]")].map((r) => [r.getAttribute("data-row-kind"), r.getAttribute("data-param-row"), r.querySelector("[data-type-chip]")?.getAttribute("data-type-chip")])).toEqual([["param", "template", "string"], ["param", "args", "any"]]);
    expect(detail.textContent).toContain("— nothing"); // no returns
    expect(detail.querySelector("[data-member-open]")).toBeNull(); // Printf has no symbol of its own
    expect(p.getAttribute("data-expanded-members")).toBe("method:Printf");
    // a row with nothing to expand: spacer instead of a chevron
    expect(row("cancel").querySelector("[data-member-toggle]")).toBeNull();
    expect(row("cancel").getAttribute("data-expanded")).toBe("false");
    // the summary row itself toggles (expandable rows never drill on a row click)
    press(row("Printf"));
    await tick();
    expect(row("Printf").getAttribute("data-expanded")).toBe("false");
    expect(p.getAttribute("data-drill-depth")).toBe("1");
    expect(p.getAttribute("data-expanded-members")).toBe("");
    // expand all / collapse all on the methods group; the fields group (cancel, cancelReader) has nothing to expand
    expect(card(p).querySelector('[data-group-toggle="field"]')).toBeNull();
    const groupToggle = (): HTMLElement => card(p).querySelector('[data-group-toggle="method"]') as HTMLElement;
    expect(groupToggle().textContent).toBe("expand all");
    press(groupToggle());
    await tick();
    const methodRows = (): Element[] => [...card(p).querySelectorAll('[data-member-group="method"] [data-member-row]')];
    expect(methodRows().length).toBe(10);
    expect(methodRows().every((r) => r.getAttribute("data-expanded") === "true")).toBe(true);
    expect(groupToggle().textContent).toBe("collapse all");
    // a sig-only row expands to its parameter table (no doc paragraph)
    const check = row("checkOptimizedMovements").querySelector("[data-member-detail]") as HTMLElement;
    expect(check.querySelector('[data-param-row="s"] [data-type-chip]')?.getAttribute("data-type-chip")).toBe("*term.State");
    expect(check.querySelector("p")).toBeNull();
    // Alt+D rebuilds the card with every carried member — expansion survives (keyed by row key)
    emitContextCommand({ kind: "toggleDoc" });
    await tick();
    expect(card(p).querySelectorAll("[data-member-row]").length).toBe(60);
    expect(row("Printf").getAttribute("data-expanded")).toBe("true");
    expect(row("Send").getAttribute("data-expanded")).toBe("true");
    expect(row("render").getAttribute("data-expanded")).toBe("false"); // newly listed rows start collapsed
    expect(groupToggle().textContent).toBe("expand all");
    expect(card(p).querySelector('[data-group-toggle="field"]')).not.toBeNull(); // documented fields are listed now
    press(groupToggle());
    await tick();
    expect(methodRows().every((r) => r.getAttribute("data-expanded") === "true")).toBe(true);
    press(groupToggle());
    await tick();
    expect(methodRows().every((r) => r.getAttribute("data-expanded") === "false")).toBe(true);
    expect(p.getAttribute("data-expanded-members")).toBe("");
    // DEV hook: expand:<name> toggles, expandall / collapseall
    expect(window.__codeContext!.drill(["expand:Printf"])?.expanded).toEqual(["method:Printf"]);
    expect(window.__codeContext!.drill(["expand:cancel"])?.expanded).toEqual(["method:Printf"]); // not expandable → no-op
    const all = window.__codeContext!.drill(["expandall"])?.expanded ?? [];
    expect(all.length).toBe(card(p).querySelectorAll("[data-member-toggle]").length);
    expect(all.length).toBe(47);
    expect(window.__codeContext!.drill(["collapseall"])?.expanded).toEqual([]);
    window.__codeContext!.drill(["expand:Printf"]);
    await tick();
    expect(p.getAttribute("data-expanded-members")).toBe("method:Printf");
    // Alt+↑/↓ (selection) keeps it; moving to another element resets it with the drill
    emitContextCommand({ kind: "select", delta: 1 });
    await tick();
    expect(p.getAttribute("data-expanded-members")).toBe("method:Printf");
    emitContextCommand({ kind: "cycle", delta: 1 });
    await tick();
    expect(p.getAttribute("data-drill-depth")).toBe("0");
    expect(p.getAttribute("data-expanded-members")).toBe("");
  });

  it("v2.1 click on a type opens its card: a member's chip pushes a frame even when the member is drillable, ← pops, ↗ drills into the member, nested chips open by symbol", async () => {
    const [st] = createStore<CodeEngineState>(state({ caretSegmentIndex: 11 })); // p
    const { container } = render(() => <ContextPanel file={FILE} state={st} meta={META} />);
    await tick();
    const p = panel(container);
    window.__codeContext!.drill(["enter"]); // p → *Program
    await tick();
    const row = (name: string): HTMLElement => card(p).querySelector(`[data-member-row="${name}"]`) as HTMLElement;
    const back = (): HTMLElement => p.querySelector("[data-crumb-back]") as HTMLElement;
    // cancelReader: has its own symbol (drillable row) AND a resolved type chip
    const chip = row("cancelReader").querySelector("[data-type-chip]") as HTMLElement;
    expect(chip.tagName).toBe("BUTTON");
    expect(chip.getAttribute("tabindex")).toBe("-1");
    expect(chip.getAttribute("data-drill-key")).toBeNull(); // the row owns the member's drill key, the chip opens by symbol
    expect(chip.getAttribute("title")).toBe("open cancelreader.CancelReader");
    // cancel: no symbol → plain span, marked unresolved
    const unresolved = row("cancel").querySelector("[data-type-chip]") as HTMLElement;
    expect(unresolved.tagName).toBe("SPAN");
    expect(unresolved.hasAttribute("data-unresolved")).toBe(true);
    press(chip);
    await tick();
    expect(p.getAttribute("data-drill-depth")).toBe("2");
    expect(p.querySelector("[data-breadcrumb]")?.textContent).toContain("p→*Program→cancelreader.CancelReader");
    expect(card(p).getAttribute("data-card")).toBe("type");
    expect(card(p).querySelector("[data-card-name]")?.textContent).toContain("CancelReader");
    // ← pops one frame
    expect(back().getAttribute("title")).toBe("back (alt + backspace)");
    press(back());
    await tick();
    expect(p.getAttribute("data-drill-depth")).toBe("1");
    expect(card(p).querySelector("[data-card-name]")?.textContent).toBe("Program");
    // ↗ drills into the member itself (the field's variable card)
    const open = row("cancelReader").querySelector("[data-member-open]") as HTMLElement;
    expect(open.tagName).toBe("BUTTON");
    press(open);
    await tick();
    expect(p.getAttribute("data-drill-depth")).toBe("2");
    expect(p.querySelector("[data-breadcrumb]")?.textContent).toContain("p→*Program→cancelReader");
    expect(card(p).getAttribute("data-card")).toBe("variable");
    expect(card(p).querySelector("[data-card-badge]")?.textContent).toBe("field");
    press(back());
    await tick();
    // a NON-expandable drillable row still opens the member on a row click (today's behaviour)
    press(row("cancelReader"));
    await tick();
    expect(p.getAttribute("data-drill-depth")).toBe("2");
    expect(card(p).querySelector("[data-card-badge]")?.textContent).toBe("field");
    press(back());
    await tick();
    // an expanded row's nested return chip opens by symbol (it is not a keyboard drillable)
    press(row("ReleaseTerminal").querySelector("[data-member-toggle]") as HTMLElement);
    await tick();
    expect(p.getAttribute("data-expanded-members")).toBe("method:ReleaseTerminal");
    const ret = row("ReleaseTerminal").querySelector('[data-member-detail] [data-row-kind="return"] [data-type-chip]') as HTMLElement;
    expect(ret.getAttribute("data-type-chip")).toBe("error");
    expect(ret.getAttribute("data-drill-key")).toBeNull();
    press(ret);
    await tick();
    expect(p.getAttribute("data-drill-depth")).toBe("2");
    expect(p.querySelector("[data-breadcrumb]")?.textContent).toContain("p→*Program→error");
    expect(card(p).querySelector("[data-card-badge]")?.textContent).toBe("interface");
    // a new card starts collapsed, and so does the card we come back to (reset on every stack change)
    expect(p.getAttribute("data-expanded-members")).toBe("");
    press(back());
    await tick();
    expect(p.getAttribute("data-expanded-members")).toBe("");
    expect(row("ReleaseTerminal").getAttribute("data-expanded")).toBe("false");
    // drillable + expandable (RestoreTerminal): both actions; the row click toggles, the detail's "open … ↗" drills
    expect(row("RestoreTerminal").querySelector("[data-member-toggle]")).not.toBeNull();
    expect(row("RestoreTerminal").querySelector("[data-member-open]")?.getAttribute("title")).toBe("open RestoreTerminal (alt + enter)");
    press(row("RestoreTerminal"));
    await tick();
    expect(p.getAttribute("data-drill-depth")).toBe("1");
    expect(row("RestoreTerminal").getAttribute("data-expanded")).toBe("true");
    const action = row("RestoreTerminal").querySelector("[data-member-detail] [data-member-open]") as HTMLElement;
    expect(action.textContent).toBe("open RestoreTerminal ↗");
    expect(action.getAttribute("title")).toBe("open (alt + enter)");
    press(action);
    await tick();
    expect(p.getAttribute("data-drill-depth")).toBe("2");
    expect(card(p).getAttribute("data-card")).toBe("function");
    expect(card(p).querySelector("[data-card-name]")?.textContent).toContain("RestoreTerminal");
  });
  it("v2.1 review: an unresolved chip never toggles its row; the crumbs are left-aligned so a long label ellipsises", async () => {
    const [st] = createStore<CodeEngineState>(state({ caretSegmentIndex: 11 })); // p
    const { container } = render(() => <ContextPanel file={FILE} state={st} meta={META} />);
    await tick();
    const p = panel(container);
    window.__codeContext!.drill(["enter", "doc"]); // p → *Program, every member
    await tick();
    const row = (name: string): HTMLElement => card(p).querySelector(`[data-member-row="${name}"]`) as HTMLElement;
    // disableCatchPanics: documented (expandable) field whose `bool` chip is unresolved (a span)
    const chip = row("disableCatchPanics").querySelector("[data-type-chip]") as HTMLElement;
    expect(chip.tagName).toBe("SPAN");
    expect(chip.hasAttribute("data-unresolved")).toBe(true);
    expect(row("disableCatchPanics").querySelector("[data-member-toggle]")).not.toBeNull();
    fireEvent.click(chip);
    await tick();
    expect(row("disableCatchPanics").getAttribute("data-expanded")).toBe("false");
    expect(p.getAttribute("data-expanded-members")).toBe("");
    // the row itself still toggles
    press(row("disableCatchPanics"));
    await tick();
    expect(row("disableCatchPanics").getAttribute("data-expanded")).toBe("true");
    // ctx: documented + drillable field with an unresolved chip — the chip click opens nothing either
    const ctxChip = row("ctx").querySelector("[data-type-chip]") as HTMLElement;
    expect(ctxChip.hasAttribute("data-unresolved")).toBe(true);
    fireEvent.click(ctxChip);
    await tick();
    expect(p.getAttribute("data-drill-depth")).toBe("1");
    expect(row("ctx").getAttribute("data-expanded")).toBe("false");
    // crumbs: a left-aligned BLOCK (the legacy button rule is a centred flex box, which clips both
    // ends of an overflowing label and never shows the ellipsis)
    for (const crumb of p.querySelectorAll("[data-crumb]")) {
      expect(crumb.classList.contains("truncate")).toBe(true);
      expect(crumb.classList.contains("block")).toBe(true);
      expect(crumb.classList.contains("text-left")).toBe(true);
    }
  });

  it("v2.1 review: a chip naming the root card's own type is 'already there' — no duplicate frame at depth 0", async () => {
    // chunk 5 line 0 = `func (p *Program) restoreInput() error {`, segment 6 = Program (type ref → symbol 9)
    const [st] = createStore<CodeEngineState>(state({ activeLineIndex: 0, caretSegmentIndex: 6 }));
    const { container } = render(() => <ContextPanel file={FILE} state={st} meta={META} />);
    await tick();
    const p = panel(container);
    expect(card(p).getAttribute("data-card")).toBe("type");
    expect(card(p).querySelector("[data-card-name]")?.textContent).toBe("Program");
    expect(window.__codeContext?.current()?.elements[Number(p.getAttribute("data-selected-element"))]?.symbol).toBe(9);
    const row = (name: string): HTMLElement => card(p).querySelector(`[data-member-row="${name}"]`) as HTMLElement;
    press(row("Printf").querySelector("[data-member-toggle]") as HTMLElement);
    await tick();
    const recv = row("Printf").querySelector("[data-member-detail] [data-receiver-row] [data-type-chip]") as HTMLElement;
    expect(recv.tagName).toBe("BUTTON");
    expect(recv.getAttribute("data-type-chip")).toBe("*Program");
    press(recv);
    await tick();
    expect(p.getAttribute("data-drill-depth")).toBe("0");
    expect(p.querySelector("[data-breadcrumb]")).toBeNull();
    expect(row("Printf").getAttribute("data-expanded")).toBe("true"); // nothing was reset either
    // a different type still opens (and from there `Program` is a new frame again)
    press(row("checkOptimizedMovements").querySelector("[data-member-toggle]") as HTMLElement);
    await tick();
    // (two-step query: jsdom's selector engine drops the 3-deep `[detail] [param-row="s"] [chip]` form)
    const check = row("checkOptimizedMovements").querySelector("[data-member-detail]") as HTMLElement;
    press(check.querySelector('[data-param-row="s"] [data-type-chip]') as HTMLElement);
    await tick();
    expect(p.getAttribute("data-drill-depth")).toBe("1");
    expect(p.querySelector("[data-breadcrumb]")?.textContent).toContain("Program→*term.State");
  });

  it("v2.1 review: every control of a fully expanded card is tabIndex −1 and cancels its own mousedown (no focus steal)", async () => {
    const [st] = createStore<CodeEngineState>(state({ caretSegmentIndex: 11 })); // p
    const { container } = render(() => <ContextPanel file={FILE} state={st} meta={META} />);
    await tick();
    const p = panel(container);
    window.__codeContext!.drill(["enter", "doc", "expandall"]); // p → *Program, all 60 members, 47 open
    await tick();
    expect(p.getAttribute("data-drill-depth")).toBe("1");
    const controls = [...p.querySelectorAll<HTMLElement>("button, a, [tabindex]")];
    expect(controls.length).toBeGreaterThan(100); // chevrons, chips, ↗, open …, expand all, crumbs, ←, close
    const bad = controls.filter((el) => el.getAttribute("tabindex") !== "-1" || !cancelsMouseDown(el)).map((el) => el.outerHTML.slice(0, 80));
    expect(bad).toEqual([]);
    // the rows themselves cancel too (a click on the row body toggles without focusing anything)
    const rows = [...p.querySelectorAll<HTMLElement>("[data-member-row]")];
    expect(rows.filter((r) => !cancelsMouseDown(r))).toEqual([]);
    expect(document.activeElement).toBe(document.body);
  });
});
