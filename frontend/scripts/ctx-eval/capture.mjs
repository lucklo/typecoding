// SPDX-License-Identifier: AGPL-3.0-only
// Per-line capture of the context panel's answer (design-runtimeEval §4.4,
// adapted to the intel sidecar). For every line in lines.json: open the file
// on a prototype dev server with a resume cursor at that line (Playwright,
// Chrome, 1440×900, same seeding as code-context-shot.mjs), wait for the panel
// to be `ready`, dump `window.__codeContext.current()` + `stats()` to
// ctx/<id>.json, measure cold (this line) and warm (Ctrl+Enter → next line)
// latency, sum sidecar bytes per file from the network, take the canonical
// screenshots, and collect console errors. Never throws per line: a timeout is
// RECORDED (`timeout: true`), not hidden.
//
//   node scripts/ctx-eval/capture.mjs --base=http://localhost:31xx --proto=<id>
//        --out=<results/<proto>> [--lines=<lines.json>] [--only=<id substring>]
//        [--limit=N] [--ctx=on|off]
import fs from "node:fs";
import path from "node:path";
import zlib from "node:zlib";
import { fileURLToPath } from "node:url";
import { loadPlaywright } from "../load-playwright.mjs";

const here = path.dirname(fileURLToPath(import.meta.url));
const argv = process.argv.slice(2);
const arg = (n, d) => {
  const a = argv.find((x) => x.startsWith(`--${n}=`));
  return a === undefined ? d : a.slice(n.length + 3);
};
const base = arg("base", "http://localhost:3100").replace(/\/$/, "");
const proto = arg("proto", "base");
const outDir = path.resolve(arg("out", `./results-${proto}`));
const linesPath = arg("lines", path.join(here, "lines.json"));
const only = arg("only", undefined);
const limit = Number(arg("limit", "0"));
const ctxMode = arg("ctx", "on");
for (const d of ["ctx", "shots"]) fs.mkdirSync(path.join(outDir, d), { recursive: true });

const IGNORE = [
  /recaptcha/i, /firebase/i, /localhost:5005/i, /net::ERR_CONNECTION_REFUSED/i,
  /Failed to load resource/i, /configuration/i, /favicon/i, /google.*ad/i, /gpt/i,
  // backend-less dev run: better-auth cannot reach localhost:5005 (same on release)
  /Auth failed to initialize/i,
  /created outside a `createRoot`/i, /cleanups created outside/i,
];
const ignored = (t) => IGNORE.some((re) => re.test(t));

let lines = JSON.parse(fs.readFileSync(linesPath, "utf8"));
if (only !== undefined) lines = lines.filter((l) => l.id.includes(only));
if (limit > 0) lines = lines.slice(0, limit);

const { chromium } = loadPlaywright();
const browser = await chromium.launch({ channel: "chrome", headless: true });
const summary = {
  proto, base, ctxMode, capturedAt: new Date().toISOString(),
  lines: [], errors: [], payload: { byResource: {}, totalBytes: 0, gzipEstimateBytes: 0, devServer: true },
};

