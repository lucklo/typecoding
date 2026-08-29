// SPDX-License-Identifier: AGPL-3.0-only
import { CodeFile } from "@monkeytype/schemas/codebases";
import {
  JSXElement,
  Show,
  createEffect,
  createMemo,
  createSignal,
  on,
  onCleanup,
  untrack,
} from "solid-js";

import {
  contextCommand,
  setContextOpen,
} from "../../../../states/code-context";
import { getFocus } from "../../../../states/test";
import {
  AlsoChip,
  FocusCard,
  alsoOnLine,
  buildFocusCard,
  frameLabel,
  lineFacts,
  memberRowsOf,
} from "../../../../test/code/context/cards";
import {
  DRILL_ROOT,
  DrillCommand,
  DrillState,
  reduceDrill,
} from "../../../../test/code/context/drill";
import {
  chunkContextOf,
  leadInComments,
  lineTextOf,
  splitLineElements,
} from "../../../../test/code/context/elements";
import {
  ContextProvider,
  ProviderMeta,
  ProviderStats,
} from "../../../../test/code/context/provider";
import {
  createIntelProvider,
  emptyLineContext,
} from "../../../../test/code/context/providers/intel";
import {
  AsyncState,
  Candidate,
  LineContext,
  LineRequest,
} from "../../../../test/code/context/types";
import { cn } from "../../../../utils/cn";
import { Fa } from "../../../common/Fa";
import { Kbd } from "../../../common/Kbd";
import { CodeEngineState } from "../../../test/code/types";
import { AlsoOnLine } from "./AlsoOnLine";
import { Breadcrumb } from "./Breadcrumb";
import { ChunkCard } from "./ChunkCard";
import { ElementStrip } from "./ElementStrip";
import { EmptyCard } from "./EmptyCard";
import { FocusCardView } from "./FocusCard";
import { LeadIn } from "./LeadIn";

export type ContextPanelProps = {
  file: CodeFile;
  /** the engine store NODE (by reference — never spread it) */
  state: CodeEngineState;
  meta: ProviderMeta;
  /** test hook: inject a provider double (never used by the app) */
  makeProvider?: () => ContextProvider;
};

type LineTiming = { key: string; tRequest: number; tReady?: number; sync: boolean };

/** The v2 LineContext the DEV hook returns: the line + the resolved focus
 *  card + the drill state, so the eval can assert structure. */
export type CodeContextCurrent = LineContext & {
  selectedElement: number;
  focus: FocusCard | undefined;
  drill: DrillState;
  facts: string;
  /** expanded member rows of the focus card (`MemberRow.key`s) */
  expanded: string[];
};

/**
 * Harness commands for `window.__codeContext.drill([...])`:
 *  "up" | "down" | "enter" | "back" | "doc" | "next" | "prev" |
 *  "select:<drillable label>" | "element:<element text>" |
 *  "expand:<member name>" (toggle the first expandable member row, groups top
 *  to bottom, with that name) | "expandall" | "collapseall"
 */
export type CodeContextDrillCommand = string;

/** DEV-only hook for the screenshot/eval harnesses (like window.__codeProfiler). */
type CodeContextHook = {
  current: () => CodeContextCurrent | undefined;
  stats: () => ProviderStats & { lines: LineTiming[] };
  /** drive the drill-down like the keyboard would; returns current() */
  drill: (commands: CodeContextDrillCommand[]) => CodeContextCurrent | undefined;
  /** select a line element by its text (first match); returns its index or -1 */
  selectElement: (text: string) => number;
};
declare global {
  // oxlint-disable-next-line typescript/consistent-type-definitions -- global augmentation must be an interface
  interface Window {
    __codeContext?: CodeContextHook;
  }
}
const MAX_TIMINGS = 500;
const NO_EXPANDED: ReadonlySet<string> = new Set();

/**
 * The context panel. Memo discipline (the part that keeps keystrokes cheap):
 * it reads ONLY `activeChunkIndex` / `activeLineIndex` (line identity),
 * `caretSegmentIndex` (behind a memo whose output only changes when the caret
 * enters a different element) and `done`. `contextFor` runs once per line,
 * inside the same synchronous store flush that re-renders the code column.
 * Everything below `selected()` is keyed on `selected()` and `ctx()`, so a
 * mid-token keystroke touches nothing in this DOM. The v2 drill-down state
 * (breadcrumb stack + in-card selection) and the v2.1 expanded-member set
 * (keyed by `MemberRow.key`, so it survives Alt+D / Alt+↑/↓ rebuilding the
 * rows) live in panel-local signals: both reset when the line or the selected
 * element changes, the expanded set also whenever the drill stack changes (a
 * new card). Neither reads engine state. Not inside CodeView's subtree (its
 * ResizeObservers must not see panel height changes).
 */
