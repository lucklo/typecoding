// SPDX-License-Identifier: AGPL-3.0-only
import { CodeFile } from "@monkeytype/schemas/codebases";
import {
  For,
  JSXElement,
  Show,
  createEffect,
  createMemo,
  createSignal,
  on,
  onCleanup,
  onMount,
} from "solid-js";

import { getConfig } from "../../../config/store";
import { setCodeColumnFont } from "../../../states/code-layout";
import { cn } from "../../../utils/cn";
import { Fa } from "../../common/Fa";
import { Kbd } from "../../common/Kbd";
import { CodeChunkView } from "./CodeChunkView";
import { CodeEngineState } from "./types";

/**
 * IDE-style, teleprompter renderer for a CodeFile. The active line is anchored
 * in the upper third of the viewport (so the start doesn't sit too low and
 * there's room for upcoming code below); completed code scrolls above (done
 * styling), upcoming code sits below (dim). Pure: renders only from `file`
 * (static) + `state` (mutable, reconciled into a store so per-keystroke updates
 * stay granular).
 *
 * Real-estate model: the code column fills the full available width and is
 * LEFT-aligned (it starts at the left edge; short lines leave empty space on the
 * right, like a real editor). The font auto-scales DOWN so the widest CODE line
 * still fits that width without horizontal scroll — clamped to a readable range.
 * Within that range a normal line stays on one row; a line still too wide at the
 * minimum font soft-wraps within the column (so its end is always reachable)
 * instead of clipping. Comments wrap within the column too, so a long comment
 * never dictates the font. Because lines can wrap, the widest-line width is
 * computed analytically (char count × monospace advance) rather than measured,
 * and vertical centering anchors on the caret's row, not the line's block-center.
 */
