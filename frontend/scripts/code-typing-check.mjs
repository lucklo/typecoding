// SPDX-License-Identifier: AGPL-3.0-only
// Browser verification for the code-typing trainer's input path.
// Drives real Chrome via Playwright against the dev server and measures:
//   1) per-keystroke latency (the synchronous keydown->render cost),
//   2) whether the teleprompter content "jumps" vertically on the first
//      keystroke (transform must stay stable for an in-line advance),
//   3) whether the caret element is actually visible (non-zero height) and
//      advances as characters are typed,
//   4) console errors throughout,
//   5) RESUME of a started, virtualized (>80-line) file: a resumed active chunk
//      starts off-screen, and CSS `content-visibility: auto` must NOT skip it —
//      otherwise the active char measures offsetTop≈0, centering/caret deadlock
//      and the file becomes un-typeable. Regression guard for that bug.
//
// Usage: node scripts/code-typing-check.mjs [baseUrl]
// Resolve Playwright from the monorepo's hoisted node_modules (not a direct dep here).
import { loadPlaywright } from "./load-playwright.mjs";
const { chromium } = loadPlaywright();

const baseUrl = (process.argv[2] ?? "http://localhost:3000").replace(/\/$/, "");

const IGNORE = [
  /recaptcha/i,
  /firebase/i,
  /localhost:5005/i,
  /net::ERR_CONNECTION_REFUSED/i,
  /Failed to load resource/i,
  /configuration/i,
  /favicon/i,
  /google.*ad/i,
  /gpt/i,
  /created outside a `createRoot`/i,
  /cleanups created outside/i,
];
const ignored = (t) => IGNORE.some((re) => re.test(t));

const browser = await chromium.launch({ channel: "chrome", headless: true });
const page = await browser.newPage();
// The caret now GLIDES between typing positions (CSS transition on transform,
// duration per the smoothCaret config — on by default). The sweeps below assert
// caret↔char geometry immediately after dispatch, which is only meaningful when
// the caret moves instantly — so pin smoothCaret off for the whole run (the
// animation itself is spot-checked via computed style right after load).
// The pin is suspendable (marker "__pinSmoothOff" = "0") so the caret-config
// phase below can probe the ON states and the style variants with real configs.
await page.addInitScript(() => {
  if (localStorage.getItem("__pinSmoothOff") !== "0") {
    const cur = JSON.parse(localStorage.getItem("config") ?? "{}");
    localStorage.setItem(
      "config",
      JSON.stringify({ ...cur, smoothCaret: "off" }),
    );
  }
});
const errors = [];
page.on("console", (msg) => {
  const t = `${msg.type()}: ${msg.text()}`;
  if ((msg.type() === "error" || msg.type() === "warning") && !ignored(t)) {
    errors.push(t);
  }
});
page.on("pageerror", (err) => {
  const t = `pageerror: ${err.message}`;
  if (!ignored(t)) errors.push(t);
});

await page.goto(`${baseUrl}/code`, {
  waitUntil: "networkidle",
  timeout: 20000,
});
// Wait for the engine to be ready: the caret only renders once state exists.
await page.waitForSelector('#pageCode [class*="bg-caret"]', { timeout: 15000 });
// Let the mount-time centering + animate-gate settle (double rAF).
await page.waitForTimeout(400);

// Smooth-caret wiring spot-check: with smoothCaret pinned "off" (init script),
// the caret span must have a 0s transform transition and — while idle — the
// HARD square-wave blink (caretFlashHard), matching upstream's off behavior.
const caretConfigProbe = await page.evaluate(() => {
  const c = document.querySelector('#pageCode [class*="bg-caret"]');
  if (!c) return null;
  const cs = getComputedStyle(c);
  return {
    transitionDuration: cs.transitionDuration,
    animationName: cs.animationName,
  };
});

// Positive coverage of the smooth-caret ON states and the caretStyle variants:
// suspend the off-pin, reload with each config, and assert the caret span's
// computed style. Catches a regression that silently loses the glide for the
// shipped default (smoothCaret "medium") or breaks a style variant — states
// the off-pinned sweeps below structurally never exercise.
const CARET_SEL =
  '#pageCode [class*="bg-caret"], #pageCode [class*="border-caret"]';
