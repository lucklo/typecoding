// SPDX-License-Identifier: AGPL-3.0-only
// Context-panel screenshot harness (shared by every prototype worktree).
// Opens ONE file of ONE codebase on a dev server, types N correct keystrokes
// (so the panel has an active element), waits for the panel to be `ready`,
// and writes:
//   <out>/<cb>-<file>-<chars>.png   the frame (focus mode unless --pin)
//   <out>/<cb>-<file>-<chars>.txt   [data-context-panel].innerText (text diffs)
//   <out>/<cb>-<file>-<chars>.json  window.__codeContext.current() + stats()
// Exit non-zero on console errors / pageerrors (backend noise ignored).
//
//   node scripts/code-context-shot.mjs [--base=http://localhost:3100] [--lang=go]
//        [--cb=bubbletea] [--file=0002_errors] [--chars=45] [--ctx=on|off]
//        [--out=<dir>] [--width=1440] [--height=900] [--pin]
//        [--drill='<element text>'] [--select='<chip/member label>'] [--enter]
//        [--path='<element>><label>>@doc><label>'] [--doc] [--tag=<suffix>]
//        [--line=<chunkIndex>:<lineIndex>]   resume cursor: start ON that line
//                                            (then --chars keystrokes into it)
// v2 drill-down: --drill selects a line element by text; --select moves the
// in-card selection to the drillable with that label; --enter drills once
// (Alt+Enter); --path does the whole chain (element, then select+enter per
// label); --doc toggles Alt+D. All via window.__codeContext.drill().
import fs from "node:fs";
import path from "node:path";
import { loadPlaywright } from "./load-playwright.mjs";

const argv = process.argv.slice(2);
const arg = (name, dflt) => {
  const a = argv.find((x) => x.startsWith(`--${name}=`));
  return a === undefined ? dflt : a.slice(name.length + 3);
};
const has = (name) => argv.includes(`--${name}`);

const base = arg("base", "http://localhost:3100").replace(/\/$/, "");
const lang = arg("lang", "go");
const cb = arg("cb", "bubbletea");
const fileId = arg("file", "0002_errors");
const chars = Number(arg("chars", "45"));
const ctxMode = arg("ctx", "on");
const out = path.resolve(arg("out", "./ctx-shots"));
const width = Number(arg("width", "1440"));
const height = Number(arg("height", "900"));
const drillElement = arg("drill", undefined);
const lineAt = arg("line", undefined);
const resume =
  lineAt === undefined
    ? null
    : { ci: Number(lineAt.split(":")[0]), li: Number(lineAt.split(":")[1]) };
const selectLabel = arg("select", undefined);
const drillPath = arg("path", undefined);
const tag = arg("tag", "");
fs.mkdirSync(out, { recursive: true });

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
  // backend-less dev run: better-auth cannot reach localhost:5005 (same on release)
  /Auth failed to initialize/i,
  /created outside a `createRoot`/i,
  /cleanups created outside/i,
];
const ignored = (t) => IGNORE.some((re) => re.test(t));

const { chromium } = loadPlaywright();
const browser = await chromium.launch({ channel: "chrome", headless: true });
const page = await browser.newPage({ viewport: { width, height } });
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

// Seed via addInitScript (never evaluate+reload: the outgoing document's
// pagehide flush would overwrite a live-page seed). Same keys as
// code-resume-check.mjs, plus the panel's own `codeContextOpen`.
await page.addInitScript(
  ({ lang, cb, fileId, open, resume }) => {
    localStorage.setItem(
      "codeLastProject",
      JSON.stringify({ language: lang, codebase: cb }),
    );
    localStorage.setItem(
      `codeQueue_${lang}_${cb}`,
      JSON.stringify({ language: lang, codebase: cb, fileIds: [fileId] }),
    );
    localStorage.setItem(
      "codeActiveBundles",
      JSON.stringify({ [`${lang}/${cb}`]: null }),
    );
    // --line: a resume cursor so the session opens ON the target line (same
    // seed shape as ctx-eval/capture.mjs)
    localStorage.setItem(
      `codeProgress_${lang}_${cb}`,
      JSON.stringify({
        language: lang,
        codebase: cb,
        totalTokens: 0,
        totalLines: 0,
        typedTokens: 0,
        typedLines: 0,
        files:
          resume === null
            ? {}
            : {
                [fileId]: {
                  tokens: 0,
                  lines: 0,
                  completed: false,
                  chunksCompleted: 0,
                  resumeChunkIndex: resume.ci,
                  resumeLineIndex: resume.li,
                  totalTokens: 0,
                  totalLines: 0,
                },
              },
      }),
    );
    localStorage.setItem(
      "acceptedCookies",
      JSON.stringify({ security: true, analytics: false }),
    );
    const cur = JSON.parse(localStorage.getItem("config") ?? "{}");
    localStorage.setItem(
      "config",
      JSON.stringify({ ...cur, smoothCaret: "off" }),
    );
    localStorage.setItem("codeContextOpen", JSON.stringify(open));
  },
  { lang, cb, fileId, open: ctxMode !== "off", resume },
);

