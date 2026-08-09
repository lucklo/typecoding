// SPDX-License-Identifier: AGPL-3.0-only
import {
  CodebaseFileProgress,
  CodebaseManifestFile,
} from "@monkeytype/schemas/codebases";
import { JSXElement, Match, Show, Switch } from "solid-js";

import { Fa } from "../../common/Fa";
import { Bar } from "./Bar";

/**
 * Per-file completion indicator shown in the tree and queue (every file is
 * tokenized + openable, so this is purely a completion-rate readout):
 *  - completed   -> filled check box
 *  - skipped     -> error-tinted forward box (finished with skips, sub-90%)
 *  - in progress -> thin token-% bar + a "main" dot
 *  - untouched   -> empty check box
 */
export function FileStatusIndicator(props: {
  manifestFile: CodebaseManifestFile;
  progress?: CodebaseFileProgress;
}): JSXElement {
  const completed = (): boolean => props.progress?.completed === true;
  const skipped = (): boolean =>
    !completed() && props.progress?.skipped === true;
  const inProgress = (): boolean =>
    !completed() &&
    !skipped() &&
    ((props.progress?.tokens ?? 0) > 0 ||
      (props.progress?.chunksCompleted ?? 0) > 0 ||
      // Time on the clock but no chunk finished yet: still started, and it is
      // the file that will be reopened, so it must not read as untouched.
      (props.progress?.timeMs ?? 0) > 0);
  // The file's own total saved on progress (the served manifest omits per-file
  // counts for cacheability); fall back to the manifest entry. 0 => unknown.
  const total = (): number => {
    const t = props.progress?.totalTokens ?? 0;
    return t > 0 ? t : props.manifestFile.tokens;
  };
  const pct = (): number => {
    if (total() <= 0) return 0;
    return Math.min(
      100,
      Math.round(((props.progress?.tokens ?? 0) / total()) * 100),
    );
  };

  return (
    <Switch>
      <Match when={completed()}>
        <span class="grid size-3.5 shrink-0 place-items-center rounded-[3px] bg-success text-[0.6rem] text-bg">
          <Fa icon="fa-check" />
        </span>
      </Match>
      <Match when={skipped()}>
        <span
          class="grid size-3.5 shrink-0 place-items-center rounded-[3px] bg-error/20 text-[0.6rem] text-error"
          title="finished with skipped lines — retype to complete"
        >
          <Fa icon="fa-forward" />
        </span>
      </Match>
      <Match when={inProgress()}>
        <span class="flex shrink-0 items-center gap-1.5">
          {/* show the % bar only when the file total is known */}
          <Show when={total() > 0}>
            <span class="w-10">
              <Bar value={pct()} size="sm" />
            </span>
          </Show>
          <Fa icon="fa-circle" class="text-[0.5rem] text-main" />
        </span>
      </Match>
      <Match when={true}>
        <span class="size-3.5 shrink-0 rounded-[3px] border border-sub/40"></span>
      </Match>
    </Switch>
  );
}

export default FileStatusIndicator;