for (const L of lines) {
  const page = await browser.newPage({ viewport: { width: 1440, height: 900 } });
  const errors = [];
  page.on("console", (msg) => {
    const t = `${msg.type()}: ${msg.text()}`;
    if ((msg.type() === "error" || msg.type() === "warning") && !ignored(t)) errors.push(t);
  });
  page.on("pageerror", (err) => {
    const t = `pageerror: ${err.message}`;
    if (!ignored(t)) errors.push(t);
  });
  page.on("response", async (res) => {
    const url = res.url();
    if (!/\.intel\.json(\?|$)/.test(url)) return;
    try {
      if (res.status() !== 200) return;
      const body = await res.body();
      const key = url.replace(base, "");
      if (summary.payload.byResource[key] === undefined) {
        const gz = zlib.gzipSync(body).length;
        summary.payload.byResource[key] = { bytes: body.length, gzip: gz };
        summary.payload.totalBytes += body.length;
        summary.payload.gzipEstimateBytes += gz;
      }
    } catch { /* body unavailable */ }
  });
  await page.addInitScript(
    ({ lang, cb, fileId, ci, li, open }) => {
      localStorage.setItem("codeLastProject", JSON.stringify({ language: lang, codebase: cb }));
      localStorage.setItem(`codeQueue_${lang}_${cb}`, JSON.stringify({ language: lang, codebase: cb, fileIds: [fileId] }));
      localStorage.setItem("codeActiveBundles", JSON.stringify({ [`${lang}/${cb}`]: null }));
      localStorage.setItem(
        `codeProgress_${lang}_${cb}`,
        JSON.stringify({
          language: lang, codebase: cb, totalTokens: 0, totalLines: 0, typedTokens: 0, typedLines: 0,
          files: { [fileId]: { tokens: 0, lines: 0, completed: false, chunksCompleted: 0, resumeChunkIndex: ci, resumeLineIndex: li, totalTokens: 0, totalLines: 0 } },
        }),
      );
      localStorage.setItem("acceptedCookies", JSON.stringify({ security: true, analytics: false }));
      const cur = JSON.parse(localStorage.getItem("config") ?? "{}");
      localStorage.setItem("config", JSON.stringify({ ...cur, smoothCaret: "off" }));
      localStorage.setItem("codeContextOpen", JSON.stringify(open));
    },
    { lang: L.language, cb: L.codebase, fileId: L.fileId, ci: L.chunkIndex, li: L.lineIndex, open: ctxMode !== "off" },
  );
  const rec = { id: L.id, landedKey: null, timeout: false, cold: null, warm: null, prepareMs: null, prepareBytes: null, errors: [] };
  const t0 = Date.now();
  try {
    await page.goto(`${base}/code?ctx=${ctxMode}`, { waitUntil: "domcontentloaded", timeout: 30_000 });
    await page.waitForSelector('#pageCode [class*="bg-caret"]', { timeout: 20_000 });
    if (ctxMode !== "off") {
      try {
        await page.waitForSelector('[data-context-panel][data-state="ready"]', { timeout: 30_000 });
      } catch {
        rec.timeout = true;
      }
      const dump = await page.evaluate(() => {
        const panel = document.querySelector("[data-context-panel]");
        const hook = window.__codeContext;
        return { dataset: panel ? { ...panel.dataset } : null, current: hook?.current() ?? null, stats: hook?.stats() ?? null, text: panel?.innerText ?? "" };
      });
      rec.landedKey = dump.dataset?.lineKey ?? null;
      rec.expectedKey = `${L.chunkIndex}:${L.lineIndex}`;
      rec.landed = rec.landedKey === rec.expectedKey;
      const t = dump.stats?.lines?.find((x) => x.key === rec.expectedKey);
      rec.cold = t?.tReady !== undefined ? Math.round((t.tReady - t.tRequest) * 100) / 100 : null;
      rec.prepareMs = dump.stats?.prepareMs ?? null;
      rec.prepareBytes = dump.stats?.prepareBytes ?? null;
      rec.tier = dump.stats?.tier ?? null;
      rec.tool = dump.stats?.tool ?? null;
      fs.writeFileSync(
        path.join(outDir, "ctx", `${L.id.replace(/[/:]/g, "_")}.json`),
        JSON.stringify({ id: L.id, line: L, landedKey: rec.landedKey, ctx: dump.current, stats: dump.stats, text: dump.text }, null, 2),
      );
      // warm: skip to the next line (Ctrl+Enter) and time the panel's answer
      await page.evaluate(() => {
        window.dispatchEvent(new KeyboardEvent("keydown", { key: "Enter", ctrlKey: true, bubbles: true, cancelable: true }));
      });
      try {
        await page.waitForFunction(
          (prev) => {
            const p = document.querySelector("[data-context-panel]");
            return p && p.dataset.lineKey !== prev && p.dataset.state === "ready";
          },
          rec.landedKey,
          { timeout: 10_000 },
        );
        const w = await page.evaluate(() => {
          const s = window.__codeContext?.stats();
          const last = s?.lines?.[s.lines.length - 1];
          return last?.tReady !== undefined ? last.tReady - last.tRequest : null;
        });
        rec.warm = w === null ? null : Math.round(w * 100) / 100;
      } catch {
        rec.warm = null;
      }
      if (L.canonicalShot) {
        await page.addStyleTag({ content: `#pageCode [class*="bg-caret"]{animation:none!important;opacity:1!important} *,*::before,*::after{transition:none!important;animation:none!important}` });
        // back on the target line: reload is simplest and keeps the cursor seed
        await page.goto(`${base}/code?ctx=${ctxMode}`, { waitUntil: "domcontentloaded", timeout: 30_000 });
        await page.waitForSelector('[data-context-panel][data-state="ready"]', { timeout: 30_000 }).catch(() => undefined);
        await page.mouse.move(700, 400);
        await page.waitForTimeout(300);
        const stem = path.join(outDir, "shots", L.id.replace(/[/:]/g, "_"));
        await page.screenshot({ path: `${stem}.png` });
        fs.writeFileSync(`${stem}.txt`, await page.evaluate(() => document.querySelector("[data-context-panel]")?.innerText ?? ""));
        // focus-mode frame: type 5 correct chars
        await page.evaluate(() => {
          const next = () => {
            const s = document.querySelector("#pageCode [data-active-char]");
            if (!s) return null;
            const raw = s.textContent ?? "";
            if (s.children.length > 0 && raw.trim() === "") return "Tab";
            const t = raw.replace(/\s+$/, "");
            return t.length ? t[0] : " ";
          };
          for (let i = 0, n = 0; i < 20 && n < 5; i++) {
            const k = next();
            if (k === null) break;
            window.dispatchEvent(new KeyboardEvent("keydown", { key: k, bubbles: true, cancelable: true }));
            n++;
          }
        });
        await page.waitForTimeout(200);
        await page.screenshot({ path: `${stem}-focus.png` });
        rec.shots = { png: `${stem}.png`, txt: `${stem}.txt`, focusPng: `${stem}-focus.png` };
      }
    }
  } catch (e) {
    rec.timeout = true;
    rec.errors.push(`capture failed: ${e.message}`);
  }
  rec.wallMs = Date.now() - t0;
  rec.errors.push(...errors);
  summary.errors.push(...errors.map((e) => `${L.id}: ${e}`));
  summary.lines.push(rec);
  process.stdout.write(`${L.id}: landed=${rec.landed ?? "n/a"} cold=${rec.cold ?? "-"}ms warm=${rec.warm ?? "-"}ms${rec.timeout ? " TIMEOUT" : ""}${errors.length ? ` errors=${errors.length}` : ""}\n`);
  await page.close();
}
await browser.close();
fs.writeFileSync(path.join(outDir, "capture.json"), JSON.stringify(summary, null, 2));
console.log(`wrote ${path.join(outDir, "capture.json")} (${summary.lines.length} line(s), ${summary.lines.filter((l) => l.timeout).length} timeout(s))`);
