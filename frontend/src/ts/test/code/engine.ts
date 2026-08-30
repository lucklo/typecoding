// SPDX-License-Identifier: AGPL-3.0-only
import { CodeFile, CodeLine } from "@monkeytype/schemas/codebases";
import { CharState, CodeEngineState, CodeEngineStats } from "./types";

/**
 * Outcome of one keystroke, reported to the caller for UI feedback (typing
 * sounds). "correct" = the keystroke was accepted (including backspace, which
 * always clicks — master parity); "incorrect" = the user pressed a wrong key
 * (mismatch, Enter on an unfinished line, Tab on a code char, or any key while
 * blocked on an outstanding error); "ignored" = the keystroke had no meaning
 * here (file done, caret past line end, lone-space Tab no-op) and must stay
 * silent.
 */
export type CodeKeyOutcome = "correct" | "incorrect" | "ignored";

/**
 * No keystroke for this long and the session clock halts — it resumes on the
 * next typed character. Doubles as the per-gap cap: any break costs at most
 * this much, so the clock measures time spent TYPING the file rather than time
 * the tab happened to be open (which used to read 25 hours after a long break).
 */
export const CODE_IDLE_TIMEOUT_MS = 10_000;

/** A typeable char with provenance back to its segment (for token scoring). */
type TypeableChar = {
  ch: string;
  segmentIndex: number;
};

/** Precomputed view of a single typeable line. */
type LineView = {
  chunkIndex: number;
  /** chunk-local line index */
  lineIndex: number;
  line: CodeLine;
  chars: TypeableChar[];
  /** expected typeable string */
  text: string;
  /** segmentIndex -> token count (only typeable, token-bearing segments) */
  segmentTokens: Map<number, number>;
};

function buildLineView(
  chunkIndex: number,
  lineIndex: number,
  line: CodeLine,
): LineView {
  const chars: TypeableChar[] = [];
  const segmentTokens = new Map<number, number>();
  line.segments.forEach((seg, segmentIndex) => {
    if (!seg.typeable) return;
    if (seg.tokens > 0) segmentTokens.set(segmentIndex, seg.tokens);
    for (const ch of seg.text) chars.push({ ch, segmentIndex });
  });
  return {
    chunkIndex,
    lineIndex,
    line,
    chars,
    text: chars.map((c) => c.ch).join(""),
    segmentTokens,
  };
}

/**
 * Segment index (into the active line's segments) of the char at the caret:
 * the NEXT char to type. At end of line → the last typed segment; -1 when
 * there is no active line (done). Never undefined, so reconcile always has a
 * leaf to diff. Exported for the unit test.
 */
export function caretSegmentOf(
  chars: readonly { segmentIndex: number }[],
  caret: number,
): number {
  if (chars.length === 0) return -1;
  const c = chars[caret] ?? chars[chars.length - 1];
  return c === undefined ? -1 : c.segmentIndex;
}

export class CodeEngine {
  private readonly file: CodeFile;
  /** flattened, ordered list of typeable lines (skips blank/comment-only lines) */
  private readonly lines: LineView[];
  private activeIndex = 0; // index into this.lines

  private readonly status = new Map<string, CharState>();
  private readonly completedChunks: number[] = [];
  /** segments whose tokens have already been credited (key: lineKey + segmentIndex) */
  private readonly creditedSegments = new Set<string>();
  /**
   * Lines skipped (Ctrl/Cmd+Enter) and not yet un-skipped, keyed by lineKey.
   * Line-level — deliberately NOT a fourth CharState: skip/un-skip is
   * whole-line atomic, and per-char skipped state would force buildStatus()
   * to export non-active lines (breaking its O(active line) invariant). The
   * entry memoizes what the skip cost so un-skip can restore it exactly.
   */
  private readonly skipped = new Map<
    string,
    { tokens: number; hasCode: boolean }
  >();
  /** line keys persisted from a previous session, re-applied during seek */
  private readonly restoredSkipKeys: ReadonlySet<string>;

  private readonly totalTokens: number;
  private readonly totalLines: number;
  private typedTokens = 0;
  private typedLines = 0;
  private skippedTokens = 0;
  private skippedLineCount = 0;
  private correctKeystrokes = 0;
  private totalKeystrokes = 0;

