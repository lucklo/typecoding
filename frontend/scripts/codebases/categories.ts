// SPDX-License-Identifier: AGPL-3.0-only
/**
 * File categorization for the ingestion pipeline.
 *
 * Every *selectable* file (see languages.ts `isSelectableFile`) is assigned one
 * of four roles, which drive the served ordering:
 *   - "core"     core functionality / meaty code         (typed first)
 *   - "tests"    the project's tests in the target lang   (after core)
 *   - "others"   relevant but not core/tests (examples…)  (last)
 *   - "excluded" low value — dropped from the corpus entirely
 *
 * The category is resolved as: per-codebase editorial rules (curation/<lang>/
 * <slug>/categories.json, authored from the file listing) → a built-in
 * heuristic classifier → the rules' `default` (else "core"). So categories.json
 * only needs to record OVERRIDES; the built-in test/example detection applies
 * for free.
 *
 * This is build-time only (never shipped to the browser), so its schema lives
 * here rather than in @monkeytype/schemas.
 */
import { existsSync } from "node:fs";
import { readFile } from "node:fs/promises";
import { join } from "node:path";
import { type LanguageId } from "./languages";

export type Category = "core" | "tests" | "others" | "excluded";

/** One editorial rule: any matching glob assigns `category` (first rule wins). */
export type CategoryRule = { category: Category; match: string[] };

/** Parsed curation/<lang>/<slug>/categories.json. */
export type CategoryRules = {
  /** fallback when no rule matches and the built-in classifier has no opinion */
  default?: Category;
  rules: CategoryRule[];
};

/** Tier ordering for the kept categories (excluded files are dropped). */
export const TIER_RANK: Record<Exclude<Category, "excluded">, number> = {
  core: 0,
  tests: 1,
  others: 2,
};

/* ------------------------------ glob matching ----------------------------- */

const REGEX_SPECIAL = /[.+^${}()|[\]\\]/;
const globCache = new Map<string, RegExp>();

/**
 * Compile a minimal POSIX-style glob to an anchored RegExp:
 *   `**` = any run of path segments, `*` = any run of non-`/`, `?` = one non-`/`.
 * No brace/character-class support — rules are hand-authored and stay simple.
 */
function globToRegExp(glob: string): RegExp {
  const cached = globCache.get(glob);
  if (cached !== undefined) return cached;
  let out = "";
  let i = 0;
  while (i < glob.length) {
    const c = glob[i] ?? "";
    if (c === "*") {
      if (glob[i + 1] === "*") {
        if (glob[i + 2] === "/") {
          out += "(?:.*/)?"; // `**/` — zero or more leading segments
          i += 3;
        } else {
          out += ".*"; // trailing `**`
          i += 2;
        }
      } else {
        out += "[^/]*";
        i += 1;
      }
    } else if (c === "?") {
      out += "[^/]";
      i += 1;
    } else {
      out += REGEX_SPECIAL.test(c) ? `\\${c}` : c;
      i += 1;
    }
  }
  const re = new RegExp(`^${out}$`);
  globCache.set(glob, re);
  return re;
}

function matchesAny(globs: string[], relPath: string): boolean {
  for (const g of globs) {
    if (globToRegExp(g).test(relPath)) return true;
  }
  return false;
}

/* --------------------------- built-in classifier -------------------------- */

type TestRule = { dirs?: string[]; regexes?: RegExp[] };

/**
 * Per-language test-file detection. These patterns USED to live in languages.ts
 * `EXCLUDES` (where they dropped tests entirely); they now route tests into the
 * "tests" tier instead. Keyed by extension so a regex can't misfire across langs.
 */
const TEST_RULES: Record<LanguageId, TestRule> = {
  c: { dirs: ["test", "tests"], regexes: [/_test\.(c|h)$/] },
  cpp: { dirs: ["test", "tests"], regexes: [/_test\.(cc|cpp|cxx|hpp|hh|h)$/] },
  csharp: { dirs: ["test", "tests"], regexes: [/Tests?\.cs$/] },
  go: { regexes: [/_test\.go$/] },
  java: {
    dirs: ["test", "tests"],
    regexes: [/Test\.java$/, /Tests\.java$/, /IT\.java$/],
  },
  javascript: {
    dirs: ["test", "tests", "__tests__"],
    regexes: [/\.(test|spec)\.(js|jsx|mjs|cjs|ts|tsx|mts|cts)$/],
  },
  kotlin: { dirs: ["test", "tests"], regexes: [/Test\.kt$/, /Tests\.kt$/] },
  php: { dirs: ["test", "tests"], regexes: [/Test\.php$/] },
  python: {
    dirs: ["test", "tests"],
    regexes: [/(^|\/)test_[^/]*\.pyi?$/, /_test\.pyi?$/],
  },
  rust: { dirs: ["tests"] },
  swift: { dirs: ["test", "tests", "Tests"], regexes: [/Tests?\.swift$/] },
  typescript: {
    dirs: ["test", "tests", "__tests__"],
    regexes: [/\.(test|spec)\.(js|jsx|mjs|cjs|ts|tsx|mts|cts)$/],
  },
};

