// SPDX-License-Identifier: AGPL-3.0-only
/**
 * Self-host ReDoc: `redocly build-docs` bakes a <script> tag pointing at
 * https://cdn.redocly.com/...redoc.standalone.js into the generated HTML, which
 * leaks every /docs visitor's IP/User-Agent to Redocly's CDN. This post-build
 * step copies the redoc bundle (already in node_modules) next to the generated
 * docs and rewrites the CDN URL to a local, same-origin path.
 *
 * Run after `redocly build-docs` (see the "gen-docs" script).
 */
import { copyFileSync, readFileSync, writeFileSync } from "node:fs";
import { createRequire } from "node:module";
import { fileURLToPath } from "node:url";

const require = createRequire(import.meta.url);

// Resolve the redoc bundle through @redocly/cli (which depends on redoc), so it
// works regardless of pnpm's hashed virtual-store path.
const redocFrom = createRequire(require.resolve("@redocly/cli"));
const bundlePath = redocFrom.resolve("redoc/bundles/redoc.standalone.js");

const outDir = fileURLToPath(new URL("../dist/static/api/", import.meta.url));
copyFileSync(bundlePath, `${outDir}redoc.standalone.js`);

const CDN_BUNDLE_RE =
  /https:\/\/cdn\.redocly\.com\/redoc\/[^"']*?redoc\.standalone\.js/g;

for (const file of ["internal.html", "public.html"]) {
  const path = `${outDir}${file}`;
  const html = readFileSync(path, "utf8").replace(
    CDN_BUNDLE_RE,
    "/docs/redoc.standalone.js",
  );
  writeFileSync(path, html);
}

console.log("Localized ReDoc bundle (no cdn.redocly.com at runtime).");