  private startedAt: number | undefined;
  private finishedAt: number | undefined;
  /** Latest observed time (inputs and the HUD tick both advance it). */
  private lastNow = 0;
  /** Active ms already folded in at input boundaries (this session only). */
  private activeMs = 0;
  /**
   * Anchor for the not-yet-folded window. `undefined` means the clock is
   * PARKED: never started, hard-paused, or finished. Parking rather than
   * flagging is what makes every accrual path structurally a no-op.
   */
  private lastInputAt: number | undefined;
  /** Time carried in from earlier sessions on this file. Display only. */
  private readonly displayBaseMs: number;

  private done = false;

  public constructor(
    file: CodeFile,
    options?: {
      startChunkIndex?: number;
      /**
       * CHUNK-LOCAL raw line index inside `startChunkIndex` to land on. The
       * caret lands at the start of that line (leading indentation auto-applied)
       * and every typeable line before it is consumed as already-done. 0 (the
       * default) reproduces a plain chunk resume exactly.
       */
      startLineIndex?: number;
      /** persisted skip state (lines before the resume cursor) */
      skippedLineKeys?: readonly string[];
      /**
       * Active time already spent on this file in earlier sessions, so a
       * resumed file continues its clock instead of restarting at 0:00.
       * DISPLAY ONLY — it is never included in `getSessionActiveMs()`, so the
       * caller adding that to its own stored total can't double-count it.
       */
      baseElapsedMs?: number;
    },
  ) {
    this.file = file;
    this.displayBaseMs = Math.max(0, options?.baseElapsedMs ?? 0);
    this.restoredSkipKeys = new Set(options?.skippedLineKeys ?? []);
    this.lines = [];
    file.chunks.forEach((chunk, chunkIndex) => {
      chunk.lines.forEach((line, lineIndex) => {
        if (line.typeable) {
          this.lines.push(buildLineView(chunkIndex, lineIndex, line));
        }
      });
    });

    this.totalLines = this.lines.filter((l) => l.line.hasCode).length;
    this.totalTokens = this.lines.reduce((sum, l) => sum + sumTokens(l), 0);

    // No typeable lines => already done.
    this.done = this.lines.length === 0;

    // Resume: consume everything before the (chunk, line) cursor.
    this.seekToLine(
      options?.startChunkIndex ?? 0,
      options?.startLineIndex ?? 0,
    );

    // Land the caret on the first code char of the starting line — leading
    // indentation is auto-applied, never typed (see autoIndentActiveLine). The
    // resume path already auto-indented its landing line inside seekToChunk;
    // this covers the fresh first line.
    if (!this.done) this.autoIndentActiveLine();
  }

  /**
   * Jump the caret to the start of `targetChunkIndex`. Equivalent to seeking to
   * that chunk's line 0 — the chunk-granular entry point, kept because chunk
   * completion is still what credits score.
   */
  public seekToChunk(targetChunkIndex: number): void {
    this.seekToLine(targetChunkIndex, 0);
  }