const caretVariantProbes = {};
for (const [name, cfg] of [
  ["medium-line", { smoothCaret: "medium", caretStyle: "default" }],
  ["block", { smoothCaret: "medium", caretStyle: "block" }],
  ["underline", { smoothCaret: "fast", caretStyle: "underline" }],
  ["outline", { smoothCaret: "slow", caretStyle: "outline" }],
]) {
  await page.evaluate((c) => {
    localStorage.setItem("__pinSmoothOff", "0");
    const cur = JSON.parse(localStorage.getItem("config") ?? "{}");
    localStorage.setItem("config", JSON.stringify({ ...cur, ...c }));
  }, cfg);
  await page.reload({ waitUntil: "networkidle", timeout: 20000 });
  await page.waitForSelector(CARET_SEL, { timeout: 15000 });
  await page.waitForTimeout(500); // mount snap window + idle-blink settle
  caretVariantProbes[name] = await page.evaluate((sel) => {
    const c = document.querySelector(sel);
    if (!c) return null;
    const cs = getComputedStyle(c);
    const r = c.getBoundingClientRect();
    return {
      transitionDuration: cs.transitionDuration.split(",")[0].trim(),
      animationName: cs.animationName,
      width: Math.round(r.width * 10) / 10,
      height: Math.round(r.height * 10) / 10,
      zIndex: cs.zIndex,
      border: cs.borderTopWidth,
      bg: cs.backgroundColor,
    };
  }, CARET_SEL);
}
// Restore the off-pin for the geometry sweeps and re-arm it on this profile.
await page.evaluate(() => {
  localStorage.removeItem("__pinSmoothOff");
  const cur = JSON.parse(localStorage.getItem("config") ?? "{}");
  localStorage.setItem(
    "config",
    JSON.stringify({ ...cur, smoothCaret: "off", caretStyle: "default" }),
  );
});
await page.reload({ waitUntil: "networkidle", timeout: 20000 });
await page.waitForSelector('#pageCode [class*="bg-caret"]', { timeout: 15000 });
await page.waitForTimeout(400);

const report = await page.evaluate(async () => {
  const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
  // The centering layer carries the translateY. will-change is now gated to
  // active slides, so select it by its stable data hook, not the will-change class.
  const wrap = document.querySelector("#pageCode [data-scroll-layer]");
  const transformOf = () => (wrap ? wrap.style.transform : "n/a");

  // The next char to type is the span tagged [data-active-char]. The caret is
  // now an out-of-flow overlay (a direct child of the transform layer), NOT an
  // inline sibling of the chars, so the old caret.nextElementSibling probe found
  // nothing and typed zero keys. End-of-line is when no [data-active-char] exists
  // but the [data-active-char-end] marker does.
  const nextExpected = () => {
    const span = document.querySelector("#pageCode [data-active-char]");
    if (!span) return null; // caret at end of line (or no active char yet)
    const raw = span.textContent ?? "";
    // tab glyph: an icon child with only whitespace text
    if (span.children.length > 0 && raw.trim() === "") {
      return { key: "Tab" };
    }
    const text = raw.replace(/\s+$/, "");
    return { key: text.length > 0 ? text[0] : " " };
  };

  const caretRect = () => {
    const caret = document.querySelector('#pageCode [class*="bg-caret"]');
    if (!caret) return { present: false, height: 0, top: 0, left: 0 };
    const r = caret.getBoundingClientRect();
    return { present: true, height: r.height, top: r.top, left: r.left };
  };

  const dispatch = (key) => {
    const t0 = performance.now();
    window.dispatchEvent(
      new KeyboardEvent("keydown", { key, bubbles: true, cancelable: true }),
    );
    // Force layout so any synchronous DOM work is fully realized in the timing.
    void document.body.getBoundingClientRect();
    return performance.now() - t0;
  };

  const centeredAtLoad = transformOf();
  const caretBefore = caretRect();
  const transformBeforeFirst = transformOf();

  const timings = [];
  let firstKeyTransformAfter = null;
  let advancedLine = false;
  let lastTop = caretBefore.top;
  let enters = 0;
  let typed = 0;
  // Enter-to-advance verification (captured at the first end-of-line):
  let lineCompleteNoAutoAdvance = null; // line finished but caret stayed put
  let enterAdvanced = null; // Enter then moved the caret to a new line
  let checkedFirstLine = false;
  // End-of-line caret VERTICAL stability (the bug under test): when the line
  // completes, the measured caret anchor switches from the last char span to the
  // end-of-line marker. If the marker's box geometry differs, the caret hops a
  // few px up. Captured at the first line completion: |caretTop(end) - caretTop(
  // on last char)| — must be ~0 (same visual row).
  let endOfLineCaretTopDelta = null;

  for (let i = 0; i < 80; i++) {
    const exp = nextExpected();
    if (exp === null) {
      // Caret at end of line: lines no longer auto-advance — press Enter.
      const topAtLineEnd = caretRect().top;
      if (!checkedFirstLine) {
        // we just finished typing a line; the caret must NOT have jumped lines
        lineCompleteNoAutoAdvance = Math.abs(topAtLineEnd - lastTop) <= 8;
      }
      dispatch("Enter");
      await sleep(0);
      if (!checkedFirstLine) {
        enterAdvanced = Math.abs(caretRect().top - topAtLineEnd) > 8;
        checkedFirstLine = true;
      }
      enters += 1;
      if (enters > 3) break; // safety: nothing left to advance into (done)
      continue;
    }
    enters = 0;
    // caret top while it sits on the char we're about to type (the last char of
    // the line, if this keystroke completes it)
    const topBefore = caretRect().top;
    const ms = dispatch(exp.key);
    timings.push(Math.round(ms * 100) / 100);
    if (typed === 0) firstKeyTransformAfter = transformOf();
    typed += 1;
    // detect the caret moving to a visibly different line (teleprompter follow)
    const r = caretRect();
    // If this keystroke completed the line, the caret just moved from the last
    // char to the end-of-line marker — same row, so its top must be unchanged.
    if (endOfLineCaretTopDelta === null && nextExpected() === null) {
      endOfLineCaretTopDelta =
        Math.round(Math.abs(r.top - topBefore) * 100) / 100;
    }
    if (Math.abs(r.top - lastTop) > 8) advancedLine = true;
    lastTop = r.top;
    await sleep(0);
  }

  const caretAfter = caretRect();
  const sum = timings.reduce((a, b) => a + b, 0);

  return {
    centeredAtLoad,
    transformBeforeFirst,
    firstKeyTransformAfter,
    transformAfterBurst: transformOf(),
    caretBefore,
    caretAfter,
    caretAdvancedWithinLine: Math.abs(caretAfter.left - caretBefore.left) > 2,
    teleprompterFollowedLineAdvance: advancedLine,
    lineCompleteNoAutoAdvance,
    enterAdvanced,
    endOfLineCaretTopDelta,
    keystrokes: timings.length,
    perKeystrokeMs: timings,
    avgMs: Math.round((sum / Math.max(1, timings.length)) * 100) / 100,
    maxMs: Math.round(Math.max(...timings, 0) * 100) / 100,
  };
});

