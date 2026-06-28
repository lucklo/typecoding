// SPDX-License-Identifier: AGPL-3.0-only
//
// Keystroke performance PROFILER + per-file benchmark for the code-typing trainer.
//
// Unlike code-typing-check.mjs (a pass/fail regression guard that dispatches
// *synthetic* events and times only the JS handler), this drives REAL keystrokes
// via the Chrome DevTools Protocol — trusted events that go through the genuine
// input → INP pipeline — so the paint/composite "presentation tail" is measured,
// not skipped. It reads the in-app profiler (window.__codeProfiler, see
// frontend/src/ts/test/code/profiler.ts) for the per-stage breakdown, correlates
// each keystroke with what was being typed, and reports responsiveness SPIKES.
//
// Usage:
//   node scripts/code-typing-profile.mjs [baseUrl] [flags]
//
// Pick what to type:
//   --list                 List languages/codebases (or files, with --lang/--cb).
//   --lang=X --cb=Y        Select a codebase (cb = codebase).
//   --file=ID              Select a specific file id (from --list). Typed in FULL.
//   --bench=N              Benchmark a SYNTHETIC ~N-line file (tiled from the
//                          selected/largest file) served via route interception —
//                          use this to exercise large-file virtualization/centering
//                          spikes that the tiny dev corpus can't.
//
// Run controls:
//   --cpu=N     CPU throttling rate (1 = none, 4/6 = slow laptop). Default 1.
//   --keys=N    Cap on characters typed. Default 100000 (i.e. the whole file).
//   --delay=ms  Pause between keystrokes (lets frames paint). Default 25.
//   --trace     Capture code-typing-trace.json (open in DevTools Performance).
//   --cpuprofile Capture code-typing.cpuprofile + print top functions by self time.
//   --headed    Run with a visible browser window.
//   --out=DIR   Where to write the report/trace. Default current dir.
//
// Examples:
//   node scripts/code-typing-profile.mjs http://localhost:3000 --list
//   node scripts/code-typing-profile.mjs http://localhost:3000 --lang=php --cb=carbon --list
//   node scripts/code-typing-profile.mjs http://localhost:3000 --lang=php --cb=carbon --file=0001_Strings --trace
//   node scripts/code-typing-profile.mjs http://localhost:3000 --bench=300 --cpu=4 --trace
//
import fs from "node:fs";
import path from "node:path";
import { loadPlaywright } from "./load-playwright.mjs";
const { chromium } = loadPlaywright();

// ---- args -----------------------------------------------------------------
const argv = process.argv.slice(2);
const positional = argv.filter((a) => !a.startsWith("--"));
const baseUrl = (positional[0] ?? "http://localhost:3000").replace(/\/$/, "");
const strFlag = (name, def) => {
  const a = argv.find((x) => x.startsWith(`--${name}=`));
  return a ? a.slice(name.length + 3) : def;
};
const has = (name) => argv.includes(`--${name}`);
// Numeric flag with validation: a non-numeric value falls back to the default
// (and warns) instead of silently becoming NaN and misconfiguring the run.
const numFlag = (name, def, min) => {
  const raw = strFlag(name, undefined);
  if (raw === undefined) return def;
  const n = Number(raw);
  if (!Number.isFinite(n)) {
    console.warn(`warning: --${name}=${raw} is not a number; using ${def}`);
    return def;
  }
  return min !== undefined ? Math.max(min, n) : n;
};

const cpu = numFlag("cpu", 1, 1);
const maxKeys = numFlag("keys", 100000, 1);
const delayMs = numFlag("delay", 25, 0);
const benchLines =
  has("bench") || strFlag("bench", undefined) ? numFlag("bench", 200, 20) : 0;
const doTrace = has("trace");
const doCpu = has("cpuprofile");
const headed = has("headed");
const doList = has("list");
const outDir = strFlag("out", ".");
const selLang = strFlag("lang", undefined);
const selCb = strFlag("cb", strFlag("codebase", undefined));
const selFile = strFlag("file", undefined);

