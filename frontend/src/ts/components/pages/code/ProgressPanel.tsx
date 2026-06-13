// SPDX-License-Identifier: AGPL-3.0-only
import {
  CodebaseManifest,
  CodebaseProgress,
} from "@monkeytype/schemas/codebases";
import { For, JSXElement, Show, createMemo, createSignal } from "solid-js";

import { FaSolidIcon } from "../../../types/font-awesome";
import { Fa } from "../../common/Fa";
import { Bar } from "./Bar";

/**
 * Live stats for the file being typed RIGHT NOW (the engine's per-keystroke
 * counts). Totals are absent from the served manifest spine, so they come from
 * the engine, not the manifest. typed/total → "to be typed" = total − typed.
 */
export type CurrentFileStats = {
  typedTokens: number;
  totalTokens: number;
  typedLines: number;
  totalLines: number;
};

/** Placeholder progress used when no prop is supplied, so the panel renders standalone. */
const DEFAULT_PROGRESS: CodebaseProgress = {
  language: "go",
  codebase: "kubernetes",
  totalTokens: 31,
  totalLines: 8,
  typedTokens: 0,
  typedLines: 0,
  files: {
    "0001_greeter": {
      tokens: 0,
      lines: 0,
      completed: false,
      chunksCompleted: 0,
      resumeChunkIndex: 0,
      totalTokens: 0,
      totalLines: 0,
    },
  },
};

type FileEntry = CodebaseProgress["files"][string];

function percent(part: number, total: number): number {
  if (total <= 0) return 0;
  return Math.min(100, Math.round((part / total) * 100));
}

/** Unrounded part/total percentage (0 when total ≤ 0); callers format it. */
function pctOf(part: number, total: number): number {
  if (total <= 0) return 0;
  return (part / total) * 100;
}

/**
 * Adaptive percentage label: whole codebases have huge denominators (a few typed
 * tokens ≈ 0.001%), while a single file moves in whole percents — so scale the
 * precision to the magnitude instead of a fixed decimal count.
 */
function fmtPct(p: number): string {
  if (p <= 0) return "0%";
  if (p < 0.001) return "<0.001%";
  if (p < 1) return `${p.toFixed(3)}%`;
  if (p < 10) return `${p.toFixed(1)}%`;
  return `${Math.round(p)}%`;
}

/**
 * Thousands-grouped integer with a FIXED locale: bare toLocaleString() uses the
 * runtime locale, which emits a non-breaking space separator in many locales
 * (e.g. "328 546") — inconsistent width in the monospace sidebar. Pin to en-US
 * so the grouping is always a comma.
 */
function fmtNum(n: number): string {
  return n.toLocaleString("en-US");
}

function basename(path: string): string {
  return path.split("/").pop() ?? path;
}

