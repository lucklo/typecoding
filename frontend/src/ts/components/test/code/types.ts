// SPDX-License-Identifier: AGPL-3.0-only
import { CodeTokenType } from "@monkeytype/schemas/codebases";

/** Per-typeable-character correctness state. */
export type CharState = "untyped" | "correct" | "incorrect";

/**
 * Engine state contract produced by the input engine. The renderer is pure:
 * it draws solely from this shape and never mutates it.
 *
 * The static `CodeFile` is intentionally NOT part of this shape: it never
 * changes during a session, so it is passed to the renderer separately and the
 * mutable state below is what gets reconciled into a store on every keystroke.
 */
export type CodeEngineState = {
  activeChunkIndex: number;
  /**
   * CHUNK-LOCAL raw index into the active chunk's `lines` array (including
   * non-typeable lines) — it resets at every chunk boundary and can jump by
   * more than one across comment/blank clusters. Pairs with activeChunkIndex;
   * never compare it across chunks.
   */
  activeLineIndex: number;
  /**
   * File-global ordinal of the active line in the engine's flattened
   * TYPEABLE-line stream. This is the only monotonic "which line am I on"
   * axis: every typing advance (Enter, skip) is exactly +1 and
   * backspace-unskip is exactly −1, regardless of chunk boundaries or
   * non-typeable lines — so a |Δ| > 1 between successive states is always a
   * seek/reset, never a typing step.
   */
  lineOrdinal: number;
  /** index into the active line's typeable char stream */
  caretCharIndex: number;
  /** segment index (into the active line's segments) of the char at the caret;
   *  last segment at EOL; -1 when no active line */
  caretSegmentIndex: number;
  /** key `${chunkIndex}:${lineIndex}:${charIndex}` (charIndex into the line's TYPEABLE char stream) */
  status: Record<string, CharState>;
  /**
   * Lines currently skipped, keyed `${chunkIndex}:${lineIndex}`. A Record (not
   * an array) so each rendered line's store read subscribes to its own key.
   */
  skippedLineKeys: Record<string, true>;
  completedChunks: number[];
  done: boolean;
  stats: {
    typedTokens: number;
    totalTokens: number;
    typedLines: number;
    totalLines: number;
    skippedLines: number;
    skippedTokens: number;
    correctKeystrokes: number;
    totalKeystrokes: number;
    accuracy: number;
    elapsedMs: number;
  };
};

/** Maps a syntax token type to its theme color class. */
export function tokenColorClass(tokenType: CodeTokenType): string {
  switch (tokenType) {
    case "keyword":
      return "text-code-keyword";
    case "type":
      return "text-code-type";
    case "function":
      return "text-code-function";
    case "variable":
      return "text-code-variable";
    case "constant":
      return "text-code-constant";
    case "string":
      return "text-code-string";
    case "number":
      return "text-code-number";
    case "operator":
      return "text-code-operator";
    case "punctuation":
      return "text-code-punctuation";
    case "comment":
      return "text-code-comment";
    case "whitespace":
    case "plain":
    default:
      return "text-code-plain";
  }
}

export function statusKey(
  chunkIndex: number,
  lineIndex: number,
  charIndex: number,
): string {
  return `${chunkIndex}:${lineIndex}:${charIndex}`;
}
