// SPDX-License-Identifier: AGPL-3.0-only
// Shared Playwright loader for the scripts/ browser harnesses.
//
// Playwright is NOT a direct dependency of the frontend package; in this pnpm
// workspace it's exposed via frontend/storybook/node_modules. A plain
// require("playwright") resolved from scripts/ fails (MODULE_NOT_FOUND), so try
// a few resolution roots and return the first that works.
import { createRequire } from "node:module";

export function loadPlaywright() {
  const roots = [
    import.meta.url, // scripts/
    new URL("../storybook/package.json", import.meta.url), // frontend/storybook (pnpm)
    new URL("../package.json", import.meta.url), // frontend/
  ];
  for (const root of roots) {
    try {
      return createRequire(root)("playwright");
    } catch {
      /* try the next root */
    }
  }
  throw new Error(
    "playwright not found — run `pnpm install` (provided via frontend/storybook).",
  );
}
