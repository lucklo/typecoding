// SPDX-License-Identifier: AGPL-3.0-only
import { cleanup, render } from "@solidjs/testing-library";
import { createStore } from "solid-js/store";
import { afterEach, describe, expect, it, vi } from "vitest";
import { CodeFile, CodeFileIntel } from "@monkeytype/schemas/codebases";

import { ContextPanel } from "../../../../../src/ts/components/pages/code/context/ContextPanel";
import { CodeEngineState } from "../../../../../src/ts/components/test/code/types";
import { emitContextCommand, setContextOpen } from "../../../../../src/ts/states/code-context";
import { ContextProvider, ProviderMeta } from "../../../../../src/ts/test/code/context/provider";
import { emptyLineContext, IntelProvider } from "../../../../../src/ts/test/code/context/providers/intel";
import { LineContext, LineRequest } from "../../../../../src/ts/test/code/context/types";
import errorsFile from "../../../../fixtures/intel/0002_errors.json";
import errorsIntel from "../../../../fixtures/intel/0002_errors.intel.json";

vi.mock("../../../../../src/ts/controllers/codebase-controller", () => ({
  getFileIntel: async () => errorsIntel,
}));

const FILE = errorsFile as unknown as CodeFile;
const INTEL = errorsIntel as unknown as CodeFileIntel;
const META: ProviderMeta = { language: "go", codebase: "bubbletea", fileId: "0002_errors", path: "pkg/util/errors.go" };

function state(over: Partial<CodeEngineState> = {}): CodeEngineState {
  return {
    activeChunkIndex: 4,
    activeLineIndex: 1,
    lineOrdinal: 4,
    caretCharIndex: 0,
    caretSegmentIndex: 0,
    status: {},
    skippedLineKeys: {},
    completedChunks: [],
    done: false,
    stats: { typedTokens: 0, totalTokens: 0, typedLines: 0, totalLines: 0, skippedLines: 0, skippedTokens: 0, correctKeystrokes: 0, totalKeystrokes: 0, accuracy: 100, elapsedMs: 0 },
    ...over,
  };
}

/** A spy double around the real intel provider (counts contextFor calls). */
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
    stats: () => inner.stats(),
  };
  return { provider, calls: () => n };
}

const tick = async (): Promise<void> => {
  await new Promise((r) => setTimeout(r, 0));
  await new Promise((r) => setTimeout(r, 0));
};
const panel = (c: HTMLElement): HTMLElement => c.querySelector("[data-context-panel]") as HTMLElement;