// ---------------------------------------------------------------------------
// Phase 1.5 — CARET ↔ ACTIVE-LINE ALIGNMENT SWEEP.
// The teleprompter caret is an out-of-flow overlay positioned from a single
// measurement of the active char (sync(), CodeView.tsx:262-308). That coupling is
// easy to break (a stale offsetTop after a line advance lands the caret a row off).
// This sweep types through a long run — line ends, comment/blank clusters, chunk
// boundaries — and after EVERY keystroke and EVERY Enter asserts the caret's
// vertical CENTER coincides with the active target's row center. The target is the
// [data-active-char] span, or [data-active-char-end] at line end (the SAME element
// sync() drives the caret from). Both the caret and the target descend from the
// one [data-scroll-layer], so the centering translateY cancels in the delta and
// the invariant holds at every frame of the glide. We anchor on the CHAR row, NOT
// the [data-active-line] block, so it stays correct for wrapped lines (the block
// center is not the caret's visual row).
//
// Each line advance is measured TWICE:
//   • "immediate" — right after the Enter dispatch. sync() is synchronous and
//     nothing re-syncs until the next keystroke, so this is exactly what the user
//     sees after pressing Enter; a full-row delta here is the "caret one line down
//     after Enter" bug.
//   • "settled" — after 2 rAF (past any ResizeObserver deferred re-sync). The idle
//     resting state; the tight regression gate.
// Defined as a page function so the same sweep runs at normal AND narrow (wrapping)
// viewports with no duplicated logic.
const caretSweep = async ({ maxIter }) => {
  const rAF = () => new Promise((r) => requestAnimationFrame(() => r()));
  const q = (s) => document.querySelector(`#pageCode ${s}`);
  const activeChar = () => q("[data-active-line] [data-active-char]");
  const activeEnd = () => q("[data-active-line] [data-active-char-end]");
  const caretEl = () => q('[class*="bg-caret"]');
  const lineEl = () => q("[data-active-line]");
  // caret vs active target: vertical CENTER delta, horizontal delta (the caret
  // straddles the boundary 1px before the char), and whether the target sits on a
  // wrapped continuation row (its top is a row below the active line's own top).
  const probe = () => {
    const c = caretEl();
    const t = activeChar() ?? activeEnd();
    const ln = lineEl();
    if (!c || !t || !ln) return null;
    const cr = c.getBoundingClientRect();
    const tr = t.getBoundingClientRect();
    const lr = ln.getBoundingClientRect();
    return {
      v: cr.top + cr.height / 2 - (tr.top + tr.height / 2),
      h: cr.left - (tr.left - 1),
      cont: tr.top - lr.top > tr.height * 0.6,
    };
  };
  const nextKey = () => {
    const span = activeChar();
    if (!span) return null;
    const raw = span.textContent ?? "";
    // tab glyph: an icon child with only whitespace text
    if (span.children.length > 0 && raw.trim() === "") return "Tab";
    const t = raw.replace(/\s+$/, "");
    return t.length > 0 ? t[0] : " ";
  };
  const send = (key) =>
    window.dispatchEvent(
      new KeyboardEvent("keydown", { key, bubbles: true, cancelable: true }),
    );

  // Wait out the async content-visibility relayout + the caret's chunk-boundary
  // re-sync chase: poll until the caret's own transform is unchanged for 2 frames
  // (or a small cap). The centering GLIDE lives on the layer, not the caret, so the
  // caret transform only moves while sync() re-runs — this detects exactly when the
  // caret has stopped chasing the settling row, without a fixed sleep.
  const settle = async () => {
    const ct = () => caretEl()?.style.transform ?? "";
    let prev = ct();
    let stable = 0;
    for (let f = 0; f < 12; f++) {
      await rAF();
      const cur = ct();
      if (cur === prev) {
        if (++stable >= 2) return;
      } else {
        stable = 0;
        prev = cur;
      }
    }
  };
  const s = {
    keystrokes: 0,
    advances: 0,
    settledSamples: 0,
    missing: 0,
    wrapSamples: 0,
    maxImmediateV: 0, // right after the Enter dispatch
    maxSettledV: 0, // after the row has settled (idle resting state)
    maxSettledH: 0,
    worstImmediate: null,
    worstSettled: null,
  };
  for (let i = 0; i < maxIter; i++) {
    if (!lineEl()) break; // completion screen / no active line → done
    const k = nextKey();
    if (k === null) {
      // line complete → advance to the next line. Measure the caret↔target center
      // delta at TWO points:
      //   imm     — right after dispatch (the synchronous sync placement)
      //   settled — after the row settles = the idle resting state the user sees
      // A persistent gap at `settled` is the "caret one row off after Enter, stays
      // until I type" bug (a chunk-boundary advance whose async relayout shifted the
      // active char out from under the caret).
      send("Enter");
      s.advances++;
      const imm = probe();
      if (imm && Math.abs(imm.v) > s.maxImmediateV) {
        s.maxImmediateV = Math.abs(imm.v);
        s.worstImmediate = { ...imm, i };
      }
      await settle();
      const set = probe();
      if (set) {
        s.settledSamples++;
        if (set.cont) s.wrapSamples++;
        if (Math.abs(set.v) > s.maxSettledV) {
          s.maxSettledV = Math.abs(set.v);
          s.worstSettled = { ...set, i, kind: "advance" };
        }
        if (Math.abs(set.h) > s.maxSettledH) s.maxSettledH = Math.abs(set.h);
      } else {
        s.missing++;
      }
      continue;
    }
    send(k);
    s.keystrokes++;
    // mid-line: sync() is synchronous so the caret placement is final in this same
    // task — read immediately (no rAF) to keep the sweep fast.
    const p = probe();
    if (p) {
      s.settledSamples++;
      if (p.cont) s.wrapSamples++;
      if (Math.abs(p.v) > s.maxSettledV) {
        s.maxSettledV = Math.abs(p.v);
        s.worstSettled = { ...p, i, kind: "midline" };
      }
      if (Math.abs(p.h) > s.maxSettledH) s.maxSettledH = Math.abs(p.h);
    } else {
      s.missing++;
    }
  }
  const r = (n) => Math.round(n * 100) / 100;
  s.maxImmediateV = r(s.maxImmediateV);
  s.maxSettledV = r(s.maxSettledV);
  s.maxSettledH = r(s.maxSettledH);
  return s;
};