  /**
   * Jump the caret to the start of the first typeable line at or after
   * (`targetChunkIndex`, `targetLineIndex`), marking every typeable line before
   * it as already-correct (so the renderer fades them) and crediting their
   * lines/tokens into the session stats. The wall clock is NOT started here — it
   * begins on the first live keystroke after resuming. If the target is past the
   * last typeable line the file is treated as done.
   *
   * The stop test is a LEXICOGRAPHIC comparison of the (chunk, line) pair, so
   * lineIndex 0 reproduces the old chunk-only seek exactly. `targetLineIndex` is
   * the raw chunk-local index (non-typeable lines included), matching lineKey()
   * and the persisted skippedLineKeys, so a target that lands on a blank or
   * comment line resolves to the next typeable one.
   */
  private seekToLine(targetChunkIndex: number, targetLineIndex: number): void {
    if (targetChunkIndex <= 0 && targetLineIndex <= 0) return;
    let firstIndex = -1;
    for (let i = 0; i < this.lines.length; i++) {
      const lv = this.lines[i];
      if (lv === undefined) continue;
      if (
        lv.chunkIndex > targetChunkIndex ||
        (lv.chunkIndex === targetChunkIndex && lv.lineIndex >= targetLineIndex)
      ) {
        firstIndex = i;
        break;
      }
      // Prefix line SKIPPED in a previous session: re-apply the skip instead
      // of crediting it — no status marks, no typedLines/token credit. Without
      // this, skip + refresh would launder skipped content into typed credit.
      // (The full line's tokens count as skipped even if a segment was typed
      // pre-skip that session — per-segment credit isn't persisted; the small
      // discrepancy is in the penalty's favor.)
      if (this.restoredSkipKeys.has(this.lineKey(lv))) {
        this.markLineSkipped(lv, sumTokens(lv));
        this.recordChunkIfFullyConsumed(i);
        continue;
      }
      // Prefix line belonging to an already-completed chunk.
      for (let c = 0; c < lv.chars.length; c++) {
        this.status.set(this.charKey(lv, c), "correct");
      }
      if (lv.line.hasCode) this.typedLines++;
      for (const [segIdx, count] of lv.segmentTokens) {
        const segKey = `${this.lineKey(lv)}:${segIdx}`;
        if (!this.creditedSegments.has(segKey)) {
          this.creditedSegments.add(segKey);
          this.typedTokens += count;
        }
      }
      this.recordChunkIfFullyConsumed(i);
    }
    if (firstIndex === -1) {
      // Target is beyond the last typeable line — nothing left to type.
      this.activeIndex = this.lines.length;
      this.done = true;
    } else {
      this.activeIndex = firstIndex;
      // Auto-apply the landing line's leading indentation so a resumed line
      // behaves exactly like one reached by Enter (idempotent; keeps a
      // standalone seekToChunk() consistent with constructing via the option).
      this.autoIndentActiveLine();
    }
  }

  /**
   * Record a seeked line's chunk as completed, but ONLY when that line was the
   * chunk's last typeable one. A mid-chunk cursor consumes part of a chunk, and
   * marking that chunk complete would be wrong three ways: CodeChunkView ranks
   * `completed` ABOVE `active`, so the resumed chunk would render every line
   * "done" and no element would carry `data-active-line` (the caret has nothing
   * to measure); `chunksCompleted` is monotonic, so the inflated count could
   * never be walked back; and `lastCreditedChunkCount` would already include the
   * chunk, so finishing it would credit nothing. For a chunk-aligned target this
   * is identical to the old unconditional push.
   */
  private recordChunkIfFullyConsumed(lineIndexInStream: number): void {
    const lv = this.lines[lineIndexInStream];
    if (lv === undefined) return;
    if (!this.isLastTypeableLineInChunk(lineIndexInStream)) return;
    if (!this.completedChunks.includes(lv.chunkIndex)) {
      this.completedChunks.push(lv.chunkIndex);
    }
  }

  private lineKey(lv: LineView): string {
    return `${lv.chunkIndex}:${lv.lineIndex}`;
  }

  private charKey(lv: LineView, charIndex: number): string {
    return `${lv.chunkIndex}:${lv.lineIndex}:${charIndex}`;
  }

  private get active(): LineView | undefined {
    return this.lines[this.activeIndex];
  }

  /** caret = first char on the active line whose status is not "correct". */
  private get caretCharIndex(): number {
    const lv = this.active;
    if (lv === undefined) return 0;
    for (let i = 0; i < lv.chars.length; i++) {
      if (this.status.get(this.charKey(lv, i)) !== "correct") return i;
    }
    return lv.chars.length;
  }

  /** Expected typeable string for the active line ("" if done). */
  public getActiveLineText(): string {
    return this.active?.text ?? "";
  }

  /** Count of leading whitespace chars on a line — the run auto-indent owns. */
  private leadingIndentLength(lv: LineView): number {
    let n = 0;
    for (const c of lv.chars) {
      if (c.ch !== " " && c.ch !== "\t") break;
      n++;
    }
    return n;
  }

