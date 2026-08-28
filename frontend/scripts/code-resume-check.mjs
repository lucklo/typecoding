// SPDX-License-Identifier: AGPL-3.0-only
//
// RESUME verification for the code-typing trainer.
//
// code-typing-check.mjs proves the caret tracks the active char while you TYPE.
// This script proves the other half: that reopening a partially typed file puts
// you back where you stopped, on a file big enough to be CSS-virtualized.
//
// Two things are measured, because two different things can be wrong:
//
//   CURSOR  — you stop on display line N, reload, and come back on line N.
//             (The persisted cursor used to be chunk-granular, so a reload
//             rewound to the top of the function you were inside.)
//   CARET   — after the reload the overlay caret sits ON the active char and
//             STAYS there. A resumed file measures its layout on top of chunks
//             that have never been rendered (content-visibility: auto reserves
//             an ESTIMATED height); when the browser later lays them out for
//             real, the active row slides out from under an already-placed
//             caret. Sampling for a while WITHOUT typing is what catches it —
//             any keystroke re-syncs and hides the bug.
//
// Real corpus files are needed (the checked-out corpus is 2-file dev samples),
// so the three JSONs the app fetches are pulled once from a live origin and
// replayed through Playwright route interception. Nothing is written to
// frontend/static and no server is contacted at run time except --source.
//
// Usage:
//   node scripts/code-resume-check.mjs [baseUrl] [flags]
//
//   --source=URL   where to fetch real corpus JSON from. Default https://typecode.sh
//   --cache=DIR    corpus cache dir. Default frontend/.cache/resume-corpus
//   --pct=25,50,75 resume depths, percent of the file's typeable lines
//   --only=SUBSTR  run only cases whose fileId/path contains SUBSTR
//   --type-only    skip the seeded (fast) cases
//   --seed-only    skip the typed (slow) cases
//   --no-skip      skip the skipped-line survival case
//   --settle=MS    how long to sample after the reload. Default 2000
//   --width=PX     viewport width. Default 1280. Narrow widths wrap more lines,
//                  which is what makes the reserved-height estimate drift worst.
//   --height=PX    viewport height. Default 800
//   --headed       visible browser (watch it type and resume)
//   --slowmo=MS    slow every Playwright action down, for watching a headed run
//   --shots=DIR    screenshot the trainer where it STOPPED and where it RESUMED,
//                  so the populated UI can be eyeballed side by side
//   --json=PATH    also write the raw results as JSON
//
import fs from "node:fs";
import path from "node:path";
import { loadPlaywright } from "./load-playwright.mjs";
const { chromium } = loadPlaywright();

// ---------------------------------------------------------------- args -----
const argv = process.argv.slice(2);
const positional = argv.filter((a) => !a.startsWith("--"));
const baseUrl = (positional[0] ?? "http://localhost:3000").replace(/\/$/, "");
const flag = (n, d) => {
  const a = argv.find((x) => x.startsWith(`--${n}=`));
  return a ? a.slice(n.length + 3) : d;
};
const has = (n) => argv.includes(`--${n}`);
const source = flag("source", "https://typecode.sh").replace(/\/$/, "");
const cacheDir = flag(
  "cache",
  path.join(
    path.dirname(new URL(import.meta.url).pathname),
    "..",
    ".cache",
    "resume-corpus",
  ),
);
const pcts = flag("pct", "25,50,75")
  .split(",")
  .map((s) => Number(s.trim()))
  .filter((n) => Number.isFinite(n) && n > 0 && n < 100);
const only = flag("only", undefined);
const settleMs = Number(flag("settle", "2000"));
const viewport = {
  width: Number(flag("width", "1280")),
  height: Number(flag("height", "800")),
};
const shotsDir = flag("shots", undefined);
const slowMo = Number(flag("slowmo", "0"));
// Line advances between rAF yields while auto-typing. 1 == one frame per line,
// which is what a human produces; higher values type several lines inside one
// frame, which the renderer never sees in real use.
const yieldEvery = Math.max(1, Number(flag("yield", "1")));
const headed = has("headed");
const jsonOut = flag("json", undefined);
const typeOnly = has("type-only");
const seedOnly = has("seed-only");
const noSkipCase = has("no-skip");

// The corpus files under test. Chosen for size + chunk shape: every one is well
// past the 80-line virtualization threshold, and each has at least one chunk
// long enough that a chunk-granular resume would visibly rewind.
const TARGETS = [
  { lang: "go", cb: "kubernetes", fileId: "6210_controller_utils" },
  { lang: "go", cb: "kubernetes", fileId: "6170_schedule_one" },
  { lang: "go", cb: "kubernetes", fileId: "5621_controller_ref_manager" },
  { lang: "python", cb: "fastapi", fileId: "0043_utils" },
  { lang: "python", cb: "fastapi", fileId: "0042_params" },
];

