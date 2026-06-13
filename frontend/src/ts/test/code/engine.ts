// SPDX-License-Identifier: AGPL-3.0-only
import { CodeFile, CodeLine } from "@monkeytype/schemas/codebases";
import { CharState, CodeEngineState, CodeEngineStats } from "./types";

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

export class CodeEngine {
  private readonly file: CodeFile;
  /** flattened, ordered list of typeable lines (skips blank/comment-only lines) */
  private readonly lines: LineView[];
  /** spaces consumed by one Tab keypress in leading indentation (detected) */
  private readonly indentWidth: number;
  private activeIndex = 0; // index into this.lines

  private readonly status = new Map<string, CharState>();
  private readonly completedChunks: number[] = [];
  /** segments whose tokens have already been credited (key: lineKey + segmentIndex) */
  private readonly creditedSegments = new Set<string>();

  private readonly totalTokens: number;
  private readonly totalLines: number;
  private typedTokens = 0;
  private typedLines = 0;
  private correctKeystrokes = 0;
  private totalKeystrokes = 0;

  private startedAt: number | undefined;
  private finishedAt: number | undefined;
  private lastNow = 0;

  private done = false;

  public constructor(file: CodeFile, options?: { startChunkIndex?: number }) {
    this.file = file;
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

    this.indentWidth = detectIndentWidth(this.lines);

    // No typeable lines => already done.
    this.done = this.lines.length === 0;

    // Resume: start at the given chunk, marking earlier chunks complete.
    if (options?.startChunkIndex !== undefined && options.startChunkIndex > 0) {
      this.seekToChunk(options.startChunkIndex);
    }
  }

