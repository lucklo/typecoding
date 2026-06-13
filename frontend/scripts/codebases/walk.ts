// SPDX-License-Identifier: AGPL-3.0-only
/**
 * Recursive directory walk for codebase ingestion. Yields every repo-relative
 * POSIX path that passes the language's selection filter, so the build can list
 * the whole repo (file tree) without an explicit order.json enumeration.
 */
import { readdir } from "node:fs/promises";
import { join, relative, sep } from "node:path";
import { isSelectableFile, shouldPruneDir, type LanguageId } from "./languages";

function toPosix(p: string): string {
  return sep === "/" ? p : p.split(sep).join("/");
}

/**
 * Walk `root` recursively, returning sorted repo-relative POSIX paths of all
 * selectable files for `langId`. Prunes vendored/build/dot-directories early.
 */
export async function walkFiles(
  root: string,
  langId: LanguageId,
): Promise<string[]> {
  const out: string[] = [];

  async function recurse(absDir: string): Promise<void> {
    let entries;
    try {
      entries = await readdir(absDir, { withFileTypes: true });
    } catch {
      return; // unreadable dir — skip
    }
    for (const entry of entries) {
      const name = entry.name;
      const abs = join(absDir, name);
      if (entry.isDirectory()) {
        if (shouldPruneDir(name)) continue;
        await recurse(abs);
      } else if (entry.isFile()) {
        const rel = toPosix(relative(root, abs));
        if (isSelectableFile(langId, rel)) out.push(rel);
      }
    }
  }

  await recurse(root);
  // Deterministic code-point sort (NOT localeCompare, which varies by machine +
  // LANG). This is just a stable input order; the builder does the final
  // meatiness ordering after tokenization.
  out.sort((a, b) => (a < b ? -1 : a > b ? 1 : 0));
  return out;
}

/** @deprecated use walkFiles(root, "go"). Kept for existing callers. */
export async function walkGoFiles(root: string): Promise<string[]> {
  return walkFiles(root, "go");
}