// ------------------------------------------------------------- corpus ------
fs.mkdirSync(cacheDir, { recursive: true });

async function cachedJson(relUrl) {
  const file = path.join(cacheDir, relUrl.replace(/[^\w.-]+/g, "_"));
  if (fs.existsSync(file)) return JSON.parse(fs.readFileSync(file, "utf8"));
  const res = await fetch(`${source}${relUrl}`);
  if (!res.ok) throw new Error(`${res.status} fetching ${relUrl}`);
  const data = await res.json();
  fs.writeFileSync(file, JSON.stringify(data));
  return data;
}

/**
 * The three documents the app fetches for one file, plus the derived shape we
 * assert against. The spine is TRIMMED to the single file under test: the real
 * kubernetes spine is 9,738 entries and building a file tree that size on every
 * case dwarfs the thing we are measuring. The bundles pointer is dropped so no
 * bundle is auto-selected and nothing steers the queue.
 */
async function loadTarget(t) {
  const base = `/code_sequential/${t.lang}/${t.cb}`;
  const index = await cachedJson(`${base}/index.json`);
  const spine = await cachedJson(`${base}/${index.spine}`);
  const entry = spine.find((e) => e.fileId === t.fileId);
  if (entry === undefined) throw new Error(`${t.fileId} not in spine`);
  const file = await cachedJson(`${base}/files/${t.fileId}.json`);

  // Display line numbers in the gutter are sequential across chunks, so the
  // ground truth for "where am I" is computable here (chunk base + line + 1).
  const chunkBase = [];
  let total = 0;
  for (const c of file.chunks) {
    chunkBase.push(total);
    total += c.lines.length;
  }
  const typeable = [];
  file.chunks.forEach((c, ci) => {
    c.lines.forEach((l, li) => {
      if (l.typeable) {
        typeable.push({
          chunkIndex: ci,
          lineIndex: li,
          displayLine: chunkBase[ci] + li + 1,
        });
      }
    });
  });

  return {
    ...t,
    path: entry.path,
    index: { ...index, spine: index.spine, bundles: undefined },
    spine: [entry],
    file,
    chunkBase,
    typeable,
    displayLines: total,
    chunks: file.chunks.length,
  };
}

// ---------------------------------------------------------- in-page --------
// Everything below runs inside the browser. Kept in one place so the typed and
// the seeded cases measure through identical code.
const PAGE_HELPERS = () => {
  const q = (s) => document.querySelector(`#pageCode ${s}`);
  const activeLine = () => q("[data-active-line]");
  const activeChar = () =>
    q("[data-active-line] [data-active-char]") ??
    q("[data-active-line] [data-active-char-end]");
  const caretEl = () => q('[class*="bg-caret"]');
  const viewportEl = () => q("[data-scroll-layer]")?.parentElement ?? null;
  const raf = () => new Promise((r) => requestAnimationFrame(() => r()));

  // The caret is placed so the active row's CENTRE sits at 30% of the visible
  // viewport height (CodeView's ACTIVE_LINE_ANCHOR). Recomputed here the same
  // way CodeView's measureVisibleHeight does.
  const anchorY = () => {
    const vp = viewportEl();
    if (vp === null) return null;
    const visible = Math.min(
      vp.clientHeight,
      window.innerHeight - vp.getBoundingClientRect().top,
    );
    return visible * 0.3;
  };

  const probe = () => {
    const c = caretEl();
    const t = activeChar();
    const ln = activeLine();
    if (!c || !t || !ln) return null;
    const cr = c.getBoundingClientRect();
    const tr = t.getBoundingClientRect();
    const a = anchorY();
    const vp = viewportEl();
    const vpTop = vp ? vp.getBoundingClientRect().top : 0;
    const gutter = ln.querySelector("[data-gutter]");
    return {
      // caret centre vs active char centre — the alignment that matters
      v: cr.top + cr.height / 2 - (tr.top + tr.height / 2),
      // the caret straddles the boundary 1px before the char
      h: cr.left - (tr.left - 1),
      // active row centre vs the anchor it is supposed to rest at
      anchor: a === null ? null : tr.top + tr.height / 2 - vpTop - a,
      // the active char's own offsetTop: ~0 means its chunk is being skipped
      offsetTop: t.offsetTop,
      line: gutter ? Number(gutter.textContent) : -1,
      text: (ln.textContent ?? "").trim().slice(0, 120),
      caretVisible:
        cr.height > 0 && cr.top >= 0 && cr.bottom <= window.innerHeight,
    };
  };

  const nextKey = () => {
    const span = q("[data-active-char]");
    if (!span) return null;
    const raw = span.textContent ?? "";
    if (span.children.length > 0 && raw.trim() === "") return "Tab";
    const t = raw.replace(/\s+$/, "");
    return t.length > 0 ? t[0] : " ";
  };
  const send = (key) =>
    window.dispatchEvent(
      new KeyboardEvent("keydown", { key, bubbles: true, cancelable: true }),
    );
  /** Ctrl+Enter — the skip-line shortcut. */
  const skipLine = () =>
    window.dispatchEvent(
      new KeyboardEvent("keydown", {
        key: "Enter",
        ctrlKey: true,
        bubbles: true,
        cancelable: true,
      }),
    );

  return {
    q,
    activeLine,
    activeChar,
    caretEl,
    viewportEl,
    raf,
    anchorY,
    probe,
    nextKey,
    send,
    skipLine,
  };
};

