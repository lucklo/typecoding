// SPDX-License-Identifier: AGPL-3.0-only
import { UserProfile } from "@monkeytype/schemas/users";
import { For, JSXElement, Show, createMemo, createResource } from "solid-js";

import { getCatalog } from "../../../controllers/codebase-controller";
import { getCodeProjectMeta } from "../../../test/code/project-meta";
import { Bar } from "../../common/Bar";
import { Fa } from "../../common/Fa";

type CatalogTotals = { tokens: number; codeLines: number; files: number };

/** part/total as a percent, precise (callers format). Returns 0 if total <= 0. */
function pct(part: number, total: number): number {
  if (total <= 0) return 0;
  return (part / total) * 100;
}

/**
 * Per-codebase code-typing progress: a card per codebase the user has typed in,
 * each showing the upstream repo + license + a short blurb, plus token- and
 * lines-of-code completion as a percentage of the whole codebase.
 */
export function CodeProgress(props: {
  codeStats?: UserProfile["codeStats"];
}): JSXElement {
  const codebases = () => props.codeStats?.codebases ?? [];

  // Whole-codebase totals (tokens/lines/files) and the curated bundle count
  // live in the served catalog, not in the per-user progress doc. Overlay them
  // so each bar has an authoritative denominator (the doc's stored totals can
  // be stale or 0) and so we can show files-completed / bundle bars at all (the
  // doc has no per-codebase file or bundle counts). Best-effort: if the catalog
  // can't load, fall back to the doc's stored totals / a bare count.
  const [catalog] = createResource(getCatalog);
  const totalsByKey = createMemo(() => {
    const m = new Map<string, { totals: CatalogTotals; bundles: number }>();
    for (const lang of catalog()?.languages ?? []) {
      for (const cb of lang.codebases) {
        m.set(`${lang.code}/${cb.slug}`, {
          totals: cb.totals,
          bundles: cb.bundles,
        });
      }
    }
    return m;
  });
  const totalsFor = (
    language: string,
    codebase: string,
  ): { totals: CatalogTotals; bundles: number } | undefined =>
    totalsByKey().get(`${language}/${codebase}`);

  return (
    <Show
      when={codebases().length > 0}
      fallback={
        <div class="grid place-items-center rounded bg-sub-alt p-8 text-sub">
          No code typed yet.
        </div>
      }
    >
      <div class="grid grid-cols-1 gap-8 lg:grid-cols-2">
        <For each={codebases()}>
          {(cb) => {
            const meta = getCodeProjectMeta(cb.language, cb.codebase);
            const totals = () => totalsFor(cb.language, cb.codebase)?.totals;
            // Prefer the catalog's whole-codebase totals; fall back to the doc's
            // stored totals when the catalog hasn't loaded / lacks the entry (a
            // catalog total of 0 means "not built", so treat it as missing).
            const tokenTotal = (): number => {
              const t = totals()?.tokens ?? 0;
              return t > 0 ? t : cb.totalTokens;
            };
            const lineTotal = (): number => {
              const t = totals()?.codeLines ?? 0;
              return t > 0 ? t : cb.totalLines;
            };
            const fileTotal = (): number => totals()?.files ?? 0;
            const bundleTotal = (): number =>
              totalsFor(cb.language, cb.codebase)?.bundles ?? 0;
            return (
              <div class="grid content-start gap-3 rounded bg-sub-alt p-4">
                <div class="flex items-center justify-between gap-2">
                  <div class="text-text">
                    {cb.language} <span class="text-sub">/</span> {cb.codebase}
                  </div>
                  <Show when={meta?.repoUrl}>
                    {(url) => (
                      <a
                        href={url()}
                        target="_blank"
                        rel="noopener noreferrer"
                        class="shrink-0 text-sub hover:text-text"
                        data-balloon-pos="left"
                        aria-label="View repository on GitHub"
                      >
                        <Fa icon="fa-github" variant="brand" fixedWidth />
                      </a>
                    )}
                  </Show>
                </div>

                <Show when={meta?.summary}>
                  {(summary) => <div class="text-xs text-sub">{summary()}</div>}
                </Show>

                <Show when={meta?.license}>
                  {(license) => (
                    <div class="flex items-center gap-1.5 text-xs text-sub">
                      <Fa icon="fa-balance-scale" fixedWidth />
                      <span>{license()}</span>
                    </div>
                  )}
                </Show>

                <ProgressRow
                  label="tokens"
                  fill="success"
                  typed={cb.typedTokens}
                  total={tokenTotal()}
                />
                <ProgressRow
                  label="lines"
                  fill="success"
                  typed={cb.typedLines}
                  total={lineTotal()}
                />
                <Show
                  when={fileTotal() > 0}
                  fallback={
                    <div class="text-xs text-sub">
                      files completed: {cb.filesCompleted}
                    </div>
                  }
                >
                  <ProgressRow
                    label="files"
                    fill="success"
                    typed={cb.filesCompleted}
                    total={fileTotal()}
                  />
                </Show>
                {/* Curated bundles completed — hidden entirely at 0 (most
                    codebases have no bundles yet); the bar needs the catalog's
                    bundle count for a denominator, else a bare count. */}
                <Show when={(cb.bundlesCompleted ?? 0) > 0}>
                  <Show
                    when={bundleTotal() > 0}
                    fallback={
                      <div class="text-xs text-sub">
                        bundles completed: {cb.bundlesCompleted}
                      </div>
                    }
                  >
                    <ProgressRow
                      label="bundles"
                      fill="success"
                      typed={cb.bundlesCompleted}
                      total={bundleTotal()}
                    />
                  </Show>
                </Show>
              </div>
            );
          }}
        </For>
      </div>
    </Show>
  );
}

function ProgressRow(props: {
  label: string;
  fill: "main" | "text" | "success";
  typed: number;
  total: number;
}): JSXElement {
  const percent = (): number => pct(props.typed, props.total);
  return (
    <div class="grid grid-cols-[3.5rem_1fr_auto] items-center gap-x-3 gap-y-2 text-sm">
      <div class="text-sub">{props.label}</div>
      <Bar
        percent={Math.min(100, percent())}
        fill={props.fill}
        bg="bg"
        showPercentageOnHover
      />
      <div class="text-xs text-text tabular-nums">{percent().toFixed(3)}%</div>
      <div class="col-start-2 text-center text-xs text-sub tabular-nums">
        {props.typed.toLocaleString()} / {props.total.toLocaleString()}
      </div>
    </div>
  );
}