const TRACE_CATS = [
  "blink.user_timing",
  "devtools.timeline",
  "disabled-by-default-devtools.timeline",
  "disabled-by-default-devtools.timeline.frame",
  "toplevel",
  "v8.execute",
  "disabled-by-default-v8.cpu_profiler",
  "latencyInfo",
  "blink",
  "loading",
];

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
  /Auth failed to initialize/i, // backend down in a frontend-only profiling run
];
const ignored = (t) => IGNORE.some((re) => re.test(t));

const pad = (s, n) => String(s).padEnd(n);
const padL = (s, n) => String(s).padStart(n);
const isLocal = /localhost|127\.0\.0\.1/.test(baseUrl);

// ---- corpus helpers (node-side fetch of the static code corpus) ------------
const corpusBase = (lang, cb) => `${baseUrl}/code_sequential/${lang}/${cb}`;
const getJson = async (url) => {
  const res = await fetch(url);
  if (!res.ok) throw new Error(`${res.status} ${url}`);
  return res.json();
};
const listFilesIn = async (lang, cb, limit = 60) => {
  const idx = await getJson(`${corpusBase(lang, cb)}/index.json`);
  const spine = await getJson(`${corpusBase(lang, cb)}/${idx.spine}`);
  const entries = (Array.isArray(spine) ? spine : (spine.files ?? [])).slice(
    0,
    limit,
  );
  const out = [];
  for (const e of entries) {
    const fileId = e.fileId ?? e.id;
    if (!fileId) continue;
    try {
      const f = await getJson(`${corpusBase(lang, cb)}/files/${fileId}.json`);
      let lines = 0;
      const chunks = f.chunks ?? [];
      for (const c of chunks) lines += (c.lines ?? []).length;
      out.push({
        fileId,
        path: f.original?.path ?? e.path ?? "",
        lines,
        chunks: chunks.length,
        file: f,
      });
    } catch {
      /* skip unreadable */
    }
  }
  return { idx, out };
};

// ---- --list mode ----------------------------------------------------------
if (doList) {
  if (selLang && selCb) {
    const { out } = await listFilesIn(selLang, selCb, 200);
    out.sort((a, b) => b.lines - a.lines);
    console.log(`\nfiles in ${selLang}/${selCb} (largest first):`);
    for (const f of out) {
      console.log(
        `  ${padL(f.lines, 5)}L ${padL(f.chunks, 3)}ch  ${pad(f.fileId, 22)} ${f.path}`,
      );
    }
    console.log(
      `\ntype one with:  --lang=${selLang} --cb=${selCb} --file=<id>`,
    );
  } else {
    const catalog = await getJson(`${baseUrl}/code_catalog.json`);
    console.log("\navailable languages / codebases:");
    for (const l of catalog.languages ?? []) {
      const cbs = (l.codebases ?? []).map((c) => c.slug).join(", ");
      console.log(`  ${pad(l.code, 10)} ${cbs}`);
    }
    console.log("\nlist files with:  --lang=<code> --cb=<slug> --list");
  }
  process.exit(0);
}

// ---- resolve the target file ----------------------------------------------
// Default project for a no-arg run / bench source: a present, varied sample.
const lang = selLang ?? "php";
const cb = selCb ?? "carbon";
let target; // { fileId, path, lines, chunks, file }
{
  const { out } = await listFilesIn(lang, cb, 200);
  if (out.length === 0) {
    console.error(`no files found in ${lang}/${cb}`);
    process.exit(1);
  }
  if (selFile) {
    target = out.find((f) => f.fileId === selFile);
    if (!target) {
      console.error(`file ${selFile} not found in ${lang}/${cb}. Try --list.`);
      process.exit(1);
    }
  } else {
    // largest file makes the most interesting benchmark
    out.sort((a, b) => b.lines - a.lines);
    target = out[0];
  }
}