// ----------------------------------------------------------- browser -------
const browser = await chromium.launch({
  channel: "chrome",
  headless: !headed,
  slowMo: slowMo > 0 ? slowMo : undefined,
});
const page = await browser.newPage({ viewport });
if (shotsDir !== undefined) fs.mkdirSync(shotsDir, { recursive: true });

/**
 * Screenshot the trainer. The point of these is to be LOOKED AT: a "stopped"
 * and a "resumed" shot of the same case, side by side, show whether the reopened
 * file really came back to the same code.
 */
let shotSeq = 0;
async function shoot(label, when) {
  if (shotsDir === undefined) return undefined;
  const name = `${String(++shotSeq).padStart(3, "0")}-${label.replace(/[^\w@%]+/g, "_")}-${when}.png`;
  const file = path.join(shotsDir, name);
  // Annotate before shooting so the image is self-evidencing: a box around the
  // line the engine thinks is active, a dashed rule at the anchor the active
  // row is supposed to rest on, and a caption naming the file + line. Removed
  // straight after, so nothing here can affect a later measurement.
  const caption = await page.evaluate(
    ({ label, when }) => {
      const line = document.querySelector("#pageCode [data-active-line]");
      const vp =
        document.querySelector("#pageCode [data-scroll-layer]")
          ?.parentElement ?? null;
      const box = document.createElement("div");
      box.id = "__resumeShot";
      const parts = [];
      if (line !== null) {
        const r = line.getBoundingClientRect();
        const o = document.createElement("div");
        o.style.cssText = `position:fixed;left:${r.left - 4}px;top:${r.top - 2}px;width:${r.width + 8}px;height:${r.height + 4}px;border:2px solid #ff2d55;border-radius:4px;pointer-events:none;z-index:2147483647`;
        box.appendChild(o);
        const n = line.querySelector("[data-gutter]")?.textContent ?? "?";
        parts.push(`active line ${n}`);
      }
      if (vp !== null) {
        const vr = vp.getBoundingClientRect();
        const visible = Math.min(vp.clientHeight, window.innerHeight - vr.top);
        const y = vr.top + visible * 0.3;
        const a = document.createElement("div");
        a.style.cssText = `position:fixed;left:0;top:${y}px;width:100%;border-top:1px dashed #00e5ff;pointer-events:none;z-index:2147483647`;
        box.appendChild(a);
        parts.push(`anchor y=${Math.round(y)}`);
      }
      const cap = document.createElement("div");
      cap.textContent = `${label} — ${when} — ${parts.join(" — ")}`;
      cap.style.cssText =
        "position:fixed;left:0;bottom:0;width:100%;padding:6px 10px;background:#000c;color:#fff;font:12px ui-monospace,monospace;z-index:2147483647;pointer-events:none";
      box.appendChild(cap);
      document.body.appendChild(box);
      return cap.textContent;
    },
    { label, when },
  );
  await page.screenshot({ path: file });
  await page.evaluate(() => document.getElementById("__resumeShot")?.remove());
  return { file, caption };
}

const consoleErrors = [];
const IGNORE = [
  /recaptcha/i,
  /firebase/i,
  /localhost:5005/i,
  /net::ERR_CONNECTION_REFUSED/i,
  /Failed to load resource/i,
  /configuration/i,
  /favicon/i,
  /created outside a `createRoot`/i,
  /cleanups created outside/i,
];
page.on("console", (m) => {
  const t = `${m.type()}: ${m.text()}`;
  if (
    (m.type() === "error" || m.type() === "warning") &&
    !IGNORE.some((r) => r.test(t))
  ) {
    consoleErrors.push(t);
  }
});

// Pin the caret glide off — every geometry read here is taken without waiting
// out an animation, which is only meaningful when the caret moves instantly.
// Also pre-accept cookies: the consent modal otherwise covers the trainer.
await page.addInitScript(() => {
  const cur = JSON.parse(localStorage.getItem("config") ?? "{}");
  localStorage.setItem(
    "config",
    JSON.stringify({ ...cur, smoothCaret: "off" }),
  );
  localStorage.setItem(
    "acceptedCookies",
    JSON.stringify({ security: true, analytics: false }),
  );
});

