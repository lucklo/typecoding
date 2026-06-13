// SPDX-License-Identifier: AGPL-3.0-only
import { CodebaseHistoryEntry } from "@monkeytype/schemas/codebases";
import { formatDate } from "date-fns/format";
import { createMemo, For, JSXElement, Show } from "solid-js";

import { getHistory } from "../../../test/code/progress";
import { secondsToString } from "../../../utils/date-and-time";
import { Fa } from "../../common/Fa";

const RECENT_LIMIT = 20;

/**
 * Only return the URL if it is an absolute https URL, so a stored value can
 * never inject a `javascript:`/`data:` URI into the anchor href (defense in
 * depth — the schema also enforces this now).
 */
function safeGithubUrl(url: string | undefined): string | undefined {
  if (url === undefined) return undefined;
  try {
    return new URL(url).protocol === "https:" ? url : undefined;
  } catch {
    return undefined;
  }
}

/**
 * Human-readable file label for a run. Prefers the real repo-relative path
 * (e.g. "fastapi/concurrency.py"); otherwise falls back to the generated
 * `fileId` with its `NNNN_` ordering prefix stripped, so the raw sequence id
 * (e.g. "0001_concurrency") is never shown. Older entries — and codebases
 * ingested before paths were persisted — have no `path`, so this keeps the
 * column readable for them too.
 */
function fileLabel(run: CodebaseHistoryEntry): string {
  const path = run.path?.trim();
  // A real path looks like a path (has a "/" or a "." extension) and is not
  // just the sequence id echoed back.
  if (
    path !== undefined &&
    path !== "" &&
    path !== run.fileId &&
    /[/.]/.test(path)
  ) {
    return path;
  }
  return run.fileId.replace(/^\d+_/, "");
}

/**
 * The user's most recent completed code-typing runs, newest first. Account-page
 * only — sourced from local history (localStorage), so it is always fresh.
 */
export function RecentRuns(): JSXElement {
  const runs = createMemo(() =>
    [...getHistory()]
      .sort((a, b) => b.timestamp - a.timestamp)
      .slice(0, RECENT_LIMIT),
  );

  return (
    <div class="grid gap-3">
      <div class="text-sub">recent runs</div>
      <Show
        when={runs().length > 0}
        fallback={
          <div class="grid place-items-center rounded bg-sub-alt p-8 text-sub">
            No runs yet.
          </div>
        }
      >
        <div class="overflow-x-auto rounded bg-sub-alt">
          <table class="w-full text-sm">
            <thead class="text-xs text-sub">
              <tr class="[&>th]:p-2 [&>th]:text-left [&>th]:font-normal">
                <th>date</th>
                <th>codebase</th>
                <th>file</th>
                <th class="text-right!">tokens</th>
                <th class="text-right!">lines</th>
                <th class="text-right!">acc</th>
                <th class="text-right!">time</th>
              </tr>
            </thead>
            <tbody>
              <For each={runs()}>
                {(run) => (
                  <tr class="border-t border-bg [&>td]:p-2">
                    <td class="whitespace-nowrap text-sub">
                      {formatDate(run.timestamp, "dd MMM yyyy")}
                    </td>
                    <td class="whitespace-nowrap">
                      {run.language} <span class="text-sub">/</span>{" "}
                      {run.codebase}
                    </td>
                    <td class="max-w-75 text-sub">
                      <div class="flex items-center gap-2">
                        <span class="truncate" title={fileLabel(run)}>
                          {fileLabel(run)}
                        </span>
                        <Show when={safeGithubUrl(run.githubUrl)}>
                          {(href) => (
                            <a
                              href={href()}
                              target="_blank"
                              rel="noopener"
                              class="shrink-0 text-text transition-colors hover:text-main"
                              title="open the original file on GitHub"
                              aria-label="open the original file on GitHub"
                            >
                              <Fa icon="fa-github" variant="brand" fixedWidth />
                            </a>
                          )}
                        </Show>
                      </div>
                    </td>
                    <td class="text-right tabular-nums">{run.tokens}</td>
                    <td class="text-right tabular-nums">{run.lines}</td>
                    <td class="text-right tabular-nums">
                      {Math.round(run.accuracy)}%
                    </td>
                    <td class="text-right tabular-nums">
                      {secondsToString(Math.round(run.seconds), true, true)}
                    </td>
                  </tr>
                )}
              </For>
            </tbody>
          </table>
        </div>
      </Show>
    </div>
  );
}
