// SPDX-License-Identifier: AGPL-3.0-only
import { CodeBundle } from "@monkeytype/schemas/codebases";
import {
  For,
  JSXElement,
  Show,
  createEffect,
  createMemo,
  createSignal,
} from "solid-js";

import { BundleProgress } from "../../../test/code/bundle-progress";
import { cn } from "../../../utils/cn";
import { Button } from "../../common/Button";
import { Fa } from "../../common/Fa";
import { BUNDLE_EXPLAINER, BundleCard } from "./BundleCard";

export type BundleSelectorProps = {
  bundles: CodeBundle[];
  bundleProgress: BundleProgress[];
  /** string = active bundle id; null = explicit free play; undefined = never chosen */
  activeBundleId?: string | null;
  onSelectBundle: (id: string | null) => void;
  onTypeBundle: (id: string) => void;
  /** open the full-screen bundle information pane (BundleBrowser) */
  onShowDetails: (id: string) => void;
};

/** Bundles shown per sidebar page — big projects can curate dozens. */
const PAGE_SIZE = 4;

/**
 * Sidebar panel for the curated bundles (rendered only when the codebase has
 * any). Always expanded — no collapse state to fight with. Incomplete bundles
 * come first in relevancy order; completed ones are dimmed and sink to the end
 * (still selectable for practice). Long lists paginate at PAGE_SIZE with a
 * remaining-count hint. A card's click selects the bundle; its info affordance
 * opens the full-screen BundleBrowser pane (same surface as the completion
 * screen).
 */
export function BundleSelector(props: BundleSelectorProps): JSXElement {
  const progressFor = (id: string): BundleProgress | undefined =>
    props.bundleProgress.find((bp) => bp.bundleId === id);
  const activeBundle = (): CodeBundle | undefined =>
    typeof props.activeBundleId === "string"
      ? props.bundles.find((b) => b.id === props.activeBundleId)
      : undefined;

  // Incomplete first (relevancy order preserved), completed last (dimmed).
  const sorted = createMemo<CodeBundle[]>(() => {
    const done: CodeBundle[] = [];
    const open: CodeBundle[] = [];
    for (const b of props.bundles) {
      (progressFor(b.id)?.completed === true ? done : open).push(b);
    }
    return [...open, ...done];
  });

  const pageCount = (): number =>
    Math.max(1, Math.ceil(sorted().length / PAGE_SIZE));
  // Start on the page holding the active bundle so the selection is in view.
  const activePage = (): number => {
    const i = sorted().findIndex((b) => b.id === props.activeBundleId);
    return i >= 0 ? Math.floor(i / PAGE_SIZE) : 0;
  };
  const [page, setPage] = createSignal(activePage());
  // Completing a bundle re-sorts the list and can shrink the page count —
  // keep the page index in range.
  createEffect(() => {
    if (page() > pageCount() - 1) setPage(pageCount() - 1);
  });

  const visible = (): CodeBundle[] =>
    sorted().slice(page() * PAGE_SIZE, (page() + 1) * PAGE_SIZE);
  const remainingAfterPage = (): number =>
    Math.max(0, sorted().length - (page() + 1) * PAGE_SIZE);

  const [explain, setExplain] = createSignal(false);

  return (
    <div class="grid min-w-0 gap-3 rounded-xl bg-sub-alt p-4">
      <div class="flex items-center gap-2 text-sub">
        <Fa icon="fa-layer-group" fixedWidth />
        <span class="text-sm">bundles</span>
        <button
          type="button"
          class={cn(
            "cursor-pointer bg-transparent px-0.5 text-xs hover:text-text",
            explain() && "text-text",
          )}
          title="what is a bundle?"
          onClick={() => setExplain((e) => !e)}
        >
          <Fa icon="fa-info-circle" fixedWidth />
        </button>
        <span class="ml-auto font-mono text-[0.65rem] tabular-nums">
          {props.bundleProgress.filter((bp) => bp.completed).length}/
          {props.bundles.length} done
        </span>
      </div>

      <Show when={explain()}>
        <div class="rounded-lg bg-bg px-3 py-2 text-xs leading-relaxed text-text/80">
          {BUNDLE_EXPLAINER}
        </div>
      </Show>

      <div class="grid gap-1.5">
        <For each={visible()}>
          {(bundle) => (
            // clicking the active card UNCLICKS it (back to free play)
            <BundleCard
              bundle={bundle}
              progress={progressFor(bundle.id)}
              active={props.activeBundleId === bundle.id}
              onClick={() =>
                props.onSelectBundle(
                  props.activeBundleId === bundle.id ? null : bundle.id,
                )
              }
              onInfo={() => props.onShowDetails(bundle.id)}
            />
          )}
        </For>
      </div>

      <Show when={sorted().length > PAGE_SIZE}>
        <div class="flex items-center gap-2 text-xs text-sub">
          <button
            type="button"
            class="cursor-pointer bg-transparent px-1 hover:text-text disabled:cursor-default disabled:opacity-40"
            title="previous bundles"
            disabled={page() === 0}
            onClick={() => setPage((p) => Math.max(0, p - 1))}
          >
            <Fa icon="fa-chevron-left" fixedWidth />
          </button>
          <span class="font-mono tabular-nums">
            {page() + 1}/{pageCount()}
          </span>
          <button
            type="button"
            class="cursor-pointer bg-transparent px-1 hover:text-text disabled:cursor-default disabled:opacity-40"
            title="next bundles"
            disabled={page() >= pageCount() - 1}
            onClick={() => setPage((p) => Math.min(pageCount() - 1, p + 1))}
          >
            <Fa icon="fa-chevron-right" fixedWidth />
          </button>
          <Show when={remainingAfterPage() > 0}>
            <span class="ml-auto">+{remainingAfterPage()} more</span>
          </Show>
        </div>
      </Show>

      {/* free play is a different KIND of choice than the bundle cards —
          dashed outline, no card background */}
      <button
        type="button"
        class={cn(
          "flex min-w-0 cursor-pointer items-center justify-start gap-2 rounded-lg border border-dashed bg-transparent px-3 py-2 text-left text-sm",
          props.activeBundleId === null
            ? "border-main text-main"
            : "border-sub/50 text-text",
        )}
        title="no bundle — type the whole project in its own order"
        onClick={() => props.onSelectBundle(null)}
      >
        <Fa icon="fa-globe" class="shrink-0 text-sub" fixedWidth />
        <span class="min-w-0 truncate">whole project — free play</span>
      </button>

      <Show when={activeBundle()}>
        {(b) => (
          <Button
            fa={{ icon: "fa-keyboard" }}
            text="type this bundle"
            class="justify-start px-[0.75em]"
            onClick={() => props.onTypeBundle(b().id)}
          />
        )}
      </Show>
    </div>
  );
}

export default BundleSelector;