// The tiny dev corpus (2 files, ~20 lines) can't exercise many advances, chunk
// boundaries or virtualization — the exact conditions under which the caret's
// single-measurement placement is most likely to land a row off. So we SYNTHESIZE
// a large file by tiling a real sample file's chunks to ~200 lines / many chunks
// and serve it via route interception (the on-disk corpus is untouched), exactly
// like the profiler's --bench mode (code-typing-profile.mjs:201-301). This makes
// the sweep deterministic and independent of corpus size (dev sample OR full/prod).
const SRC_LANG = "php";
const SRC_CB = "carbon";
const BENCH_LINES = 200; // > 80 so chunk virtualization (content-visibility) engages
const cbase = `${baseUrl}/code_sequential/${SRC_LANG}/${SRC_CB}`;
const getJson = async (u) => {
  const res = await fetch(u);
  if (!res.ok) throw new Error(`${res.status} ${u}`);
  return res.json();
};
// Pick the largest sample file in the source codebase as the tile unit.
let src = null;
try {
  const idx = await getJson(`${cbase}/index.json`);
  const spine = await getJson(`${cbase}/${idx.spine}`);
  const entries = Array.isArray(spine) ? spine : (spine.files ?? []);
  for (const e of entries.slice(0, 60)) {
    const fileId = e.fileId ?? e.id;
    if (!fileId) continue;
    try {
      const f = await getJson(`${cbase}/files/${fileId}.json`);
      const lines = (f.chunks ?? []).reduce(
        (n, c) => n + (c.lines ?? []).length,
        0,
      );
      if (src === null || lines > src.lines) src = { fileId, lines, file: f };
    } catch {
      /* skip unreadable */
    }
  }
} catch (e) {
  console.error(
    `caret sweep: could not read ${SRC_LANG}/${SRC_CB} corpus — ${e}`,
  );
}

