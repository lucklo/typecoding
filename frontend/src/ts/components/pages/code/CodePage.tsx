// SPDX-License-Identifier: AGPL-3.0-only
import {
  CodeBundle,
  CodebaseManifest,
  CodebaseManifestFile,
  CodebaseProgress,
  CodeQueue as CodeQueueData,
} from "@monkeytype/schemas/codebases";
import { JSXElement, Show, createSignal } from "solid-js";

import { isContextOpen, setContextOpen } from "../../../states/code-context";
import { getFocus } from "../../../states/test";
import { BundleProgress } from "../../../test/code/bundle-progress";
import { getCodeProjectMeta } from "../../../test/code/project-meta";
import { cn } from "../../../utils/cn";
import { Fa } from "../../common/Fa";
import { CodeFileHeader } from "./CodeFileHeader";
import { CodeSidebar } from "./CodeSidebar";
import { CurrentFileStats } from "./ProgressPanel";

/**
 * Mock manifest so the shell renders standalone before any real data is wired.
 * Mirrors /code_sequential/go/kubernetes/index.json.
 */
const MOCK_MANIFEST: CodebaseManifest = {
  language: "go",
  codebase: "kubernetes",
  repo: "github.com/kubernetes/kubernetes",
  commit: "MOCK",
  license: "Apache-2.0",
  totals: { tokens: 31, codeLines: 8, files: 1 },
  files: [
    {
      order: 1,
      fileId: "0001_greeter",
      path: "MOCK/greeter.go",
      tokens: 31,
      codeLines: 8,
      chunkCount: 2,
      difficulty: 0.1,
      tokenized: true,
    },
  ],
};

const noop = (): void => {
  /* default no-op for standalone (mock) rendering */
};

export type CodePageProps = {
  manifest?: CodebaseManifest;
  progress?: CodebaseProgress;
  /** live stats for the active file, shown in the sidebar progress panel */
  currentFile?: CurrentFileStats;
  /** the teleprompter code view is plugged in here; placeholder shown when empty */
  children?: JSXElement;
  /**
   * The context panel, constructed in CodeTrainer (where file/state live) and
   * rendered in its own grid track while open. A factory so nothing is
   * created while the panel is closed.
   */
  contextPanel?: () => JSXElement;
  selectedFileId?: string;
  queue?: CodeQueueData;
  /** curated bundles ([] / absent when the codebase has none) */
  bundles?: CodeBundle[];
  bundleProgress?: BundleProgress[];
  /** string = active bundle id; null = explicit free play; undefined = never chosen */
  activeBundleId?: string | null;
  includeTests?: boolean;
  onOpenFile?: (file: CodebaseManifestFile) => void;
  onEnqueueFile?: (file: CodebaseManifestFile) => void;
  onRemoveFromQueue?: (fileId: string) => void;
  onAdvance?: () => void;
  onRetypeFile?: (fileId: string) => void;
  onSelectBundle?: (id: string | null) => void;
  onTypeBundle?: (id: string) => void;
  onShowBundleDetails?: (id: string) => void;
};

/**
 * IDE-style page shell for the code-typing trainer.
 * LEFT pane: a collapsible sidebar (icon rail that hover-peeks / pin-pushes the
 * queue + file-tree explorer + progress). Session stats now live in the header.
 * RIGHT pane: the teleprompter code view.
 */
