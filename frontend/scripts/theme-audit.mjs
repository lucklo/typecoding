// SPDX-License-Identifier: AGPL-3.0-only
// Theme legibility audit for the code-typing view.
//
// Renders the real /code page once (real corpus file, real typed/untyped/error
// state), then for every theme in constants/themes.ts: applies the theme's CSS
// variables inline, measures the BROWSER-computed syntax token colors (the
// color-mix/OKLCH derivations in styles/code.scss cannot be faithfully
// reimplemented in Node), computes contrast + distinctness metrics, and saves a
// clipped screenshot. Output feeds the theme cull review.
//
// Plain JS (.mjs, like smoke.mjs / code-typing-check.mjs) so the repo's
// type-aware lint doesn't apply — but it imports the TS themes constant, so run
// it through tsx:
//   npx tsx scripts/theme-audit.mjs [baseUrl] [outDir]
// Preconditions: vite dev running (default http://localhost:3000) with a corpus
// (npm run dev-data).
import * as fs from "node:fs";
import * as path from "node:path";

import { themes } from "../src/ts/constants/themes";
import { loadPlaywright } from "./load-playwright.mjs";

const baseUrl = process.argv[2] ?? "http://localhost:3000";
const outDir = process.argv[3] ?? "/tmp/theme-audit";
const shotsDir = path.join(outDir, "shots");
fs.mkdirSync(shotsDir, { recursive: true });

const SRC_LANG = "php";
const SRC_CB = "carbon";
const MIN_LINES = 60;

// ---------------------------------------------------------------------------
// Color math (Node side). Contrast per WCAG; distinctness per Oklab deltaE.
// ---------------------------------------------------------------------------
function hexToRgb(hex) {
  let h = hex.replace("#", "");
  if (h.length === 3 || h.length === 4) {
    h = [...h].map((c) => c + c).join("");
  }
  return [
    parseInt(h.slice(0, 2), 16),
    parseInt(h.slice(2, 4), 16),
    parseInt(h.slice(4, 6), 16),
  ];
}

function linearize(c8) {
  const c = c8 / 255;
  return c <= 0.04045 ? c / 12.92 : ((c + 0.055) / 1.055) ** 2.4;
}

function luminance(rgb) {
  return (
    0.2126 * linearize(rgb[0]) +
    0.7152 * linearize(rgb[1]) +
    0.0722 * linearize(rgb[2])
  );
}

function contrast(a, b) {
  const la = luminance(a);
  const lb = luminance(b);
  return (Math.max(la, lb) + 0.05) / (Math.min(la, lb) + 0.05);
}

/** Source-over blend of fg at `alpha` onto an opaque bg (sRGB space — matches
 * how the browser composites element opacity over a solid page bg). */
function blend(fg, bg, alpha) {
  return [0, 1, 2].map((i) => Math.round(alpha * fg[i] + (1 - alpha) * bg[i]));
}

function oklab(rgb) {
  const [R, G, B] = rgb.map(linearize);
  const l = Math.cbrt(0.4122214708 * R + 0.5363325363 * G + 0.0514459929 * B);
  const m = Math.cbrt(0.2119034982 * R + 0.6806995451 * G + 0.1073969566 * B);
  const s = Math.cbrt(0.0883024619 * R + 0.2817188376 * G + 0.6299787005 * B);
  return [
    0.2104542553 * l + 0.793617785 * m - 0.0040720468 * s,
    1.9779984951 * l - 2.428592205 * m + 0.4505937099 * s,
    0.0259040371 * l + 0.7827717662 * m - 0.808675766 * s,
  ];
}

function deltaEok(a, b) {
  const [l1, a1, b1] = oklab(a);
  const [l2, a2, b2] = oklab(b);
  return Math.sqrt((l1 - l2) ** 2 + (a1 - a2) ** 2 + (b1 - b2) ** 2);
}

const toHex = (rgb) =>
  `#${rgb.map((c) => c.toString(16).padStart(2, "0")).join("")}`;

