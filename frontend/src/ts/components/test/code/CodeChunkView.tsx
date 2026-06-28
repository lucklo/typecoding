import { CodeChunk } from "@monkeytype/schemas/codebases";
// SPDX-License-Identifier: AGPL-3.0-only
import { For, JSXElement, Show, createMemo } from "solid-js";

import { cn } from "../../../utils/cn";
import { CodeLineView, LineRole } from "./CodeLineView";
import { CodeEngineState } from "./types";

/**
 * A completion unit. Renders its doc comment dim above the body. Line indices
 * are CHUNK-LOCAL to match the engine: `activeLineIndex` is the index within the
 * active chunk's `lines`, and status keys are `${chunkIndex}:${lineIndex}:...`.
 */
export function CodeChunkView(props: {
  chunk: CodeChunk;
  chunkIndex: number;
  /** display number of this chunk's first line minus 1 (lines before it) */
  lineNumberBase: number;
  state: CodeEngineState;
}): JSXElement {
  // Memoized so it only recomputes when THIS chunk's completion actually flips
  // (rare — once per chunk), not on every keystroke. `includes` is then O(k) only
  // at that moment instead of per line per keypress.
  const completed = createMemo((): boolean =>
    props.state.completedChunks.includes(props.chunkIndex),
  );

  // Chunk-level role, memoized. The key perf lever: a keystroke that doesn't
  // change THIS chunk's status leaves this memo untouched, so none of its lines
  // re-derive their role. Only the ACTIVE chunk needs per-line roles (below);
  // done/upcoming chunks share one role across all their lines. This keeps a line
  // advance O(active-chunk lines) instead of O(all rendered lines) — the per-Enter
  // cost that previously grew with file depth (every line read activeLineIndex/
  // activeChunkIndex/completedChunks, so every line re-ran on every advance).
  const chunkRole = createMemo((): LineRole => {
    if (completed()) return "done";
    if (props.chunkIndex < props.state.activeChunkIndex) return "done";
    if (props.chunkIndex > props.state.activeChunkIndex) return "upcoming";
    return "active";
  });

  const lineRole = (lineIndex: number): LineRole => {
    const role = chunkRole();
    // Non-active chunk: every line shares the chunk role; crucially this does NOT
    // read activeLineIndex, so those lines don't subscribe to it and stay inert
    // when the caret moves within the active chunk.
    if (role !== "active") return role;
    if (lineIndex < props.state.activeLineIndex) return "done";
    if (lineIndex > props.state.activeLineIndex) return "upcoming";
    return "active";
  };

  return (
    <div class="flex flex-col gap-0.5">
      <Show when={props.chunk.docComment?.length}>
        <div
          class={cn(
            "flex flex-col text-code-comment italic opacity-60",
            completed() && "opacity-40 saturate-50",
          )}
        >
          <For each={props.chunk.docComment}>
            {(line) => (
              <div class="flex items-start">
                {/* empty gutter spacer — keeps comment text aligned with code,
                    matching CodeLineView's em-based line-number column width */}
                <span
                  class="w-[3em] shrink-0 pr-[0.75em] text-[0.8em] select-none"
                  aria-hidden="true"
                ></span>
                <div class="min-w-0 flex-1 break-words whitespace-pre-wrap">
                  {line}
                </div>
              </div>
            )}
          </For>
        </div>
      </Show>
      <For each={props.chunk.lines}>
        {(line, i) => (
          <CodeLineView
            line={line}
            chunkIndex={props.chunkIndex}
            lineIndex={i()}
            lineNumber={props.lineNumberBase + i() + 1}
            role={lineRole(i())}
            state={props.state}
          />
        )}
      </For>
    </div>
  );
}