  /**
   * IDE-style auto-indent: silently satisfy the active line's leading
   * indentation so the caret lands on its first code char (`caretCharIndex`
   * returns the first non-"correct" char). The user never types leading
   * whitespace — arriving at a line applies the source's exact indentation.
   * Free: not counted as keystrokes and never starts the clock. Idempotent.
   */
  private autoIndentActiveLine(): void {
    const lv = this.active;
    if (lv === undefined) return;
    const n = this.leadingIndentLength(lv);
    // Defensive: never auto-complete a whole line. Every typeable line has a
    // code char (so n < chars.length holds today), but don't rely on a contract
    // owned by the tokenizer — a fully-whitespace line must not be free-passed.
    if (n >= lv.chars.length) return;
    for (let i = 0; i < n; i++) {
      this.status.set(this.charKey(lv, i), "correct");
    }
  }

  /**
   * Fold the window since the last input into the active total, capped at the
   * idle timeout — a 3-hour break contributes 10 seconds, not 3 hours. No-op
   * while parked. `max(0, …)` guards an out-of-order `now`.
   */
  private accrue(now: number): void {
    if (this.lastInputAt === undefined) return;
    this.activeMs += Math.min(
      Math.max(0, now - this.lastInputAt),
      CODE_IDLE_TIMEOUT_MS,
    );
    this.lastInputAt = now;
  }

  /**
   * Any input at all: advance the observed clock and bank what's owed. Does NOT
   * start or un-park the clock — Enter/Backspace/skip keep a running clock
   * alive (otherwise a long line ending in Enter after a pause would be
   * truncated) but must never start one on their own.
   */
  private touch(now: number): void {
    this.lastNow = now;
    this.accrue(now);
  }

  /** Real typing: start the clock, or un-park it after idle / a hard pause. */
  private startOrResume(now: number): void {
    this.startedAt ??= now;
    this.lastInputAt = now;
  }

  /**
   * The not-yet-folded window, capped. This is what makes the displayed clock
   * flow between keystrokes and then FREEZE once the gap saturates, with no
   * state change at the boundary.
   */
  private pendingMs(): number {
    if (this.lastInputAt === undefined) return 0;
    return Math.min(
      Math.max(0, this.lastNow - this.lastInputAt),
      CODE_IDLE_TIMEOUT_MS,
    );
  }

  /**
   * Active ms accrued in THIS session — excludes `displayBaseMs`, so the caller
   * adds it to the file's stored lifetime total. Includes the pending window so
   * a flush landing between keystrokes reports exactly what the HUD shows.
   */
  public getSessionActiveMs(): number {
    return this.activeMs + this.pendingMs();
  }

  /**
   * Hard pause: bank what's owed, then park. Used when attention demonstrably
   * left (tab hidden, navigated off the code page) — without it an unattended
   * tab would still bank the 10s idle tail, and the component never unmounts so
   * nothing else would stop it.
   */
  public pauseClock(now = this.lastNow): void {
    this.lastNow = Math.max(this.lastNow, now);
    this.accrue(this.lastNow);
    this.lastInputAt = undefined;
  }

  public handleChar(ch: string, now = this.lastNow): CodeKeyOutcome {
    this.touch(now);
    if (this.done) return "ignored";
    const lv = this.active;
    if (lv === undefined) return "ignored";

    const idx = this.caretCharIndex;
    const target = lv.chars[idx];
    if (target === undefined) return "ignored"; // line already fully correct (shouldn't happen)

    this.startOrResume(now);

    const key = this.charKey(lv, idx);
    const prev = this.status.get(key);
    // Block: if current char is already marked incorrect, must backspace first.
    if (prev === "incorrect") {
      this.totalKeystrokes++;
      return "incorrect";
    }

    this.totalKeystrokes++;
    const expected = target.ch;
    if (ch === expected) {
      this.status.set(key, "correct");
      this.correctKeystrokes++;
      this.creditTokens(lv, idx);
      // NOTE: a fully-typed line is NOT auto-advanced — the caret waits at the
      // end of the line until the user presses Enter (see handleEnter). This
      // mirrors real typing/IDE behaviour and feels more natural.
      return "correct";
    } else {
      this.status.set(key, "incorrect");
      return "incorrect";
    }
  }