// Fraction of the VISIBLE viewport height at which the active line's center
// sits. Keeps a little already-typed context above and lots of lookahead below;
// 0.5 (dead center) left the first line too low with empty space above it.
const ACTIVE_LINE_ANCHOR = 0.3;
// Readable bounds for the auto-scaled code font (px): the widest code line is
// fit DOWN to the available width within this range. Below MIN a pathological
// line soft-wraps; at MAX a short-line file stops growing and left-aligns with
// empty space on the right (it never scales up past a comfortable read size).
const MIN_FONT_PX = 15;
const MAX_FONT_PX = 28;
// Soft top/bottom edge fade: completed lines dissolve into the page background as
// they scroll past the top (behind the file tab), upcoming lines fade in at the
// bottom. Rendered as two background-gradient OVERLAY divs (see render) rather
// than a `mask-image` on the content — a CSS mask forces the live content layer
// through an extra offscreen-raster + masked-composite pass, which delays the
// per-keystroke active-char repaint (the "typed char appears late" latency). The
// overlays composite cheaply over the solid theme-bg page and look identical; the
// `h-[9%]` / `h-[16%]` heights below reproduce the old mask's opaque band
// (`#000 9% .. 84%`).
// Visual columns a tab occupies, matching CodeSegmentView's tab glyph (arrow +
// trailing spaces). Used only to size the column for the analytic width below.
const TAB_COLS = 4;
// Above this many lines, off-screen chunks are virtualized with CSS
// `content-visibility: auto`: the browser skips their style/layout/paint while
// reserving their (remembered) size, so a large file no longer pays per-keystroke
// render cost for code that isn't visible. The active chunk (± KEEP_RENDERED_CHUNKS,
// see below) is NEVER virtualized so its descendants stay laid out and sync() reads
// a real offsetTop. Below the threshold the file renders in full with no extra
// styling (zero behavior change, zero overhead on the common small-file case).
const VIRTUALIZE_THRESHOLD = 80;
// Rough px height of one rendered row at the current font (≈ leading-relaxed line
// box + the inter-line gap), used only as the content-visibility intrinsic-size
// fallback for chunks that have never been rendered; `auto` then remembers the
// real size once a chunk has been on-screen. NOTE: a reserved intrinsic size sizes
// the SKIPPED box only — it does NOT give the box's descendants a laid-out
// offsetTop. So the active char's row can only be measured if its chunk is actually
// rendered, which is why the active chunk is exempted from virtualization below.
const ROW_PX_PER_EM = 1.8;
// Never virtualize the active chunk or its immediate neighbours. content-visibility
// skips an off-screen chunk's layout, so a skipped *active* chunk reports
// offsetTop≈0 and the resume/centering math deadlocks (the chunk stays off-screen so
// it stays skipped). 1 (not 0) so the next chunk is already laid out before the
// engine advances into it: sync() runs synchronously on an activeChunkIndex change,
// so the about-to-be-active chunk must already be rendered, not un-skipped that frame.
const KEEP_RENDERED_CHUNKS = 1;
// Caret glide duration (ms) per smoothCaret setting — the same speeds upstream
// Monkeytype's smooth caret uses (elements/caret.ts on master), so the feel
// matches the original. Applied as a CSS transition on the caret's transform
// (compositor-only); never as a JS animation loop, which would re-enter the
// keystroke hot path.
const SMOOTH_CARET_MS = { off: 0, slow: 150, medium: 100, fast: 85 } as const;
export function CodeView(props: {
  file: CodeFile;
  state: CodeEngineState;
  /** Skip the active line (the mouse counterpart of Ctrl/Cmd+Enter). */
  onSkipLine?: () => void;
}): JSXElement {
  const [viewportEl, setViewportEl] = createSignal<HTMLDivElement>();
  const [columnEl, setColumnEl] = createSignal<HTMLDivElement>();
  const [offset, setOffset] = createSignal(0);
  const [fontSize, setFontSize] = createSignal(18);
  // Gate the slide animation: the initial centering must NOT animate (else the
  // content visibly jumps top->center on load). Enabled one frame after the
  // first centering, so only subsequent line advances animate.
  const [animate, setAnimate] = createSignal(false);
  // Adaptive slide duration (ms) for the centering translateY, sized to the jump
  // in sync() — short for a line advance, capped for a big skip, 0 at mount. See
  // sync() and the transform layer in render.
  const [glideMs, setGlideMs] = createSignal(0);
  // Whether the user is actively typing. The overlay caret's idle blink is a
  // perpetual opacity animation that forces a paint EVERY vsync (~60/s) on top of
  // the per-keystroke paints. So we pause it while typing: set true on each caret
  // move (in sync(), once per keystroke) and fall back to the idle blink only
  // after ~900ms of no keystroke. A steady typist therefore sees a SOLID caret
  // (no per-frame blink paint); a paused one sees it blink.
  const [isTyping, setIsTyping] = createSignal(false);
  // Overlay caret geometry, in the transform layer's coordinate space. The
  // caret is rendered OUT of the text flow (an absolutely-positioned overlay)
  // so it can never perturb the line's wrapping — an inline caret shifted the
  // wrap point as it advanced through an unbreakable block, "pulling" chars
  // between rows. Its position is MEASURED from the active char each keystroke.
  const [caretGeom, setCaretGeom] = createSignal<{
    left: number;
    top: number;
    height: number;
    /** Advance width of the current char cell, for the full-width caret
     * styles (block/outline/underline); the line variant ignores it. */
    width: number;
  }>();
  // Gate the caret glide, mirroring the scroll layer's animate() gate: false
  // during mount / file switch / resize / seek so the caret SNAPS to its new
  // position there instead of streaking across the screen. Typing keystrokes
  // are the only moves that glide.
  const [caretAnimate, setCaretAnimate] = createSignal(false);
  // True when the last sync() moved the caret's row (Enter / wrap descent /
  // skip). The glide then reuses the scroll layer's glideMs() + easing so the
  // caret's Y-delta and the layer's offset-delta cancel at every t and the
  // caret stays pinned to the anchored row — a flat config duration against
  // the adaptive layer duration would read as a visible bounce.
  const [rowMoved, setRowMoved] = createSignal(false);
  const caretDurMs = (): number => {
    if (!caretAnimate() || getConfig.smoothCaret === "off") return 0;
    return rowMoved() ? glideMs() : SMOOTH_CARET_MS[getConfig.smoothCaret];
  };
  // "off" deliberately renders as the default 2px line — the code caret is
  // never hidden; hidden legacy styles (carrot/banana/monkey) fall back too.
  const caretVariant = (): "line" | "block" | "outline" | "underline" => {
    const s = getConfig.caretStyle;
    return s === "block" || s === "outline" || s === "underline" ? s : "line";
  };
  // Viewport y of the active-line anchor (see measureVisibleHeight) — positions
  // the skip button level with the active line.
  const [anchorY, setAnchorY] = createSignal(0);
  // Visible viewport height, cached (plain, non-reactive). The centering anchor
  // depends on it, but it only changes on resize/scroll — NOT per keystroke — so
  // it's measured once (one getBoundingClientRect, the expensive read) on those
  // events and read from this cache in the per-keystroke sync(), keeping that
  // read off the typing hot path. Deliberately NOT a signal: a resize re-centers
  // via the ResizeObserver's own sync() call; a pure scroll just refreshes the
  // cache for the next keystroke and must NOT yank the active row mid-scroll
  // (which a tracked signal driving the centering effect would do).
  let visibleHeight = 0;
  // Previous centering offset (plain local, NOT a tracked signal) so sync() can
  // size the adaptive slide from the jump without self-triggering its own effect.
  let lastOffset = 0;
  // Timer that flips back to the idle caret blink (`isTyping` → false) after a
  // pause in typing.
  let typingTimer: number | undefined;
  // Active chunk at the last sync, plus the settle loop's handle and deadline
  // (plain locals, NOT tracked signals). A chunk-boundary advance toggles
  // content-visibility on nearby chunks, whose relayout is async — so the caret
  // is re-synced until it stops moving (see settle()). -1 = not yet synced.
  let lastChunk = -1;
  // The file this effect's cached locals describe (see the sync effect).
  let lastFile: CodeFile | undefined;
  let settleRaf: number | undefined;
  let settleUntil = 0;
  // Active line ORDINAL at the last sync-effect run (plain local, NOT
  // tracked). lineOrdinal is the engine's flat typeable-line index — the only
  // monotonic axis where every typing advance (Enter/skip) is exactly +1 and
  // backspace-unskip exactly −1 across chunk boundaries and comment/blank
  // clusters alike (activeLineIndex is CHUNK-LOCAL and resets per chunk, so
  // it cannot be compared across keystrokes). A |Δ| > 1 is therefore always a
  // reset, seek, or resume, which must snap. This is the only signal for the
  // same-file retype case: getFile is memoized, so reopening the same file
  // changes neither props.file identity nor remounts CodeView.
  let lastSyncedOrdinal = -1;
  let caretSnapRaf: number | undefined;
  // Disable the caret glide for this task's placements and re-enable two
  // frames later — after any deferred fit()/sync() writes have rendered once
  // with duration 0 (same double-rAF shape as the mount-time animate() gate).
  const snapCaret = (): void => {
    setCaretAnimate(false);
    if (caretSnapRaf !== undefined) cancelAnimationFrame(caretSnapRaf);
    caretSnapRaf = requestAnimationFrame(() => {
      caretSnapRaf = requestAnimationFrame(() => setCaretAnimate(true));
    });
  };

  // Sequential 1-based display line numbers for the left gutter. The data has no
  // real source line numbers (chunks are non-contiguous excerpts, so real ones
  // would jump), so lines are numbered as shown: each chunk continues from the
  // previous chunk's last line. This yields each chunk's starting offset (the
  // count of lines before it). Derived from the static `file` only — never from
  // per-keystroke state — so the gutter doesn't churn the reconcile path.
  const lineNumberBases = createMemo<number[]>(() => {
    const bases: number[] = [];
    let total = 0;
    for (const chunk of props.file.chunks) {
      bases.push(total);
      total += chunk.lines.length;
    }
    return bases;
  });

  // Total display lines in the file (last chunk's base + its line count). Drives
  // the virtualization threshold. Static-file-derived, so it never churns per
  // keystroke.
  const totalLines = createMemo<number>(() => {
    const chunks = props.file.chunks;
    if (chunks.length === 0) return 0;
    const last = chunks.length - 1;
    return (lineNumberBases()[last] ?? 0) + (chunks[last]?.lines.length ?? 0);
  });
  const virtualize = createMemo<boolean>(
    () => totalLines() > VIRTUALIZE_THRESHOLD,
  );

  // Visual-column count of the widest CODE line (a line with ≥1 typeable char).
  // Derived from the static `file` only. `fit()` turns this into the natural
  // single-row pixel width (cols × monospace advance) without measuring rendered
  // line widths — which is required now that code lines wrap (a wrapped line's
  // measured width collapses to the column width). Comment-only lines are
  // excluded: they wrap regardless and must never dictate the column width.
  const maxCodeLineCols = createMemo<number>(() => {
    let max = 0;
    for (const chunk of props.file.chunks) {
      for (const line of chunk.lines) {
        let typeable = false;
        let cols = 0;
        for (const seg of line.segments) {
          if (seg.typeable) typeable = true;
          for (const ch of seg.text) cols += ch === "\t" ? TAB_COLS : 1;
        }
        if (typeable && cols > max) max = cols;
      }
    }
    return max;
  });

  // Auto-scale the code font DOWN so the widest CODE line fits the full
  // available width without horizontal scroll. Width is linear in font-size
  // (monospace text + em-based gutter/padding), so one pass lands exactly:
  // nextFont = font * avail / naturalCodeWidth, clamped to [MIN, MAX]. The widest
  // line's natural single-row width is computed analytically — its column count
  // (`maxCodeLineCols`, comments excluded so they never inflate it) × the
  // monospace advance read off the hidden `[data-char-probe]` — because the
  // rendered code now wraps, so its measured offsetWidth collapses to the column
  // width and can't be used. `avail` is just the viewport width and never depends
  // on the font, so there's no fit↔layout feedback loop. The column itself is
  // full-width and left-aligned (see markup); fit() only sets the font.
  const fit = (): void => {
    const root = viewportEl();
    const col = columnEl();
    if (root === undefined || col === undefined) return;
    // The full available width: the viewport already reflects the pinned-sidebar
    // grid track and the rail inset, so no extra margins are reserved here.
    const avail = root.clientWidth;
    if (avail <= 0) return;

    // Monospace advance at the current font, read off a hidden single-char probe
    // (so it's independent of the now-wrapping line widths). The gutter width and
    // horizontal padding are read directly from the DOM.
    const charPx =
      col.querySelector<HTMLElement>("[data-char-probe]")?.offsetWidth ?? 0;
    // Read the gutter off the ACTIVE line — the one line guaranteed to be laid
    // out. A bare `[data-gutter]` matches the FIRST line in DOM order, i.e.
    // inside chunk 0, which on a RESUME is content-visibility-skipped: its
    // descendants report offsetWidth 0, `nat` loses the gutter entirely, and the
    // fitted font comes out too large — which makes lines wrap MORE than the
    // reserved intrinsic-size estimates assume, feeding the drift below.
    const gutterW =
      col.querySelector<HTMLElement>("[data-active-line] [data-gutter]")
        ?.offsetWidth ??
      col.querySelector<HTMLElement>("[data-gutter]")?.offsetWidth ??
      0;
    const cs = getComputedStyle(col);
    const padX = parseFloat(cs.paddingLeft) + parseFloat(cs.paddingRight);
    const cols = maxCodeLineCols();
    // Natural single-row width of the widest CODE line, computed analytically:
    // gutter + cols·advance + padding. Fallback to the column's own width for the
    // (rare) comment-only file, which has no code columns to measure.
    const nat =
      charPx > 0 && cols > 0 ? gutterW + cols * charPx + padX : col.scrollWidth;
    if (nat <= 0) return;

    const cur = fontSize();
    // Scale the font so the widest line fits `avail`, clamped: above MAX the font
    // stops growing (short-line file left-aligns with empty space on the right);
    // below MIN it stops shrinking (a too-wide line soft-wraps within the column).
    const nextFont = Math.min(
      Math.max(cur * (avail / nat), MIN_FONT_PX),
      MAX_FONT_PX,
    );
    // Apply (and publish to the header) only on a real change, so the header's
    // font — which it uses to reproduce the column's em padding so the path lines
    // up with the gutter — never drifts from the column's font.
    if (Math.abs(nextFont - cur) > 0.3) {
      setFontSize(nextFont);
      setCodeColumnFont(nextFont);
    }
  };

  // Re-measure the visible viewport height into the cache. The viewport can
  // extend below the fold (the page layout is content-driven and not locked to
  // the screen height), so anchor against the actually-visible height, not the
  // raw clientHeight. Runs on resize/scroll only — its getBoundingClientRect is
  // the read we keep out of the per-keystroke path.
  const measureVisibleHeight = (): void => {
    const vp = viewportEl();
    if (vp === undefined) return;
    visibleHeight = Math.min(
      vp.clientHeight,
      window.innerHeight - vp.getBoundingClientRect().top,
    );
    // The skip button rides the centering anchor: sync() always settles the
    // active row's center at this y, so a viewport-fixed button here stays
    // level with the active line at zero hot-path cost (it only briefly lags
    // during the glide animation). Reactive, unlike visibleHeight — the button
    // must reposition when the anchor moves (resize/scroll), and that path is
    // already off the per-keystroke hot path.
    setAnchorY(visibleHeight * ACTIVE_LINE_ANCHOR);
  };

  // Measure the active typing position (the next char to type, or the
  // end-of-line marker when a line is complete) and, from that ONE measurement,
  // (1) place the overlay caret there and (2) translate the content so that
  // row sits at the anchor. Driving both from the same geometry means the caret
  // and the centering can never disagree (the failure class of the old bug),
  // and — because the caret is not in the text flow — typing never reflows the
  // line, so chars no longer get pulled between wrapped rows. Reads layout
  // (forced reflow); runs on caret move / line advance / resize / rescale. A
  // wrapped line's continuation rows each become the anchored row in turn as the
  // caret descends through them (works for 2, 3, 4+ rows).
  const sync = (opts?: { snap?: boolean }): void => {
    const vp = viewportEl();
    if (vp === undefined) return;
    const line = vp.querySelector<HTMLElement>("[data-active-line]");
    // The active char span (mid-line) or the zero-width end marker (caret past
    // the last char). Both measure in the transform layer's coordinate space —
    // nothing positioned sits between them and the layer — matching the overlay
    // caret, which is a direct child of that same layer.
    const target =
      line?.querySelector<HTMLElement>("[data-active-char]") ??
      line?.querySelector<HTMLElement>("[data-active-char-end]") ??
      null;
    if (target === null) {
      setCaretGeom(undefined);
      return;
    }
    const rowCenter = target.offsetTop + target.offsetHeight / 2;
    // Caret height derived from the font (not the measured inline box, which
    // varies) so it stays a consistent ~1.25em bar, centered on the row.
    const caretHeight = fontSize() * 1.25;
    // Advance width of the current char cell, for the full-width caret styles.
    // The end-of-line marker is a zero-width WORD JOINER, so its own width is
    // 0 — fall back to one monospace advance off the char probe (the analog of
    // master's spacing-width fallback past the last letter). Captured
    // unconditionally so a live caretStyle switch never renders from stale
    // geometry; the extra offsetWidth read hits the same clean layout as the
    // reads above.
    let cellWidth = target.offsetWidth;
    if (cellWidth <= 0) {
      const approxAdvance = fontSize() * 0.6;
      cellWidth =
        vp.querySelector<HTMLElement>("[data-char-probe]")?.offsetWidth ??
        approxAdvance;
    }
    setCaretGeom({
      // Raw cell-left: the line variant applies its −1 straddle nudge at
      // render time, so the full-width styles align exactly to the cell.
      left: target.offsetLeft,
      top: rowCenter - caretHeight / 2,
      height: caretHeight,
      width: cellWidth,
    });
    // The caret just moved → the user is typing: render it solid (suppress the
    // per-vsync blink paint) and arm the timer that restores the idle blink after
    // ~900ms of no keystroke.
    setIsTyping(true);
    if (typingTimer !== undefined) clearTimeout(typingTimer);
    typingTimer = window.setTimeout(() => setIsTyping(false), 900);
    // Anchor against the cached visible height (measured on resize/scroll, see
    // measureVisibleHeight) so this keystroke-hot path does no getBoundingClientRect.
    const nextOffset = visibleHeight * ACTIVE_LINE_ANCHOR - rowCenter;
    // Adaptive glide: size the slide duration to the jump so a single-line /
    // wrapped-row advance settles fast (~90ms) and only a big skip takes the
    // ~160ms cap — a burst of Enters then retargets quickly instead of queueing a
    // long ease per press. `lastOffset` is a plain local (not a tracked signal
    // read) so this can't self-trigger the effect. A sub-pixel jump is a mid-line
    // keystroke that didn't move the row: don't restart the (no-op) transition.
    const jump = Math.abs(nextOffset - lastOffset);
    lastOffset = nextOffset;
    // A seek/resume or a relayout correction is not a typing step, so the
    // CONTENT must snap as well. snapCaret() only zeroes the CARET's transition;
    // the layer keeps its own adaptive duration, so a resume — whose jump is the
    // whole file — used to ease into place over the capped 160ms while the
    // already-snapped caret sat at its final resting spot: ten frames of the
    // caret hovering over the wrong line on every single resume.
    const snap = opts?.snap === true;
    if (snap) {
      setGlideMs(0);
    } else if (jump >= 1) {
      setGlideMs(Math.round(Math.min(90 + (jump / caretHeight) * 35, 160)));
    }
    // Row-move flag for the caret glide duration (see rowMoved). Solid's
    // default signal equality dedupes the common same-value writes, so this
    // adds no per-keystroke subscriber churn.
    setRowMoved(!snap && jump >= 1);
    setOffset(nextOffset);
  };

  /** Active char's offsetTop, or NaN when there is nothing to measure. */
  const activeCharTop = (): number => {
    const vp = viewportEl();
    const line = vp?.querySelector<HTMLElement>("[data-active-line]");
    const t =
      line?.querySelector<HTMLElement>("[data-active-char]") ??
      line?.querySelector<HTMLElement>("[data-active-char-end]") ??
      null;
    return t?.offsetTop ?? Number.NaN;
  };

  /**
   * Chase an asynchronous relayout: re-sync every frame until the active char's
   * offsetTop stops moving.
   *
   * Un-skipping a chunk replaces its reserved intrinsic-size ESTIMATE with its
   * REAL laid-out height, and the browser does that one or more frames AFTER the
   * synchronous sync() that already placed the caret — so the active char slides
   * out from under it. The previous version stopped after TWO equal reads, which
   * on a resume it hits on frame 2, before the browser's intersection step has
   * un-skipped anything at all. Bounded by wall clock (frames vary with load)
   * and requiring several consecutive stable reads instead.
   *
   * A chunk-boundary ADVANCE un-skips one chunk at the edge of the kept window,
   * so a short window is enough. A SEEK can un-skip a viewport's worth of
   * never-rendered chunks, and each one that lands moves the content, which
   * brings MORE of them into view — so it needs a longer one. Re-arming EXTENDS
   * the deadline rather than restarting the stability count, and the extension
   * is hard-capped so a pathological relayout can't hold the loop open.
   */
  const SETTLE_MS_ADVANCE = 150;
  const SETTLE_MS_SEEK = 600;
  const SETTLE_MS_MAX = 2000;
  const SETTLE_STABLE_FRAMES = 3;
  const settle = (snap: boolean): void => {
    const now = performance.now();
    const budget = snap ? SETTLE_MS_SEEK : SETTLE_MS_ADVANCE;
    settleUntil = Math.min(
      Math.max(settleUntil, now + budget),
      now + SETTLE_MS_MAX,
    );
    if (settleRaf !== undefined) return;
    let prevTop = Number.NaN;
    let stable = 0;
    const step = (): void => {
      // Reading offsetTop inside rAF forces the pending layout, so the caret
      // rides the row down as it settles instead of being left behind.
      sync({ snap });
      if (snap) snapCaret();
      const top = activeCharTop();
      if (top === prevTop) {
        stable++;
      } else {
        stable = 0;
        prevTop = top;
      }
      if (stable >= SETTLE_STABLE_FRAMES || performance.now() >= settleUntil) {
        settleRaf = undefined;
        return;
      }
      settleRaf = requestAnimationFrame(step);
    };
    settleRaf = requestAnimationFrame(step);
  };

  // Re-place the caret + re-center whenever the active line changes, the caret
  // moves (so a wrapped line keeps the caret's row anchored), or the font is
  // rescaled (which shifts every line's offsetTop and re-wraps, moving the active
  // char). A column-WIDTH change (viewport/sidebar resize) re-wraps too, but it's
  // re-synced by the ResizeObserver's deferred sync() rather than tracked here.
  // Runs synchronously per keystroke so the caret never lags the typed glyph:
  // mid-line the active-line re-render only changes paint (color/opacity), not
  // geometry, so these offset reads hit clean layout and don't force a reflow —
  // and `visibleHeight` is cached (see above) so no getBoundingClientRect runs here.
  createEffect(() => {
    // Track the file IDENTITY here, not only in the deferred fit() effect below.
    // Every cached local under this effect — lastChunk, lastSyncedOrdinal,
    // lastOffset — describes the OUTGOING document, and CodeView never remounts
    // across a file switch (the <Show> in CodeTrainer is unkeyed and getFile is
    // memoized), so they would otherwise leak into the new one: a resume landing
    // on the same chunk index the previous file happened to be on got no
    // relayout chase at all. Reading it here also makes the detection atomic
    // with the placement. props.file changes only on a file switch, so this
    // costs nothing per keystroke.
    const file = props.file;
    void props.state.activeLineIndex;
    const ordinal = props.state.lineOrdinal;
    const chunk = props.state.activeChunkIndex;
    void props.state.caretCharIndex;
    void viewportEl();
    void fontSize();

    const fileChanged = file !== lastFile;
    lastFile = file;
    if (fileChanged) {
      lastChunk = -1;
      lastOffset = 0;
      lastSyncedOrdinal = -1;
    }
    // A >1-ordinal jump is a reset/seek/resume, never a typing step (see
    // lastSyncedOrdinal) — snap there. Δ ≤ 1 (Enter, skip, backspace-unskip,
    // wrap descent, horizontal moves) glides.
    const seek =
      fileChanged ||
      (lastSyncedOrdinal !== -1 && Math.abs(ordinal - lastSyncedOrdinal) > 1);
    if (seek) snapCaret();
    lastSyncedOrdinal = ordinal;
    sync({ snap: seek });
    // A chunk-boundary advance (and every seek) toggles content-visibility on the
    // chunks entering / leaving the kept-rendered window, and the browser swaps
    // their reserved estimate for a real height ASYNCHRONOUSLY — see settle().
    // In-chunk advances toggle nothing, so the per-keystroke hot path is
    // untouched.
    if (seek || chunk !== lastChunk) {
      lastChunk = chunk;
      settle(seek);
    }
  });

  // Re-fit when the file changes (its widest code line — and so the needed scale
  // — changes); the ResizeObserver below doesn't fire because the root width is
  // unchanged. Defer to the next frame so the new lines have laid out.
  createEffect(
    on(
      () => props.file,
      () => {
        // A different file is never a typing step — the caret must not glide
        // across the screen to its landing position. Runs synchronously on
        // setFileData, i.e. before the opened state's placement sync, so both
        // that placement and the deferred fit() re-measure land inside the
        // snap window.
        snapCaret();
        requestAnimationFrame(() => fit());
      },
      { defer: true },
    ),
  );

  onMount(() => {
    const vp = viewportEl();
    // Recompute once layout is actually known (initial size + any later
    // resize). This fits + centers the FIRST line at load — regardless of when
    // the flex layout resolves the viewport's size.
    const ro = new ResizeObserver(() => {
      // Resize/sidebar-toggle/font-refit re-measures reposition the caret
      // without typing — snap, don't ease. A live drag keeps re-arming the
      // window, so the caret never glides mid-resize.
      snapCaret();
      measureVisibleHeight();
      fit();
      // Defer sync one frame: fit() writes fontSize as an async signal, and the
      // column re-wraps to the new width, so the line hasn't re-laid-out yet — a
      // synchronous measure would read the active char's stale (pre-rewrap) row.
      // In the wrap regime the font is pinned at MIN_FONT_PX, so the signal-driven
      // sync effect may not re-fire to correct it. rAF measures after layout.
      requestAnimationFrame(() => sync());
    });
    if (vp !== undefined) ro.observe(vp);
    // Layout-change-driven re-sync. A chunk's reserved estimate is replaced by
    // its real laid-out height ASYNCHRONOUSLY, after the sync() that placed the
    // caret from the pre-relayout offsetTop — and everything below it shifts,
    // sliding the active char out from under the (stationary) caret. That swap
    // always changes the COLUMN's height and never the VIEWPORT's, so the column
    // is the box to watch, and watching it catches every such relayout instead
    // of guessing how many frames one takes.
    //
    // Cannot feed back: sync() writes only a `transform` on the layer and on the
    // out-of-flow caret overlay, neither of which is part of the column's layout
    // box (ResizeObserver reports layout boxes, not visual ones). It also
    // deliberately does not call fit() — the font write belongs to the viewport
    // observer above, and re-entering it here would couple two convergence
    // loops. And it does not fire per keystroke: typing only swaps classes
    // (color/opacity, paint-only) and inserts a zero-advance U+2060 marker.
    const colRo = new ResizeObserver(() => {
      // RO callbacks are delivered after layout and before paint, so this lands
      // in the SAME frame as the height change. A correction is not a typing
      // step, so it snaps.
      snapCaret();
      sync({ snap: true });
    });
    const col = columnEl();
    if (col !== undefined) colRo.observe(col);
    // Arm the caret-glide enable through the same snap window every other
    // disruption uses (rather than a direct set in the double-rAF below): the
    // RO's initial callback and the mount-time placements each re-arm it, so
    // there is exactly one enable path and it always lands AFTER the last
    // mount-time placement — a direct enable could race the RO's deferred
    // sync and let the first-load placement glide.
    snapCaret();
    // Scrolling the (content-driven) page changes the viewport's distance below
    // the fold, so refresh the cached visible height — the next sync() (next
    // keystroke / line advance) picks it up. Passive: read-only, never blocks
    // the scroll. Deliberately does NOT re-center mid-scroll.
    const onScroll = (): void => measureVisibleHeight();
    window.addEventListener("scroll", onScroll, { passive: true });
    onCleanup(() => {
      ro.disconnect();
      colRo.disconnect();
      window.removeEventListener("scroll", onScroll);
      if (typingTimer !== undefined) clearTimeout(typingTimer);
      if (settleRaf !== undefined) cancelAnimationFrame(settleRaf);
      if (caretSnapRaf !== undefined) cancelAnimationFrame(caretSnapRaf);
    });
    // Fit + center instantly first, then enable the transition for later moves.
    requestAnimationFrame(() =>
      requestAnimationFrame(() => {
        measureVisibleHeight();
        fit();
        sync();
        setAnimate(true);
        // Caret glide enables via the snapCaret() chain armed above (re-armed
        // by the RO's initial callback), never directly here — see onMount.
      }),
    );
  });

  return (
    <div
      ref={setViewportEl}
      class="relative h-full w-full overflow-hidden font-mono"
      style={{
        "font-size": `${fontSize()}px`,
      }}
    >
      {/* transform layer: full width, carries the vertical-centering translateY */}
      <div
        // Stable hook for the centering layer. Used by the verification script.
        data-scroll-layer=""
        class={cn(
          "absolute inset-x-0 top-0",
          // No `will-change` here, by design. Toggling `will-change-transform` per
          // slide created and destroyed a compositing layer on EVERY line advance,
          // churning the layer tree (Layerize cost). A PERMANENT will-change is
          // worse — it routes every keystroke's active-char repaint through a
          // slower compositing path. Modern Chrome composites this transform
          // transition on its own (it's promoted for the duration of the running
          // animation and dropped afterwards) without an explicit hint, so the
          // slide stays smooth with zero per-keystroke or per-advance layer churn.
          animate() ? "transition-transform" : "transition-none",
        )}
        style={{
          transform: `translateY(${offset()}px)`,
          // Adaptive, snappy slide (duration set per-jump in sync(); instant at
          // mount via animate()===false). cubic-bezier ≈ easeOutQuint: covers most
          // of the distance up front then settles, so it reads as snappy, not a
          // long glide.
          "transition-duration": animate() ? `${glideMs()}ms` : "0ms",
          "transition-timing-function": "cubic-bezier(0.22, 1, 0.36, 1)",
        }}
      >
        {/* code column: full available width, LEFT-aligned (w-full, no mx-auto) —
            lines start at the left and short lines leave empty space on the right.
            The auto-fit font (set by fit) keeps the widest line within this width.
            gap-0.5 == the per-line gap inside CodeChunkView, so chunk boundaries
            add NO extra vertical space (the file reads as one continuous source;
            chunks stay logical completion units, just not spaced out). em padding
            so the gutter scales with the auto-fit font. */}
        <div ref={setColumnEl} class="flex w-full flex-col gap-0.5 px-[1.5em]">
          {/* Hidden single-char probe: gives fit() the monospace advance width at
              the current font without depending on rendered (wrapping) line
              widths. Absolute + invisible so it's out of the flex flow. */}
          <span
            data-char-probe=""
            aria-hidden="true"
            class="invisible absolute font-mono"
          >
            0
          </span>
          <For each={props.file.chunks}>
            {(chunk, i) => (
              <div
                class="flex flex-col"
                // On large files, let the browser skip render work for chunks
                // that aren't near the viewport while reserving their height. The
                // active chunk (± KEEP_RENDERED_CHUNKS) is exempted: a skipped chunk
                // does NOT lay out its descendants, so a skipped active chunk would
                // report offsetTop≈0 and break caret/centering on resume. The
                // intrinsic-size fallback is a line-count estimate used only until a
                // chunk has rendered once; `auto` then remembers the real size.
                // No-op below the threshold.
                style={
                  virtualize() &&
                  Math.abs(i() - props.state.activeChunkIndex) >
                    KEEP_RENDERED_CHUNKS
                    ? {
                        "content-visibility": "auto",
                        "contain-intrinsic-block-size": `auto ${Math.round(
                          fontSize() *
                            ROW_PX_PER_EM *
                            (chunk.lines.length +
                              (chunk.docComment?.length ?? 0)),
                        )}px`,
                      }
                    : undefined
                }
              >
                <CodeChunkView
                  chunk={chunk}
                  chunkIndex={i()}
                  lineNumberBase={lineNumberBases()[i()] ?? 0}
                  state={props.state}
                />
              </div>
            )}
          </For>
        </div>
        {/* Overlay caret: a direct child of the transform layer (so it rides the
            centering translateY with the code) but OUT of the text flow, so it
            never affects wrapping. Positioned from the measured active char via
            sync(); height is font-derived (~1.25em). Styled per the caretStyle
            config (line/block/outline/underline) and glides between typing
            positions per the smoothCaret config (CSS transition on transform,
            compositor-only). */}
        <Show when={caretGeom()}>
          {(g) => (
            <span
              aria-hidden="true"
              // Positioned with `transform` (NOT left/top) so each keystroke's
              // caret move is a COMPOSITE-only write that doesn't dirty layout —
              // otherwise writing left/top here would invalidate layout and force
              // the NEXT keystroke's offset reads in sync() to flush a reflow. The
              // own translate composes with the parent layer's centering translateY
              // (transforms multiply down the tree); the blink animates opacity
              // only, so it never contends with this transform.
              class={cn(
                "pointer-events-none absolute top-0 left-0",
                // Style variants (config caretStyle; "off" and hidden legacy
                // styles render as the line — see caretVariant). block/outline
                // sit BEHIND the glyph (master parity: z-index −1) so the
                // letter stays visible through the fill; the full-width
                // variants also transition width (master animates it too) —
                // the line's width is static so transform alone suffices.
                caretVariant() === "line" &&
                  "w-[2px] rounded-full bg-caret transition-transform",
                caretVariant() === "block" &&
                  "-z-10 rounded-[0.05em] bg-caret transition-[transform,width]",
                caretVariant() === "outline" &&
                  "-z-10 rounded-[0.05em] border-[0.05em] border-caret transition-[transform,width]",
                caretVariant() === "underline" &&
                  "rounded-full bg-caret transition-[transform,width]",
                "motion-reduce:transition-none",
                // Blink ONLY when idle. A steady typist sees a SOLID caret: the
                // perpetual opacity blink would otherwise force a paint every vsync
                // on top of the per-keystroke paints. While typing, isTyping() is
                // true so the animation class is dropped and opacity is pinned to 1
                // (below); ~900ms after the last keystroke it flips back to blink.
                // Master parity: smooth caret off → hard square-wave blink; the
                // outline style never blinks at all. Both class literals stay
                // verbatim for Tailwind's scanner.
                caretVariant() !== "outline" &&
                  !isTyping() &&
                  (getConfig.smoothCaret === "off"
                    ? "motion-safe:animate-[caretFlashHard_1s_infinite]"
                    : "motion-safe:animate-[caretFlashSmooth_1s_infinite]"),
              )}
              style={{
                transform: `translate(${
                  // The line variant straddles the boundary before the char
                  // (the historical −1 nudge); full-width variants align to
                  // the cell's left edge exactly.
                  caretVariant() === "line" ? g().left - 1 : g().left
                }px, ${
                  // Underline: a thin bar at the bottom of the caret cell.
                  caretVariant() === "underline"
                    ? g().top + g().height
                    : g().top
                }px)`,
                height:
                  caretVariant() === "underline"
                    ? `${fontSize() * 0.1}px`
                    : `${g().height}px`,
                width: caretVariant() === "line" ? undefined : `${g().width}px`,
                // Glide between typing positions per the smoothCaret setting;
                // 0ms inside a snap window (mount/file switch/resize/seek) or
                // when the setting is off. Row moves reuse the scroll layer's
                // duration + curve so both transitions cancel and the caret
                // stays pinned to the anchored row (see rowMoved).
                "transition-duration": `${caretDurMs()}ms`,
                "transition-timing-function": "cubic-bezier(0.22, 1, 0.36, 1)",
                // Solid (visible) while typing — no animation is driving opacity
                // then; when idle, leave opacity to the blink animation. The
                // outline variant never blinks, so it's pinned visible.
                opacity:
                  caretVariant() === "outline" || isTyping() ? 1 : undefined,
              }}
            ></span>
          )}
        </Show>
      </div>
      {/* Soft edge fade as background-gradient overlays (NOT a content mask — see
          the EDGE_FADE note up top): the top dissolves completed code into the
          page bg behind the file tab, the bottom fades upcoming code in.
          pointer-events-none so they never intercept clicks; z-10 to sit above the
          code + caret at the very edges, exactly as the old mask did. */}
      <div class="pointer-events-none absolute inset-x-0 top-0 z-10 h-[9%] bg-gradient-to-b from-bg to-transparent"></div>
      <div class="pointer-events-none absolute inset-x-0 bottom-0 z-10 h-[16%] bg-gradient-to-t from-bg to-transparent"></div>
      {/* Skip-line button: docked at the right edge, vertically level with the
          active line (it sits at the centering anchor — see measureVisibleHeight).
          Subtle at rest so it never competes with the code; full opacity + the
          shortcut hint on hover. A sibling of the pointer-events-none overlays,
          so it stays clickable; z-20 to sit above the edge fades. mousedown is
          swallowed so a click neither steals focus nor starts a selection. */}
      <Show when={props.onSkipLine !== undefined && !props.state.done}>
        <button
          type="button"
          style={{ top: `${anchorY()}px` }}
          class="absolute right-3 z-20 flex -translate-y-1/2 cursor-pointer items-center gap-1.5 rounded-md bg-sub-alt/60 px-2 py-1 text-[0.65em] text-sub opacity-40 transition-opacity hover:text-text hover:opacity-100"
          aria-label="Skip this line"
          onMouseDown={(e) => e.preventDefault()}
          onClick={() => props.onSkipLine?.()}
        >
          <Fa icon="fa-forward" fixedWidth />
          <span>skip line</span>
          {/* Always-visible shortcut hint; Mod resolves to the detected
              platform's modifier (cmd on mac, ctrl elsewhere). */}
          <span class="text-sub">
            (<Kbd hotkey="Mod+Enter" />)
          </span>
        </button>
      </Show>
    </div>
  );
}