// ---- synthetic large file (bench) -----------------------------------------
// Tile the target file's chunks until it spans ~benchLines lines, so we can
// benchmark large-file behaviour (virtualization kicks in >80 lines) that the
// tiny dev corpus can't show. Served to the page via route interception so the
// on-disk corpus is never touched.
let synthetic = null;
if (benchLines > 0) {
  const src = target.file;
  const srcChunks = src.chunks ?? [];
  const linesPerCopy = target.lines || 1;
  const copies = Math.max(1, Math.ceil(benchLines / linesPerCopy));
  const chunks = [];
  let order = 0;
  let tokens = 0;
  let codeLines = 0;
  let totalLines = 0;
  for (let c = 0; c < copies; c++) {
    for (const ch of srcChunks) {
      const lines = ch.lines ?? [];
      totalLines += lines.length;
      for (const ln of lines) {
        if (ln.hasCode) codeLines++;
        tokens += ln.tokenCount ?? 0;
      }
      chunks.push({
        ...ch,
        id: `${target.fileId}::c${order}`,
        order,
        lines,
      });
      order++;
    }
  }
  const fileJson = {
    order: 1,
    fileId: target.fileId,
    original: src.original ?? {
      path: target.path,
      repo: "bench",
      commit: "BENCH",
    },
    license: src.license ?? "bench",
    length: { tokens, codeLines, totalLines },
    chunks,
  };
  const spineName = "bench.spine.json";
  const spineJson = [{ order: 1, fileId: target.fileId, path: target.path }];
  const indexJson = {
    version: 1,
    language: lang,
    codebase: cb,
    repo: "bench",
    commit: "BENCH",
    license: "bench",
    totals: { tokens, codeLines, files: 1 },
    spine: spineName,
  };
  synthetic = { indexJson, spineJson, spineName, fileJson };
  console.log(
    `bench: synthetic file ${target.fileId} tiled x${copies} -> ${totalLines} lines, ${chunks.length} chunks`,
  );
}

// ---- launch ---------------------------------------------------------------
const browser = await chromium.launch({ channel: "chrome", headless: !headed });
const page = await browser.newPage();
const client = await page.context().newCDPSession(page);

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

if (cpu > 1) await client.send("Emulation.setCPUThrottlingRate", { rate: cpu });

// Route interception for the synthetic bench file (overrides the real corpus
// fetches for this one codebase only).
if (synthetic) {
  const b = `**/code_sequential/${lang}/${cb}`;
  const fulfillJson = (route, obj) =>
    route.fulfill({
      contentType: "application/json",
      body: JSON.stringify(obj),
    });
  await page.route(`${b}/index.json`, (r) =>
    fulfillJson(r, synthetic.indexJson),
  );
  await page.route(`${b}/${synthetic.spineName}`, (r) =>
    fulfillJson(r, synthetic.spineJson),
  );
  await page.route(`${b}/files/${target.fileId}.json`, (r) =>
    fulfillJson(r, synthetic.fileJson),
  );
}

// Seed the project + a fresh queue so loadProject opens our target file at chunk 0.
await page.addInitScript(
  ({ lang, cb, fileId }) => {
    localStorage.setItem(
      "codeLastProject",
      JSON.stringify({ language: lang, codebase: cb }),
    );
    localStorage.setItem(
      `codeQueue_${lang}_${cb}`,
      JSON.stringify({ language: lang, codebase: cb, fileIds: [fileId] }),
    );
    // fresh progress (no resume) so the file starts at its first chunk
    localStorage.setItem(
      `codeProgress_${lang}_${cb}`,
      JSON.stringify({ language: lang, codebase: cb, files: {} }),
    );
  },
  { lang, cb, fileId: target.fileId },
);

// The profiler is DEV-ONLY (gated by import.meta.env.DEV — stripped from prod
// builds), so this harness targets the dev server, where it auto-activates.
// ?profile=1 is harmless/no-op now; kept for clarity of intent.
const url = `${baseUrl}/code${baseUrl.includes("?") ? "&" : "?"}profile=1`;
await page.goto(url, {
  waitUntil: isLocal ? "networkidle" : "domcontentloaded",
  timeout: 30000,
});
await page.waitForSelector('#pageCode [class*="bg-caret"]', { timeout: 20000 });
await page.waitForFunction(() => window.__codeProfiler !== undefined, null, {
  timeout: 10000,
});
await page.waitForTimeout(400);
await page.evaluate(() => {
  window.__codeProfiler.enable();
  window.__codeProfiler.clear();
});
await page.mouse.click(640, 360).catch(() => undefined);

// ---- trace ----------------------------------------------------------------
const traceEvents = [];
if (doTrace) {
  client.on("Tracing.dataCollected", (e) => {
    for (const ev of e.value) traceEvents.push(ev);
  });
  await client.send("Tracing.start", {
    transferMode: "ReportEvents",
    traceConfig: {
      recordMode: "recordAsMuchAsPossible",
      includedCategories: TRACE_CATS,
    },
  });
}

