// SPDX-License-Identifier: AGPL-3.0-only
export type CharState = "untyped" | "correct" | "incorrect";

export type CodeEngineStats = {
  typedTokens: number;
  totalTokens: number;
  typedLines: number;
  totalLines: number;
  /** code lines skipped (and not un-skipped) so far */
  skippedLines: number;
  /** token mass of skipped content (uncredited tokens on skipped lines) */
  skippedTokens: number;
  correctKeystrokes: number;
  totalKeystrokes: number;
  /** 0..100 */
  accuracy: number;
  elapsedMs: number;
};

/**
 * Mutable engine state, reconciled into the renderer's store every keystroke.
 * The static `CodeFile` is intentionally excluded (it never changes) and passed
 * to the renderer separately, so reconcile() never deep-diffs its large tree.
 */
export type CodeEngineState = {
  activeChunkIndex: number;
  /** chunk-local line index within the active chunk */
  activeLineIndex: number;
  /**
   * File-global ordinal in the engine's flattened TYPEABLE-line stream — the
   * monotonic "which line" axis: typing advances are exactly ±1 regardless of
   * chunk boundaries or non-typeable lines; a |Δ| > 1 is always a seek/reset.
   */
  lineOrdinal: number;
  /** index into the active line's typeable char stream */
  caretCharIndex: number;
  /**
   * Segment index (into the active line's segments) of the char at the caret
   * (the next char to type); the last segment at end of line; -1 when there is
   * no active line. Changes only when the caret crosses a token boundary — the
   * one per-keystroke leaf the context panel may subscribe to.
   */
  caretSegmentIndex: number;
  /** keyed by `${chunkIndex}:${lineIndex}:${charIndex}` (charIndex into typeable stream) */
  status: Record<string, CharState>;
  /**
   * Lines currently skipped, keyed `${chunkIndex}:${lineIndex}`. A Record (not
   * an array) so each rendered line's store read subscribes to its own key.
   */
  skippedLineKeys: Record<string, true>;
  completedChunks: number[];
  done: boolean;
  stats: CodeEngineStats;
};
