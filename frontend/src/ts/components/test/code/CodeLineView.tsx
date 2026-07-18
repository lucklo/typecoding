// SPDX-License-Identifier: AGPL-3.0-only
import { CodeLine, CodeSegment } from "@monkeytype/schemas/codebases";
import { For, JSXElement, Show, createMemo } from "solid-js";

import { cn } from "../../../utils/cn";
import { CodeSegmentView, RenderChar } from "./CodeSegmentView";
import { CodeEngineState, statusKey } from "./types";

export type LineRole = "done" | "active" | "upcoming";

type SegmentChars = { segment: CodeSegment; chars: RenderChar[] };

/**
 * One source line. Builds the typeable char stream (only `typeable` segments
 * contribute typeable chars, in order) and maps each char to its status key,
 * then defers per-run rendering to CodeSegmentView. Lines soft-wrap: a line too
 * wide for the column flows onto extra visual rows. The gutter (line number) is
 * pinned to the first row (items-start), so wrapped continuation rows have no
 * number — the standard IDE soft-wrap cue. CodeView still auto-scales the font
 * so normal lines fill the column without wrapping.
 */
export function CodeLineView(props: {
  line: CodeLine;
  chunkIndex: number;
  lineIndex: number;
  /** sequential 1-based display number shown in the left gutter */
  lineNumber: number;
  role: LineRole;
  state: CodeEngineState;
}): JSXElement {
  const active = (): boolean => props.role === "active";
  // Whether THIS line was skipped (Ctrl/Cmd+Enter). A store read keyed by this
  // line's own key: only this line re-renders when its skip state flips.
  // Skipped lines are always behind the caret, so role is "done" here.
  const skipped = (): boolean =>
    props.state.skippedLineKeys[`${props.chunkIndex}:${props.lineIndex}`] ===
    true;

  // STATIC per-line layout: the segments, their chars, each char's typeable
  // index, and the store key it reads its correctness from. Depends ONLY on the
  // (immutable-for-the-session) line + its position — NOT on per-keystroke
  // status — so this memo runs once and returns STABLE references. That keeps
  // the <For> rows below stable across keystrokes (no teardown/rebuild); live
  // correctness is read per-char from the store inside CodeChar by `statusKey`.
  const layout = createMemo<{
    segments: SegmentChars[];
    typeableCount: number;
  }>(() => {
    let typeableIndex = 0;
    const segments: SegmentChars[] = [];
    for (const seg of props.line.segments) {
      const chars: RenderChar[] = [];
      for (const ch of [...seg.text]) {
        if (seg.typeable) {
          const idx = typeableIndex++;
          chars.push({
            ch,
            typeableIndex: idx,
            statusKey: statusKey(props.chunkIndex, props.lineIndex, idx),
          });
        } else {
          chars.push({ ch });
        }
      }
      segments.push({ segment: seg, chars });
    }
    return { segments, typeableCount: typeableIndex };
  });

  const caretAt = (): number | undefined =>
    active() ? props.state.caretCharIndex : undefined;

  // caret sits at end of line (past the last typeable char)
  const caretAtEnd = (): boolean =>
    active() && props.state.caretCharIndex >= layout().typeableCount;

  const isBlank = (): boolean => props.line.segments.length === 0;

  // A code line has at least one typeable char; comment-only / blank lines have
  // none. Code lines drive the column width + font scale (CodeView measures
  // their char count analytically); comment lines never widen the layout.
  const isCode = (): boolean => layout().typeableCount > 0;

  return (
    <div
      // Marks the centering target; CodeView locates it via querySelector and
      // re-centers on line advance / resize / rescale. Reactive: follows the
      // active line. Opacity lives here so gutter + code fade together.
      data-active-line={active() ? "true" : undefined}
      data-skipped-line={skipped() ? "" : undefined}
      // items-baseline: the gutter number is a smaller font (text-[0.8em]) than
      // the code, so aligning by baseline (not box top) keeps it level with the
      // code text. For a wrapped line the flex baseline is the FIRST row's
      // baseline, so the number stays pinned to the first visual row.
      class={cn(
        "flex min-h-[1.6em] items-baseline leading-relaxed",
        // Persistent skip cue: an error-tinted wash across gutter + content.
        // Paint-only (no layout change), theme-driven via --color-error.
        skipped() && "rounded-sm bg-error/10",
      )}
    >
      {/* em-based gutter so the line numbers scale with the auto-fit code font;
          the doc-comment spacer in CodeChunkView mirrors this width. The gutter
          is deliberately NOT faded with the line role (only its color changes):
          line numbers stay clearly legible even on dim upcoming lines. */}
      <span
        data-gutter=""
        class={cn(
          "w-[3em] shrink-0 pr-[0.75em] text-right text-[0.8em] tabular-nums transition-colors duration-300 select-none",
          active() ? "text-main" : skipped() ? "text-error" : "text-sub",
        )}
        aria-hidden="true"
      >
        {props.lineNumber}
      </span>
      <div
        data-code-content={isCode() ? "" : undefined}
        class={cn(
          "transition-opacity duration-300",
          // already-typed (completed) lines stay clearly legible in full color —
          // only slightly de-emphasised vs the active line; upcoming is the dim
          // preview. A SKIPPED line reads as "passed but not earned": clearly
          // dimmer + desaturated vs typed (0.9) yet brighter than upcoming (0.3).
          props.role === "done" && !skipped() && "opacity-90",
          props.role === "done" && skipped() && "opacity-50 saturate-50",
          props.role === "upcoming" && "opacity-30",
          active() && "opacity-100",
          isCode()
            ? // soft-wraps within the column; `overflow-wrap:anywhere` breaks an
              // unbreakable long token (e.g. a 300-char line with no spaces)
              "min-w-0 flex-1 [overflow-wrap:anywhere] whitespace-pre-wrap"
            : // comment / blank line: fills the column and wraps as prose
              "min-w-0 flex-1 break-words whitespace-pre-wrap",
        )}
      >
        <Show when={!isBlank()} fallback={<span>&nbsp;</span>}>
          <For each={layout().segments}>
            {(sc) => (
              <CodeSegmentView
                segment={sc.segment}
                chars={sc.chars}
                state={props.state}
                caretAt={caretAt()}
                active={active()}
              />
            )}
          </For>
          {/* End-of-line caret anchor: measured by CodeView when the line is
              complete and waiting for Enter. Rendered as a plain inline span
              IDENTICAL to a CodeChar span (same display:inline content-box
              height + baseline) so sync()'s rowCenter matches the mid-line
              caret — an `inline-block h-[1.25em]` marker reported a different
              offsetTop/offsetHeight (baseline = its bottom edge) and jumped the
              caret up ~0.25em at line end. U+2060 WORD JOINER: zero advance, and
              NO break opportunity — U+200B (ZWSP) would risk wrapping the marker
              onto a phantom empty row when a line ends exactly at the column
              edge. Sits on the last visual row (zero width never causes a wrap). */}
          <Show when={caretAtEnd()}>
            <span
              data-active-char-end=""
              aria-hidden="true"
              class="whitespace-pre-wrap"
            >
              {"\u2060"}
            </span>
          </Show>
        </Show>
      </div>
    </div>
  );
}