describe("ContextPanel", () => {
  afterEach(() => {
    cleanup();
    setContextOpen(true);
  });

  it("follows the caret's segment, does not re-render on mid-token keystrokes, and is sticky on gaps", async () => {
    const [st, setSt] = createStore<CodeEngineState>(state({ caretSegmentIndex: 3 })); // errors
    const { provider, calls } = spyProvider();
    const { container } = render(() => (
      <ContextPanel file={FILE} state={st} meta={META} makeProvider={() => provider} />
    ));
    await tick();
    const p = panel(container);
    expect(p.getAttribute("data-state")).toBe("ready");
    expect(p.getAttribute("data-line-key")).toBe("4:1");
    expect(p.getAttribute("data-has-data")).toBe("line");
    expect(calls()).toBe(1);
    // elements of `\treturn errors.Is(err, ErrNotFound)`: return(1) errors(3) Is(5) err(7) ErrNotFound(10)
    expect(p.getAttribute("data-selected-element")).toBe("1");
    expect(p.querySelector("[data-symbol-card]")?.getAttribute("data-card")).toBe("package");
    expect(p.querySelector("[data-symbol-card] [data-origin-label]")?.textContent).toBe("standard library · go1.27.0 · errors");
    const html = p.innerHTML;
    // three mid-token keystrokes (segment unchanged): nothing re-runs
    setSt("caretCharIndex", 2);
    setSt("caretCharIndex", 3);
    setSt("caretCharIndex", 4);
    await tick();
    expect(calls()).toBe(1);
    expect(p.innerHTML).toBe(html);
    // caret into the "." gap (segment 4) → selection stays on `errors`
    setSt("caretSegmentIndex", 4);
    await tick();
    expect(p.getAttribute("data-selected-element")).toBe("1");
    // caret onto `Is` (segment 5) → the call card
    setSt("caretSegmentIndex", 5);
    await tick();
    expect(p.getAttribute("data-selected-element")).toBe("2");
    expect(p.querySelector("[data-symbol-card]")?.textContent).toContain("func Is(err, target error) bool");
    expect(p.querySelector("[data-symbol-card] [data-tier]")?.textContent).toContain("exact");
    expect(p.querySelector("[data-symbol-card] a")?.getAttribute("href")).toBe("https://pkg.go.dev/errors#Is");
    expect(calls()).toBe(1);
    // line change → exactly one more contextFor
    setSt("activeLineIndex", 0);
    await tick();
    expect(calls()).toBe(2);
    expect(p.getAttribute("data-line-key")).toBe("4:0");
    // the lead-in comment IS the enclosing symbol's doc here → shown once, in the chunk card
    expect(p.querySelector("[data-lead-in]")).toBeNull();
    expect(p.querySelector("[data-chunk-card]")?.textContent).toContain("IsNotFound reports whether err is ErrNotFound.");
    expect(p.querySelector("[data-chunk-card]")?.textContent).toContain("IsNotFound");
    expect(p.querySelector("[data-chunk-card]")?.textContent).toContain("func IsNotFound(err error) bool");
  });

  it("renders explicit no-metadata states and cycles elements on commands", async () => {
    const [st] = createStore<CodeEngineState>(state({ activeChunkIndex: 3, activeLineIndex: 0, caretSegmentIndex: 2 }));
    const noLine: ContextProvider = {
      id: "intel",
      label: "double",
      prepare: async () => undefined,
      contextFor: (req: LineRequest): LineContext => ({ ...emptyLineContext(req, "ready", true), tier: "fallback" }),
      stats: () => ({ providerId: "intel", prepareMs: 0 }),
    };
    const { container } = render(() => (
      <ContextPanel file={FILE} state={st} meta={META} makeProvider={() => noLine} />
    ));
    await tick();
    const p = panel(container);
    expect(p.getAttribute("data-has-data")).toBe("file");
    expect(p.querySelector("[data-empty-card]")?.getAttribute("data-empty-card")).toBe("line");
    expect(p.textContent).toContain("no metadata for this line");
    expect(p.querySelector("[data-file-tier]")?.textContent).toContain("fallback");
    // Alt+→ / Alt+← cycle the selection through the strip
    expect(p.getAttribute("data-selected-element")).toBe("1"); // ErrNotFound (var(0) ErrNotFound(1) errors(2) New(3))
    emitContextCommand({ kind: "cycle", delta: 1 });
    await tick();
    expect(p.getAttribute("data-selected-element")).toBe("2");
    emitContextCommand({ kind: "cycle", delta: -1 });
    emitContextCommand({ kind: "cycle", delta: -1 });
    await tick();
    expect(p.getAttribute("data-selected-element")).toBe("0");
  });

  it("keeps the previous content dimmed while an async provider resolves and drops stale results", async () => {
    const [st, setSt] = createStore<CodeEngineState>(state({ caretSegmentIndex: 5 }));
    const pending = new Map<string, (v: LineContext) => void>();
    const slow: ContextProvider = {
      id: "intel",
      label: "slow double",
      prepare: async () => undefined,
      contextFor: (req) =>
        new Promise<LineContext>((resolve) => {
          pending.set(req.key, resolve);
        }),
      stats: () => ({ providerId: "intel", prepareMs: 0 }),
    };
    const { container } = render(() => (
      <ContextPanel file={FILE} state={st} meta={META} makeProvider={() => slow} />
    ));
    await tick();
    const p = panel(container);
    expect(p.getAttribute("data-state")).toBe("loading");
    const first = pending.get("4:1")!;
    setSt("activeLineIndex", 2); // move on before 4:1 resolves
    await tick();
    first({ ...emptyLineContext({ key: "4:1", chunkIndex: 4, lineIndex: 1, elements: [], leadIn: [], chunk: { kind: "function" }, lineText: "" }, "ready", true), hasLineData: true });
    await tick();
    // stale result ignored: the placeholder (no line data) is still showing, dimmed
    expect(p.getAttribute("data-has-data")).toBe("none");
    expect(p.getAttribute("data-state")).toBe("loading");
    pending.get("4:2")!(emptyLineContext({ key: "4:2", chunkIndex: 4, lineIndex: 2, elements: [], leadIn: [], chunk: { kind: "function" }, lineText: "}" }, "ready", true));
    await tick();
    expect(p.getAttribute("data-state")).toBe("ready");
    expect(p.getAttribute("data-line-key")).toBe("4:2");
  });

  it("shows 'file complete' when done and exposes the DEV hook", async () => {
    const [st] = createStore<CodeEngineState>(state({ done: true, caretSegmentIndex: -1 }));
    const { container } = render(() => <ContextPanel file={FILE} state={st} meta={META} />);
    await tick();
    expect(panel(container).textContent).toContain("file complete");
    expect(window.__codeContext?.current()?.key).toBe("4:1");
    expect(window.__codeContext?.stats().providerId).toBe("intel");
    expect(window.__codeContext?.stats().symbols).toBe(INTEL.symbols.length);
  });
});
