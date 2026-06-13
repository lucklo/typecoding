// SPDX-License-Identifier: AGPL-3.0-only
import { JSXElement, Show, createSignal } from "solid-js";

import { getCodeColumnFont } from "../../../states/code-layout";
import { getFocus } from "../../../states/test";
import { cn } from "../../../utils/cn";
import { Fa } from "../../common/Fa";

/**
 * Slim file-tab header for the file being typed. It's full-width and left-aligned,
 * matching the code column (both are full-width children of the same section), and
 * reproduces the column's `em` padding at the column's auto-fit font (published via
 * code-layout state) — so the path's left edge lines up with the editor's
 * line-number gutter. Directory is white and left-truncated (filename always
 * visible, bold + accent); the license pill + source link sit immediately after
 * the filename (not at the far right). Fades out with the rest of the chrome while
 * typing (focus mode); a mouse move brings it back.
 *
 * The optional `about` blurb (editorial project description) is surfaced behind
 * an (i) icon that reveals a hover/focus dialog — the text is multi-sentence, so
 * a small panel reads better than a thin tooltip.
 */
export function CodeFileHeader(props: {
  path: string;
  githubUrl?: string;
  license?: string;
  about?: string;
  repo?: string;
}): JSXElement {
  const cut = (): number => props.path.lastIndexOf("/");
  const dir = (): string => (cut() >= 0 ? props.path.slice(0, cut() + 1) : "");
  const name = (): string =>
    cut() >= 0 ? props.path.slice(cut() + 1) : props.path;

  // Hover/focus-gated info dialog (about this project).
  const [infoOpen, setInfoOpen] = createSignal(false);

  return (
    <div
      class={cn(
        // Hidden via visibility (not display) while typing so the header keeps
        // its box — the editor below never shifts when focus toggles.
        "w-full shrink-0 transition-[opacity,visibility] duration-200",
        getFocus() && "pointer-events-none invisible opacity-0",
      )}
    >
      <div
        class="flex w-full items-center gap-3 rounded-lg bg-sub-alt px-[1.5em] py-2"
        style={{
          // match the column's auto-fit font so px-[1.5em] resolves identically
          "font-size": `${getCodeColumnFont()}px`,
        }}
      >
        {/* path — left, flush with the code column */}
        <span
          class="flex min-w-0 items-center gap-1.5 text-xs"
          title={props.path}
        >
          <Fa icon="fa-file-code" class="shrink-0 text-main" />
          <span class="flex min-w-0 items-baseline font-mono">
            <span
              class="min-w-0 truncate text-text"
              style={{ direction: "rtl" }}
            >
              <bdi>{dir()}</bdi>
            </span>
            <span class="shrink-0 font-bold text-main">{name()}</span>
          </span>
        </span>

        {/* meta — license + source link, sitting right after the filename */}
        <span class="flex shrink-0 items-center gap-2 text-xs">
          <Show when={props.license}>
            <span class="flex items-center gap-1.5 rounded bg-bg px-2 py-0.5 font-medium text-text">
              <Fa icon="fa-balance-scale" class="text-main" fixedWidth />
              {props.license}
            </span>
          </Show>
          <Show when={props.githubUrl}>
            <a
              href={props.githubUrl}
              target="_blank"
              rel="noopener"
              class="text-sm text-text transition-colors hover:text-main"
              title="open the original file on GitHub"
              aria-label="open the original file on GitHub"
            >
              <Fa icon="fa-github" variant="brand" fixedWidth />
            </a>
          </Show>

          {/* about-this-project info dialog (hover/focus) */}
          <Show when={props.about}>
            {(about) => (
              <span
                class="relative flex"
                onMouseEnter={() => setInfoOpen(true)}
                onMouseLeave={() => setInfoOpen(false)}
              >
                <button
                  type="button"
                  class="flex items-center text-text transition-colors hover:text-main"
                  aria-label="about this project"
                  aria-expanded={infoOpen()}
                  onFocus={() => setInfoOpen(true)}
                  onBlur={() => setInfoOpen(false)}
                >
                  <Fa icon="fa-info-circle" fixedWidth />
                </button>
                <Show when={infoOpen()}>
                  <div
                    role="tooltip"
                    // Drops down into the editor area; anchored left so the
                    // 20rem panel extends into the wide right pane, not off-screen.
                    class="absolute top-full left-0 z-50 mt-2 w-80 rounded bg-sub-alt p-3 text-left text-xs leading-relaxed font-normal text-text ring-4 ring-bg"
                  >
                    <Show when={props.repo}>
                      {(repo) => (
                        <div class="mb-1 font-mono font-bold break-all text-main">
                          {repo()}
                        </div>
                      )}
                    </Show>
                    <p class="text-text/80">{about()}</p>
                  </div>
                </Show>
              </span>
            )}
          </Show>
        </span>
      </div>
    </div>
  );
}

export default CodeFileHeader;