await page.goto(`${base}/code?ctx=${ctxMode}`, {
  waitUntil: "domcontentloaded",
  timeout: 30_000,
});
await page.waitForSelector('#pageCode [class*="bg-caret"]', {
  timeout: 20_000,
});
if (ctxMode !== "off") {
  await page.waitForSelector("[data-context-panel]", { timeout: 10_000 });
}
await page.waitForTimeout(400);
await page.evaluate(() => document.fonts.ready);

// Type `chars` correct keystrokes (Enter at line end, Tab glyph case).
const typed = await page.evaluate((n) => {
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
  let enters = 0;
  for (let i = 0; i < n * 3 && correct < n; i++) {
    const key = nextExpected();
    if (key === null) {
      dispatch("Enter");
      if (++enters > 50) break;
      continue;
    }
    dispatch(key);
    correct++;
  }
  return correct;
}, chars);

let ready = true;
if (ctxMode !== "off") {
  try {
    await page.waitForFunction(
      () =>
        document.querySelector("[data-context-panel]")?.dataset.state ===
        "ready",
      undefined,
      { timeout: 15_000 },
    );
  } catch {
    ready = false;
  }
}
// v2: drive the drill-down through the DEV hook (same reducer the keys use)
const commands = [];
if (drillPath !== undefined) {
  const [el, ...labels] = drillPath.split(">");
  commands.push(`element:${el}`);
  // a `@doc` step toggles Alt+D (expands the member list) before the next hop
  for (const l of labels) {
    if (l === "@doc") commands.push("doc");
    else commands.push(`select:${l}`, "enter");
  }
} else {
  if (drillElement !== undefined) commands.push(`element:${drillElement}`);
  if (selectLabel !== undefined) commands.push(`select:${selectLabel}`);
  if (has("enter")) commands.push("enter");
}
if (has("doc")) commands.push("doc");
if (commands.length > 0) {
  await page.evaluate((cmds) => window.__codeContext?.drill(cmds), commands);
  await page.waitForTimeout(100);
}
if (has("pin")) await page.mouse.move(700, 400); // reveal the chrome
await page.addStyleTag({
  content: `#pageCode [class*="bg-caret"]{animation:none!important;opacity:1!important} *,*::before,*::after{transition:none!important;animation:none!important}`,
});
await page.waitForTimeout(150);

const stem = path.join(
  out,
  `${cb}-${fileId}-${lineAt === undefined ? "" : `${lineAt.replace(":", "_")}-`}${chars}${ctxMode === "off" ? "-off" : ""}${tag ? `-${tag}` : ""}`,
);
await page.screenshot({ path: `${stem}.png` });
const dump = await page.evaluate(() => {
  const panel = document.querySelector("[data-context-panel]");
  const hook = window.__codeContext;
  return {
    text: panel?.innerText ?? "",
    dataset: panel ? { ...panel.dataset } : null,
    current: hook?.current() ?? null,
    stats: hook?.stats() ?? null,
    // layout probe: rects + scroll offsets of the panel, every card and the
    // facts line (a rect left of the panel = horizontal clipping)
    layout: [
      ...(panel ? [panel] : []),
      ...document.querySelectorAll(
        "[data-context-panel] [data-card], [data-line-facts], [data-also-on-line], [data-breadcrumb]",
      ),
    ].map((el) => {
      const r = el.getBoundingClientRect();
      return {
        el:
          el.getAttribute("data-card") ??
          [...el.attributes]
            .map((a) => a.name)
            .find((n) => n.startsWith("data-")) ??
          el.tagName,
        x: Math.round(r.x),
        w: Math.round(r.width),
        y: Math.round(r.y),
        h: Math.round(r.height),
        scrollLeft: el.scrollLeft,
        scrollWidth: el.scrollWidth,
        clientWidth: el.clientWidth,
      };
    }),
  };
});
fs.writeFileSync(`${stem}.txt`, dump.text);
fs.writeFileSync(
  `${stem}.json`,
  JSON.stringify(
    {
      base,
      lang,
      cb,
      fileId,
      chars,
      typed,
      ready,
      dataset: dump.dataset,
      current: dump.current,
      stats: dump.stats,
      layout: dump.layout,
      errors,
    },
    null,
    2,
  ),
);
await browser.close();
console.log(
  JSON.stringify(
    {
      png: `${stem}.png`,
      typed,
      ready,
      lineKey: dump.dataset?.lineKey,
      state: dump.dataset?.state,
      selected: dump.dataset?.selectedElement,
      drill: dump.current?.drill,
      focus:
        dump.current?.focus === undefined
          ? null
          : {
              card: dump.current.focus.card,
              name: dump.current.focus.qualifiedName ?? dump.current.focus.name,
              origin: dump.current.focus.origin.label,
              params: dump.current.focus.params?.length,
              returns: dump.current.focus.returns?.length,
              members: dump.current.focus.groups?.map(
                (g) => `${g.label}:${g.members.length}`,
              ),
              drillables: dump.current.focus.drillables.length,
            },
      facts: dump.current?.facts,
      errors,
    },
    null,
    2,
  ),
);
process.exit(errors.length > 0 || (ctxMode !== "off" && !ready) ? 1 : 0);
