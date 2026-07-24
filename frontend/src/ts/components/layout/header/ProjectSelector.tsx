// SPDX-License-Identifier: AGPL-3.0-only
import {
  createResource,
  createSignal,
  For,
  JSXElement,
  onCleanup,
  Show,
} from "solid-js";

import { getCatalog } from "../../../controllers/codebase-controller";
import { project, setProject } from "../../../states/code-project";
import { getCodeProjectMeta } from "../../../test/code/project-meta";
import { cn } from "../../../utils/cn";
import { Button } from "../../common/Button";
import { Fa } from "../../common/Fa";
import { LanguageIcon } from "../../common/LanguageIcon";

type Menu = "lang" | "codebase";

/**
 * Header ribbon project picker. Loads the global code catalogue once and lets
 * the user switch the active language × codebase through two adjacent dropdowns:
 * a language picker (each row led by its {@link LanguageIcon} brand mark) and a
 * codebase picker that lists only the selected language's codebases. Splitting
 * the formerly-flat per-codebase list into two stages keeps each menu short.
 * Picking a language resets the codebase to that language's first available one.
 *
 * A single `openMenu` signal means opening one dropdown closes the other, and one
 * container ref + document mousedown listener (mirroring {@link AccountMenu})
 * closes whichever panel is open on an outside click (cleaned up on unmount).
 */
