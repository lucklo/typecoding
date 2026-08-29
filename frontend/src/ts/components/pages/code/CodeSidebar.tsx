// SPDX-License-Identifier: AGPL-3.0-only
import {
  CodeBundle,
  CodebaseManifest,
  CodebaseManifestFile,
  CodebaseProgress,
  CodeQueue as CodeQueueData,
} from "@monkeytype/schemas/codebases";
import { JSXElement, Show, createMemo, createSignal } from "solid-js";

import { BundleProgress } from "../../../test/code/bundle-progress";
import { cn } from "../../../utils/cn";
import { Fa } from "../../common/Fa";
import { BundleSelector } from "./BundleSelector";
import { CodeFileTree } from "./CodeFileTree";
import { CodeQueue } from "./CodeQueue";
import { CurrentFileStats, ProgressPanel } from "./ProgressPanel";

export type CodeSidebarProps = {
  pinned: boolean;
  setPinned: (v: boolean) => void;
  manifest: CodebaseManifest;
  progress?: CodebaseProgress;
  /** live stats for the active file, surfaced in the progress panel */
  currentFile?: CurrentFileStats;
  queue: CodeQueueData;
  selectedFileId?: string;
  /** curated bundles ([] when the codebase has none — hides the selector) */
  bundles: CodeBundle[];
  bundleProgress: BundleProgress[];
  /** string = active bundle id; null = explicit free play; undefined = never chosen */
  activeBundleId?: string | null;
  includeTests: boolean;
  onOpenFile: (file: CodebaseManifestFile) => void;
  onEnqueueFile: (file: CodebaseManifestFile) => void;
  onRemoveFromQueue: (fileId: string) => void;
  onAdvance: () => void;
  onRetypeFile?: (fileId: string) => void;
  onSelectBundle: (id: string | null) => void;
  onTypeBundle: (id: string) => void;
  /** open the full-screen bundle information pane (BundleBrowser) */
  onShowBundleDetails: (id: string) => void;
  /** context panel (per-line intel) open state + toggle (rail button) */
  contextOpen?: boolean;
  onToggleContext?: () => void;
};

/**
 * Collapsible left pane (desktop-only). Default = thin icon RAIL; hovering
 * PEEKS the full panel as an absolute overlay (no reflow); clicking a rail
 * icon (or the pin toggle) PINS the panel inline, widening the grid track and
 * pushing the code view.
 */
export function CodeSidebar(props: CodeSidebarProps): JSXElement {
  const [hovered, setHovered] = createSignal(false);
  const expanded = (): boolean => props.pinned || hovered();

  // Members of the ACTIVE bundle, marked with a glyph in the explorer.
  const bundleFileIds = createMemo(() => {
    const active =
      typeof props.activeBundleId === "string"
        ? props.bundles.find((b) => b.id === props.activeBundleId)
        : undefined;
    return new Set(active?.members.map((m) => m.fileId) ?? []);
  });
  const bundleSummary = (): { completed: number; total: number } | undefined =>
    props.bundleProgress.length > 0
      ? {
          completed: props.bundleProgress.filter((bp) => bp.completed).length,
          total: props.bundleProgress.length,
        }
      : undefined;

  // The stacked queue + bundles + explorer + progress, reused by both the
  // pinned-inline layout and the hover overlay so the markup isn't duplicated.
  const panel = (): JSXElement => (
    // grid-cols-1 (= minmax(0,1fr)) pins the single column to the panel width so
    // the boxes can't grow to their content width and overflow — long file paths
    // truncate inside each box instead.
    <div class="grid min-w-0 auto-rows-min grid-cols-1 gap-4 p-2">
      <CodeQueue
        manifest={props.manifest}
        queue={props.queue}
        activeFileId={props.selectedFileId}
        progress={props.progress}
        onOpenFile={props.onOpenFile}
        onRemove={props.onRemoveFromQueue}
        onAdvance={props.onAdvance}
      />
      <Show when={props.bundles.length > 0}>
        <BundleSelector
          bundles={props.bundles}
          bundleProgress={props.bundleProgress}
          activeBundleId={props.activeBundleId}
          onSelectBundle={props.onSelectBundle}
          onTypeBundle={props.onTypeBundle}
          onShowDetails={props.onShowBundleDetails}
        />
      </Show>
      <CodeFileTree
        manifest={props.manifest}
        progress={props.progress}
        selectedFileId={props.selectedFileId}
        queuedFileIds={props.queue.fileIds}
        bundleFileIds={bundleFileIds()}
        onOpenFile={props.onOpenFile}
        onEnqueueFile={props.onEnqueueFile}
      />
      <ProgressPanel
        progress={props.progress}
        manifest={props.manifest}
        currentFile={props.currentFile}
        selectedFileId={props.selectedFileId}
        bundleSummary={bundleSummary()}
        onRetype={props.onRetypeFile}
      />
    </div>
  );

  const rail = (): JSXElement => (
    <div class="flex w-14 shrink-0 flex-col items-center gap-2 py-3">
      <button
        type="button"
        class={cn(
          "cursor-pointer bg-transparent text-base hover:text-text",
          props.pinned ? "text-main" : "text-sub",
        )}
        title="pin / unpin"
        onClick={() => props.setPinned(!props.pinned)}
      >
        <Fa icon="fa-thumbtack" fixedWidth />
      </button>
      <Show when={props.onToggleContext}>
        {(toggle) => (
          <button
            type="button"
            tabIndex={-1}
            class={cn(
              "cursor-pointer bg-transparent text-base hover:text-text",
              props.contextOpen === true ? "text-main" : "text-sub",
            )}
            title="context panel (alt + i)"
            data-context-toggle
            onMouseDown={(e) => e.preventDefault()}
            onClick={() => toggle()()}
          >
            <Fa icon="fa-book-open" fixedWidth />
          </button>
        )}
      </Show>
      <button
        type="button"
        class="cursor-pointer bg-transparent text-base text-sub hover:text-text"
        title="queue"
        onClick={() => props.setPinned(true)}
      >
        <Fa icon="fa-list" fixedWidth />
      </button>
      <Show when={props.bundles.length > 0}>
        <button
          type="button"
          class="cursor-pointer bg-transparent text-base text-sub hover:text-text"
          title="bundles"
          onClick={() => props.setPinned(true)}
        >
          <Fa icon="fa-layer-group" fixedWidth />
        </button>
      </Show>
      <button
        type="button"
        class="cursor-pointer bg-transparent text-base text-sub hover:text-text"
        title="explorer"
        onClick={() => props.setPinned(true)}
      >
        <Fa icon="fa-folder" fixedWidth />
      </button>
      <button
        type="button"
        class="cursor-pointer bg-transparent text-base text-sub hover:text-text"
        title="progress"
        onClick={() => props.setPinned(true)}
      >
        <Fa icon="fa-chart-line" fixedWidth />
      </button>
    </div>
  );

  return (
    <div
      class="relative h-full"
      onMouseEnter={() => setHovered(true)}
      onMouseLeave={() => setHovered(false)}
    >
      <Show
        when={props.pinned}
        fallback={
          <>
            {rail()}
            <Show when={expanded() && !props.pinned}>
              <div class="absolute top-0 left-14 z-30 h-full w-96 overflow-y-auto rounded-r-xl bg-bg shadow-xl">
                {panel()}
              </div>
            </Show>
          </>
        }
      >
        <div class="flex h-full">
          {rail()}
          <div class="min-w-0 flex-1 overflow-y-auto">{panel()}</div>
        </div>
      </Show>
    </div>
  );
}

export default CodeSidebar;