  /**
   * Advance to the next line. Only takes effect once every typeable char on the
   * active line is correct; otherwise it's a no-op (you can't skip ahead).
   */
  public handleEnter(now = this.lastNow): CodeKeyOutcome {
    this.touch(now);
    if (this.done) return "ignored";
    const lv = this.active;
    if (lv === undefined) return "ignored";
    // Line not finished yet — Enter is a wrong key here (the trailing chars
    // must be typed first); state is untouched but the press sounds an error.
    if (this.caretCharIndex < lv.chars.length) return "incorrect";
    this.completeLine(lv, now);
    return "correct";
  }

  /**
   * Skip the active line (Ctrl/Cmd+Enter or the skip button): advance to the
   * next line without typing the rest, marking the line skipped — it earns no
   * line/token credit and later charges the skip penalty. Free of typing
   * side-effects: no keystroke/accuracy count and the clock is not started.
   * Segments already fully typed on the line keep their token credit; only the
   * uncredited remainder counts as skipped. An already fully-correct line
   * degrades to a plain Enter (no penalty for a line already earned).
   * Reversible via backspace (see unskipPrevious) until the file is done.
   */
  public handleSkipLine(now = this.lastNow): void {
    this.touch(now);
    if (this.done) return;
    const lv = this.active;
    if (lv === undefined) return;
    if (this.caretCharIndex >= lv.chars.length) {
      this.completeLine(lv, now);
      return;
    }
    let credited = 0;
    for (const [segIdx, count] of lv.segmentTokens) {
      if (this.creditedSegments.has(`${this.lineKey(lv)}:${segIdx}`)) {
        credited += count;
      }
    }
    this.markLineSkipped(lv, sumTokens(lv) - credited);
    this.advancePastActiveLine(now);
  }

  /** Record a line as skipped in the skip map + aggregate counters. */
  private markLineSkipped(lv: LineView, skippedTokens: number): void {
    const key = this.lineKey(lv);
    if (this.skipped.has(key)) return;
    this.skipped.set(key, { tokens: skippedTokens, hasCode: lv.line.hasCode });
    this.skippedTokens += skippedTokens;
    if (lv.line.hasCode) this.skippedLineCount++;
  }

  /**
   * Reverse the most recent skip: called by backspace when the active line has
   * nothing left to undo and the PREVIOUS line is skipped. Fully resets that
   * line (all char statuses wiped — the caret returns to its first code char,
   * pre-skip partial typing included) and restores every counter the skip (or
   * pre-skip typing) touched, including the chunk-completion record when the
   * skip closed a chunk. Consecutive skips unwind one per backspace: after
   * each un-skip the reset line again has nothing to undo.
   */
  private unskipPrevious(): void {
    if (this.done) return;
    if (this.activeIndex === 0) return;
    const prev = this.lines[this.activeIndex - 1];
    if (prev === undefined) return;
    const key = this.lineKey(prev);
    const entry = this.skipped.get(key);
    if (entry === undefined) return;

    this.skipped.delete(key);
    this.skippedTokens -= entry.tokens;
    if (entry.hasCode) this.skippedLineCount--;

    for (let i = 0; i < prev.chars.length; i++) {
      this.status.delete(this.charKey(prev, i));
    }
    // Reverse token credit earned by pre-skip typing on this line (a restored
    // skip has none — its full token mass was counted skipped instead).
    for (const [segIdx, count] of prev.segmentTokens) {
      const segKey = `${key}:${segIdx}`;
      if (this.creditedSegments.has(segKey)) {
        this.creditedSegments.delete(segKey);
        this.typedTokens -= count;
      }
    }
    if (this.isLastTypeableLineInChunk(this.activeIndex - 1)) {
      const at = this.completedChunks.indexOf(prev.chunkIndex);
      if (at >= 0) this.completedChunks.splice(at, 1);
    }
    this.activeIndex--;
    this.autoIndentActiveLine();
  }