  /**
   * Jump the caret to the start of `targetChunkIndex`, marking every typeable
   * line in earlier chunks as already-correct (so the renderer fades them) and
   * crediting their lines/tokens into the session stats. The wall clock is NOT
   * started here — it begins on the first live keystroke after resuming. If the
   * target is past the last typeable line the file is treated as done.
   */
  public seekToChunk(targetChunkIndex: number): void {
    if (targetChunkIndex <= 0) return;
    let firstIndex = -1;
    for (let i = 0; i < this.lines.length; i++) {
      const lv = this.lines[i];
      if (lv === undefined) continue;
      if (lv.chunkIndex >= targetChunkIndex) {
        firstIndex = i;
        break;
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
      if (!this.completedChunks.includes(lv.chunkIndex)) {
        this.completedChunks.push(lv.chunkIndex);
      }
    }
    if (firstIndex === -1) {
      // Target is beyond the last typeable line — nothing left to type.
      this.activeIndex = this.lines.length;
      this.done = true;
    } else {
      this.activeIndex = firstIndex;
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

  public handleChar(ch: string, now = this.lastNow): void {
    this.lastNow = now;
    if (this.done) return;
    const lv = this.active;
    if (lv === undefined) return;

    const idx = this.caretCharIndex;
    const target = lv.chars[idx];
    if (target === undefined) return; // line already fully correct (shouldn't happen)

    this.startedAt ??= now;

    const key = this.charKey(lv, idx);
    const prev = this.status.get(key);
    // Block: if current char is already marked incorrect, must backspace first.
    if (prev === "incorrect") {
      this.totalKeystrokes++;
      return;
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
    } else {
      this.status.set(key, "incorrect");
    }
  }

  /**
   * Advance to the next line. Only takes effect once every typeable char on the
   * active line is correct; otherwise it's a no-op (you can't skip ahead).
   */
  public handleEnter(now = this.lastNow): void {
    this.lastNow = now;
    if (this.done) return;
    const lv = this.active;
    if (lv === undefined) return;
    // Line not finished yet — ignore Enter (the trailing chars must be typed).
    if (this.caretCharIndex < lv.chars.length) return;
    this.completeLine(lv, now);
  }

  /**
   * Tab "fulfils" a whitespace gap at the caret in a single press — nobody
   * types alignment whitespace by hand. Two cases:
   *
   * - *Leading indentation*: one Tab marks up to `indentWidth` consecutive
   *   leading spaces correct (stopping at the first non-space so it never eats
   *   real code), or a single real `\t` if the source is tab-indented — i.e.
   *   one indent level per press.
   * - *Mid-line alignment gap* (e.g. gofmt struct/const column padding, which
   *   is spaces): one Tab fills the whole contiguous run of spaces/tabs up to
   *   the next token (or line end). Only multi-char gaps are filled; a lone
   *   single space is still typed by hand (preserves space-typing practice). A
   *   lone mid-line `\t` is also filled — it's otherwise un-typeable (the
   *   keyboard never feeds `\t` to handleChar), which would soft-lock the line.
   *
   * Either fill counts as exactly one keystroke; no-op paths count nothing.
   */
  public handleTab(now = this.lastNow): void {
    this.lastNow = now;
    if (this.done) return;
    const lv = this.active;
    if (lv === undefined) return;

    const idx = this.caretCharIndex;
    const target = lv.chars[idx];
    if (target === undefined) return; // caret past line end
    // Only act on whitespace (if the caret already sits on a code char there is
    // nothing to fill).
    if (target.ch !== " " && target.ch !== "\t") return;

    const key = this.charKey(lv, idx);
    // Block if the current char is already wrong — backspace first (mirrors
    // handleChar so a Tab can't skip past an outstanding error).
    if (this.status.get(key) === "incorrect") {
      this.totalKeystrokes++;
      return;
    }

    if (this.inLeadingIndent(lv, idx)) {
      this.startedAt ??= now;
      this.totalKeystrokes++;
      this.correctKeystrokes++;
      if (target.ch === "\t") {
        // Tab-indented source: one Tab key == one indent char.
        this.status.set(key, "correct");
        this.creditTokens(lv, idx);
        return;
      }
      // Space-indented source: fill up to one indent level of leading spaces.
      const limit = Math.min(idx + this.indentWidth, lv.chars.length);
      for (let i = idx; i < limit; i++) {
        if (lv.chars[i]?.ch !== " ") break; // stop at the first non-space
        this.status.set(this.charKey(lv, i), "correct");
        this.creditTokens(lv, i);
      }
      return;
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
    if (end - idx < 2 && target.ch !== "\t") return;

    this.startedAt ??= now;
    this.totalKeystrokes++;
    this.correctKeystrokes++;
    for (let i = idx; i < end; i++) {
      this.status.set(this.charKey(lv, i), "correct");
      this.creditTokens(lv, i); // no-op for whitespace (tokens:0)
    }
  }

  /** True if every typeable char before `idx` on the line is whitespace. */
  private inLeadingIndent(lv: LineView, idx: number): boolean {
    for (let i = 0; i < idx; i++) {
      const c = lv.chars[i]?.ch;
      if (c !== " " && c !== "\t") return false;
    }
    return true;
  }

  public handleBackspace(now = this.lastNow): void {
    this.lastNow = now;
    if (this.done) return;
    const lv = this.active;
    if (lv === undefined) return;

    // Find the last char on this line that has a status (correct/incorrect).
    let i = -1;
    for (let j = lv.chars.length - 1; j >= 0; j--) {
      const s = this.status.get(this.charKey(lv, j));
      if (s === "correct" || s === "incorrect") {
        i = j;
        break;
      }
    }
    if (i < 0) return; // nothing to undo on this line
    this.status.delete(this.charKey(lv, i));
    // token credit is only granted on full-segment completion, which requires
    // the trailing chars; clearing this char re-opens the segment automatically
    // via creditedSegments check below.
    this.uncreditSegment(lv, i);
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

    const lastInChunk = this.isLastTypeableLineInChunk(this.activeIndex);
    if (lastInChunk) {
      if (!this.completedChunks.includes(lv.chunkIndex)) {
        this.completedChunks.push(lv.chunkIndex);
      }
    }

    if (this.activeIndex >= this.lines.length - 1) {
      this.done = true;
      this.finishedAt = now;
      return;
    }
    // Advance to next typeable line (inter-chunk jump is implicit: this.lines
    // already excludes non-typeable lines and gaps between chunks).
    this.activeIndex++;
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
    const elapsedMs =
      this.startedAt === undefined
        ? 0
        : (this.finishedAt ?? this.lastNow) - this.startedAt;
    const accuracy =
      this.totalKeystrokes === 0
        ? 100
        : (this.correctKeystrokes / this.totalKeystrokes) * 100;
    return {
      typedTokens: this.typedTokens,
      totalTokens: this.totalTokens,
      typedLines: this.typedLines,
      totalLines: this.totalLines,
      correctKeystrokes: this.correctKeystrokes,
      totalKeystrokes: this.totalKeystrokes,
      accuracy,
      elapsedMs: Math.max(0, elapsedMs),
    };
  }

  /** The static source file (never changes for the session). */
  public getFile(): CodeFile {
    return this.file;
  }

  public getState(): CodeEngineState {
    const lv = this.active;
    return {
      activeChunkIndex: lv?.chunkIndex ?? this.lastChunkIndex(),
      activeLineIndex: lv?.lineIndex ?? this.lastLineIndex(),
      caretCharIndex: this.caretCharIndex,
      status: this.buildStatus(),
      completedChunks: [...this.completedChunks],
      done: this.done,
      stats: this.computeStats(),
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

/** Count leading whitespace at the start of a line's typeable char stream. */
function leadingWhitespace(lv: LineView): { spaces: number; tab: boolean } {
  let spaces = 0;
  for (const c of lv.chars) {
    if (c.ch === " ") spaces++;
    else if (c.ch === "\t") return { spaces, tab: true };
    else break;
  }
  return { spaces, tab: false };
}

/**
 * One indent level, in spaces (what a single Tab fills). Detected as the most
 * common positive jump in leading-space depth between consecutive typeable
 * lines — i.e. the file's real indent unit (Python 4, many JS/Ruby files 2),
 * robust to paren-alignment outliers. Tab-indented lines don't contribute
 * (they're handled char-for-char); defaults to 4 when nothing is detectable.
 */
function detectIndentWidth(lines: LineView[]): number {
  const freq = new Map<number, number>();
  let prev = 0;
  for (const lv of lines) {
    const { spaces, tab } = leadingWhitespace(lv);
    if (tab) {
      prev = 0;
      continue;
    }
    const delta = spaces - prev;
    if (delta > 0) freq.set(delta, (freq.get(delta) ?? 0) + 1);
    prev = spaces;
  }
  let best = 4;
  let bestN = 0;
  for (const [width, n] of freq) {
    if (n > bestN || (n === bestN && width < best)) {
      best = width;
      bestN = n;
    }
  }
  return best;
}