let caretNormal = null;
let caretNarrow = null;
if (src !== null && src.lines > 0) {
  // Tile the source chunks until we span ~BENCH_LINES lines (mirrors profiler).
  const srcChunks = src.file.chunks ?? [];
  const copies = Math.max(1, Math.ceil(BENCH_LINES / (src.lines || 1)));
  const chunks = [];
  let order = 0;
  let tokens = 0;
  let codeLines = 0;
  let totalLines = 0;
  // Prepend a chunk of deliberately LONG lines so the narrow-viewport sweep is
  // guaranteed to soft-wrap (the short sample lines fit even at MIN_FONT_PX). Each
  // long line is assembled from REAL typeable segments of the source (real
  // tokenTypes/tokens), so it types + tokenizes like any code line — no synthetic
  // edge cases. Being the widest line it just pins the auto-fit font a little
  // smaller; the caret invariant is scale-independent.
  const realSegs = [];
  for (const ch of srcChunks) {
    for (const ln of ch.lines ?? []) {
      if (!ln.hasCode) continue;
      for (const sg of ln.segments ?? []) {
        if (sg.typeable && (sg.text ?? "").trim().length > 0) realSegs.push(sg);
      }
    }
  }
  if (realSegs.length > 0) {
    const longLine = () => {
      const segs = [];
      let len = 0;
      let toks = 0;
      // CLONE each segment — Solid's <For> keys rows by reference, so reused
      // references in the same line break rendering (the caret never mounts).
      for (let k = 0; len < 90; k++) {
        const sg = realSegs[k % realSegs.length];
        segs.push({ ...sg });
        len += (sg.text ?? "").length;
        toks += sg.tokens ?? 0;
      }
      return {
        typeable: true,
        hasCode: true,
        tokenCount: toks,
        segments: segs,
      };
    };
    const wrapLines = [longLine(), longLine()];
    totalLines += wrapLines.length;
    codeLines += wrapLines.length;
    for (const ln of wrapLines) tokens += ln.tokenCount;
    // Base on a real chunk so any chunk-level fields the renderer reads are present.
    chunks.push({
      ...srcChunks[0],
      docComment: undefined,
      id: `${src.fileId}::wrap`,
      order,
      lines: wrapLines,
    });
    order++;
  }
  for (let c = 0; c < copies; c++) {
    for (const ch of srcChunks) {
      const lines = ch.lines ?? [];
      totalLines += lines.length;
      for (const ln of lines) {
        if (ln.hasCode) codeLines++;
        tokens += ln.tokenCount ?? 0;
      }
      chunks.push({ ...ch, id: `${src.fileId}::c${order}`, order, lines });
      order++;
    }
  }
  const spineName = "bench.spine.json";
  const fileJson = {
    order: 1,
    fileId: src.fileId,
    original: src.file.original ?? {
      path: "bench",
      repo: "bench",
      commit: "BENCH",
    },
    license: src.file.license ?? "bench",
    length: { tokens, codeLines, totalLines },
    chunks,
  };
  const indexJson = {
    version: 1,
    language: SRC_LANG,
    codebase: SRC_CB,
    repo: "bench",
    commit: "BENCH",
    license: "bench",
    totals: { tokens, codeLines, files: 1 },
    spine: spineName,
  };
  const spineJson = [{ order: 1, fileId: src.fileId, path: "bench" }];
  console.log(
    `caret sweep: synthetic ${SRC_LANG}/${SRC_CB} file tiled x${copies} -> ${totalLines} lines, ${chunks.length} chunks`,
  );

  // Intercept the three fetches loadProject makes for this codebase.
  const b = `**/code_sequential/${SRC_LANG}/${SRC_CB}`;
  const fulfillJson = (route, obj) =>
    route.fulfill({
      contentType: "application/json",
      body: JSON.stringify(obj),
    });
  await page.route(`${b}/index.json`, (r) => fulfillJson(r, indexJson));
  await page.route(`${b}/${spineName}`, (r) => fulfillJson(r, spineJson));
  await page.route(`${b}/files/${src.fileId}.json`, (r) =>
    fulfillJson(r, fileJson),
  );

  // Pin the synthetic file as the project + queue head (fresh, so it opens at
  // chunk 0), then reload so loadProject fetches it through the routes above.
  await page.evaluate(
    ({ lang, cb, fileId }) => {
      localStorage.setItem(
        "codeLastProject",
        JSON.stringify({ language: lang, codebase: cb }),
      );
      localStorage.setItem(
        `codeQueue_${lang}_${cb}`,
        JSON.stringify({ language: lang, codebase: cb, fileIds: [fileId] }),
      );
      localStorage.setItem(
        `codeProgress_${lang}_${cb}`,
        JSON.stringify({ language: lang, codebase: cb, files: {} }),
      );
    },
    { lang: SRC_LANG, cb: SRC_CB, fileId: src.fileId },
  );
  await page.reload({ waitUntil: "networkidle", timeout: 20000 });
  await page.waitForSelector('#pageCode [class*="bg-caret"]', {
    timeout: 15000,
  });
  await page.waitForTimeout(450); // mount centering + fit + deferred sync settle

  // Main sweep: full file at the normal viewport — many advances, chunk boundaries
  // and (>80 lines) virtualization.
  caretNormal = await page.evaluate(caretSweep, { maxIter: 1600 });

  // Wrapped-line coverage: shrink the viewport so the (injected) long first line
  // soft-wraps, and sweep again — as the caret descends continuation rows it must
  // stay centered on ITS row, not the line block. The resize also exercises the
  // ResizeObserver deferred re-sync (CodeView.tsx:346-355). RESET progress first:
  // the normal sweep persisted its typed progress to localStorage, so without this
  // the reload would RESUME past the wrap chunk (chunk 0) and never re-type it.
  await page.evaluate(
    ({ lang, cb }) => {
      localStorage.setItem(
        `codeProgress_${lang}_${cb}`,
        JSON.stringify({ language: lang, codebase: cb, files: {} }),
      );
    },
    { lang: SRC_LANG, cb: SRC_CB },
  );
  await page.setViewportSize({ width: 300, height: 820 });
  await page.reload({ waitUntil: "networkidle", timeout: 20000 });
  await page
    .waitForSelector('#pageCode [class*="bg-caret"]', { timeout: 15000 })
    .catch(() => undefined);
  await page.waitForTimeout(500);
  caretNarrow = await page.evaluate(caretSweep, { maxIter: 400 });

  // Restore for Phase 2 and stop intercepting so its real-corpus fetches pass through.
  await page.setViewportSize({ width: 1280, height: 720 });
  await page.unroute(`${b}/index.json`);
  await page.unroute(`${b}/${spineName}`);
  await page.unroute(`${b}/files/${src.fileId}.json`);
  await page.waitForTimeout(200);
}
// Empty fallback so verdicts below never dereference null.
const EMPTY_SWEEP = {
  keystrokes: 0,
  advances: 0,
  settledSamples: 0,
  missing: 0,
  wrapSamples: 0,
  maxImmediateV: 0,
  maxSettledV: 0,
  maxSettledH: 0,
  worstImmediate: null,
  worstSettled: null,
};
caretNormal = caretNormal ?? EMPTY_SWEEP;
caretNarrow = caretNarrow ?? EMPTY_SWEEP;