let routed = [];
async function route(target) {
  for (const r of routed) await page.unroute(r).catch(() => undefined);
  routed = [];
  const b = `**/code_sequential/${target.lang}/${target.cb}`;
  const fulfill = (r, obj) =>
    r.fulfill({ contentType: "application/json", body: JSON.stringify(obj) });
  const pairs = [
    [`${b}/index.json`, target.index],
    [`${b}/${target.index.spine}`, target.spine],
    [`${b}/files/${target.fileId}.json`, target.file],
  ];
  for (const [pattern, body] of pairs) {
    await page.route(pattern, (r) => fulfill(r, body));
    routed.push(pattern);
  }
}

/**
 * Seed the project + queue head + stored progress for this case, then open the
 * trainer on it.
 *
 * The seed goes in an INIT SCRIPT, not a page.evaluate followed by a reload.
 * Writing it into the live page and then reloading loses the race: the outgoing
 * document's `pagehide` handler flushes the trainer's own cursor to localStorage
 * during the navigation, overwriting whatever was just seeded. An init script
 * runs in the NEW document, after that flush, so the seed always wins.
 *
 * It is nonce-guarded so it applies exactly ONCE per case: the typed cases
 * reload on purpose to exercise the real resume, and re-running the seed there
 * would wipe the progress they just produced.
 */
let seedNonce = 0;
async function seedAndOpen(target, fileEntry, opts) {
  const nonce = ++seedNonce;
  await page.addInitScript(
    ({ lang, cb, fileId, entry, nonce }) => {
      // Playwright init scripts ACCUMULATE: every earlier case's script also
      // runs on every later navigation. The guard must therefore be monotonic —
      // an equality check flip-flops (case 1's script re-seeds on case 2's
      // reload, then case 2's re-seeds again), which wipes the progress a typed
      // case just produced.
      if (Number(localStorage.getItem("__resumeSeed") ?? "0") >= nonce) return;
      localStorage.setItem("__resumeSeed", String(nonce));
      localStorage.setItem(
        "codeLastProject",
        JSON.stringify({ language: lang, codebase: cb }),
      );
      localStorage.setItem(
        `codeQueue_${lang}_${cb}`,
        JSON.stringify({ language: lang, codebase: cb, fileIds: [fileId] }),
      );
      // Explicit free play, so no bundle steers the opened file.
      localStorage.setItem(
        "codeActiveBundles",
        JSON.stringify({ [`${lang}/${cb}`]: null }),
      );
      localStorage.setItem(
        `codeProgress_${lang}_${cb}`,
        JSON.stringify(
          entry === null
            ? { language: lang, codebase: cb, files: {} }
            : {
                language: lang,
                codebase: cb,
                totalTokens: 1,
                totalLines: 1,
                typedTokens: 1,
                typedLines: 1,
                files: { [fileId]: entry },
                position: { fileId, chunkIndex: entry.resumeChunkIndex },
              },
        ),
      );
    },
    {
      lang: target.lang,
      cb: target.cb,
      fileId: target.fileId,
      entry: fileEntry ?? null,
      nonce,
    },
  );
  await page.goto(`${baseUrl}/code`, { waitUntil: "load", timeout: 30000 });
  await page.waitForSelector('#pageCode [class*="bg-caret"]', {
    timeout: 20000,
  });
  // Wait for the header to name THIS file before measuring anything. A caret
  // alone is not proof the right document is on screen: across a long batch of
  // navigations the selector can match while the previous case's file is still
  // rendered, and every geometry read then belongs to the wrong file.
  await page
    .waitForFunction(
      (basename) =>
        (document.querySelector("#pageCode")?.textContent ?? "").includes(
          basename,
        ),
      target.path.split("/").pop(),
      { timeout: 20000 },
    )
    .catch(() => undefined);
  // Typed cases want a settled view before they start typing. Resume cases want
  // the OPPOSITE: sampling must begin on the first frame the caret exists, or a
  // placement that is wrong for a few hundred ms and then self-corrects would go
  // unseen — and a few hundred ms of the caret over the wrong code is exactly
  // the complaint.
  await page.waitForTimeout(opts?.settleWait ?? 600);
}

/** Read the stored progress entry for the file under test. */
const readEntry = (target) =>
  page.evaluate(
    ({ lang, cb, fileId }) => {
      const raw = localStorage.getItem(`codeProgress_${lang}_${cb}`);
      if (raw === null) return null;
      try {
        return JSON.parse(raw).files?.[fileId] ?? null;
      } catch {
        return null;
      }
    },
    { lang: target.lang, cb: target.cb, fileId: target.fileId },
  );