export function ProgressPanel(props: {
  progress?: CodebaseProgress;
  manifest?: CodebaseManifest;
  /** retype a recent file from the start (score/completed stay; session resets) */
  onRetype?: (fileId: string) => void;
  /** live stats for the active file (engine), for the "current file" block */
  currentFile?: CurrentFileStats;
  /** active file id, to label the "current file" block with its name */
  selectedFileId?: string;
}): JSXElement {
  const progress = (): CodebaseProgress => props.progress ?? DEFAULT_PROGRESS;

  const completedCount = (): number =>
    Object.values(progress().files).filter((f) => f.completed).length;
  // Whole-codebase denominators. The manifest totals (from index.json) are the
  // authoritative source; the progress doc's stored totals can be stale, so only
  // fall back to them when the manifest isn't present (standalone/mock render).
  const totalFiles = (): number =>
    props.manifest?.totals.files ?? Object.keys(progress().files).length;
  // A manifest total of 0 means "not built", so treat it as missing and fall
  // back to the progress doc's stored total (mirrors profile CodeProgress).
  const totalTokens = (): number => {
    const t = props.manifest?.totals.tokens ?? 0;
    return t > 0 ? t : progress().totalTokens;
  };
  const totalLines = (): number => {
    const t = props.manifest?.totals.codeLines ?? 0;
    return t > 0 ? t : progress().totalLines;
  };

  // fileId -> repo-relative path, resolved from the manifest spine.
  const pathById = createMemo(() => {
    const m = new Map<string, string>();
    for (const f of props.manifest?.files ?? []) m.set(f.fileId, f.path);
    return m;
  });
  const pathOf = (fileId: string): string | undefined => pathById().get(fileId);
  /** Display name: the original file's basename, not the internal fileId. */
  const nameOf = (fileId: string): string => {
    const p = pathOf(fileId);
    return p !== undefined ? basename(p) : fileId;
  };
  /** Link to the exact source on GitHub (repo + pinned commit + path). */
  const githubUrl = (fileId: string): string | undefined => {
    const m = props.manifest;
    const p = pathOf(fileId);
    if (m === undefined || p === undefined || m.repo === "") return undefined;
    return `https://${m.repo}/blob/${m.commit}/${p}`;
  };

  const MAX_RECENT = 12;
  // Only files with actual progress, completed first then most-typed; the full
  // codebase is thousands of files, so never render the whole map here.
  const touchedEntries = (): [string, FileEntry][] =>
    Object.entries(progress().files)
      .filter(([, f]) => f.tokens > 0 || f.lines > 0 || f.completed)
      .sort(
        (a, b) =>
          Number(b[1].completed) - Number(a[1].completed) ||
          b[1].tokens - a[1].tokens,
      );
  const fileEntries = (): [string, FileEntry][] =>
    touchedEntries().slice(0, MAX_RECENT);
  const hiddenCount = (): number =>
    Math.max(0, touchedEntries().length - MAX_RECENT);

  // Which recent-file row is expanded to show its metadata (click to toggle).
  const [openId, setOpenId] = createSignal<string>();
  const toggle = (fileId: string): void => {
    setOpenId((cur) => (cur === fileId ? undefined : fileId));
  };

  return (
    <div class="grid min-w-0 gap-4 rounded-xl bg-sub-alt p-4">
      <div class="flex items-center gap-2 text-sub">
        <Fa icon="fa-chart-line" fixedWidth />
        <span class="text-sm">progress</span>
      </div>

      {/* PROJECT — whole-codebase completion. Each metric now MERGES its count,
          progress bar and % into one row (previously these were a separate bars
          block + a counts grid showing the same project numbers twice). */}
      <div class="grid gap-3">
        <SectionHeader
          icon="fa-cubes"
          label="project"
          detail={
            <>
              {progress().language} <span class="opacity-60">/</span>{" "}
              {progress().codebase}
            </>
          }
        />
        <MetricRow
          icon="fa-code"
          label="tokens"
          fill="main"
          typed={progress().typedTokens}
          total={totalTokens()}
        />
        <MetricRow
          icon="fa-align-left"
          label="lines"
          fill="main"
          typed={progress().typedLines}
          total={totalLines()}
        />
        <MetricRow
          icon="fa-file-code"
          label="files"
          fill="main"
          typed={completedCount()}
          total={totalFiles()}
        />
      </div>

      {/* CURRENT FILE — live engine counts for the file open right now. Set apart
          by a divider, an uppercase header and a distinct accent (success vs the
          project's main) so it never reads as the project totals. */}
      <Show when={props.currentFile}>
        {(cf) => (
          <div class="grid gap-3 border-t border-bg pt-4">
            <SectionHeader
              icon="fa-file-code"
              label="current file"
              detail={
                <Show when={props.selectedFileId}>
                  {(id) => <>{nameOf(id())}</>}
                </Show>
              }
            />
            <MetricRow
              icon="fa-code"
              label="tokens"
              fill="success"
              typed={cf().typedTokens}
              total={cf().totalTokens}
              showRemaining
            />
            <MetricRow
              icon="fa-align-left"
              label="lines"
              fill="success"
              typed={cf().typedLines}
              total={cf().totalLines}
              showRemaining
            />
          </div>
        )}
      </Show>

      <Show when={fileEntries().length > 0}>
        <div class="grid gap-2">
          <span class="text-xs text-sub">recent files</span>
          <ul class="grid gap-1">
            <For each={fileEntries()}>
              {([fileId, file]) => (
                <li class="grid rounded-lg bg-bg text-sm">
                  <div class="group flex items-center">
                    <button
                      type="button"
                      class="flex min-w-0 flex-1 cursor-pointer items-center justify-start gap-2 bg-transparent py-2 pl-3 text-left"
                      title="show file details"
                      onClick={() => toggle(fileId)}
                    >
                      <Fa
                        icon={file.completed ? "fa-check" : "fa-circle"}
                        class={file.completed ? "text-success" : "text-sub"}
                        fixedWidth
                      />
                      <span class="min-w-0 truncate font-mono text-text">
                        {nameOf(fileId)}
                      </span>
                      <Fa
                        icon={
                          openId() === fileId
                            ? "fa-chevron-up"
                            : "fa-chevron-down"
                        }
                        class="ml-auto shrink-0 text-[0.6rem] text-sub"
                        fixedWidth
                      />
                    </button>
                    <button
                      type="button"
                      class="shrink-0 cursor-pointer bg-transparent px-2.5 py-2 text-sub opacity-0 group-hover:opacity-100 hover:text-text"
                      title="retype this file (score stays; session resets)"
                      onClick={() => props.onRetype?.(fileId)}
                    >
                      <Fa icon="fa-redo" fixedWidth />
                    </button>
                  </div>

                  <Show when={openId() === fileId}>
                    <FileMeta
                      fileId={fileId}
                      file={file}
                      path={pathOf(fileId)}
                      github={githubUrl(fileId)}
                    />
                  </Show>
                </li>
              )}
            </For>
            <Show when={hiddenCount() > 0}>
              <li class="px-3 py-1 text-xs text-sub">+{hiddenCount()} more</li>
            </Show>
          </ul>
        </div>
      </Show>
    </div>
  );
}

