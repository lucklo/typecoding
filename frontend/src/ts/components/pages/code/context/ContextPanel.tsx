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
  LineContext,
  LineRequest,
} from "../../../../test/code/context/types";
import { cn } from "../../../../utils/cn";
import { Fa } from "../../../common/Fa";
import { Kbd } from "../../../common/Kbd";
import { CodeEngineState } from "../../../test/code/types";
import { ChunkCard } from "./ChunkCard";
import { ElementStrip } from "./ElementStrip";
import { EmptyCard } from "./EmptyCard";
import { LeadIn } from "./LeadIn";
import { SymbolCard } from "./SymbolCard";

export type ContextPanelProps = {
  file: CodeFile;
  /** the engine store NODE (by reference — never spread it) */
  state: CodeEngineState;
  meta: ProviderMeta;
  /** test hook: inject a provider double (never used by the app) */
  makeProvider?: () => ContextProvider;
};

type LineTiming = { key: string; tRequest: number; tReady?: number; sync: boolean };

/** DEV-only hook for the screenshot/eval harnesses (like window.__codeProfiler). */
type CodeContextHook = {
  current: () => LineContext | undefined;
  stats: () => ProviderStats & { lines: LineTiming[] };
};
declare global {
  // oxlint-disable-next-line typescript/consistent-type-definitions -- global augmentation must be an interface
  interface Window {
    __codeContext?: CodeContextHook;
  }
}
const MAX_TIMINGS = 500;

/**
 * The context panel. Memo discipline (the part that keeps keystrokes cheap):
 * it reads ONLY `activeChunkIndex` / `activeLineIndex` (line identity),
 * `caretSegmentIndex` (behind a memo whose output only changes when the caret
 * enters a different element) and `done`. `contextFor` runs once per line,
 * inside the same synchronous store flush that re-renders the code column.
 * Everything below `selected()` is keyed on `selected()` and `ctx()`, so a
 * mid-token keystroke touches nothing in this DOM. Not inside CodeView's
 * subtree (its ResizeObservers must not see panel height changes).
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

  // ---- chords from states/code-context -----------------------------------
  createEffect(
    on(
      contextCommand,
      (cmd) => {
        if (cmd === undefined) return;
        if (cmd.kind === "toggleDoc") {
          setDocExpanded((v) => !v);
          return;
        }
        const n = ctx()?.elements.length ?? 0;
        if (n === 0) return;
        setOverride((((selected() + cmd.delta) % n) + n) % n);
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
  if (import.meta.env.DEV) {
    const hook: CodeContextHook = {
      current: () => ctx(),
      stats: () => ({
        ...(prepared()?.stats() ?? { providerId: "intel", prepareMs: 0 }),
        lines: [...timings],
      }),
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
                        <Show
                          when={el().candidates[0]}
                          fallback={
                            <EmptyCard
                              variant="element"
                              element={el().element.text}
                              role={el().element.role}
                            />
                          }
                        >
                          {(cand) => (
                            <SymbolCard
                              candidate={cand()}
                              element={el().element}
                              currentFileId={props.meta.fileId}
                              docExpanded={docExpanded()}
                            />
                          )}
                        </Show>
                      )}
                    </Show>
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