  /**
   * Tab "fulfils" a mid-line alignment gap at the caret in a single press —
   * nobody types alignment whitespace by hand. Leading indentation is no longer
   * Tab's job: it's auto-applied when a line becomes active (see
   * `autoIndentActiveLine`), so the caret never sits inside leading whitespace.
   *
   * *Mid-line alignment gap* (e.g. gofmt struct/const column padding, which is
   * spaces): one Tab fills the whole contiguous run of spaces/tabs up to the
   * next token (or line end). Only multi-char gaps are filled; a lone single
   * space is still typed by hand (preserves space-typing practice). A lone
   * mid-line `\t` is also filled — it's otherwise un-typeable (the keyboard
   * never feeds `\t` to handleChar), which would soft-lock the line.
   *
   * The fill counts as exactly one keystroke; no-op paths count nothing.
   */
  public handleTab(now = this.lastNow): CodeKeyOutcome {
    this.touch(now);
    if (this.done) return "ignored";
    const lv = this.active;
    if (lv === undefined) return "ignored";

    const idx = this.caretCharIndex;
    const target = lv.chars[idx];
    if (target === undefined) return "ignored"; // caret past line end
    // Tab on a code char has nothing to fill — a wrong key, sounds an error.
    if (target.ch !== " " && target.ch !== "\t") return "incorrect";

    const key = this.charKey(lv, idx);
    // Block if the current char is already wrong — backspace first (mirrors
    // handleChar so a Tab can't skip past an outstanding error).
    if (this.status.get(key) === "incorrect") {
      this.totalKeystrokes++;
      return "incorrect";
    }

    // Mid-line alignment gap: find the contiguous whitespace run [idx, end).
    let end = idx;
    while (end < lv.chars.length) {
      const c = lv.chars[end]?.ch;
      if (c !== " " && c !== "\t") break;
      end++;
    }
    // A lone single space is typed normally (no-op, no keystroke). A lone tab,
    // or any multi-char gap, is filled.
    if (end - idx < 2 && target.ch !== "\t") return "ignored";

    this.startOrResume(now);
    this.totalKeystrokes++;
    this.correctKeystrokes++;
    for (let i = idx; i < end; i++) {
      this.status.set(this.charKey(lv, i), "correct");
      this.creditTokens(lv, i); // no-op for whitespace (tokens:0)
    }
    return "correct";
  }

  public handleBackspace(now = this.lastNow): CodeKeyOutcome {
    this.touch(now);
    if (this.done) return "ignored";
    const lv = this.active;
    if (lv === undefined) return "ignored";

    // Never undo auto-applied leading indentation (the user didn't type it) —
    // mirrors IDE dedent semantics, and backspace already never crosses to the
    // previous line. Scan only chars at/after the first code char.
    const floor = this.leadingIndentLength(lv);
    let i = -1;
    for (let j = lv.chars.length - 1; j >= floor; j--) {
      const s = this.status.get(this.charKey(lv, j));
      if (s === "correct" || s === "incorrect") {
        i = j;
        break;
      }
    }
    if (i < 0) {
      // Nothing to undo on this line — reverse the previous line's skip, if
      // that is what brought the caret here. Still "correct": master clicks
      // on every delete, even one that deleted nothing.
      this.unskipPrevious();
      return "correct";
    }
    this.status.delete(this.charKey(lv, i));
    // token credit is only granted on full-segment completion, which requires
    // the trailing chars; clearing this char re-opens the segment automatically
    // via creditedSegments check below.
    this.uncreditSegment(lv, i);
    return "correct";
  }

  /** Credit a segment's tokens once all its typeable chars are correct. */
  private creditTokens(lv: LineView, justTypedIndex: number): void {
    const segIdx = lv.chars[justTypedIndex]?.segmentIndex;
    if (segIdx === undefined) return;
    const tokenCount = lv.segmentTokens.get(segIdx);
    if (tokenCount === undefined) return;
    const segKey = `${this.lineKey(lv)}:${segIdx}`;
    if (this.creditedSegments.has(segKey)) return;
    // All chars belonging to this segment correct?
    for (let i = 0; i < lv.chars.length; i++) {
      if (lv.chars[i]?.segmentIndex !== segIdx) continue;
      if (this.status.get(this.charKey(lv, i)) !== "correct") return;
    }
    this.creditedSegments.add(segKey);
    this.typedTokens += tokenCount;
  }

