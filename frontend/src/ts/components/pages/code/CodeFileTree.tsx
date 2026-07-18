// SPDX-License-Identifier: AGPL-3.0-only
import {
  CodebaseManifest,
  CodebaseManifestFile,
  CodebaseProgress,
} from "@monkeytype/schemas/codebases";
import { For, JSXElement, Show, createMemo, createSignal } from "solid-js";

import {
  buildFileTree,
  TreeDirNode,
  TreeFileNode,
  TreeNode,
} from "../../../test/code/file-tree";
import { cn } from "../../../utils/cn";
import { Fa } from "../../common/Fa";
import { FileStatusIndicator } from "./FileStatusIndicator";

type RowProps = {
  node: TreeNode;
  depth: number;
  progress?: CodebaseProgress;
  selectedFileId?: string;
  queuedFileIds: string[];
  /** members of the ACTIVE bundle (marks the rows with a bundle glyph) */
  bundleFileIds?: Set<string>;
  onOpenFile: (file: CodebaseManifestFile) => void;
  onEnqueueFile: (file: CodebaseManifestFile) => void;
};

function indent(depth: number): string {
  return `${depth * 0.85 + 0.5}rem`;
}

function FileRow(props: RowProps & { node: TreeFileNode }): JSXElement {
  const fileId = (): string => props.node.file.fileId;
  const fileProgress = (): CodebaseProgress["files"][string] | undefined =>
    props.progress?.files[fileId()];
  const isSelected = (): boolean => props.selectedFileId === fileId();
  const isQueued = (): boolean => props.queuedFileIds.includes(fileId());

  return (
    <div
      class={cn(
        "group flex items-center gap-1.5 rounded py-1 pr-1.5 text-sm hover:bg-bg",
        isSelected() && "bg-bg",
      )}
      style={{ "padding-left": indent(props.depth) }}
    >
      <button
        type="button"
        class={cn(
          // justify-start overrides the global `button { justify-content:center }`
          // rule (buttons.scss) which would otherwise centre the icon + name.
          "flex min-w-0 flex-1 cursor-pointer items-center justify-start gap-1.5 bg-transparent text-left",
          isSelected() ? "text-main" : "text-text",
        )}
        onClick={() => props.onOpenFile(props.node.file)}
        title={props.node.path}
      >
        <Fa icon="fa-file-code" class="shrink-0 text-sub" fixedWidth />
        <span class="min-w-0 truncate font-mono">{props.node.name}</span>
        <Show when={props.bundleFileIds?.has(fileId()) === true}>
          <span
            class="shrink-0 text-[0.6rem] text-main"
            title="part of the active bundle"
          >
            <Fa icon="fa-layer-group" fixedWidth />
          </span>
        </Show>
        <Show when={props.node.file.isTest === true}>
          <span
            class="shrink-0 rounded border border-sub/40 px-1 text-[0.6rem] leading-tight text-sub"
            title="test file — not auto-proposed unless enabled in settings"
          >
            test
          </span>
        </Show>
      </button>

      <FileStatusIndicator
        manifestFile={props.node.file}
        progress={fileProgress()}
      />

      <button
        type="button"
        class={cn(
          "shrink-0 cursor-pointer bg-transparent px-0.5 text-xs",
          isQueued()
            ? "text-main"
            : "text-sub opacity-0 group-hover:opacity-100 hover:text-text",
        )}
        title={isQueued() ? "queued" : "add to queue"}
        disabled={isQueued()}
        onClick={() => props.onEnqueueFile(props.node.file)}
      >
        <Fa icon={isQueued() ? "fa-check" : "fa-plus"} fixedWidth />
      </button>
    </div>
  );
}

function DirRow(props: RowProps & { node: TreeDirNode }): JSXElement {
  const [open, setOpen] = createSignal(false);

  return (
    <>
      <button
        type="button"
        class="flex w-full min-w-0 cursor-pointer items-center gap-1.5 rounded py-1 pr-1.5 text-sm text-text hover:bg-bg"
        style={{ "padding-left": indent(props.depth) }}
        onClick={() => setOpen((v) => !v)}
        title={props.node.path}
      >
        <Fa
          icon={open() ? "fa-chevron-down" : "fa-chevron-right"}
          class="shrink-0 text-[0.6rem] text-sub"
          fixedWidth
        />
        <Fa
          icon={open() ? "fa-folder-open" : "fa-folder"}
          class="shrink-0 text-sub"
          fixedWidth
        />
        <span class="min-w-0 truncate font-mono">{props.node.name}</span>
        <span class="ml-auto shrink-0 pl-2 font-mono text-[0.65rem] text-sub/60">
          {props.node.fileCount}
        </span>
      </button>
      <Show when={open()}>
        <For each={props.node.children}>
          {(child) => (
            <NodeRow
              node={child}
              depth={props.depth + 1}
              progress={props.progress}
              selectedFileId={props.selectedFileId}
              queuedFileIds={props.queuedFileIds}
              bundleFileIds={props.bundleFileIds}
              onOpenFile={props.onOpenFile}
              onEnqueueFile={props.onEnqueueFile}
            />
          )}
        </For>
      </Show>
    </>
  );
}

function NodeRow(props: RowProps): JSXElement {
  return (
    <Show
      when={props.node.type === "dir"}
      fallback={<FileRow {...props} node={props.node as TreeFileNode} />}
    >
      <DirRow {...props} node={props.node as TreeDirNode} />
    </Show>
  );
}

export type CodeFileTreeProps = {
  manifest: CodebaseManifest;
  progress?: CodebaseProgress;
  selectedFileId?: string;
  queuedFileIds?: string[];
  /** members of the ACTIVE bundle (marks the rows with a bundle glyph) */
  bundleFileIds?: Set<string>;
  onOpenFile: (file: CodebaseManifestFile) => void;
  onEnqueueFile: (file: CodebaseManifestFile) => void;
};

/**
 * IDE-style file explorer of the codebase, filtered to the selected language
 * (the manifest is already language-scoped). Collapsed directories are not
 * rendered (lazy via <Show>), so a multi-thousand-file repo stays cheap.
 */
export function CodeFileTree(props: CodeFileTreeProps): JSXElement {
  const tree = createMemo(() => buildFileTree(props.manifest.files));

  return (
    <div class="flex min-w-0 flex-col rounded-xl bg-sub-alt">
      <div class="flex shrink-0 items-center gap-2 px-4 py-3 text-sub">
        <Fa icon="fa-folder" fixedWidth />
        <span class="text-sm">explorer</span>
      </div>
      <div class="max-h-[55vh] overflow-y-auto px-2 pb-3">
        <For each={tree()}>
          {(node) => (
            <NodeRow
              node={node}
              depth={0}
              progress={props.progress}
              selectedFileId={props.selectedFileId}
              queuedFileIds={props.queuedFileIds ?? []}
              bundleFileIds={props.bundleFileIds}
              onOpenFile={props.onOpenFile}
              onEnqueueFile={props.onEnqueueFile}
            />
          )}
        </For>
      </div>
    </div>
  );
}

export default CodeFileTree;
