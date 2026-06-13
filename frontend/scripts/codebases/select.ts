// SPDX-License-Identifier: AGPL-3.0-only
/**
 * Source-file selection. Generated code, minified output and vendored deps are
 * excluded per product decision; tests ARE selectable (categorized into the
 * "tests" tier, see categories.ts). The per-language rules live in ./languages;
 * this module re-exports the generic selector + slug helper and keeps a Go-named
 * wrapper for existing callers/tests.
 */
import { isSelectableFile, fileSlug } from "./languages";

export { isSelectableFile, fileSlug };

/** @deprecated use isSelectableFile("go", relPath). Kept for existing tests. */
export function isSelectableGoFile(relPath: string): boolean {
  return isSelectableFile("go", relPath);
}