export function ContextPanel(props: ContextPanelProps): JSXElement {
  // ---- provider lifecycle: one instance per opened file ------------------
  const [prepared, setPrepared] = createSignal<ContextProvider | undefined>();
  const [prepError, setPrepError] = createSignal<string | undefined>();
  let live: { provider: ContextProvider; abort: AbortController } | undefined;
  const retire = (): void => {
    live?.abort.abort();
    live?.provider.dispose?.();
    live = undefined;
  };
  createEffect(
    on(
      () => props.file,
      (file) => {
        retire();
        const provider = (props.makeProvider ?? createIntelProvider)();
        const abort = new AbortController();
        live = { provider, abort };
        setPrepared(undefined);
        setPrepError(undefined);
        const meta = untrack(() => props.meta);
        void provider.prepare(file, meta, abort.signal).then(
          () => {
            if (abort.signal.aborted) return;
            setPrepared(provider);
          },
          (e: unknown) => {
            if (abort.signal.aborted) return;
            setPrepError(e instanceof Error ? e.message : String(e));
            setPrepared(provider);
          },
        );
      },
    ),
  );
  onCleanup(retire);

  // ---- line identity + request (once per line) ---------------------------
  const lineKey = createMemo(
    () => `${props.state.activeChunkIndex}:${props.state.activeLineIndex}`,
  );
  const request = createMemo<LineRequest | undefined>(() => {
    const ci = props.state.activeChunkIndex;
    const li = props.state.activeLineIndex;
    const line = props.file.chunks[ci]?.lines[li];
    if (line === undefined) return undefined;
    return {
      key: lineKey(),
      chunkIndex: ci,
      lineIndex: li,
      elements: splitLineElements(line),
      leadIn: leadInComments(props.file, ci, li),
      chunk: chunkContextOf(props.file, ci),
      lineText: lineTextOf(line),
    };
  });

  // ---- provider result: sync applies now; async keeps the old ctx dimmed --
  const [ctx, setCtx] = createSignal<LineContext | undefined>();
  const [loading, setLoading] = createSignal(false);
  const timings: LineTiming[] = [];
  const noteRequest = (key: string): void => {
    if (!import.meta.env.DEV) return;
    // The same line is requested again when prepare() resolves — keep the
    // FIRST tRequest so "cold" includes the sidecar load, as a user feels it.
    const last = timings[timings.length - 1];
    if (last !== undefined && last.key === key && last.tReady === undefined) return;
    timings.push({ key, tRequest: performance.now(), sync: false });
    if (timings.length > MAX_TIMINGS) timings.shift();
  };
  const noteReady = (key: string, sync: boolean): void => {
    if (!import.meta.env.DEV) return;
    for (let i = timings.length - 1; i >= 0; i--) {
      const t = timings[i];
      if (t !== undefined && t.key === key) {
        t.tReady = performance.now();
        t.sync = sync;
        break;
      }
    }
  };
  createEffect(
    on([request, prepared], ([req, provider]) => {
      if (req === undefined) return;
      noteRequest(req.key);
      if (provider === undefined) {
        // preparing: base split, no candidates, state loading
        setCtx(emptyLineContext(req, "loading", false));
        setLoading(true);
        return;
      }
      const r = provider.contextFor(req);
      if (r instanceof Promise) {
        setLoading(true);
        void r.then((v) => {
          if (v.key !== untrack(lineKey)) return; // out-of-order: drop
          setCtx(v);
          setLoading(false);
          noteReady(v.key, false);
        });
      } else {
        setCtx(r);
        setLoading(false);
        noteReady(r.key, true);
      }
    }),
  );

  // ---- caret → element, deduped + sticky ---------------------------------
  let stickyKey = "";
  const caretElementIndex = createMemo<number>((prev) => {
    const seg = props.state.caretSegmentIndex;
    const c = ctx();
    const els = c?.elements ?? [];
    const sameLine = c?.key === stickyKey;
    stickyKey = c?.key ?? "";
    const hit = els.findIndex((e) => e.element.segmentIndex === seg);
    if (hit >= 0) return hit;
    if (prev !== undefined && sameLine && prev < els.length) return prev; // sticky mid-gap
    const next = els.findIndex((e) => e.element.segmentIndex > seg); // line start
    return next >= 0 ? next : Math.max(0, els.length - 1);
  });
  const [override, setOverride] = createSignal<number | undefined>();
  const [hover, setHover] = createSignal<number | undefined>();
  createEffect(
    on([lineKey, caretElementIndex], () => setOverride(undefined), {
      defer: true,
    }),
  );
  const selected = createMemo(() => hover() ?? override() ?? caretElementIndex());
  const selectedElement = createMemo(() => ctx()?.elements[selected()]);
  const [docExpanded, setDocExpanded] = createSignal(false);
  createEffect(on(lineKey, () => setDocExpanded(false), { defer: true }));

  // ---- v2: drill-down (panel-local) --------------------------------------
  const [drill, setDrill] = createSignal<DrillState>(DRILL_ROOT);
  // v2.1: expanded member rows of the focus card (immutable set, copy-on-toggle)
  const [expanded, setExpanded] = createSignal<ReadonlySet<string>>(NO_EXPANDED);
  // reset whenever the line or the selected element changes (not on select)
  createEffect(
    on(
      [lineKey, selected],
      () => {
        setDrill(DRILL_ROOT);
        setExpanded(NO_EXPANDED);
      },
      { defer: true },
    ),
  );
  // stack identity only changes on enter/back — the focus card is keyed on it,
  // so Alt+↑/↓ (selection) never rebuilds the card
  const stack = createMemo(() => drill().stack);
  // a new card (any stack change) starts collapsed
  createEffect(on(stack, () => setExpanded(NO_EXPANDED), { defer: true }));
  const isExpanded = (key: string): boolean => expanded().has(key);
  const toggleMember = (key: string): void => {
    setExpanded((s) => {
      const next = new Set(s);
      if (!next.delete(key)) next.add(key);
      return next;
    });
  };
  const setExpandedKeys = (keys: string[], on: boolean): void => {
    setExpanded((s) => {
      const next = new Set(s);
      for (const k of keys) {
        if (on) next.add(k);
        else next.delete(k);
      }
      return next;
    });
  };
  const resolve = (i: number): Candidate | undefined => prepared()?.symbol?.(i);
  const rootCandidate = createMemo(() => selectedElement()?.candidates[0]);
  const focusCandidate = createMemo(() => {
    const s = stack();
    const top = s[s.length - 1];
    return top === undefined ? rootCandidate() : resolve(top.symbol);
  });
  const focusCard = createMemo<FocusCard | undefined>(() => {
    const cand = focusCandidate();
    if (cand === undefined) return undefined;
    const c = ctx();
    const opts: Parameters<typeof buildFocusCard>[1] = {
      expanded: docExpanded(),
      resolve,
      packageCounts: (pkg) => prepared()?.packageCounts?.(pkg),
    };
    opts.currentFileId = props.meta.fileId;
    if (c?.chunk.name !== undefined) opts.enclosingName = c.chunk.name;
    const el = selectedElement()?.element.text;
    if (stack().length === 0 && el !== undefined) opts.elementText = el;
    // v3 §1.1: the name this FILE binds the focused symbol to, from the
    // sidecar's own alias table (never inferred from the typed text)
    const s = stack();
    const top = s[s.length - 1];
    const symbolIndex =
      top === undefined ? selectedElement()?.symbol : top.symbol;
    const alias =
      symbolIndex === undefined
        ? undefined
        : prepared()?.aliasOf?.(symbolIndex);
    if (alias !== undefined) opts.alias = alias;
    return buildFocusCard(cand, opts);
  });
  const drillables = (): FocusCard["drillables"] => focusCard()?.drillables ?? [];
  const selectedKey = createMemo(() => drillables()[drill().selection]?.key);
  const also = createMemo<AlsoChip[]>(() => {
    const c = ctx();
    return c === undefined ? [] : alsoOnLine(c, selected(), props.meta.fileId);
  });
  const facts = createMemo(() => {
    const c = ctx();
    return c === undefined ? "" : lineFacts(c);
  });
  // the depth-0 card's symbol: a chip that names it (the receiver of a method
  // on the root type card) is "already there", not a new frame
  const rootSymbol = (): number | undefined => selectedElement()?.symbol;
  const step = (s: DrillState, cmd: DrillCommand): DrillState =>
    reduceDrill(s, cmd, drillables(), rootSymbol());
  const openKey = (key: string): void => {
    setDrill((s) => step(s, { kind: "open", key }));
  };
  const openSymbol = (symbol: number, label: string): void => {
    // a union chip (`URL | str`) opens its head type: name the frame like the
    // card header, as the keyboard drillables already do (cards.ts)
    const frame = frameLabel(label, symbol, resolve);
    setDrill((s) => step(s, { kind: "push", symbol, label: frame }));
  };
  const backTo = (depth: number): void => {
    setDrill((s) => ({
      stack: s.stack.slice(0, depth),
      selection: s.stack[depth]?.from ?? 0,
    }));
  };
  const back = (): void => {
    setDrill((s) => step(s, { kind: "back" }));
  };

  // ---- chords from states/code-context -----------------------------------
  createEffect(
    on(
      contextCommand,
      (cmd) => {
        if (cmd === undefined) return;
        switch (cmd.kind) {
          case "toggleDoc":
            setDocExpanded((v) => !v);
            return;
          case "cycle": {
            const n = ctx()?.elements.length ?? 0;
            if (n === 0) return;
            setOverride((((selected() + cmd.delta) % n) + n) % n);
            return;
          }
          case "select":
            setDrill((s) => step(s, { kind: "select", delta: cmd.delta }));
            return;
          case "drill":
            setDrill((s) => step(s, { kind: "enter" }));
            return;
          case "back":
            back();
            return;
        }
      },
      { defer: true },
    ),
  );

  const state = (): AsyncState =>
    prepError() !== undefined
      ? "error"
      : loading() || prepared() === undefined
        ? "loading"
        : (ctx()?.state ?? "loading");
  const isChunkStart = createMemo(() => {
    const c = ctx();
    if (c === undefined) return false;
    const chunk = props.file.chunks[c.chunkIndex];
    if (chunk === undefined) return false;
    const first = chunk.lines.findIndex((l) => l.typeable);
    return first === c.lineIndex;
  });

  // ---- DEV hook ----------------------------------------------------------
  const current = (): CodeContextCurrent | undefined => {
    const c = ctx();
    if (c === undefined) return undefined;
    return {
      ...c,
      selectedElement: selected(),
      focus: focusCard(),
      drill: drill(),
      facts: facts(),
      expanded: [...expanded()],
    };
  };
  const selectElement = (text: string): number => {
    const i = ctx()?.elements.findIndex((e) => e.element.text === text) ?? -1;
    if (i >= 0) setOverride(i);
    return i;
  };
  if (import.meta.env.DEV) {
    const hook: CodeContextHook = {
      current,
      stats: () => ({
        ...(prepared()?.stats() ?? { providerId: "intel", prepareMs: 0 }),
        lines: [...timings],
      }),
      selectElement,
      drill: (commands) => {
        for (const cmd of commands) {
          if (cmd === "up") {
            setDrill((s) => step(s, { kind: "select", delta: -1 }));
          } else if (cmd === "down") {
            setDrill((s) => step(s, { kind: "select", delta: 1 }));
          } else if (cmd === "enter") {
            setDrill((s) => step(s, { kind: "enter" }));
          } else if (cmd === "back") {
            back();
          } else if (cmd === "expandall") {
            setExpandedKeys(
              memberRowsOf(focusCard()).filter((r) => r.expandable).map((r) => r.key),
              true,
            );
          } else if (cmd === "collapseall") {
            setExpanded(NO_EXPANDED);
          } else if (cmd.startsWith("expand:")) {
            const name = cmd.slice("expand:".length);
            const row = memberRowsOf(focusCard()).find((r) => r.name === name && r.expandable);
            if (row !== undefined) toggleMember(row.key);
          } else if (cmd === "doc") {
            setDocExpanded((v) => !v);
          } else if (cmd === "next" || cmd === "prev") {
            const n = ctx()?.elements.length ?? 0;
            if (n > 0) setOverride((((selected() + (cmd === "next" ? 1 : -1)) % n) + n) % n);
          } else if (cmd.startsWith("select:")) {
            const label = cmd.slice("select:".length);
            const d = drillables().find((x) => x.label === label);
            if (d !== undefined) setDrill((s) => step(s, { kind: "selectKey", key: d.key }));
          } else if (cmd.startsWith("element:")) {
            selectElement(cmd.slice("element:".length));
          }
        }
        return current();
      },
    };
    window.__codeContext = hook;
    onCleanup(() => {
      if (window.__codeContext === hook) delete window.__codeContext;
    });
  }

  return (
    <div
      class="flex h-full min-h-0 min-w-0 flex-col gap-3 rounded-xl bg-sub-alt p-4"
      data-context-panel
      data-state={state()}
      data-provider={prepared()?.id ?? "intel"}
      data-line-key={ctx()?.key ?? ""}
      data-selected-element={selectedElement()?.element.index ?? -1}
      data-has-data={ctx()?.hasLineData === true ? "line" : ctx()?.hasFileData === true ? "file" : "none"}
      data-drill-depth={stack().length}
      data-drill-selection={selectedKey() ?? ""}
      data-expanded-members={[...expanded()].join(" ")}
    >
      <div
        class={cn(
          "flex shrink-0 items-center gap-2 text-sm transition-colors",
          getFocus() ? "text-sub" : "text-text/80",
        )}
      >
        <Fa icon="fa-book-open" fixedWidth />
        <span>context</span>
        <Show when={ctx()?.tier}>
          {(t) => (
            <span
              class={cn(
                "rounded bg-bg px-1.5 py-0.5 text-[0.65rem]",
                t() === "precise" ? "text-text/80" : "text-error",
              )}
              title={ctx()?.tool}
              data-file-tier={t()}
            >
              {t() === "precise" ? "exact" : "fallback"}
            </span>
          )}
        </Show>
        <Show when={state() === "loading"}>
          <Fa icon="fa-circle-notch" spin fixedWidth class="text-text/60" />
        </Show>
        <span class="ml-auto flex items-center gap-2 text-xs">
          <Kbd text="alt + i" />
          <button
            type="button"
            tabIndex={-1}
            title="close (alt + i)"
            class="cursor-pointer bg-transparent hover:text-text"
            onMouseDown={(e) => e.preventDefault()}
            onClick={() => setContextOpen(false)}
          >
            <Fa icon="fa-times" fixedWidth />
          </button>
        </span>
      </div>

      <div
        class={cn(
          "grid min-h-0 flex-1 auto-rows-min content-start gap-3 overflow-y-auto",
          state() === "loading" && "opacity-60",
        )}
      >
        <Show
          when={!props.state.done}
          fallback={
            <div class="rounded-lg bg-bg p-3 text-xs text-text/70">
              file complete
            </div>
          }
        >
          <Show when={ctx()}>
            {(c) => (
              <>
                <ChunkCard
                  chunk={c().chunk}
                  accent={isChunkStart()}
                  docExpanded={docExpanded()}
                />
                {/* the lead-in comment IS the enclosing symbol's doc most of the
                    time — show it once */}
                <Show when={c().leadIn.join("\n") !== c().chunk.doc}>
                  <LeadIn lines={c().leadIn} />
                </Show>
                <ElementStrip
                  elements={c().elements}
                  selected={selected()}
                  onHover={setHover}
                  onPick={(i) => setOverride(i)}
                />
                <Show when={prepError()}>
                  {(e) => <EmptyCard variant="error" error={e()} />}
                </Show>
                <Show
                  when={c().hasFileData}
                  fallback={
                    <Show when={state() !== "loading" && prepError() === undefined}>
                      <EmptyCard variant="file" />
                    </Show>
                  }
                >
                  <Show when={c().hasLineData} fallback={<EmptyCard variant="line" />}>
                    <Show when={selectedElement()}>
                      {(el) => (
                        <>
                          <Show when={stack().length > 0}>
                            <Breadcrumb
                              root={el().candidates[0]?.name ?? el().element.text}
                              frames={stack()}
                              onBackTo={backTo}
                              onBack={back}
                            />
                          </Show>
                          <Show
                            when={focusCard()}
                            fallback={
                              <EmptyCard
                                variant="element"
                                element={stack()[stack().length - 1]?.label ?? el().element.text}
                                role={stack().length === 0 ? el().element.role : undefined}
                              />
                            }
                          >
                            {(card) => (
                              <FocusCardView
                                card={card()}
                                selectedKey={selectedKey()}
                                onOpen={openKey}
                                onOpenSymbol={openSymbol}
                                docExpanded={docExpanded()}
                                isDefinition={stack().length === 0 && el().element.role === "definition"}
                                isExpanded={isExpanded}
                                onToggleMember={toggleMember}
                                onSetExpanded={setExpandedKeys}
                              />
                            )}
                          </Show>
                        </>
                      )}
                    </Show>
                    <AlsoOnLine chips={also()} onPick={(i) => setOverride(i)} />
                    <div class="px-1 text-[0.7rem] text-text/60" data-line-facts>
                      <Show when={facts().length > 0} fallback={<span class="text-text/40">no symbol facts for this line</span>}>
                        {facts()}
                      </Show>
                    </div>
                  </Show>
                </Show>
              </>
            )}
          </Show>
        </Show>
      </div>
    </div>
  );
}
