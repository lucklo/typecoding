// SPDX-License-Identifier: AGPL-3.0-only
import {
  CodebaseManifest,
  CodebaseManifestFile,
  CodebaseProgress,
  CodeQueue as CodeQueueData,
} from "@monkeytype/schemas/codebases";
import { For, JSXElement, Show, createMemo } from "solid-js";

import { cn } from "../../../utils/cn";
import { Button } from "../../common/Button";
import { Fa } from "../../common/Fa";
import { FileStatusIndicator } from "./FileStatusIndicator";

export type CodeQueueProps = {
  manifest: CodebaseManifest;
  queue: CodeQueueData;
  activeFileId?: string;
  progress?: CodebaseProgress;
  onOpenFile: (file: CodebaseManifestFile) => void;
  onRemove: (fileId: string) => void;
  onAdvance: () => void;
};

/**
 * The language-scoped file queue (replaces the old flat file dropdown). Files
 * are added from the explorer; "next file" advances to the head of the queue
 * (auto-filled from the next incomplete file when empty).
 */
export function CodeQueue(props: CodeQueueProps): JSXElement {
  const byId = createMemo(() => {
    const m = new Map<string, CodebaseManifestFile>();
    for (const f of props.manifest.files) m.set(f.fileId, f);
    return m;
  });
  const items = createMemo(() =>
    props.queue.fileIds
      .map((id) => byId().get(id))
      .filter((f): f is CodebaseManifestFile => f !== undefined),
  );
  const basename = (path: string): string => path.split("/").pop() ?? path;

  return (
    <div class="grid min-w-0 gap-3 rounded-xl bg-sub-alt p-4">
      <div class="flex items-center justify-between gap-2 text-sub">
        <span class="flex shrink-0 items-center gap-2">
          <Fa icon="fa-list" fixedWidth />
          <span class="text-sm">queue</span>
        </span>
        <span class="min-w-0 truncate font-mono text-xs text-sub/70">
          {props.manifest.codebase} · {props.manifest.language}
        </span>
      </div>

      <Show
        when={items().length > 0}
        fallback={
          <p class="rounded-lg bg-bg px-3 py-2 text-xs text-sub">
            queue empty — the next file is added automatically.
          </p>
        }
      >
        <ul class="grid gap-1">
          <For each={items()}>
            {(file) => (
              <li
                class={cn(
                  "group flex items-center gap-2 rounded-lg bg-bg px-3 py-2 text-sm",
                  file.fileId === props.activeFileId && "ring-1 ring-main",
                )}
              >
                <button
                  type="button"
                  class={cn(
                    // justify-start overrides the global button centering rule.
                    "flex min-w-0 flex-1 cursor-pointer items-center justify-start gap-2 bg-transparent text-left",
                    file.fileId === props.activeFileId
                      ? "text-main"
                      : "text-text",
                  )}
                  title={file.path}
                  onClick={() => props.onOpenFile(file)}
                >
                  <Fa
                    icon="fa-file-code"
                    class="shrink-0 text-sub"
                    fixedWidth
                  />
                  <span class="min-w-0 truncate font-mono">
                    {basename(file.path)}
                  </span>
                </button>
                <FileStatusIndicator
                  manifestFile={file}
                  progress={props.progress?.files[file.fileId]}
                />
                <button
                  type="button"
                  class="shrink-0 cursor-pointer bg-transparent px-0.5 text-xs text-sub opacity-0 group-hover:opacity-100 hover:text-text"
                  title="remove from queue"
                  onClick={() => props.onRemove(file.fileId)}
                >
                  <Fa icon="fa-times" fixedWidth />
                </button>
              </li>
            )}
          </For>
        </ul>
      </Show>

      <Button
        fa={{ icon: "fa-arrow-right" }}
        text="next file"
        class="justify-start px-[0.75em]"
        onClick={() => props.onAdvance()}
      />

      <Show when={props.manifest.license !== ""}>
        <div class="flex items-center gap-1 text-[0.7rem] text-sub">
          <Fa icon="fa-balance-scale" fixedWidth />
          {props.manifest.license}
        </div>
      </Show>
    </div>
  );
}

export default CodeQueue;