/**
 * Directory components that mark relevant-but-not-core code -> "others".
 * Covers common example/tutorial/doc-source/benchmark conventions (incl.
 * non-standard names like fastapi's `docs_src`) so illustrative code never
 * opens a project. Bare `doc`/`docs` is intentionally excluded — real source
 * lives there in some repos; mark those per-codebase if needed.
 */
const OTHERS_DIRS = new Set([
  "example",
  "examples",
  "sample",
  "samples",
  "demo",
  "demos",
  "bench",
  "benches",
  "benchmark",
  "benchmarks",
  "tutorial",
  "tutorials",
  "docs_src",
  "doc_src",
  "cookbook",
  "cookbooks",
  "recipe",
  "recipes",
  "snippet",
  "snippets",
  "playground",
  "playgrounds",
  "sandbox",
  "sandboxes",
]);

/**
 * Heuristic category for a selectable file, or `undefined` when it looks like
 * ordinary core code (no opinion — let the rules' `default` decide).
 */
export function classifyBuiltin(
  langId: LanguageId,
  relPath: string,
): Category | undefined {
  const parts = relPath.split("/");

  const test = TEST_RULES[langId];
  for (const d of test.dirs ?? []) {
    if (parts.includes(d)) return "tests";
  }
  for (const re of test.regexes ?? []) {
    if (re.test(relPath)) return "tests";
  }

  for (const p of parts) {
    if (OTHERS_DIRS.has(p)) return "others";
  }

  return undefined;
}

/* ------------------------------ rules loading ----------------------------- */

const CATEGORIES = new Set<Category>(["core", "tests", "others", "excluded"]);

function isCategory(v: unknown): v is Category {
  return typeof v === "string" && CATEGORIES.has(v as Category);
}

/**
 * Load + validate curation/<lang>/<slug>/categories.json, or undefined if none.
 * Throws on a malformed file (fail loudly rather than silently mis-categorize).
 */
export async function loadCategories(
  curationDir: string,
): Promise<CategoryRules | undefined> {
  const p = join(curationDir, "categories.json");
  if (!existsSync(p)) return undefined;
  const data: unknown = JSON.parse(await readFile(p, "utf8"));
  if (typeof data !== "object" || data === null) {
    throw new Error(`categories.json is not an object: ${p}`);
  }
  const obj = data as { default?: unknown; rules?: unknown };
  if (obj.default !== undefined && !isCategory(obj.default)) {
    throw new Error(`categories.json has invalid "default": ${p}`);
  }
  if (!Array.isArray(obj.rules)) {
    throw new Error(`categories.json missing "rules" array: ${p}`);
  }
  const rules: CategoryRule[] = obj.rules.map((r, i) => {
    const rule = r as { category?: unknown; match?: unknown };
    if (!isCategory(rule.category)) {
      throw new Error(`categories.json rule #${i} has invalid category: ${p}`);
    }
    if (
      !Array.isArray(rule.match) ||
      !rule.match.every((m) => typeof m === "string")
    ) {
      throw new Error(`categories.json rule #${i} has invalid match: ${p}`);
    }
    return { category: rule.category, match: rule.match };
  });
  return { default: obj.default, rules };
}

/**
 * Resolve a file's category: editorial rules (first matching glob) → built-in
 * heuristic → rules' default (else "core").
 */
export function resolveCategory(
  relPath: string,
  langId: LanguageId,
  rules?: CategoryRules,
): Category {
  if (rules !== undefined) {
    for (const r of rules.rules) {
      if (matchesAny(r.match, relPath)) return r.category;
    }
  }
  return classifyBuiltin(langId, relPath) ?? rules?.default ?? "core";
}