/** Type until `advances` lines have been completed (or the file ends). */
async function typeLines(advances) {
  return page.evaluate(
    async ({ maxAdvances, yieldEvery, helpersSrc }) => {
      const H = new Function(`return (${helpersSrc})`)()();
      let adv = 0,
        keys = 0,
        iter = 0,
        stalls = 0;
      let lastSig = "";
      const maxIter = maxAdvances * 400 + 5000;
      while (adv < maxAdvances && iter < maxIter) {
        iter++;
        if (document.querySelector("[data-code-complete]")) break;
        if (!H.activeLine()) break;
        const k = H.nextKey();
        if (k === null) {
          H.send("Enter");
          adv++;
          // Yield periodically so the rAF-deferred chunk credit actually runs
          // and the renderer behaves as it does for a real typist.
          if (adv % yieldEvery === 0) await H.raf();
          continue;
        }
        H.send(k);
        keys++;
        const c = H.caretEl();
        const sig = c ? c.style.transform : "";
        if (sig === lastSig) {
          if (++stalls > 40) break;
        } else {
          stalls = 0;
          lastSig = sig;
        }
      }
      // Let the placement finish before reading the resting state. A line
      // advance across a chunk boundary starts a relayout chase that runs for a
      // few hundred ms, so two frames is not "settled" — poll until the caret's
      // own transform holds still.
      let prev = "";
      let stable = 0;
      for (let f = 0; f < 40; f++) {
        await H.raf();
        const cur = H.caretEl()?.style.transform ?? "";
        if (cur === prev) {
          if (++stable >= 3) break;
        } else {
          stable = 0;
          prev = cur;
        }
      }
      const p = H.probe();
      return { advances: adv, keys, iter, stop: p };
    },
    { maxAdvances: advances, yieldEvery, helpersSrc: PAGE_HELPERS.toString() },
  );
}

/**
 * Re-run `fn` once if the page navigated out from under it. A dev server can
 * full-reload the page at any moment (vite does it whenever a watched config
 * file changes), which kills an in-flight page.evaluate; that is noise, not a
 * finding, so absorb it instead of failing the whole run.
 */
async function resilient(fn) {
  try {
    return await fn();
  } catch (e) {
    if (
      !/Execution context was destroyed|Target (page|closed)/i.test(String(e))
    ) {
      throw e;
    }
    await page.waitForLoadState("load").catch(() => undefined);
    await page.waitForSelector('#pageCode [class*="bg-caret"]', {
      timeout: 20000,
    });
    return fn();
  }
}

/**
 * Sample the resumed view for `ms` WITHOUT typing. Typing re-syncs the caret,
 * so anything measured after a keystroke would hide exactly the failure this is
 * looking for.
 */
async function sampleResume(ms) {
  return page.evaluate(
    async ({ ms, helpersSrc }) => {
      const H = new Function(`return (${helpersSrc})`)()();
      const samples = [];
      let preTransform = 0;
      const t0 = performance.now();
      const layer = () =>
        document.querySelector("#pageCode [data-scroll-layer]");
      while (performance.now() - t0 < ms) {
        const p = H.probe();
        // The caret element exists as soon as the first sync() sets its
        // geometry, which can be one frame before the layer's translateY has
        // been applied — at that instant the content is still showing the top of
        // the file, so there is no placement to judge yet. Count those frames,
        // but keep them out of the measurements: otherwise a resume deep into a
        // file reports a five-figure anchor delta that corrects itself on the
        // very next frame.
        const placed = (layer()?.style.transform ?? "") !== "";
        if (placed) {
          samples.push(
            p === null
              ? { missing: true }
              : { ...p, t: Math.round(performance.now() - t0) },
          );
        } else {
          preTransform++;
        }
        await H.raf();
      }
      samples.preTransform = preTransform;
      return samples;
    },
    { ms, helpersSrc: PAGE_HELPERS.toString() },
  );
}

/** Type a short burst from the resumed position and re-check alignment. */
async function postResumeSweep(keys) {
  return page.evaluate(
    async ({ maxKeys, helpersSrc }) => {
      const H = new Function(`return (${helpersSrc})`)()();
      let worstV = 0,
        worstH = 0,
        n = 0;
      for (let i = 0; i < maxKeys; i++) {
        if (!H.activeLine()) break;
        const k = H.nextKey();
        if (k === null) {
          H.send("Enter");
          // let the row settle before measuring the resting state
          for (let f = 0; f < 4; f++) await H.raf();
        } else {
          H.send(k);
        }
        const p = H.probe();
        if (p !== null) {
          n++;
          worstV = Math.max(worstV, Math.abs(p.v));
          worstH = Math.max(worstH, Math.abs(p.h));
        }
      }
      return {
        samples: n,
        worstV: Math.round(worstV * 100) / 100,
        worstH: Math.round(worstH * 100) / 100,
      };
    },
    { maxKeys: keys, helpersSrc: PAGE_HELPERS.toString() },
  );
}