// ---- V8 CPU profile (compact call tree → which function burns the time) -----
if (doCpu) {
  await client.send("Profiler.enable");
  await client.send("Profiler.setSamplingInterval", { interval: 200 }); // µs
  await client.send("Profiler.start");
}

// ---- type the file in full ------------------------------------------------
// One DOM read per step returns: the next expected key, the caret signature
// (position — used to detect REAL non-advancement, not mere char repetition),
// the active line's text (spike context), and whether the file is complete.
const probe = () =>
  page.evaluate(() => {
    const complete = document.querySelector("[data-code-complete]") !== null;
    const span = document.querySelector("#pageCode [data-active-char]");
    const caret = document.querySelector('#pageCode [class*="bg-caret"]');
    const r = caret ? caret.getBoundingClientRect() : null;
    const sig = r ? `${Math.round(r.left)}:${Math.round(r.top)}` : "none";
    const activeLine = document.querySelector("#pageCode [data-active-line]");
    const lineText = activeLine
      ? (activeLine.textContent ?? "").replace(/\s+/g, " ").trim().slice(0, 70)
      : null;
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
    return { key, sig, lineText, complete };
  });

const pressKey = async (key) => {
  try {
    if (key === "Tab") return await page.keyboard.press("Tab");
    if (key === "Enter") return await page.keyboard.press("Enter");
    return await page.keyboard.type(key); // robust for shifted/arbitrary chars
  } catch {
    return undefined;
  }
};

// contexts[i] aligns with profiler records[i] (every press => one record).
const contexts = [];
let typed = 0;
let enters = 0;
let lineSeq = 0;
let prevSig = null;
let pressedLast = false;
let stallCount = 0;
let iterations = 0;
const maxIterations = maxKeys * 3 + 200;

while (typed < maxKeys && iterations < maxIterations) {
  iterations += 1;
  const p = await probe();
  if (p.complete) break; // whole file typed — success screen is up
  if (p.key === null) {
    // End of line — advance with Enter (lines don't auto-advance).
    contexts.push({
      key: "Enter",
      lineText: p.lineText,
      lineSeq,
      lineStart: false,
    });
    await pressKey("Enter");
    enters += 1;
    lineSeq += 1;
    pressedLast = false;
    prevSig = null;
    if (enters > 4) break; // nothing left to advance into
    await page.waitForTimeout(delayMs);
    continue;
  }
  enters = 0;
  // Stall = the PREVIOUS press did not move the caret (a wrong/again-unsynthesizable
  // char gets marked incorrect and blocks). Keyed on caret advancement, NOT char
  // repetition, so legitimate runs of identical chars (===, ----) don't false-trip.
  if (pressedLast && p.sig === prevSig) stallCount += 1;
  else stallCount = 0;
  if (stallCount >= 3) {
    contexts.push({
      key: "Backspace",
      lineText: p.lineText,
      lineSeq,
      lineStart: false,
    });
    await page.keyboard.press("Backspace");
    stallCount = 0;
    pressedLast = false;
    prevSig = null;
    await page.waitForTimeout(delayMs);
    continue;
  }
  contexts.push({
    key: p.key,
    lineText: p.lineText,
    lineSeq,
    lineStart: !pressedLast, // first char after an Enter/backspace = line transition
  });
  prevSig = p.sig;
  await pressKey(p.key);
  typed += 1;
  pressedLast = true;
  await page.waitForTimeout(delayMs);
}

// ---- stop trace & collect data -------------------------------------------
if (doTrace) {
  await new Promise((resolve, reject) => {
    client.once("Tracing.tracingComplete", () => resolve());
    client.send("Tracing.end").catch(reject);
  });
}
let cpuProfile = null;
if (doCpu) {
  const res = await client.send("Profiler.stop");
  cpuProfile = res.profile;
}
const summary = await page.evaluate(() => window.__codeProfiler.summary());
const dump = await page.evaluate(() => window.__codeProfiler.dump());
await browser.close();