export function ProjectSelector(): JSXElement {
  const [catalog] = createResource(getCatalog);
  const [openMenu, setOpenMenu] = createSignal<Menu | null>(null);

  let containerRef: HTMLDivElement | undefined;

  const handleClickOutside = (e: MouseEvent): void => {
    if (
      openMenu() !== null &&
      containerRef !== undefined &&
      !containerRef.contains(e.target as Node)
    ) {
      setOpenMenu(null);
    }
  };
  document.addEventListener("mousedown", handleClickOutside);
  onCleanup(() =>
    document.removeEventListener("mousedown", handleClickOutside),
  );

  const toggle = (menu: Menu): void => {
    setOpenMenu((prev) => (prev === menu ? null : menu));
  };

  const languages = () => catalog()?.languages ?? [];
  const currentLang = () =>
    languages().find((l) => l.code === project().language);
  const codebases = () => currentLang()?.codebases ?? [];

  // One-sentence editorial blurb for a codebase in the current language, shown
  // under its slug/repo so the picker explains what each project is.
  const summaryFor = (slug: string): string | undefined =>
    getCodeProjectMeta(currentLang()?.code ?? "", slug)?.summary;

  const selectLanguage = (code: string): void => {
    const lang = languages().find((l) => l.code === code);
    // Reset to the language's first available codebase (fallback: its first).
    const target =
      lang?.codebases.find((c) => c.available) ?? lang?.codebases[0];
    if (lang !== undefined && target !== undefined) {
      setProject({ language: code, codebase: target.slug });
    }
    setOpenMenu(null);
  };

  const selectCodebase = (slug: string): void => {
    setProject({ language: project().language, codebase: slug });
    setOpenMenu(null);
  };

  return (
    <div
      class="relative flex min-w-0 items-center gap-1"
      ref={(n) => (containerRef = n)}
    >
      {/* Language picker */}
      <div class="relative min-w-0">
        <Button
          variant="text"
          onClick={() => toggle("lang")}
          active={openMenu() === "lang"}
          class="max-w-[40vw] min-w-0 justify-start text-left lg:max-w-none"
        >
          <LanguageIcon language={project().language} />
          <span class="min-w-0 truncate">
            {currentLang()?.displayName ?? project().language}
          </span>
          <Fa icon="fa-chevron-down" class="shrink-0 text-xs text-sub" />
        </Button>
        <Show when={openMenu() === "lang"}>
          <Panel loading={catalog.loading}>
            <For each={languages()}>
              {(lang) => (
                <button
                  type="button"
                  class={cn(
                    "flex w-full items-center justify-between gap-2 rounded-sm px-3 py-2 text-left text-text transition-[background] duration-125 hover:bg-bg",
                    { "bg-bg": lang.code === project().language },
                  )}
                  onClick={() => selectLanguage(lang.code)}
                >
                  <span class="flex items-center gap-2 font-medium">
                    <LanguageIcon language={lang.code} />
                    {lang.displayName}
                  </span>
                  <Show when={lang.code === project().language}>
                    <Fa icon="fa-check" class="text-main" />
                  </Show>
                </button>
              )}
            </For>
          </Panel>
        </Show>
      </div>

      {/* Codebase picker */}
      <div class="relative min-w-0">
        <Button
          variant="text"
          onClick={() => toggle("codebase")}
          active={openMenu() === "codebase"}
          class="max-w-[40vw] min-w-0 justify-start text-left lg:max-w-none"
        >
          <span class="min-w-0 truncate">{project().codebase}</span>
          <Fa icon="fa-chevron-down" class="shrink-0 text-xs text-sub" />
        </Button>
        <Show when={openMenu() === "codebase"}>
          <Panel loading={catalog.loading}>
            <For each={codebases()}>
              {(cb) => (
                <Show
                  when={cb.available}
                  fallback={
                    <div class="flex items-center justify-between gap-2 px-3 py-2 text-left opacity-70">
                      <div class="grid min-w-0 grid-flow-row gap-0.5">
                        <span class="text-sm font-semibold text-text">
                          {cb.slug}
                        </span>
                        <span class="font-mono text-[0.7rem] text-main">
                          {cb.repo}
                        </span>
                        <Show when={summaryFor(cb.slug)}>
                          {(s) => (
                            <span class="line-clamp-2 text-[0.7rem] text-text/60">
                              {s()}
                            </span>
                          )}
                        </Show>
                      </div>
                      <span class="rounded-sm bg-bg px-1.5 py-0.5 text-[0.6rem] font-semibold tracking-wide text-main uppercase">
                        soon
                      </span>
                    </div>
                  }
                >
                  <button
                    type="button"
                    class={cn(
                      "flex w-full items-center justify-between gap-2 rounded-sm px-3 py-2 text-left text-text transition-[background] duration-125 hover:bg-bg",
                      { "bg-bg": cb.slug === project().codebase },
                    )}
                    onClick={() => selectCodebase(cb.slug)}
                  >
                    <div class="grid min-w-0 grid-flow-row gap-0.5">
                      <span class="text-sm font-semibold">{cb.slug}</span>
                      <span class="font-mono text-[0.7rem] text-main">
                        {cb.repo}
                      </span>
                      <Show when={summaryFor(cb.slug)}>
                        {(s) => (
                          <span class="line-clamp-2 text-[0.7rem] text-text/60">
                            {s()}
                          </span>
                        )}
                      </Show>
                    </div>
                    <Show when={cb.slug === project().codebase}>
                      <Fa icon="fa-check" class="shrink-0 text-main" />
                    </Show>
                  </button>
                </Show>
              )}
            </For>
          </Panel>
        </Show>
      </div>
    </div>
  );
}

/**
 * Shared dropdown panel chrome for both pickers: the positioned, scroll-capped
 * `bg-sub-alt` surface with a centred "loading…" fallback until the catalogue
 * resolves.
 */
function Panel(props: { loading: boolean; children: JSXElement }): JSXElement {
  return (
    <div class="absolute left-0 z-1000 mt-2 w-72 max-w-[calc(100vw-1rem)] text-xs">
      <div class="grid max-h-[70vh] grid-flow-row gap-0.5 overflow-y-auto rounded bg-sub-alt p-2 ring-6 ring-bg">
        <Show
          when={!props.loading}
          fallback={
            <div class="flex items-center justify-center gap-2 px-3 py-4 text-sub">
              <Fa icon="fa-circle-notch" spin />
              <span>loading…</span>
            </div>
          }
        >
          {props.children}
        </Show>
      </div>
    </div>
  );
}

export default ProjectSelector;
