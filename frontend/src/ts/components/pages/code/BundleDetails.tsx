// SPDX-License-Identifier: AGPL-3.0-only
import {
  CodeBundle,
  CodebaseManifest,
  CodebaseProgress,
} from "@monkeytype/schemas/codebases";
import { For, JSXElement, Show, createMemo } from "solid-js";

import { cn } from "../../../utils/cn";
import { fmtNum } from "../../../utils/code-format";
import { Button } from "../../common/Button";
import { Fa } from "../../common/Fa";

/**
 * Full bundle description shared by the sidebar selector and the completion-
 * screen picker: the long editorial blurb, curated totals, and the ordered
 * member list (tests directly after the file they test) with per-file
 * completion marks. Test members never gate bundle completion; when the
 * codeIncludeTestFiles pref is off they render dimmed with a settings hint.
 */
export function BundleDetails(props: {
  bundle: CodeBundle;
  manifest?: CodebaseManifest;
  progress?: CodebaseProgress;
  includeTests: boolean;
  onBack: () => void;
  onType: () => void;
}): JSXElement {
  const splitPath = (path: string): { dir: string; name: string } => {
    const i = path.lastIndexOf("/");
    return i >= 0
      ? { dir: path.slice(0, i + 1), name: path.slice(i + 1) }
      : { dir: "", name: path };
  };
  // O(1) lookups — real bundles can carry ~100 members over 1000s-file
  // manifests, so a per-member linear scan would be quadratic per render.
  const manifestTestById = createMemo(() => {
    const m = new Map<string, boolean>();
    for (const f of props.manifest?.files ?? []) {
      m.set(f.fileId, f.isTest === true);
    }
    return m;
  });
  const isTest = (member: CodeBundle["members"][number]): boolean => {
    if (member.isTest !== undefined) return member.isTest;
    return manifestTestById().get(member.fileId) === true;
  };
  const isCompleted = (fileId: string): boolean =>
    props.progress?.files[fileId]?.completed === true;
  const isSkipped = (fileId: string): boolean =>
    !isCompleted(fileId) && props.progress?.files[fileId]?.skipped === true;

  const totalTokens = (): number =>
    props.bundle.members.reduce((n, m) => n + m.tokens, 0);
  const totalLines = (): number =>
    props.bundle.members.reduce((n, m) => n + m.codeLines, 0);

  return (
    <div class="grid min-w-0 gap-3">
      <div class="flex items-center gap-2">
        <button
          type="button"
          class="shrink-0 cursor-pointer bg-transparent text-text/70 hover:text-text"
          title="back"
          onClick={() => props.onBack()}
        >
          <Fa icon="fa-arrow-left" fixedWidth />
        </button>
        <Fa icon="fa-layer-group" class="shrink-0 text-main" fixedWidth />
        <span class="min-w-0 truncate text-sm text-text">
          {props.bundle.name}
        </span>
      </div>

      <p class="text-xs leading-relaxed text-text/70">
        {props.bundle.longDescription}
      </p>

      <div class="font-mono text-[0.65rem] text-text/70 tabular-nums">
        {props.bundle.members.length} files · {fmtNum(totalTokens())} tokens ·{" "}
        {fmtNum(totalLines())} lines
      </div>

      {/* Scrolls independently: a Kubernetes-sized bundle can list ~100 files. */}
      <ul class="grid max-h-[45vh] gap-1 overflow-y-auto pr-1">
        <For each={props.bundle.members}>
          {(member) => {
            const { dir, name } = splitPath(member.path);
            return (
              <li
                class={cn(
                  "flex items-center gap-2 rounded bg-bg px-3 py-1.5 font-mono text-xs",
                  isTest(member) && !props.includeTests && "opacity-60",
                )}
              >
                <Show
                  when={isCompleted(member.fileId)}
                  fallback={
                    <Show
                      when={isSkipped(member.fileId)}
                      fallback={
                        <span class="size-3.5 shrink-0 rounded-[3px] border border-sub/40"></span>
                      }
                    >
                      <span
                        class="grid size-3.5 shrink-0 place-items-center rounded-[3px] bg-error/20 text-[0.6rem] text-error"
                        title="finished with skipped lines — retype to complete"
                      >
                        <Fa icon="fa-forward" />
                      </span>
                    </Show>
                  }
                >
                  <span class="grid size-3.5 shrink-0 place-items-center rounded-[3px] bg-success text-[0.6rem] text-bg">
                    <Fa icon="fa-check" />
                  </span>
                </Show>
                <span class="truncate text-text/60">{dir}</span>
                <span class="min-w-0 truncate text-text">{name}</span>
                <Show when={isTest(member)}>
                  <span
                    class="ml-auto shrink-0 rounded border border-sub/40 px-1 text-[0.6rem] leading-tight text-text/70"
                    title={
                      props.includeTests
                        ? "test file — optional; never required for bundle completion"
                        : "test file — optional; enable test files in settings to type it"
                    }
                  >
                    test
                  </span>
                </Show>
              </li>
            );
          }}
        </For>
      </ul>

      <Button
        fa={{ icon: "fa-keyboard" }}
        text="type this bundle"
        class="justify-start px-[0.75em]"
        onClick={() => props.onType()}
      />
    </div>
  );
}

export default BundleDetails;