// ---- correlate keystrokes with context ------------------------------------
// Each record's seq is its press index (seq resets at clear(), one start() per
// press), so align by seq — robust even when the ring buffer evicted the oldest
// records on a file bigger than the buffer.
const records = dump.records;
const ks = records.map((r) => ({ ...r, ctx: contexts[r.seq] ?? null }));
const capped = contexts.length > records.length;

// ---- write artifacts ------------------------------------------------------
fs.mkdirSync(outDir, { recursive: true });
let tracePath = null;
if (doTrace) {
  tracePath = path.join(outDir, "code-typing-trace.json");
  fs.writeFileSync(tracePath, JSON.stringify({ traceEvents }));
}
let cpuPath = null;
if (cpuProfile) {
  cpuPath = path.join(outDir, "code-typing.cpuprofile");
  fs.writeFileSync(cpuPath, JSON.stringify(cpuProfile));
}
const reportPath = path.join(outDir, "code-typing-profile.json");
fs.writeFileSync(
  reportPath,
  JSON.stringify(
    {
      baseUrl,
      cpu,
      lang,
      cb,
      file: target.fileId,
      benchLines,
      lines: synthetic ? synthetic.fileJson.length.totalLines : target.lines,
      typed,
      keystrokes: records.length,
      summary,
      keystrokesWithContext: ks,
      loafs: dump.loafs,
    },
    null,
    2,
  ),
);

// ---- report: stage table --------------------------------------------------
const STAGE_ORDER = [
  "handle",
  "focus",
  "getState",
  "render",
  "session",
  "credit",
  "total",
  "nextFrame",
  "presentation",
  "processing",
  "eventTotal",
];
const STAGE_NOTE = {
  handle: "engine state mutation",
  focus: "preventDefault + focus mode",
  getState: "rebuild engine state",
  render: "Solid re-render (caret/chars/centering)",
  session: "HUD/session signal",
  credit: "progress crediting",
  total: "synchronous JS total",
  nextFrame: "handler-end → next frame (jank proxy)",
  presentation: "paint/composite tail (Event Timing)",
  processing: "JS processing (Event Timing)",
  eventTotal: "full event duration (Event Timing)",
};

const fileLines = synthetic
  ? synthetic.fileJson.length.totalLines
  : target.lines;
console.log(
  `\ncode-typing profile @ ${baseUrl}\n  file=${lang}/${cb}/${target.fileId} (${fileLines} lines)  cpu=${cpu}x  typed=${typed}  records=${records.length}`,
);
console.log("-".repeat(98));
console.log(
  `${pad("stage", 13)}${padL("n", 5)}${padL("mean", 8)}${padL("p50", 8)}${padL("p95", 8)}${padL("p99", 8)}${padL("max", 8)}   note`,
);
console.log("-".repeat(98));
for (const k of STAGE_ORDER) {
  const s = summary[k];
  if (!s || s.count === 0) continue;
  console.log(
    `${pad(k, 13)}${padL(s.count, 5)}${padL(s.mean, 8)}${padL(s.p50, 8)}${padL(s.p95, 8)}${padL(s.p99, 8)}${padL(s.max, 8)}   ${STAGE_NOTE[k] ?? ""}`,
  );
}

// ---- spike analysis -------------------------------------------------------
const vals = (key) =>
  ks.map((r) => r[key]).filter((v) => typeof v === "number");
const overPct = (arr, t) =>
  arr.length ? (100 * arr.filter((v) => v > t).length) / arr.length : 0;
const f1 = (x) => x.toFixed(1);

console.log("\n--- responsiveness spikes (% of keystrokes over a budget) ---");
console.log(
  `${pad("metric", 14)}${padL(">16.7ms", 10)}${padL(">33ms", 9)}${padL(">50ms", 9)}${padL(">100ms", 9)}   (16.7ms = one 60fps frame)`,
);
for (const m of [
  "total",
  "render",
  "nextFrame",
  "presentation",
  "eventTotal",
]) {
  const a = vals(m);
  if (!a.length) continue;
  console.log(
    `${pad(m, 14)}${padL(`${f1(overPct(a, 16.7))}%`, 10)}${padL(`${f1(overPct(a, 33))}%`, 9)}${padL(`${f1(overPct(a, 50))}%`, 9)}${padL(`${f1(overPct(a, 100))}%`, 9)}`,
  );
}