  /** Reverse token credit for a segment if a char of it is no longer correct. */
  private uncreditSegment(lv: LineView, charIndex: number): void {
    const segIdx = lv.chars[charIndex]?.segmentIndex;
    if (segIdx === undefined) return;
    const tokenCount = lv.segmentTokens.get(segIdx);
    if (tokenCount === undefined) return;
    const segKey = `${this.lineKey(lv)}:${segIdx}`;
    if (!this.creditedSegments.has(segKey)) return;
    this.creditedSegments.delete(segKey);
    this.typedTokens -= tokenCount;
  }

  private completeLine(lv: LineView, now: number): void {
    if (lv.line.hasCode) this.typedLines++;
    this.advancePastActiveLine(now);
  }

  /**
   * The advance tail shared by typing (completeLine) and skipping
   * (handleSkipLine): record chunk completion, finish the file on the last
   * line, else move to the next typeable line. Chunk completion is recorded
   * for skips too — resume is chunk-granular and the skip keys, not the chunk
   * record, carry the skipped-ness.
   */
  private advancePastActiveLine(now: number): void {
    const lv = this.active;
    if (lv === undefined) return;

    const lastInChunk = this.isLastTypeableLineInChunk(this.activeIndex);
    if (lastInChunk) {
      if (!this.completedChunks.includes(lv.chunkIndex)) {
        this.completedChunks.push(lv.chunkIndex);
      }
    }

    if (this.activeIndex >= this.lines.length - 1) {
      this.done = true;
      this.finishedAt = now;
      // Park the clock: the pending window becomes structurally 0, so no later
      // tick can move a finished file's time.
      this.lastInputAt = undefined;
      return;
    }
    // Advance to next typeable line (inter-chunk jump is implicit: this.lines
    // already excludes non-typeable lines and gaps between chunks).
    this.activeIndex++;
    this.autoIndentActiveLine();
  }

  private isLastTypeableLineInChunk(index: number): boolean {
    const cur = this.lines[index];
    if (cur === undefined) return true;
    const next = this.lines[index + 1];
    return next === undefined || next.chunkIndex !== cur.chunkIndex;
  }

  private buildStatus(): Record<string, CharState> {
    // Emit ONLY the active line's char statuses, not the whole (session-growing)
    // status Map. The renderer only differentiates correctness per-char on the
    // ACTIVE line: completed lines are always all-correct (Enter only advances a
    // fully-correct line, an incorrect char blocks progress, and seek marks
    // prefixes correct) and render uniformly via line-level opacity, as do
    // upcoming lines — a missing key resolves to "untyped" there with no visual
    // difference. Bounding the snapshot to the active line keeps both this
    // allocation and the per-keystroke store reconcile O(active line) instead of
    // O(total chars typed this session), which otherwise grows unbounded.
    // `this.status` stays full internally (all engine logic reads it directly).
    const out: Record<string, CharState> = {};
    const lv = this.active;
    if (lv !== undefined) {
      for (let i = 0; i < lv.chars.length; i++) {
        const key = this.charKey(lv, i);
        out[key] = this.status.get(key) ?? "untyped";
      }
    }
    return out;
  }

  private computeStats(): CodeEngineStats {
    // Cumulative ACTIVE time on the file: what earlier sessions banked plus
    // what this one has typed. Never a wall-clock subtraction — that is what
    // used to turn an abandoned tab into a 25-hour reading.
    const elapsedMs = this.displayBaseMs + this.getSessionActiveMs();
    const accuracy =
      this.totalKeystrokes === 0
        ? 100
        : (this.correctKeystrokes / this.totalKeystrokes) * 100;
    return {
      typedTokens: this.typedTokens,
      totalTokens: this.totalTokens,
      typedLines: this.typedLines,
      totalLines: this.totalLines,
      skippedLines: this.skippedLineCount,
      skippedTokens: this.skippedTokens,
      correctKeystrokes: this.correctKeystrokes,
      totalKeystrokes: this.totalKeystrokes,
      accuracy,
      elapsedMs: Math.max(0, elapsedMs),
    };
  }

