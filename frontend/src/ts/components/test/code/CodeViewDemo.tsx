import { CodeFile } from "@monkeytype/schemas/codebases";
// SPDX-License-Identifier: AGPL-3.0-only
import { JSXElement, Show, createResource } from "solid-js";

import { CodeView } from "./CodeView";
import { CharState, CodeEngineState, statusKey } from "./types";

const MOCK_URL = "/code_sequential/go/kubernetes/files/0001_greeter.json";

/**
 * Standalone visual dev harness. Loads the mock CodeFile and fabricates an
 * engine state exercising every char state (correct / incorrect / untyped),
 * the caret mid-line, tabs, comments, doc comments and the inter-chunk divider.
 *
 * Mount directly (e.g. from a scratch entry) to iterate on the renderer.
 */
export function CodeViewDemo(): JSXElement {
  const [file] = createResource<CodeFile>(
    async () => (await fetch(MOCK_URL)).json() as Promise<CodeFile>,
  );

  const state = (f: CodeFile): CodeEngineState => {
    // Active line: chunk 1 (Greet), line index 1 of the chunk -> absolute 4.
    // (chunk 0 has 3 lines: abs 0..2; chunk 1 line 0 = abs 3, line 1 = abs 4.)
    const activeChunkIndex = 1;
    const activeLineIndex = 4;

    const status: Record<string, CharState> = {};
    const set = (
      chunk: number,
      line: number,
      idx: number,
      s: CharState,
    ): void => {
      status[statusKey(chunk, line, idx)] = s;
    };

    // Mark chunk 0 fully correct (done lines above).
    // line 0 "package greeter": 15 typeable chars
    for (let i = 0; i < 15; i++) set(0, 0, i, "correct");
    // line 2 "import \"fmt\"": 12 typeable chars (abs line 2)
    for (let i = 0; i < 12; i++) set(0, 2, i, "correct");

    // Chunk 1 line 0 "func Greet(name string) string {" done correct.
    // Active chunk's first line is abs 3.
    // Active line abs 4: "\tif name == \"\" {"
    //   indexes: 0=\t 1=i 2=f 3=sp 4=n 5=a 6=m 7=e 8=sp 9== 10== 11=sp ...
    set(activeChunkIndex, activeLineIndex, 0, "correct"); // tab
    set(activeChunkIndex, activeLineIndex, 1, "correct"); // i
    set(activeChunkIndex, activeLineIndex, 2, "correct"); // f
    set(activeChunkIndex, activeLineIndex, 3, "correct"); // space
    set(activeChunkIndex, activeLineIndex, 4, "correct"); // n
    set(activeChunkIndex, activeLineIndex, 5, "incorrect"); // a (typo)
    set(activeChunkIndex, activeLineIndex, 6, "correct"); // m
    // rest untyped; caret sits after index 6 -> at index 7

    return {
      activeChunkIndex,
      activeLineIndex,
      lineOrdinal: 4,
      caretSegmentIndex: -1,
      caretCharIndex: 7,
      status,
      skippedLineKeys: {},
      completedChunks: [],
      done: false,
      stats: {
        typedTokens: 6,
        totalTokens: f.length.tokens,
        typedLines: 3,
        totalLines: f.length.totalLines,
        skippedLines: 0,
        skippedTokens: 0,
        correctKeystrokes: 33,
        totalKeystrokes: 34,
        accuracy: 97,
        elapsedMs: 12000,
      },
    };
  };

  return (
    <div class="mx-auto h-screen w-4/5 bg-bg py-8 text-text">
      <Show when={file()} fallback={<div class="p-8 text-sub">loading…</div>}>
        {(f) => <CodeView file={f()} state={state(f())} />}
      </Show>
    </div>
  );
}
