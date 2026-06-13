// SPDX-License-Identifier: AGPL-3.0-only
import { For, JSXElement, Show } from "solid-js";

import { CodeChunk } from "@monkeytype/schemas/codebases";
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
  const completed = (): boolean =>
    props.state.completedChunks.includes(props.chunkIndex);

  const lineRole = (lineIndex: number): LineRole => {
    if (completed()) return "done";
    if (props.chunkIndex < props.state.activeChunkIndex) return "done";
    if (props.chunkIndex > props.state.activeChunkIndex) return "upcoming";
    // active chunk: compare chunk-local line index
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
                  class="w-[3em] shrink-0 select-none pr-[0.75em] text-[0.8em]"
                  aria-hidden="true"
                ></span>
                <div class="min-w-0 flex-1 whitespace-pre-wrap break-words">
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
