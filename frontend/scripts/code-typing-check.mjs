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
import { createRequire } from "node:module";
const require = createRequire(import.meta.url);
const { chromium } = require("playwright");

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
console.log(
  `${PASS(errors.length === 0)}  console clean (${errors.length} errors)`,
);
if (errors.length) console.log(errors.join("\n"));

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
  !resumePrecondition ||
  !resumeCaretVisible ||
  !resumeActiveCharRendered ||
  !resumeCaretCentered ||
  !resumeTypingAdvances ||
  errors.length > 0;
process.exit(fail ? 1 : 0);