// Worst individual keystrokes, with what was being typed.
const spikeMetric = (r) =>
  typeof r.eventTotal === "number" ? r.eventTotal : (r.total ?? 0);
const worst = [...ks]
  .sort((a, b) => spikeMetric(b) - spikeMetric(a))
  .slice(0, 15);
console.log("\n--- worst keystrokes (by full event duration) ---");
console.log(
  `${pad("key", 10)}${padL("event", 8)}${padL("total", 7)}${padL("render", 7)}${padL("paint", 7)}${padL("frame", 7)}  line`,
);
for (const r of worst) {
  const keyLabel = r.ctx?.lineStart ? `${r.key}*` : r.key;
  console.log(
    `${pad(JSON.stringify(keyLabel), 10)}${padL(f1(spikeMetric(r)), 8)}${padL(f1(r.total ?? 0), 7)}${padL(f1(r.render ?? 0), 7)}${padL(r.presentation !== undefined ? f1(r.presentation) : "-", 7)}${padL(r.nextFrame !== undefined ? f1(r.nextFrame) : "-", 7)}  ${(r.ctx?.lineText ?? "").slice(0, 50)}`,
  );
}
console.log(
  "  (key* = first char of a line, i.e. a teleprompter line transition)",
);

// Per key-type: does Enter / line-start cost more than mid-line chars?
const cat = (k) =>
  k === "Enter"
    ? "Enter"
    : k === "Tab"
      ? "Tab"
      : k === "Backspace"
        ? "Backspace"
        : k === " "
          ? "Space"
          : "char";
const groups = {};
for (const r of ks) {
  const isLineStart = r.ctx?.lineStart;
  const g =
    r.key === "Enter" ? "Enter" : isLineStart ? "char@line-start" : cat(r.key);
  (groups[g] ??= []).push(r);
}
const agg = (arr, key) => {
  const v = arr
    .map((r) => r[key])
    .filter((x) => typeof x === "number")
    .sort((a, b) => a - b);
  if (!v.length) return { mean: 0, p95: 0, max: 0 };
  return {
    mean: v.reduce((a, b) => a + b, 0) / v.length,
    p95: v[Math.min(v.length - 1, Math.ceil(0.95 * v.length) - 1)],
    max: v[v.length - 1],
  };
};
console.log("\n--- by keystroke type (event duration) ---");
console.log(
  `${pad("type", 18)}${padL("n", 5)}${padL("mean", 8)}${padL("p95", 8)}${padL("max", 8)}`,
);
for (const [g, arr] of Object.entries(groups).sort(
  (a, b) => agg(b[1], "eventTotal").mean - agg(a[1], "eventTotal").mean,
)) {
  const a = agg(arr, "eventTotal");
  console.log(
    `${pad(g, 18)}${padL(arr.length, 5)}${padL(f1(a.mean), 8)}${padL(f1(a.p95), 8)}${padL(f1(a.max), 8)}`,
  );
}

// Cost by file depth: does the re-render get slower the deeper you type?
// Group by the line the keystroke was on (ctx.lineSeq) into buckets.
const withLine = ks.filter((r) => r.ctx && typeof r.ctx.lineSeq === "number");
if (withLine.length > 20) {
  const maxLine = Math.max(...withLine.map((r) => r.ctx.lineSeq));
  const B = 6;
  const buckets = Array.from({ length: B }, () => []);
  for (const r of withLine) {
    const bi = Math.min(B - 1, Math.floor((r.ctx.lineSeq / (maxLine + 1)) * B));
    buckets[bi].push(r);
  }
  console.log(
    "\n--- render cost by file depth (does it grow as you descend?) ---",
  );
  console.log(
    `${pad("lines", 12)}${padL("n", 6)}${padL("render p50", 12)}${padL("render p95", 12)}${padL("render max", 12)}`,
  );
  for (let i = 0; i < B; i++) {
    const lo = Math.round((i / B) * (maxLine + 1));
    const hi = Math.round(((i + 1) / B) * (maxLine + 1));
    const a = agg(buckets[i], "render");
    const vv = buckets[i]
      .map((r) => r.render)
      .filter((x) => typeof x === "number")
      .sort((x, y) => x - y);
    const med = vv.length ? vv[Math.floor(vv.length / 2)] : 0;
    console.log(
      `${pad(`${lo}-${hi}`, 12)}${padL(buckets[i].length, 6)}${padL(f1(med), 12)}${padL(f1(a.p95), 12)}${padL(f1(a.max), 12)}`,
    );
  }
}