// ---------------------------------------------------------------------------
// Phase 2 — RESUME a started, virtualized (>80-line) file.
// Pin python/fastapi (its dev sample has large files), find a real >80-line file
// with enough chunks to resume deep into, seed a deep resume cursor + pin it as
// the queue head, reload, and assert the resumed view is usable: caret visible,
// active char at a REAL (non-zero) offsetTop (the direct bug check — a
// content-visibility-skipped active chunk reports ~0), caret centered within the
// viewport, and typing advances. Pre-fix this deadlocks and these all fail.
const LANG = "python";
const CB = "fastapi";

// Pick a real >80-line file (lines>80, >=8 chunks) by enumerating the spine and
// probing file JSONs the same way the app fetches them.
const pick = await page.evaluate(
  async ({ lang, cb }) => {
    const base = `/code_sequential/${lang}/${cb}`;
    const idx = await (await fetch(`${base}/index.json`)).json();
    const spine = await (await fetch(`${base}/${idx.spine}`)).json();
    for (const e of spine.slice(0, 80)) {
      try {
        const f = await (await fetch(`${base}/files/${e.fileId}.json`)).json();
        const chunks = f.chunks ?? [];
        let lines = 0;
        for (const c of chunks) lines += (c.lines ?? []).length;
        if (lines > 80 && chunks.length >= 8) {
          return { fileId: e.fileId, chunks: chunks.length, lines };
        }
      } catch {
        // skip unreadable entries
      }
    }
    return null;
  },
  { lang: LANG, cb: CB },
);

// Resume ~60% into the file so the active chunk is well below the fold at mount.
const resumeChunk = pick ? Math.max(1, Math.floor(pick.chunks * 0.6)) : 0;

let resume = null;
if (pick !== null) {
  // Seed project + a deep resume cursor + the queue head, then reload so
  // loadProject opens this exact file at the deep chunk via the real resume path.
  await page.evaluate(
    ({ lang, cb, fileId, chunk }) => {
      localStorage.setItem(
        "codeLastProject",
        JSON.stringify({ language: lang, codebase: cb }),
      );
      localStorage.setItem(
        `codeProgress_${lang}_${cb}`,
        JSON.stringify({
          language: lang,
          codebase: cb,
          totalTokens: 1,
          totalLines: 1,
          typedTokens: 1,
          typedLines: 1,
          files: {
            [fileId]: {
              tokens: 1,
              lines: 1,
              completed: false,
              chunksCompleted: chunk,
              resumeChunkIndex: chunk,
              totalTokens: 100000,
              totalLines: 100000,
            },
          },
          position: { fileId, chunkIndex: chunk },
        }),
      );
      localStorage.setItem(
        `codeQueue_${lang}_${cb}`,
        JSON.stringify({ language: lang, codebase: cb, fileIds: [fileId] }),
      );
    },
    { lang: LANG, cb: CB, fileId: pick.fileId, chunk: resumeChunk },
  );

  await page.reload({ waitUntil: "networkidle", timeout: 20000 });
  await page
    .waitForSelector('#pageCode [class*="bg-caret"]', { timeout: 15000 })
    .catch(() => undefined);
  // Let the mount-time centering + animate-gate settle (double rAF).
  await page.waitForTimeout(500);

  resume = await page.evaluate(async () => {
    const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
    const activeChar = () =>
      document.querySelector(
        "#pageCode [data-active-line] [data-active-char]",
      ) ??
      document.querySelector(
        "#pageCode [data-active-line] [data-active-char-end]",
      );
    const caret = () => document.querySelector('#pageCode [class*="bg-caret"]');
    const c0 = caret();
    const r0 = c0 ? c0.getBoundingClientRect() : null;
    const ac = activeChar();
    // The bug's fingerprint: a skipped (virtualized) active chunk reports
    // offsetTop≈0 for its descendants; a rendered one reports its real (deep)
    // position in the transform layer.
    const activeCharOffsetTop = ac ? ac.offsetTop : -1;

    // Type the next expected char and confirm the caret advances horizontally.
    const leftBefore = r0 ? r0.left : 0;
    const span = document.querySelector("#pageCode [data-active-char]");
    let key = null;
    if (span) {
      const raw = span.textContent ?? "";
      if (span.children.length > 0 && raw.trim() === "") {
        key = "Tab";
      } else {
        const t = raw.replace(/\s+$/, "");
        key = t.length > 0 ? t[0] : " ";
      }
    }
    if (key !== null) {
      window.dispatchEvent(
        new KeyboardEvent("keydown", { key, bubbles: true, cancelable: true }),
      );
      await sleep(0);
    }
    const c1 = caret();
    const leftAfter = c1 ? c1.getBoundingClientRect().left : leftBefore;

    return {
      caretPresent: c0 !== null,
      caretHeight: r0 ? r0.height : 0,
      caretTop: r0 ? r0.top : -1,
      viewportH: window.innerHeight,
      activeCharOffsetTop,
      caretAdvanced: Math.abs(leftAfter - leftBefore) > 2,
    };
  });
}