// ---------------------------------------------------------------------------
// Metric thresholds (balanced bar; serika_dark-anchored — see calibration).
// ---------------------------------------------------------------------------
const TOKENS = [
  "keyword",
  "operator",
  "constant",
  "number",
  "string",
  "type",
  "function",
  "variable",
  "plain",
  "punctuation",
  "comment",
];
// The tokens meant to carry hue separation (variable/plain are text by design,
// comment is deliberately muted) — used for the d2 palette-spread signal.
const COLORED8 = [
  "keyword",
  "operator",
  "constant",
  "number",
  "string",
  "type",
  "function",
  "punctuation",
];

// Metrics: m1 min token contrast active-line untyped (40% over bg); m2 upcoming
// (30%); m3 typed (full opacity); m4 doc-comment (60%); m5 error; m6 caret;
// m7 main; m8 sub; m9 text; d1 min deltaEok(error, any token); d2 palette spread.
function classify(m) {
  const failures = [];
  if (m.m3 < 2.5) {
    failures.push(`typed token contrast ${m.m3.toFixed(2)} < 2.5`);
  }
  if (m.m9 < 4.0) failures.push(`text contrast ${m.m9.toFixed(2)} < 4.0`);
  if (m.m1 < 1.5) {
    failures.push(`untyped@40% contrast ${m.m1.toFixed(2)} < 1.5`);
  }
  if (m.m6 < 1.6) failures.push(`caret contrast ${m.m6.toFixed(2)} < 1.6`);
  if (m.m5 < 1.8 && m.d1 < 0.06) {
    failures.push(
      `error illegible AND indistinct (CR ${m.m5.toFixed(2)}, dE ${m.d1.toFixed(3)})`,
    );
  }
  if (m.m1 < 1.25 || m.m6 < 1.3) {
    return { classification: "auto-cull", failures };
  }
  if (failures.length > 0) return { classification: "hard-fail", failures };
  // Strong-pass anchored at 0.85x serika_dark (the shipped default defines
  // "acceptable"): m1 1.666, m3 3.416, m5 2.70, m6 6.55, d1 0.171.
  const strong =
    m.m3 >= 2.9 && m.m1 >= 1.4 && m.m6 >= 3.0 && m.m5 >= 2.3 && m.d1 >= 0.1;
  return { classification: strong ? "strong-pass" : "borderline", failures };
}

// ---------------------------------------------------------------------------
// Harness
// ---------------------------------------------------------------------------
async function getJson(url) {
  const res = await fetch(url);
  if (!res.ok) throw new Error(`${url} -> ${res.status}`);
  return res.json();
}

// Dev-sample corpus files are tiny (<20 lines), so tile the largest sample's
// chunks into a synthetic ~MIN_LINES file and serve it via route interception —
// the exact pattern of code-typing-check.mjs (real segments, real tokenTypes).
async function buildSyntheticFile() {
  const cbase = `${baseUrl}/code_sequential/${SRC_LANG}/${SRC_CB}`;
  const idx = await getJson(`${cbase}/index.json`);
  const spine = await getJson(`${cbase}/${idx.spine}`);
  const entries = Array.isArray(spine) ? spine : (spine.files ?? []);
  let src = null;
  for (const e of entries.slice(0, 12)) {
    const fileId = e.fileId ?? e.id;
    if (fileId === undefined) continue;
    try {
      const f = await getJson(`${cbase}/files/${fileId}.json`);
      const lines = (f.chunks ?? []).reduce(
        (n, c) => n + (c.lines ?? []).length,
        0,
      );
      if (src === null || lines > src.lines) src = { fileId, lines, file: f };
    } catch {
      /* try next */
    }
  }
  if (src === null || src.lines === 0) {
    throw new Error(`no usable file in ${SRC_LANG}/${SRC_CB} corpus`);
  }
  const srcChunks = src.file.chunks ?? [];
  const copies = Math.max(1, Math.ceil(MIN_LINES / src.lines));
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
        if (ln.hasCode === true) codeLines++;
        tokens += ln.tokenCount ?? 0;
      }
      chunks.push({ ...ch, id: `${src.fileId}::c${order}`, order, lines });
      order++;
    }
  }
  const spineName = "audit.spine.json";
  return {
    fileId: src.fileId,
    spineName,
    indexJson: {
      version: 1,
      language: SRC_LANG,
      codebase: SRC_CB,
      repo: "audit",
      commit: "AUDIT",
      license: "audit",
      totals: { tokens, codeLines, files: 1 },
      spine: spineName,
    },
    spineJson: [{ order: 1, fileId: src.fileId, path: "audit" }],
    fileJson: {
      order: 1,
      fileId: src.fileId,
      original: src.file.original ?? {
        path: "audit",
        repo: "audit",
        commit: "AUDIT",
      },
      license: src.file.license ?? "audit",
      length: { tokens, codeLines, totalLines },
      chunks,
    },
  };
}

