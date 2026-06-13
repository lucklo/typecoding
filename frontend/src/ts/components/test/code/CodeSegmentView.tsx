// SPDX-License-Identifier: AGPL-3.0-only
import { CodeSegment, CodeTokenType } from "@monkeytype/schemas/codebases";
import { For, JSXElement, Show } from "solid-js";

import { cn } from "../../../utils/cn";
import { Fa } from "../../common/Fa";
import { CharState, CodeEngineState, tokenColorClass } from "./types";

/** Whitespace char glyph: tab renders a visible arrow + spacing, space is blank. */
function isTab(ch: string): boolean {
  return ch === "\t";
}

export type RenderChar = {
  ch: string;
  /** position in the line's typeable char stream, or undefined for non-typeable */
  typeableIndex?: number;
  /**
   * Store key for this char's correctness, or undefined for non-typeable chars.
   * Each char reads its OWN status from the store via this key (fine-grained):
   * the keystroke that flips one char's status only re-runs that one char, not
   * the whole line. The status is deliberately NOT baked into this object — that
   * would make the layout change every keystroke and force a full <For> rebuild.
   */
  statusKey?: string;
};

/**
 * A single highlight run. Color comes from the token type; per-char correctness
 * (untyped/correct/incorrect) and the caret are composed on top. `chars` is the
 * STATIC layout (stable references across keystrokes); each char resolves its
 * live correctness from `state` by its `statusKey`.
 */
export function CodeSegmentView(props: {
  segment: CodeSegment;
  chars: RenderChar[];
  /** engine state store — each char reads its own status leaf from it */
  state: CodeEngineState;
  /** typeable index the caret sits before; undefined if caret not in this line */
  caretAt?: number;
  /** segment belongs to the active (currently typed) line */
  active: boolean;
}): JSXElement {
  const tokenType = (): CodeTokenType => props.segment.tokenType;
  const colorClass = (): string => tokenColorClass(tokenType());
  const nonTypeable = (): boolean => !props.segment.typeable;

  return (
    <Show
      when={nonTypeable()}
      fallback={
        <span class={colorClass()}>
          <For each={props.chars}>
            {(rc) => (
              <CodeChar
                rc={rc}
                state={props.state}
                active={props.active}
                // Marks the next char to type. The caret is no longer an inline
                // node here — CodeView MEASURES this char's position and draws
                // the caret as an out-of-flow overlay, so the caret can't shift
                // the line's wrapping as it advances (which "pulled" chars
                // between rows through an unbreakable block).
                caret={
                  props.active &&
                  rc.typeableIndex !== undefined &&
                  props.caretAt === rc.typeableIndex
                }
              />
            )}
          </For>
        </span>
      }
    >
      {/* comment / non-typeable run: plain wrappable text (italic + muted comment
          color is the "don't type this" cue) so a comment-only line soft-wraps
          inside the column instead of forcing the whole column wider. */}
      <span
        class={cn(
          colorClass(),
          "break-words whitespace-pre-wrap text-code-comment italic",
        )}
      >
        {props.segment.text}
      </span>
    </Show>
  );
}

function CodeChar(props: {
  rc: RenderChar;
  state: CodeEngineState;
  active: boolean;
  /** this is the next char to type — tag it so CodeView can measure the caret */
  caret?: boolean;
}): JSXElement {
  const rc = (): RenderChar => props.rc;
  const tab = (): boolean => isTab(rc().ch);

  // Live correctness, read fine-grained from the store by this char's key. Only
  // the char whose status key the keystroke changed re-runs this (and patches a
  // single class) — the rest of the line's chars are untouched.
  const charState = (): CharState => {
    const key = rc().statusKey;
    return key !== undefined
      ? (props.state.status[key] ?? "untyped")
      : "untyped";
  };

  const stateClass = (): string => {
    if (rc().typeableIndex === undefined) return "";
    switch (charState()) {
      case "correct":
        // full color (inherited) once typed correctly
        return "opacity-100";
      case "incorrect":
        return "text-error underline decoration-error decoration-2";
      case "untyped":
      default:
        // dim preview until typed — but only on the ACTIVE line, where it shows
        // typed-vs-upcoming progress. Upcoming lines are already dimmed at the
        // line level (opacity-30); dimming per-char there too stacked to ~0.12
        // (effectively invisible). Let the line-level opacity govern instead.
        return props.active ? "opacity-40" : "";
    }
  };

  return (
    <Show
      when={tab()}
      fallback={
        <span
          data-active-char={props.caret ? "" : undefined}
          class={cn("whitespace-pre-wrap", stateClass())}
        >
          {rc().ch}
        </span>
      }
    >
      <span
        data-active-char={props.caret ? "" : undefined}
        class={cn("whitespace-pre-wrap opacity-40", stateClass())}
      >
        <Fa
          icon="fa-long-arrow-alt-right"
          fixedWidth
          class="text-code-comment"
        />
        {"   "}
      </span>
    </Show>
  );
}