await browser.close();

// Verdicts
const PASS = (b) => (b ? "PASS" : "FAIL");
const noJump = report.transformBeforeFirst === report.firstKeyTransformAfter;
const centered =
  report.centeredAtLoad !== "" &&
  report.centeredAtLoad !== "n/a" &&
  report.centeredAtLoad !== "translateY(0px)";
const caretVisible =
  report.caretBefore.present && report.caretBefore.height > 2;
const fast = report.maxMs < 100; // generous; expect single-digit ms post-fix
// end-of-line caret must not hop vertically (<=1.5px tolerates sub-pixel rounding)
const caretStableAtLineEnd =
  report.endOfLineCaretTopDelta !== null &&
  report.endOfLineCaretTopDelta <= 1.5;

// Resume (phase 2) verdicts. The precondition must hold (a big file was found)
// or the check is meaningless — treat a missing precondition as a failure so it
// can't silently pass.
const resumePrecondition = pick !== null && resume !== null;
const resumeCaretVisible =
  resumePrecondition && resume.caretPresent && resume.caretHeight > 2;
// Direct bug check: a virtualized-but-skipped active chunk reports offsetTop≈0.
// A resumed deep chunk that's actually rendered sits hundreds of px down.
const resumeActiveCharRendered =
  resumePrecondition && resume.activeCharOffsetTop > 50;
// Centering worked: the caret landed inside the viewport (not far below the fold
// because the layer failed to translate the deep line up).
const resumeCaretCentered =
  resumePrecondition &&
  resume.caretTop >= 0 &&
  resume.caretTop <= resume.viewportH;
const resumeTypingAdvances = resumePrecondition && resume.caretAdvanced;

console.log(JSON.stringify(report, null, 2));
console.log("\n--- verdicts ---");
console.log(
  `${PASS(fast)}  latency: avg ${report.avgMs}ms, max ${report.maxMs}ms (want max < 100ms)`,
);
console.log(
  `${PASS(caretVisible)}  caret visible: height ${report.caretBefore.height}px`,
);
console.log(
  `${PASS(report.caretAdvancedWithinLine)}  caret advances as you type`,
);
console.log(
  `${PASS(centered)}  active line centered at load (${report.centeredAtLoad})`,
);
console.log(`${PASS(noJump)}  no vertical jump on first keystroke`);
console.log(
  `${PASS(report.teleprompterFollowedLineAdvance)}  teleprompter follows line advance`,
);
console.log(
  `${PASS(report.lineCompleteNoAutoAdvance === true)}  completing a line does NOT auto-advance`,
);
console.log(
  `${PASS(report.enterAdvanced === true)}  Enter advances to the next line`,
);
console.log(
  `${PASS(caretStableAtLineEnd)}  caret stable at line end (top delta ${report.endOfLineCaretTopDelta}px, want <= 1.5)`,
);
// smoothCaret is pinned "off" via init script: the caret must not transition
// (0s) and the idle blink must be the hard square-wave (upstream parity).
const smoothOffHonored =
  caretConfigProbe !== null &&
  caretConfigProbe.transitionDuration.split(",")[0].trim() === "0s";
const hardBlinkHonored =
  caretConfigProbe !== null &&
  caretConfigProbe.animationName.includes("caretFlashHard");
console.log(
  `${PASS(smoothOffHonored)}  smoothCaret=off → no caret transition (duration ${caretConfigProbe?.transitionDuration})`,
);
console.log(
  `${PASS(hardBlinkHonored)}  smoothCaret=off → hard idle blink (animation ${caretConfigProbe?.animationName})`,
);
// ON-state + variant assertions from the caretVariantProbes phase.
const vp = caretVariantProbes;
const glideOnHonored =
  vp["medium-line"]?.transitionDuration === "0.1s" &&
  vp["medium-line"]?.width <= 3 &&
  vp["medium-line"]?.animationName.includes("caretFlashSmooth");
const blockHonored =
  vp["block"]?.transitionDuration === "0.1s" &&
  vp["block"]?.width > 8 && // char-cell width, not the 2px line
  vp["block"]?.zIndex === "-10"; // behind the glyph
const underlineHonored =
  vp["underline"]?.transitionDuration === "0.085s" &&
  vp["underline"]?.width > 8 &&
  vp["underline"]?.height < 6; // thin bar
const outlineHonored =
  vp["outline"]?.transitionDuration === "0.15s" &&
  parseFloat(vp["outline"]?.border ?? "0") > 0 &&
  (vp["outline"]?.bg === "rgba(0, 0, 0, 0)" ||
    vp["outline"]?.bg === "transparent") &&
  vp["outline"]?.animationName === "none"; // outline never blinks