// ------------------------------------------------------------- cases -------
const results = [];
const round = (n) => Math.round(n * 100) / 100;

/**
 * Nudge a target index forward to the first typeable line that is NOT its
 * chunk's first typeable line. Stopping exactly on a chunk boundary is the one
 * position a chunk-granular cursor gets right, so a percentage that happens to
 * land there measures nothing. Every case here deliberately stops INSIDE a
 * chunk, which is where a real typist stops almost all of the time.
 */
function midChunkIndex(typeable, target) {
  const firstOfChunk = new Set();
  let seen = -1;
  typeable.forEach((t, i) => {
    if (t.chunkIndex !== seen) {
      seen = t.chunkIndex;
      firstOfChunk.add(i);
    }
  });
  for (let i = Math.max(1, target); i < typeable.length; i++) {
    if (!firstOfChunk.has(i)) return i;
  }
  return Math.max(1, Math.min(target, typeable.length - 1));
}

function summarize(samples) {
  const ok = samples.filter((s) => !s.missing);
  const preTransform = samples.preTransform ?? 0;
  if (ok.length === 0) {
    return { preTransform, missing: samples.length, worstV: null };
  }
  const tail = ok.slice(-10);
  return {
    preTransform,
    missing: samples.length - ok.length,
    worstV: round(Math.max(...ok.map((s) => Math.abs(s.v)))),
    worstH: round(Math.max(...ok.map((s) => Math.abs(s.h)))),
    firstV: round(ok[0].v),
    lastV: round(ok[ok.length - 1].v),
    worstAnchor: round(Math.max(...ok.map((s) => Math.abs(s.anchor ?? 0)))),
    lastAnchor: round(ok[ok.length - 1].anchor ?? 0),
    minOffsetTop: Math.min(...ok.map((s) => s.offsetTop)),
    // did the view keep moving after it should have settled?
    tailDrift: round(Math.max(...tail.map((s) => Math.abs(s.v - tail[0].v)))),
    line: ok[ok.length - 1].line,
    text: ok[ok.length - 1].text,
    caretVisible: ok[ok.length - 1].caretVisible,
  };
}

async function runTypedCase(target, pct) {
  const label = `TYPE ${target.lang}/${target.cb}/${target.fileId} @${pct}%`;
  const advances = midChunkIndex(
    target.typeable,
    Math.round((pct / 100) * target.typeable.length),
  );
  await route(target);
  await seedAndOpen(target, null);

  const typed = await typeLines(advances);
  const shotStopped = await shoot(label, "1-stopped");
  const before = await readEntry(target);

  // The reload is the realistic persistence edge: pagehide flushes the deferred
  // chunk credit and the time/cursor write. Wait for "load", not
  // "domcontentloaded": with the weaker gate waitForSelector can match the
  // OUTGOING document's caret and the sampling that follows then dies with
  // "Execution context was destroyed".
  await page.reload({ waitUntil: "load", timeout: 30000 });
  await page.waitForSelector('#pageCode [class*="bg-caret"]', {
    timeout: 20000,
  });
  const samples = await resilient(() => sampleResume(settleMs));
  const shotResumed = await shoot(label, "2-resumed");
  const after = await readEntry(target);
  const sum = summarize(samples);
  const sweep = await resilient(() => postResumeSweep(240));

  const stopLine = typed.stop?.line ?? -1;
  const res = {
    kind: "type",
    label,
    pct,
    file: target.path,
    typedAdvances: typed.advances,
    stopLine,
    stopText: typed.stop?.text ?? "",
    // How far the active row sat from its resting anchor at the moment typing
    // stopped — the "did the content drift out from under the caret WHILE
    // typing" signal, independent of anything the resume does.
    stopAnchor: round(typed.stop?.anchor ?? 0),
    stopCaretV: round(typed.stop?.v ?? 0),
    resumeLine: sum.line,
    resumeText: sum.text,
    lineDrift: stopLine > 0 && sum.line > 0 ? stopLine - sum.line : null,
    storedBefore: before,
    storedAfter: after,
    resume: sum,
    sweep,
    shots: { stopped: shotStopped?.file, resumed: shotResumed?.file },
  };
  results.push(res);
  return res;
}