async function main() {
  const syn = await buildSyntheticFile();
  console.log(
    `theme-audit: synthetic ${SRC_LANG}/${SRC_CB} file ${syn.fileId} (tiled)`,
  );

  const { chromium } = loadPlaywright();
  const browser = await chromium.launch({ channel: "chrome", headless: true });
  const page = await browser.newPage({
    viewport: { width: 1280, height: 800 },
    deviceScaleFactor: 2,
  });
  page.on("pageerror", (e) => console.error(`pageerror: ${e.message}`));
  // tsx (esbuild keepNames) injects __name(...) calls into functions that
  // Playwright serializes into the page — shim it so evaluates don't throw.
  await page.addInitScript("window.__name = window.__name || ((f, n) => f);");

  // Serve the tiled file through the three fetches loadProject makes.
  const b = `**/code_sequential/${SRC_LANG}/${SRC_CB}`;
  const fulfillJson = (route, obj) =>
    route.fulfill({ contentType: "application/json", body: JSON.stringify(obj) });
  await page.route(`${b}/index.json`, (r) => fulfillJson(r, syn.indexJson));
  await page.route(`${b}/${syn.spineName}`, (r) => fulfillJson(r, syn.spineJson));
  await page.route(`${b}/files/${syn.fileId}.json`, (r) =>
    fulfillJson(r, syn.fileJson),
  );

  await page.goto(`${baseUrl}/code`, {
    waitUntil: "networkidle",
    timeout: 30_000,
  });
  // Seed: suppress the consent modal (decline analytics), pin the project +
  // queue head with fresh progress so the file opens at chunk 0.
  await page.evaluate(
    (args) => {
      const { lang, cb, fid } = args;
      localStorage.setItem(
        "acceptedCookies",
        JSON.stringify({ security: true, analytics: false }),
      );
      localStorage.setItem(
        "codeLastProject",
        JSON.stringify({ language: lang, codebase: cb }),
      );
      localStorage.setItem(
        `codeQueue_${lang}_${cb}`,
        JSON.stringify({ language: lang, codebase: cb, fileIds: [fid] }),
      );
      localStorage.setItem(
        `codeProgress_${lang}_${cb}`,
        JSON.stringify({ language: lang, codebase: cb, files: {} }),
      );
    },
    { lang: SRC_LANG, cb: SRC_CB, fid: syn.fileId },
  );
  await page.reload({ waitUntil: "networkidle", timeout: 30_000 });
  await page.waitForSelector('#pageCode [class*="bg-caret"]', {
    timeout: 15_000,
  });
  await page.waitForTimeout(450);
  await page.evaluate(() => document.fonts.ready);

  // Identical frame for every screenshot: ~18 correct keystrokes then one wrong
  // one (persistent error char). Keystroke pattern from code-typing-check.mjs.
  const typed = await page.evaluate(() => {
    const nextExpected = () => {
      const span = document.querySelector("#pageCode [data-active-char]");
      if (!span) return null;
      const raw = span.textContent ?? "";
      if (span.children.length > 0 && raw.trim() === "") return "Tab";
      const text = raw.replace(/\s+$/, "");
      return text.length > 0 ? text[0] : " ";
    };
    const dispatch = (key) => {
      window.dispatchEvent(
        new KeyboardEvent("keydown", { key, bubbles: true, cancelable: true }),
      );
      void document.body.getBoundingClientRect();
    };
    let correct = 0;
    for (let i = 0; i < 40 && correct < 18; i++) {
      const key = nextExpected();
      if (key === null) {
        dispatch("Enter");
        continue;
      }
      dispatch(key);
      correct++;
    }
    const expected = nextExpected();
    if (expected !== null && expected !== "Tab") {
      dispatch(expected === "z" ? "x" : "z");
    }
    const errorVisible = document.querySelector("#pageCode .text-error") !== null;
    if (!errorVisible) {
      // Strict/no-advance input: paint one upcoming char with the exact error
      // presentation from CodeSegmentView so every shot shows it.
      const span = document.querySelector("#pageCode [data-active-char]");
      if (span) {
        span.classList.add(
          "text-error",
          "underline",
          "decoration-error",
          "decoration-2",
        );
      }
    }
    return { correct, errorNatural: errorVisible };
  });
  console.log(
    `theme-audit: typed ${typed.correct} chars, error ${typed.errorNatural ? "natural" : "injected"}`,
  );

  // Visual pins: caret must not blink through a screenshot; color transitions
  // must not smear measurements between themes. Keyframe ANIMATIONS stay (they
  // are part of a theme's look; the shot just samples one frame).
  await page.addStyleTag({
    content: `
      #pageCode [class*="bg-caret"] { animation: none !important; opacity: 1 !important; }
      *, *::before, *::after { transition: none !important; }
    `,
  });

  // Probe strip: real token classes in the three opacity contexts the code view
  // uses (typed = bare, active-line untyped = opacity-40 per char, upcoming
  // lines = opacity-30 wrapper) + UI colors. Off-screen but rendered.
  await page.evaluate((tokens) => {
    const mk = (ctx, wrapCls, spanCls) => {
      const div = document.createElement("div");
      div.dataset.ctx = ctx;
      if (wrapCls) div.className = wrapCls;
      for (const t of tokens) {
        const s = document.createElement("span");
        s.dataset.token = t;
        s.className = spanCls(t);
        s.textContent = "x";
        div.appendChild(s);
      }
      return div;
    };
    const root = document.createElement("div");
    root.id = "__themeProbe";
    root.setAttribute("aria-hidden", "true");
    root.style.cssText = "position:fixed;left:-99999px;top:0";
    root.appendChild(mk("typed", "", (t) => `text-code-${t}`));
    root.appendChild(mk("active", "", (t) => `opacity-40 text-code-${t}`));
    root.appendChild(mk("upcoming", "opacity-30", (t) => `text-code-${t}`));
    root.appendChild(mk("comment60", "opacity-60", () => "text-code-comment"));
    const ui = document.createElement("div");
    ui.dataset.ctx = "ui";
    for (const [name, cls] of [
      ["main", "text-main"],
      ["sub", "text-sub"],
      ["text", "text-text"],
      ["error", "text-error"],
      ["caret", "bg-caret"],
    ]) {
      const s = document.createElement("span");
      s.dataset.token = name;
      s.className = cls;
      s.textContent = "x";
      ui.appendChild(s);
    }
    root.appendChild(ui);
    document.body.appendChild(root);
  }, TOKENS);

  // Clip: the code viewport pane (CodeView's font-mono overflow-hidden root).
  const clip = await page.evaluate(() => {
    const el =
      document.querySelector("#pageCode div.font-mono.overflow-hidden") ??
      document.querySelector("#pageCode");
    if (!el) return null;
    const r = el.getBoundingClientRect();
    return {
      x: Math.max(0, r.x),
      y: Math.max(0, r.y),
      width: Math.min(r.width, 1280 - Math.max(0, r.x)),
      height: Math.min(r.height, 560),
    };
  });
  if (clip === null) throw new Error("code viewport not found for clipping");

  const measure = () =>
    page.evaluate(() => {
      const canvas = document.createElement("canvas");
      canvas.width = 1;
      canvas.height = 1;
      const cx = canvas.getContext("2d", { willReadFrequently: true });
      if (!cx) throw new Error("no 2d context");
      const norm = (str) => {
        cx.clearRect(0, 0, 1, 1);
        cx.fillStyle = "#000";
        cx.fillStyle = str; // invalid strings keep previous — detectable as black
        cx.fillRect(0, 0, 1, 1);
        const d = cx.getImageData(0, 0, 1, 1).data;
        return [d[0], d[1], d[2], d[3] / 255];
      };
      const root = document.getElementById("__themeProbe");
      if (!root) throw new Error("probe missing");
      const effOpacity = (el) => {
        let o = 1;
        let n = el;
        while (n && n !== root.parentElement) {
          o *= parseFloat(getComputedStyle(n).opacity || "1");
          n = n.parentElement;
        }
        return o;
      };
      const out = {};
      for (const div of root.children) {
        const ctx = div.dataset.ctx ?? "?";
        out[ctx] = {};
        for (const span of div.children) {
          const tok = span.dataset.token ?? "?";
          const cs = getComputedStyle(span);
          const [r, g, bl] = norm(tok === "caret" ? cs.backgroundColor : cs.color);
          out[ctx][tok] = { rgb: [r, g, bl], alpha: effOpacity(span) };
        }
      }
      const bodyBg = norm(getComputedStyle(document.body).backgroundColor);
      const htmlBg = norm(
        getComputedStyle(document.documentElement).backgroundColor,
      );
      const bg = bodyBg[3] > 0 ? bodyBg : htmlBg;
      const bgImages = ["html", "body", "#pageCode"]
        .map((sel) => {
          const el =
            sel === "html"
              ? document.documentElement
              : sel === "body"
                ? document.body
                : document.querySelector(sel);
          return el ? getComputedStyle(el).backgroundImage : "none";
        })
        .filter((v) => v !== "none");
      return { probe: out, bg: [bg[0], bg[1], bg[2]], bgImages };
    });

  const applyTheme = async (name, theme) => {
    const vars = {
      "--bg-color": theme.bg,
      "--main-color": theme.main,
      "--caret-color": theme.caret,
      "--sub-color": theme.sub,
      "--sub-alt-color": theme.subAlt,
      "--text-color": theme.text,
      "--error-color": theme.error,
      "--error-extra-color": theme.errorExtra,
      "--colorful-error-color": theme.colorfulError,
      "--colorful-error-extra-color": theme.colorfulErrorExtra,
    };
    // darkMode class parity with theme-controller (HSL lightness < 50).
    const [r, g, bl] = hexToRgb(theme.bg);
    const lightness = (Math.max(r, g, bl) / 255 + Math.min(r, g, bl) / 255) / 2;
    const cssState = await page.evaluate(
      ({ v, dark, n, hasCss }) => {
        for (const [k, val] of Object.entries(v)) {
          document.documentElement.style.setProperty(k, val);
        }
        document.body.classList.toggle("darkMode", dark);
        const id = "__themeAuditCss";
        const prev = document.getElementById(id);
        if (prev) prev.remove();
        if (hasCss !== true) return Promise.resolve("none");
        return new Promise((res) => {
          const link = document.createElement("link");
          link.id = id;
          link.rel = "stylesheet";
          link.href = `/themes/${n}.css`;
          const to = setTimeout(() => res("timeout"), 3000);
          link.onload = () => {
            clearTimeout(to);
            res("loaded");
          };
          link.onerror = () => {
            clearTimeout(to);
            res("error");
          };
          document.head.appendChild(link);
        });
      },
      { v: vars, dark: lightness < 0.5, n: name, hasCss: theme.hasCss },
    );
    await page.evaluate(
      () =>
        new Promise((res) =>
          requestAnimationFrame(() => requestAnimationFrame(res)),
        ),
    );
    await page.waitForTimeout(50);
    return cssState;
  };

  // Sanity: inline vars must actually drive the rendered bg.
  {
    const first = themes["8008"];
    await applyTheme("8008", first);
    const m = await measure();
    const want = hexToRgb(first.bg);
    const drift = Math.max(...[0, 1, 2].map((i) => Math.abs(m.bg[i] - want[i])));
    if (drift > 3) {
      throw new Error(
        `sanity failed: body bg ${m.bg} != theme bg ${want} — var wiring wrong`,
      );
    }
    console.log("theme-audit: var wiring sanity OK");
  }

  const records = [];
  const names = Object.keys(themes).sort();
  let done = 0;
  for (const name of names) {
    const theme = themes[name];
    try {
      const cssState = await applyTheme(name, theme);
      const m = await measure();
      const bg = m.bg;
      const themeBg = hexToRgb(theme.bg);
      const flags = [];
      if (cssState === "error" || cssState === "timeout") {
        flags.push("css_load_error");
      }
      if (
        m.bgImages.length > 0 ||
        Math.max(...[0, 1, 2].map((i) => Math.abs(bg[i] - themeBg[i]))) > 8
      ) {
        flags.push("decorative_bg");
      }

      const tokRgb = (ctx, t) => m.probe[ctx][t].rgb;
      const tokAlpha = (ctx, t) => m.probe[ctx][t].alpha;
      const crAt = (ctx, t) =>
        contrast(blend(tokRgb(ctx, t), bg, tokAlpha(ctx, t)), bg);
      const minOver = (ctx) => Math.min(...TOKENS.map((t) => crAt(ctx, t)));
      const ui = (t) => tokRgb("ui", t);

      const metrics = {
        m1: minOver("active"),
        m2: minOver("upcoming"),
        m3: minOver("typed"),
        m4: crAt("comment60", "comment"),
        m5: contrast(ui("error"), bg),
        m6: contrast(ui("caret"), bg),
        m7: contrast(ui("main"), bg),
        m8: contrast(ui("sub"), bg),
        m9: contrast(ui("text"), bg),
        d1: Math.min(
          ...TOKENS.map((t) => deltaEok(ui("error"), tokRgb("typed", t))),
        ),
        d2min: 0,
        d2mean: 0,
      };
      const pairs = [];
      for (let i = 0; i < COLORED8.length; i++) {
        for (let j = i + 1; j < COLORED8.length; j++) {
          pairs.push(
            deltaEok(tokRgb("typed", COLORED8[i]), tokRgb("typed", COLORED8[j])),
          );
        }
      }
      metrics.d2min = Math.min(...pairs);
      metrics.d2mean = pairs.reduce((a, x) => a + x, 0) / pairs.length;

      const { classification, failures } = classify(metrics);
      await page.screenshot({ path: path.join(shotsDir, `${name}.png`), clip });

      records.push({
        theme: name,
        hasCss: theme.hasCss === true,
        colors: theme,
        measuredTokens: Object.fromEntries(
          TOKENS.map((t) => [t, toHex(tokRgb("typed", t))]),
        ),
        bg: toHex(bg),
        metrics: Object.fromEntries(
          Object.entries(metrics).map(([k, v]) => [k, Number(v.toFixed(3))]),
        ),
        classification,
        failures,
        flags,
      });
    } catch (e) {
      console.error(`theme-audit: ${name} FAILED — ${String(e)}`);
      records.push({
        theme: name,
        hasCss: theme.hasCss === true,
        colors: theme,
        classification: "error",
        failures: [String(e)],
        flags: ["harness_error"],
      });
    }
    done++;
    if (done % 25 === 0) console.log(`theme-audit: ${done}/${names.length}`);
  }

  await browser.close();

  fs.writeFileSync(
    path.join(outDir, "metrics.json"),
    JSON.stringify({ generatedFor: names.length, records }, null, 1),
  );

  const byClass = {};
  for (const r of records) {
    byClass[r.classification] = (byClass[r.classification] ?? 0) + 1;
  }
  console.log("\ntheme-audit summary:", byClass);
  const worst = [...records]
    .filter((r) => r.metrics)
    .sort((a, b) => a.metrics.m1 - b.metrics.m1)
    .slice(0, 15);
  console.log("\nworst by untyped legibility (m1):");
  for (const r of worst) {
    const fl = r.flags.length > 0 ? ` [${r.flags.join(",")}]` : "";
    console.log(
      `  ${r.theme.padEnd(24)} m1=${r.metrics.m1} m3=${r.metrics.m3} m6=${r.metrics.m6} ${r.classification}${fl}`,
    );
  }
  console.log(
    `\nwrote ${path.join(outDir, "metrics.json")} + ${records.length} shots`,
  );
}

await main();
