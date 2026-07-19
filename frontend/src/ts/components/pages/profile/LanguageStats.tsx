// SPDX-License-Identifier: AGPL-3.0-only
import {
  aggregateByLanguage,
  CodeLanguageSummary,
} from "@monkeytype/schemas/codebases";
import { UserProfile } from "@monkeytype/schemas/users";
import { For, JSXElement, Show, createMemo, createSignal } from "solid-js";

import { cn } from "../../../utils/cn";
import { fmtNum, fmtPct, pctOf } from "../../../utils/code-format";
import { Fa } from "../../common/Fa";

/**
 * Per-language breakdown of the user's code typing. Each language's bar shows its
 * share of total tokens typed — i.e. which language the user types most — with
 * the absolute lines and tokens beneath. Expanding a language reveals the
 * projects (codebases) typed within it, each with its own share + counts. Pure
 * client-side derivation from `codeStats.codebases[]`, so it works on both the
 * own-account page and public profiles.
 */
export function LanguageStats(props: {
  codeStats?: UserProfile["codeStats"];
}): JSXElement {
  const languages = createMemo(() =>
    aggregateByLanguage(props.codeStats?.codebases ?? []),
  );
  // Denominator for the popularity share. `codeStats.typedTokens` is already the
  // grand total of every codebase's typedTokens, so no extra reduce is needed.
  const grandTokens = (): number => props.codeStats?.typedTokens ?? 0;

  return (
    <Show when={languages().length > 0}>
      <div class="grid content-start gap-3 rounded bg-sub-alt p-4">
        <div class="flex items-center gap-2 text-sub">
          <Fa icon="fa-code" fixedWidth />
          <span class="text-sm">languages</span>
        </div>
        <div class="grid grid-cols-1 items-start gap-3 lg:grid-cols-2">
          <For each={languages()}>
            {(lang) => (
              <LanguageRow
                lang={lang}
                share={pctOf(lang.typedTokens, grandTokens())}
              />
            )}
          </For>
        </div>
      </div>
    </Show>
  );
}

function LanguageRow(props: {
  lang: CodeLanguageSummary;
  share: number;
}): JSXElement {
  const [open, setOpen] = createSignal(false);
  return (
    <div class="grid rounded-lg bg-bg">
      <button
        type="button"
        // justify-items-stretch counters the global `button {justify-items: center}`
        // in buttons.scss — centered grid items shrink-wrap, which collapses the
        // (intrinsically empty) LangBar track to 0 width and hides the bar.
        class="grid cursor-pointer grid-cols-[1fr_auto] items-center justify-items-stretch gap-x-3 gap-y-2 bg-transparent p-3 text-left"
        onClick={() => setOpen((v) => !v)}
        aria-expanded={open()}
        title="show projects"
      >
        <span class="font-mono text-text">{props.lang.language}</span>
        <span class="flex items-center gap-2 text-xs text-text tabular-nums">
          {fmtPct(props.share)}
          <Fa
            icon={open() ? "fa-chevron-up" : "fa-chevron-down"}
            class="text-[0.6rem] text-sub"
            fixedWidth
          />
        </span>
        <div class="col-span-2">
          <LangBar percent={Math.min(100, props.share)} fill="main" />
        </div>
        <div class="col-span-2 text-center text-xs text-sub tabular-nums">
          {fmtNum(props.lang.typedTokens)} tokens ·{" "}
          {fmtNum(props.lang.typedLines)} lines
        </div>
      </button>

      <Show when={open()}>
        <ul class="grid gap-2 border-t border-sub/20 px-3 pt-2 pb-3">
          <For each={props.lang.codebases}>
            {(cb) => (
              <li class="grid grid-cols-[1fr_auto] items-center gap-x-3 gap-y-1 text-sm">
                <span class="min-w-0 truncate font-mono text-text">
                  {cb.codebase}
                </span>
                <span class="shrink-0 text-xs text-sub tabular-nums">
                  {fmtNum(cb.typedTokens)} tokens · {fmtNum(cb.typedLines)}{" "}
                  lines
                </span>
                <div class="col-span-2">
                  <LangBar
                    percent={Math.min(
                      100,
                      pctOf(cb.typedTokens, props.lang.typedTokens),
                    )}
                    fill="text"
                    thin
                  />
                </div>
              </li>
            )}
          </For>
        </ul>
      </Show>
    </div>
  );
}

/**
 * A deterministic inline-width progress bar for the language/codebase shares. Uses
 * a plain CSS width transition (no anime.js) so the fill is always painted, and is
 * tall enough (`h-2`, or `h-1.5` for the subordinate per-codebase `thin` bars) to
 * read clearly as a progress bar. Mirrors the hover-percentage tooltip contract of
 * the shared `common/Bar`.
 */
function LangBar(props: {
  percent: number;
  fill: "main" | "text";
  thin?: boolean;
}): JSXElement {
  return (
    <div
      class={cn(
        "overflow-hidden rounded-full bg-sub-alt",
        (props.thin ?? false) ? "h-1.5" : "h-2",
      )}
      data-balloon-pos="up"
      aria-label={`${props.percent.toFixed(2)}%`}
    >
      <div
        class={cn(
          "h-full rounded-full transition-[width] duration-200",
          props.fill === "main" ? "bg-main" : "bg-text",
        )}
        style={{ width: `${props.percent}%` }}
      ></div>
    </div>
  );
}
