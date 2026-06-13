// SPDX-License-Identifier: AGPL-3.0-only
// Browser smoke harness for the code-typing trainer.
// Launches real Chrome via Playwright, drives the dev server (or a built
// preview), captures ALL console output / page errors / failed requests, and
// inspects how the page is composed + displayed (active page, nav items, the
// CodeView teleprompter). Used to verify each refactor increment against the
// real runtime, not just the type-checker.
//
// Usage:
//   node scripts/smoke.mjs [baseUrl] [route1 route2 ...]
//   node scripts/smoke.mjs http://localhost:3000 / /code /settings /about
//
// Resolve Playwright from the monorepo's hoisted node_modules (not a direct dep here).
import { createRequire } from "node:module";
const require = createRequire(import.meta.url);
const { chromium } = require("playwright");

const baseUrl = process.argv[2] ?? "http://localhost:3000";
const routes = process.argv.length > 3 ? process.argv.slice(3) : ["/"];

// Console noise we expect in a backend-less / auth-inert dev run; not failures.
const IGNORE = [
  /Failed to load resource.*recaptcha/i,
  /recaptcha/i,
  /firebase/i,
  /Failed to fetch.*localhost:5005/i,
  /net::ERR_CONNECTION_REFUSED/i,
  /Failed to load resource/i,
  /\/users\/.*configuration/i,
  /favicon/i,
  /google.*ad/i,
  /gpt/i,
  // SolidJS dev-mode noise from legacy module-scope signals (not a runtime fault)
  /created outside a `createRoot`/i,
  /cleanups created outside/i,
];
const ignored = (t) => IGNORE.some((re) => re.test(t));

const browser = await chromium.launch({ channel: "chrome", headless: true });
const overall = { fatal: 0, routes: [] };

for (const route of routes) {
  const page = await browser.newPage();
  const logs = [];
  const errors = [];
  const failed = [];
  page.on("console", (msg) => {
    const t = `${msg.type()}: ${msg.text()}`;
    logs.push(t);
    if ((msg.type() === "error" || msg.type() === "warning") && !ignored(t)) {
      errors.push(t);
    }
  });
  page.on("pageerror", (err) => {
    const t = `pageerror: ${err.message}`;
    if (!ignored(t)) {
      errors.push(t);
    }
  });
  page.on("requestfailed", (req) => {
    const t = `requestfailed: ${req.url()} (${req.failure()?.errorText})`;
    if (!ignored(t)) {
      failed.push(t);
    }
  });

  const url = baseUrl.replace(/\/$/, "") + route;
  let nav = "ok";
  try {
    await page.goto(url, { waitUntil: "networkidle", timeout: 20000 });
  } catch (e) {
    nav = `goto-failed: ${e.message}`;
  }
  // Let SolidJS hydrate / route resolve.
  await page.waitForTimeout(1500);

  const composition = await page.evaluate(() => {
    const pages = [...document.querySelectorAll(".page")].map((el) => ({
      id: el.id,
      visible: !el.classList.contains("hidden"),
    }));
    const activePage = pages.find((p) => p.visible)?.id ?? null;
    const nav = [...document.querySelectorAll("nav button, nav a")].map((b) =>
      // `||` is intentional: fall through *empty* strings to the first non-empty
      // label (aria-label → text → class); `??` would stop at an empty string.
      // oxlint-disable-next-line typescript/prefer-nullish-coalescing
      (b.getAttribute("aria-label") || b.textContent || b.className)
        .trim()
        .slice(0, 40),
    );
    // CodeView teleprompter signals.
    const codeRoot = document.querySelector("#pageCode");
    const codeLines = document.querySelectorAll(
      "#pageCode [class*='text-code-']",
    ).length;
    const codeText = (codeRoot?.textContent ?? "")
      .replace(/\s+/g, " ")
      .trim()
      .slice(0, 120);
    const fileButtons = [...document.querySelectorAll("#pageCode button")]
      .map((b) => b.textContent?.trim())
      .filter(Boolean)
      .slice(0, 8);
    return {
      activePage,
      pages,
      nav,
      codePresent: !!codeRoot,
      codeLines,
      codeText,
      fileButtons,
      title: document.title,
      bodyClass: document.body.className,
    };
  });

  const result = {
    route,
    nav,
    activePage: composition.activePage,
    navItems: composition.nav,
    code: {
      present: composition.codePresent,
      lines: composition.codeLines,
      sample: composition.codeText,
      files: composition.fileButtons,
    },
    consoleErrors: errors,
    failedRequests: failed,
    consoleCount: logs.length,
  };
  overall.routes.push(result);
  overall.fatal += errors.length + failed.length + (nav !== "ok" ? 1 : 0);
  await page.close();
}

await browser.close();
console.log(JSON.stringify(overall, null, 2));
process.exit(overall.fatal > 0 ? 1 : 0);