  /**
   * The clock is actually advancing: started, unfinished, and not idle. The
   * HUD's blinking colon rides on this — the blink stopping IS the "timer
   * halted" cue, so it must go false at the idle boundary, not just at finish.
   */
  public isRunning(): boolean {
    return (
      this.startedAt !== undefined &&
      this.finishedAt === undefined &&
      this.lastInputAt !== undefined &&
      this.lastNow - this.lastInputAt < CODE_IDLE_TIMEOUT_MS
    );
  }

  /**
   * The clock is HALTED with time on it and more to type — it stopped because
   * the user went idle or attention left the page, or it hasn't restarted yet
   * after a resume. Either way the reading is frozen and one keystroke away
   * from moving, which is what the UI signals.
   *
   * Not simply `!isRunning()`: that is also true of a fresh file at 0:00 (there
   * is nothing paused about a clock that never started) and of a finished one
   * (whose time is final, not waiting).
   */
  public isPaused(): boolean {
    if (this.done || this.finishedAt !== undefined) return false;
    if (this.startedAt !== undefined) return !this.isRunning();
    // Resumed mid-file: banked time on screen, clock not yet restarted.
    return this.displayBaseMs > 0;
  }

  /**
   * Advance the observed clock without input. The clock otherwise only moves on
   * keystrokes, which freezes elapsed/tpm between keys — the header HUD ticks
   * this so time flows continuously. Unconditional (and monotonic via `max`):
   * `pendingMs()` already caps the window and a parked clock contributes 0, so
   * gating this on `isRunning()` would only pin the frozen value to whichever
   * 100ms tick first crossed the boundary (9.95s instead of 10s, permanently).
   */
  public tick(now: number): CodeEngineStats {
    this.lastNow = Math.max(this.lastNow, now);
    return this.computeStats();
  }

  /** The static source file (never changes for the session). */
  public getFile(): CodeFile {
    return this.file;
  }

  public getState(): CodeEngineState {
    const lv = this.active;
    // O(|skipped|) per keystroke — a handful of entries at most.
    const skippedLineKeys: Record<string, true> = {};
    for (const key of this.skipped.keys()) skippedLineKeys[key] = true;
    // The caret getter is an O(line) scan — compute it once for both leaves.
    const caret = this.caretCharIndex;
    return {
      activeChunkIndex: lv?.chunkIndex ?? this.lastChunkIndex(),
      activeLineIndex: lv?.lineIndex ?? this.lastLineIndex(),
      lineOrdinal: this.activeIndex,
      caretCharIndex: caret,
      caretSegmentIndex:
        lv === undefined || this.done ? -1 : caretSegmentOf(lv.chars, caret),
      status: this.buildStatus(),
      skippedLineKeys,
      completedChunks: [...this.completedChunks],
      done: this.done,
      stats: this.computeStats(),
    };
  }

  /**
   * The live resume cursor: where a reload must put the caret, PLUS the skip
   * keys that have to travel with it (a cursor paired with the wrong key list
   * lets the next seek credit a skipped line). Deliberately cheaper than
   * getState() — no status snapshot, no completedChunks copy — because the
   * periodic session flush calls it several times a minute. `undefined` once the
   * file is done: a finished file never resumes, and getState() would report the
   * LAST typeable line here rather than "past the end".
   */
  public getResumeCursor():
    | { chunkIndex: number; lineIndex: number; skippedLineKeys: string[] }
    | undefined {
    const lv = this.active;
    if (this.done || lv === undefined) return undefined;
    return {
      chunkIndex: lv.chunkIndex,
      lineIndex: lv.lineIndex,
      skippedLineKeys: [...this.skipped.keys()],
    };
  }

  private lastChunkIndex(): number {
    const last = this.lines[this.lines.length - 1];
    return last?.chunkIndex ?? 0;
  }

  private lastLineIndex(): number {
    const last = this.lines[this.lines.length - 1];
    return last?.lineIndex ?? 0;
  }
}

function sumTokens(lv: LineView): number {
  let n = 0;
  for (const t of lv.segmentTokens.values()) n += t;
  return n;
}