/** Expanded per-file metadata: location, GitHub link, and typing stats. */
function FileMeta(props: {
  fileId: string;
  file: FileEntry;
  path?: string;
  github?: string;
}): JSXElement {
  const filePct = (): number =>
    percent(props.file.tokens, props.file.totalTokens);
  return (
    <div class="grid gap-2 border-t border-sub/20 px-3 py-2 text-xs">
      <div class="flex items-start gap-2 text-sub">
        <Fa icon="fa-folder" class="mt-0.5 shrink-0" fixedWidth />
        <span class="min-w-0 font-mono break-all text-text">
          {props.path ?? props.fileId}
        </span>
      </div>

      <Show when={props.github}>
        {(href) => (
          <a
            href={href()}
            target="_blank"
            rel="noopener noreferrer"
            class="flex items-center gap-2 text-sub hover:text-text"
          >
            <Fa icon="fa-github" variant="brand" fixedWidth />
            <span>view on GitHub</span>
            <Fa icon="fa-external-link-alt" class="text-[0.6rem]" />
          </a>
        )}
      </Show>

      <div class="grid gap-1 text-sub">
        <div class="flex items-center justify-between gap-2 font-mono">
          <span>
            {props.file.tokens}
            {props.file.totalTokens > 0
              ? `/${props.file.totalTokens}`
              : ""}{" "}
            tokens
          </span>
          <span>
            {props.file.lines}
            {props.file.totalLines > 0 ? `/${props.file.totalLines}` : ""} lines
          </span>
          <span>{props.file.chunksCompleted} chunks</span>
        </div>
        <Show when={props.file.totalTokens > 0}>
          <Bar value={filePct()} size="sm" />
        </Show>
      </div>
    </div>
  );
}

/**
 * Bold sub-section header that makes the scope unmistakable: an uppercase label
 * (project vs current file) on the left, with a contextual detail (codebase name
 * / active filename) truncated on the right.
 */
function SectionHeader(props: {
  icon: FaSolidIcon;
  label: string;
  detail?: JSXElement;
}): JSXElement {
  return (
    <div class="flex items-center justify-between gap-2 text-xs">
      <span class="flex shrink-0 items-center gap-1.5 font-semibold tracking-wide text-text uppercase">
        <Fa icon={props.icon} fixedWidth />
        {props.label}
      </span>
      <span class="min-w-0 truncate font-mono text-sub">{props.detail}</span>
    </div>
  );
}

/**
 * One metric as a single MERGED row: label + live %, a full-width bar, and the
 * raw `typed / total` count beneath — replacing the old split of a %-bar plus a
 * separate counts grid. `showRemaining` appends the to-be-typed remainder
 * (used for the current file, where it's actionable).
 */
function MetricRow(props: {
  icon: FaSolidIcon;
  label: string;
  fill: "main" | "success" | "text";
  typed: number;
  total: number;
  showRemaining?: boolean;
}): JSXElement {
  const pct = (): number => pctOf(props.typed, props.total);
  const remaining = (): number => Math.max(0, props.total - props.typed);
  return (
    <div class="grid gap-1 text-xs">
      <div class="flex items-center justify-between gap-2">
        <span class="flex items-center gap-1.5 text-sub">
          <Fa icon={props.icon} fixedWidth />
          {props.label}
        </span>
        <span class="font-mono text-text tabular-nums">{fmtPct(pct())}</span>
      </div>
      <Bar value={Math.min(100, pct())} fill={props.fill} size="md" />
      <span class="text-center font-mono text-sub tabular-nums">
        {fmtNum(props.typed)} / {fmtNum(props.total)}
        <Show when={props.showRemaining}>
          {" · "}
          {fmtNum(remaining())} {props.label} left
        </Show>
      </span>
    </div>
  );
}