async function runSeededCase(target, pct) {
  const label = `SEED ${target.lang}/${target.cb}/${target.fileId} @${pct}%`;
  const idx = midChunkIndex(
    target.typeable,
    Math.round((pct / 100) * target.typeable.length),
  );
  const at = target.typeable[idx];
  await route(target);
  // Seed BOTH cursors: resumeLineIndex is ignored by a build that predates it,
  // which is exactly how the before/after comparison stays honest.
  await seedAndOpen(
    target,
    {
      tokens: 1,
      lines: 1,
      completed: false,
      chunksCompleted: at.chunkIndex,
      resumeChunkIndex: at.chunkIndex,
      resumeLineIndex: at.lineIndex,
      totalTokens: 100000,
      totalLines: 100000,
    },
    { settleWait: 0 },
  );
  const samples = await resilient(() => sampleResume(settleMs));
  const shotResumed = await shoot(label, "resumed");
  const sum = summarize(samples);
  const sweep = await resilient(() => postResumeSweep(240));
  const res = {
    kind: "seed",
    label,
    pct,
    file: target.path,
    wantChunk: at.chunkIndex,
    wantLineIndex: at.lineIndex,
    wantLine: at.displayLine,
    resumeLine: sum.line,
    resumeText: sum.text,
    lineDrift: sum.line > 0 ? at.displayLine - sum.line : null,
    resume: sum,
    sweep,
    shots: { resumed: shotResumed?.file },
  };
  results.push(res);
  return res;
}

/**
 * The laundering guard, end to end. Skip a line MID-CHUNK, type on, reload.
 * The skip must come back as a skip — not silently turn into typed credit.
 *
 * This is the invariant the line-exact cursor put at risk: the stale-key filter
 * used to drop every key in the resume chunk, so a line skipped earlier in that
 * same chunk would be walked by the seek, marked correct and credited.
 */
async function runSkipSurvivalCase(target) {
  const label = `SKIP ${target.lang}/${target.cb}/${target.fileId}`;
  const advances = midChunkIndex(
    target.typeable,
    Math.round(0.2 * target.typeable.length),
  );
  await route(target);
  await seedAndOpen(target, null);
  await typeLines(advances);

  const skipped = await page.evaluate(
    async ({ helpersSrc }) => {
      const H = new Function(`return (${helpersSrc})`)()();
      const gutter = () =>
        H.activeLine()?.querySelector("[data-gutter]")?.textContent ?? "?";
      const line = gutter();
      H.skipLine();
      await H.raf();
      // Type a couple more lines so the skip is strictly BEHIND the cursor and
      // still inside the same chunk.
      for (let i = 0; i < 2; i++) {
        for (let k = 0; k < 400; k++) {
          const key = H.nextKey();
          if (key === null) break;
          H.send(key);
        }
        H.send("Enter");
        await H.raf();
      }
      return {
        line,
        marked: document.querySelectorAll("#pageCode [data-skipped-line]")
          .length,
      };
    },
    { helpersSrc: PAGE_HELPERS.toString() },
  );

  await page.reload({ waitUntil: "load", timeout: 30000 });
  await page.waitForSelector('#pageCode [class*="bg-caret"]', {
    timeout: 20000,
  });
  await page.waitForTimeout(500);
  const after = await readEntry(target);
  const restored = await page.evaluate(() => ({
    marked: document.querySelectorAll("#pageCode [data-skipped-line]").length,
    skippedLines: Number(
      document.querySelector("[data-session-skipped]")?.textContent ?? "-1",
    ),
  }));

  const res = {
    kind: "skip",
    label,
    file: target.path,
    skippedAtLine: skipped.line,
    markedBefore: skipped.marked,
    markedAfter: restored.marked,
    storedKeys: after?.skippedLineKeys ?? null,
    storedCursor: after
      ? { chunk: after.resumeChunkIndex, line: after.resumeLineIndex ?? 0 }
      : null,
    // resume/sweep are asserted for the other kinds; this case only guards the
    // skip, so give it neutral values.
    resume: {
      worstV: 0,
      worstH: 0,
      worstAnchor: 0,
      tailDrift: 0,
      missing: 0,
      caretVisible: true,
      minOffsetTop: 999,
    },
    sweep: { worstV: 0, worstH: 0, samples: 0 },
    lineDrift: null,
  };
  results.push(res);
  return res;
}

// --------------------------------------------------------------- run -------
const targets = [];
for (const t of TARGETS) {
  if (only !== undefined && !`${t.fileId} ${t.lang}/${t.cb}`.includes(only)) {
    continue;
  }
  targets.push(await loadTarget(t));
}
const shotsNote = shotsDir !== undefined ? ` — screenshots -> ${shotsDir}` : "";
console.log(
  `resume check against ${baseUrl} (corpus from ${source}) at ${viewport.width}x${viewport.height}${shotsNote}`,
);
for (const t of targets) {
  console.log(
    `  ${t.lang}/${t.cb}  ${t.path}  chunks=${t.chunks} displayLines=${t.displayLines} typeableLines=${t.typeable.length}`,
  );
}
console.log("");