// CPU profile — which functions actually burn the time (self time, ms).
if (cpuProfile) {
  const nodes = new Map(cpuProfile.nodes.map((nd) => [nd.id, nd]));
  const selfById = new Map();
  const samples = cpuProfile.samples ?? [];
  const deltas = cpuProfile.timeDeltas ?? [];
  for (let i = 0; i < samples.length; i++) {
    const id = samples[i];
    const dt = Math.max(0, deltas[i] ?? 0); // µs
    selfById.set(id, (selfById.get(id) ?? 0) + dt);
  }
  // Aggregate self time by function (name + file:line), summing app + idle.
  const byFn = new Map();
  let totalUs = 0;
  for (const [id, us] of selfById) {
    totalUs += us;
    const nd = nodes.get(id);
    const cf = nd?.callFrame ?? { functionName: "?", url: "", lineNumber: -1 };
    const name = cf.functionName || "(anonymous)";
    const file = (cf.url || "").split("/").slice(-1)[0].split("?")[0];
    const where =
      cf.functionName === "(idle)" ||
      cf.functionName === "(program)" ||
      cf.functionName === "(garbage collector)"
        ? name
        : `${name}  ${file}:${cf.lineNumber + 1}`;
    byFn.set(where, (byFn.get(where) ?? 0) + us);
  }
  const top = [...byFn.entries()].sort((a, b) => b[1] - a[1]).slice(0, 20);
  console.log(
    `\n--- CPU self time by function (top 20, total ${f1(totalUs / 1000)}ms sampled) ---`,
  );
  for (const [where, us] of top) {
    const ms = us / 1000;
    const pctTotal = (100 * us) / Math.max(1, totalUs);
    console.log(
      `  ${padL(f1(ms), 9)}ms ${padL(`${pctTotal.toFixed(1)}%`, 7)}  ${where}`,
    );
  }
}

// Histograms
const drawHist = (label, s) => {
  if (!s || s.count === 0) return;
  console.log(`\n${label} distribution (ms):`);
  const peak = Math.max(1, ...s.histogram.map((b) => b.count));
  for (const b of s.histogram) {
    console.log(
      `  ${pad(b.label, 8)} ${padL(b.count, 5)} ${"#".repeat(Math.round((b.count / peak) * 40))}`,
    );
  }
};
drawHist("eventTotal (felt latency)", summary.eventTotal);
drawHist("render (Solid re-render)", summary.render);

// Long Animation Frames
if (dump.loafs.length > 0) {
  const worstLoaf = [...dump.loafs]
    .sort((a, b) => b.duration - a.duration)
    .slice(0, 5);
  console.log(`\n--- long animation frames (${dump.loafs.length}) ---`);
  for (const fr of worstLoaf) {
    const top = (fr.scripts ?? [])
      .slice()
      .sort((a, b) => b.duration - a.duration)[0];
    console.log(
      `  ${f1(fr.duration)}ms (blocking ${f1(fr.blockingDuration)}ms)${top ? ` — ${top.name} ${f1(top.duration)}ms` : ""}`,
    );
  }
}

console.log("\n--- artifacts ---");
console.log(`report: ${reportPath}`);
if (tracePath)
  console.log(`trace:  ${tracePath}  (DevTools → Performance → load)`);
if (cpuPath)
  console.log(`cpu:    ${cpuPath}  (DevTools → Performance → load profile)`);
if (capped) {
  console.log(
    `note: ${contexts.length} keystrokes typed but the profiler buffer kept the last ${records.length} (analysis covers those; context aligned by seq).`,
  );
}
if (errors.length) {
  console.log(`\nconsole issues (${errors.length}):`);
  console.log(errors.slice(0, 10).join("\n"));
}

if (typed === 0 || records.length === 0) {
  console.error("\nFAIL: no keystrokes were recorded (input not registered).");
  process.exit(1);
}
process.exit(0);