console.log(
  `${PASS(glideOnHonored)}  smoothCaret=medium → 100ms glide + smooth blink (${JSON.stringify(vp["medium-line"])})`,
);
console.log(
  `${PASS(blockHonored)}  caretStyle=block → char-wide, behind glyph (${JSON.stringify(vp["block"])})`,
);
console.log(
  `${PASS(underlineHonored)}  caretStyle=underline → thin char-wide bar, fast glide (${JSON.stringify(vp["underline"])})`,
);
console.log(
  `${PASS(outlineHonored)}  caretStyle=outline → border-only, never blinks, slow glide (${JSON.stringify(vp["outline"])})`,
);
console.log(
  `${PASS(errors.length === 0)}  console clean (${errors.length} errors)`,
);
if (errors.length) console.log(errors.join("\n"));

// Phase 1.5 verdicts — the caret must ride the active line's row.
const V_TOL = 2; // vertical center delta: ~0 by construction, allow offsetTop rounding
const H_TOL = 3; // horizontal straddle (caret.left == target.left - 1)
const ROW_JUMP = 6; // a full-row misplacement is ~30-45px — far past this
const maxSettledV = Math.max(caretNormal.maxSettledV, caretNarrow.maxSettledV);
const maxSettledH = Math.max(caretNormal.maxSettledH, caretNarrow.maxSettledH);
const maxImmediateV = Math.max(
  caretNormal.maxImmediateV,
  caretNarrow.maxImmediateV,
);
const wrapSamples = caretNormal.wrapSamples + caretNarrow.wrapSamples;
// Guard against a vacuous pass: the synthetic file must actually have been typed
// through many lines (advances) and sampled densely.
const caretSweptEnough =
  caretNormal.advances >= 30 && caretNormal.settledSamples >= 150;
const caretAlignedSettled =
  caretSweptEnough && maxSettledV <= V_TOL && maxSettledH <= H_TOL;
const caretAlignedAfterEnter = caretSweptEnough && maxImmediateV <= ROW_JUMP;
// The narrow sweep must actually have descended wrapped continuation rows (the
// caret has to anchor on the char's visual row, not the line block) — else that
// edge case is silently untested.
const caretWrapCovered = caretNarrow.wrapSamples > 0;

console.log("\n--- caret ↔ active-line alignment ---");
console.log(
  JSON.stringify({ normal: caretNormal, narrow: caretNarrow }, null, 2),
);
console.log(
  `${PASS(caretSweptEnough)}  swept enough (${caretNormal.advances} advances, ${caretNormal.settledSamples} samples; want >= 10 / >= 150)`,
);
console.log(
  `${PASS(caretAlignedSettled)}  caret centered on active line — settled (max vΔ ${maxSettledV}px, hΔ ${maxSettledH}px; want vΔ <= ${V_TOL}, hΔ <= ${H_TOL})`,
);
console.log(
  `${PASS(caretAlignedAfterEnter)}  caret on the right row immediately after Enter (max vΔ ${maxImmediateV}px; want <= ${ROW_JUMP})`,
);
console.log(
  `${PASS(caretWrapCovered)}  wrapped-line rows exercised (${wrapSamples} continuation-row samples, narrow sweep ${caretNarrow.wrapSamples})`,
);

console.log("\n--- resume (>80-line file) ---");
console.log(JSON.stringify({ pick, resumeChunk, resume }, null, 2));
console.log(
  `${PASS(resumePrecondition)}  found a >80-line file to resume (${pick ? `${pick.fileId}: ${pick.lines} lines, ${pick.chunks} chunks @ chunk ${resumeChunk}` : "none"})`,
);
console.log(
  `${PASS(resumeCaretVisible)}  resumed caret visible (height ${resume ? resume.caretHeight : "n/a"}px)`,
);
console.log(
  `${PASS(resumeActiveCharRendered)}  resumed active chunk rendered, not skipped (offsetTop ${resume ? resume.activeCharOffsetTop : "n/a"}px, want > 50)`,
);
console.log(
  `${PASS(resumeCaretCentered)}  resumed caret centered in viewport (top ${resume ? resume.caretTop : "n/a"} of ${resume ? resume.viewportH : "n/a"})`,
);
console.log(
  `${PASS(resumeTypingAdvances)}  resumed file is typeable (caret advances)`,
);

const fail =
  !fast ||
  !caretVisible ||
  !report.caretAdvancedWithinLine ||
  !centered ||
  !noJump ||
  report.lineCompleteNoAutoAdvance !== true ||
  report.enterAdvanced !== true ||
  !caretStableAtLineEnd ||
  !smoothOffHonored ||
  !hardBlinkHonored ||
  !glideOnHonored ||
  !blockHonored ||
  !underlineHonored ||
  !outlineHonored ||
  !caretSweptEnough ||
  !caretAlignedSettled ||
  !caretAlignedAfterEnter ||
  !caretWrapCovered ||
  !resumePrecondition ||
  !resumeCaretVisible ||
  !resumeActiveCharRendered ||
  !resumeCaretCentered ||
  !resumeTypingAdvances ||
  errors.length > 0;
process.exit(fail ? 1 : 0);