if (!typeOnly) {
  for (const t of targets) {
    for (const pct of pcts) {
      const r = await runSeededCase(t, pct);
      console.log(
        `${r.label.padEnd(52)} line want=${String(r.wantLine).padStart(5)} got=${String(r.resumeLine).padStart(5)}` +
          `  caretΔv=${String(r.resume.worstV).padStart(8)} anchorΔ=${String(r.resume.worstAnchor).padStart(8)}` +
          `  offTop=${String(r.resume.minOffsetTop).padStart(7)} drift=${String(r.resume.tailDrift).padStart(7)}` +
          `  sweepΔv=${r.sweep.worstV}`,
      );
    }
  }
}
if (!noSkipCase && targets[0] !== undefined) {
  const r = await runSkipSurvivalCase(targets[0]);
  console.log(
    `${r.label.padEnd(52)} skipped line ${r.skippedAtLine}; marked before=${r.markedBefore} after=${r.markedAfter}` +
      `  storedKeys=${JSON.stringify(r.storedKeys)} cursor=${JSON.stringify(r.storedCursor)}`,
  );
}
if (!seedOnly) {
  for (const t of targets) {
    for (const pct of pcts) {
      const r = await runTypedCase(t, pct);
      console.log(
        `${r.label.padEnd(52)} stopped=${String(r.stopLine).padStart(5)} resumed=${String(r.resumeLine).padStart(5)}` +
          ` (lost ${String(r.lineDrift).padStart(4)} lines)` +
          `  stopAnchorΔ=${String(r.stopAnchor).padStart(8)}` +
          `  caretΔv=${String(r.resume.worstV).padStart(8)} anchorΔ=${String(r.resume.worstAnchor).padStart(8)}` +
          `  drift=${String(r.resume.tailDrift).padStart(7)}  sweepΔv=${r.sweep.worstV}`,
      );
    }
  }
}

// ------------------------------------------------------------ verdicts -----
const CARET_TOL = 2; // px between caret centre and active char centre
const ANCHOR_TOL = 40; // px between the active row and its resting anchor
const DRIFT_TOL = 1; // px of movement across the last 10 idle samples
const LINE_TOL = 1; // display lines lost across a resume

const fails = [];
for (const r of results) {
  const w = r.resume;
  if (w.worstV === null) {
    fails.push(`${r.label}: no active char after resume`);
    continue;
  }
  if (w.missing > 0) {
    fails.push(`${r.label}: ${w.missing} samples had no caret/active char`);
  }
  if (Math.abs(w.worstV) > CARET_TOL) {
    fails.push(`${r.label}: caret off the active char by ${w.worstV}px`);
  }
  if (Math.abs(w.worstAnchor) > ANCHOR_TOL) {
    fails.push(`${r.label}: active row ${w.worstAnchor}px from its anchor`);
  }
  if (w.tailDrift > DRIFT_TOL) {
    fails.push(`${r.label}: still drifting ${w.tailDrift}px while idle`);
  }
  if (!w.caretVisible) fails.push(`${r.label}: caret not inside the viewport`);
  if (w.minOffsetTop <= 1) {
    fails.push(
      `${r.label}: active char offsetTop=${w.minOffsetTop} (its chunk is being skipped)`,
    );
  }
  if (r.lineDrift !== null && Math.abs(r.lineDrift) > LINE_TOL) {
    fails.push(
      `${r.label}: resumed ${r.lineDrift} display lines away from where it stopped`,
    );
  }
  if (r.sweep.worstV > CARET_TOL) {
    fails.push(
      `${r.label}: caret drifts ${r.sweep.worstV}px while typing after the resume`,
    );
  }
  if (r.kind === "skip") {
    if ((r.storedKeys?.length ?? 0) < 1) {
      fails.push(
        `${r.label}: the skipped line was not persisted (keys ${JSON.stringify(r.storedKeys)})`,
      );
    }
    if (r.markedAfter < 1) {
      fails.push(
        `${r.label}: the skip did not survive the resume (0 lines marked skipped)`,
      );
    }
  }
  if (r.kind === "type" && Math.abs(r.stopAnchor) > ANCHOR_TOL) {
    fails.push(
      `${r.label}: active row was ${r.stopAnchor}px from its anchor when typing stopped`,
    );
  }
}

console.log("");
if (consoleErrors.length > 0) {
  console.log(`console errors (${consoleErrors.length}):`);
  for (const e of consoleErrors.slice(0, 10)) console.log(`  ${e}`);
}
if (jsonOut !== undefined) {
  fs.writeFileSync(
    jsonOut,
    JSON.stringify({ baseUrl, source, results, fails }, null, 2),
  );
  console.log(`raw results -> ${jsonOut}`);
}
if (fails.length === 0) {
  console.log(`PASS — ${results.length} resume cases`);
} else {
  console.log(`FAIL — ${fails.length} problem(s):`);
  for (const f of fails) console.log(`  - ${f}`);
}
await browser.close();
process.exit(fails.length === 0 ? 0 : 1);