export function CodePage(props: CodePageProps): JSXElement {
  const [pinned, setPinned] = createSignal(false);
  // The context panel track exists iff the panel is open AND the host gave us
  // one (standalone/mock rendering has none). Like `pinned`, it is a layout
  // input that never depends on focus.
  const ctxOpen = (): boolean =>
    isContextOpen() && props.contextPanel !== undefined;

  const manifest = (): CodebaseManifest => props.manifest ?? MOCK_MANIFEST;
  const queue = (): CodeQueueData =>
    props.queue ?? {
      language: manifest().language,
      codebase: manifest().codebase,
      fileIds: [],
    };

  // Metadata for the always-visible file header (derived from the manifest we
  // already hold — no extra prop threading).
  const activeFile = (): CodebaseManifestFile | undefined =>
    manifest().files.find((f) => f.fileId === props.selectedFileId);
  const githubUrl = (): string | undefined => {
    const m = manifest();
    const f = activeFile();
    if (f === undefined || m.repo === "") return undefined;
    return `https://${m.repo}/blob/${m.commit}/${f.path}`;
  };
  // Editorial "about" blurb for the active project, shown in the header's
  // info dialog. Keyed by language/codebase; undefined for unregistered projects.
  const about = (): string | undefined =>
    getCodeProjectMeta(manifest().language, manifest().codebase)?.about;

  // The space RESERVED for the sidebar depends ONLY on `pinned()`, never on
  // focus: pinned → its own grid track; unpinned → a left-edge overlay (which
  // reserves no width) cleared by the section's constant pl-16 inset. Focus
  // (typing) only flips the sidebar's VISIBILITY — it never changes the layout —
  // so the editor's width is identical whether the chrome is shown or hidden,
  // and starting to type / moving the mouse no longer resizes the editor or
  // reflows the code.

  const sidebar = (inline: boolean): JSXElement => (
    <CodeSidebar
      pinned={inline}
      setPinned={setPinned}
      manifest={manifest()}
      progress={props.progress}
      currentFile={props.currentFile}
      queue={queue()}
      selectedFileId={props.selectedFileId}
      bundles={props.bundles ?? []}
      bundleProgress={props.bundleProgress ?? []}
      activeBundleId={props.activeBundleId}
      includeTests={props.includeTests ?? false}
      onOpenFile={props.onOpenFile ?? noop}
      onEnqueueFile={props.onEnqueueFile ?? noop}
      onRemoveFromQueue={props.onRemoveFromQueue ?? noop}
      onAdvance={props.onAdvance ?? noop}
      onRetypeFile={props.onRetypeFile}
      onSelectBundle={props.onSelectBundle ?? noop}
      onTypeBundle={props.onTypeBundle ?? noop}
      onShowBundleDetails={props.onShowBundleDetails ?? noop}
      contextOpen={ctxOpen()}
      onToggleContext={() => setContextOpen(!isContextOpen())}
    />
  );

  return (
    <div
      class={cn(
        // Two-column whenever pinned — at EVERY width, not only ≥lg (the old
        // `lg:` gate let the grid collapse to one column below ~1105px, so the
        // pinned sidebar became the full-width single column). The sidebar track
        // scales 26→28→30→32rem up the breakpoints — the BASE 26rem is sized so
        // the sidebar's content (queue/explorer/progress + the w-14 icon rail)
        // fits without being clipped (a narrower track cut the explorer); the
        // editor takes the rest. min-w-[50rem] enforces a sensible minimum page
        // width (≈800px): below it the page scrolls horizontally (#pageCode,
        // code.scss) instead of the sidebar being clipped or the editor crushed.
        //
        // The context panel adds a THIRD track ("push", never an overlay: it is
        // read WHILE typing, so it must not occlude the code's left gutter and
        // must stay visible in focus mode). Reserved width is a pure function
        // of (pinned, ctxOpen) — never of focus. Unpinned + open: the track is
        // 26rem of panel (28rem at 2xl — the v2 signature/member tables need
        // the width) + the 4rem pl-16 inset that clears the floating rail
        // (the rail overlays the panel's padding exactly as it overlays the
        // section's inset today). Tailwind needs every template as a literal,
        // hence the four enumerated combinations. Floors rise with each track
        // so the worst case is horizontal page scroll, not an unreadable column.
        //
        // The single row is `minmax(0,1fr)`, NOT the implicit `auto`: an auto
        // row is sized by its tallest item, so the context panel's content
        // height (a drilled card, `expand all`, Alt+D) stretched every track —
        // the code viewport grew with the panel and the page scrolled. The fr
        // row fills the grid's definite height (#pageCode pins it to the
        // viewport, code.scss) and no further; the tracks' `min-h-0` +
        // `overflow-hidden` let them shrink to it, so the panel scrolls
        // internally and the editor never resizes on a panel click.
        "relative grid h-full min-h-0 grid-rows-[minmax(0,1fr)] gap-4",
        !pinned() && !ctxOpen() && "min-w-[50rem] grid-cols-1",
        !pinned() &&
          ctxOpen() &&
          "min-w-[68rem] grid-cols-[30rem_minmax(0,1fr)] 2xl:grid-cols-[32rem_minmax(0,1fr)]",
        pinned() &&
          !ctxOpen() &&
          "min-w-[50rem] grid-cols-[26rem_minmax(0,1fr)] lg:grid-cols-[28rem_minmax(0,1fr)] xl:grid-cols-[30rem_minmax(0,1fr)] 2xl:grid-cols-[32rem_minmax(0,1fr)]",
        pinned() &&
          ctxOpen() &&
          "min-w-[84rem] grid-cols-[26rem_26rem_minmax(0,1fr)] lg:grid-cols-[28rem_26rem_minmax(0,1fr)] xl:grid-cols-[30rem_26rem_minmax(0,1fr)] 2xl:grid-cols-[32rem_28rem_minmax(0,1fr)]",
      )}
    >
      <Show
        when={pinned()}
        fallback={
          // Unpinned: float the rail (+ hover panel) over the section's left
          // edge so it reserves no width (the section's constant pl-16 clears
          // it). While typing it's hidden via VISIBILITY only (the box stays),
          // so its reserved inset never changes; a mouse move reveals it.
          <div
            class={cn(
              "absolute top-0 left-0 z-30 h-full transition-[opacity,visibility] duration-200",
              getFocus() && "pointer-events-none invisible opacity-0",
            )}
          >
            {sidebar(false)}
          </div>
        }
      >
        {/* Pinned: the sidebar owns its grid track. While typing it's hidden via
            VISIBILITY only — the track (and therefore the editor's width) stays
            put, so the code never reflows when focus toggles. */}
        <div
          class={cn(
            "h-full min-w-0 transition-[opacity,visibility] duration-200",
            getFocus() && "pointer-events-none invisible opacity-0",
          )}
        >
          {sidebar(true)}
        </div>
      </Show>

      {/* Context panel track. NOT hidden on focus — it is the thing you read
          while typing. Unpinned: pl-16 clears the floating rail (same inset the
          section uses today). h-full/min-h-0/overflow-hidden so the track
          shrinks to the (viewport-bounded) grid row and the panel's own
          scroller takes the overflow. */}
      <Show when={ctxOpen()}>
        <aside
          class={cn(
            "flex h-full min-h-0 min-w-0 flex-col overflow-hidden",
            !pinned() && "pl-16",
          )}
          data-context-track
        >
          {props.contextPanel?.()}
        </aside>
      </Show>

      {/* RIGHT pane — code view slot. Full width, left-aligned; CodeView fills
          it and left-aligns the code. When unpinned, the rail floats over the
          left edge so we inset by ~the rail width (w-14=56px + a small gap) so
          code/header clear it. The inset depends ONLY on pinned() (not focus),
          so it stays constant while typing — the rail just fades to invisible in
          its place — and the editor never resizes / the code never reflows. The
          transition only animates the deliberate pin↔unpin toggle.
          NOTE: this must NOT be a <main> — there is already one <main> in the
          app shell, and a global `main { display: grid }` rule (core.scss, a
          Safari fix) would turn a nested <main> into a 2-row grid. */}
      <section
        class={cn(
          "flex h-full min-h-[24rem] min-w-0 flex-col overflow-hidden transition-[padding] duration-200",
          !pinned() && !ctxOpen() && "pl-16",
        )}
      >
        <Show when={activeFile()}>
          {(f) => (
            <CodeFileHeader
              path={f().path}
              githubUrl={githubUrl()}
              license={manifest().license}
              about={about()}
              repo={manifest().repo}
            />
          )}
        </Show>
        <div class="min-h-0 flex-1 overflow-hidden pt-4 font-mono">
          <Show
            when={props.children}
            fallback={
              <div class="flex h-full min-h-[18rem] items-center justify-center text-sub">
                <span class="flex items-center gap-2 text-sm">
                  <Fa icon="fa-code" fixedWidth />
                  code view mounts here
                </span>
              </div>
            }
          >
            {props.children}
          </Show>
        </div>
      </section>
    </div>
  );
}

export default CodePage;
