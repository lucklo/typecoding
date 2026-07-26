// SPDX-License-Identifier: AGPL-3.0-only
import { existsSync, readFileSync } from "node:fs";
import { dirname, resolve } from "node:path";
import { describe, expect, it } from "vitest";

import {
  CODE_PROJECTS,
  LANGUAGE_LABELS,
} from "../../../src/ts/test/code/projects";

/**
 * `CODE_PROJECTS` must mirror `curation/sources.json` (the build's source of
 * truth for the served catalog) exactly.
 *
 * This is not cosmetic. `test/code/sync.ts` builds the server sync document by
 * iterating `CODE_PROJECTS`, so a project missing from this list has its
 * localStorage progress silently dropped on every push: the run still appears in
 * history and still earns XP, but it never reaches `code-progress.doc.codebases`
 * and therefore vanishes from the profile's language stats and account totals.
 * That is exactly what happened when `go/kubernetes` and the `zig/*` codebases
 * were added to the corpus without being added here.
 */

type Sources = {
  languages: Record<
    string,
    { displayName: string; codebases: { slug: string }[] }
  >;
};

/**
 * Walk up from the vitest cwd to the repo root. `import.meta.url` is not a
 * `file:` URL under the vite module graph, so it cannot be used to resolve
 * sibling repo files here.
 */
function sourcesPath(): string {
  let dir = process.cwd();
  for (;;) {
    const candidate = resolve(dir, "curation/sources.json");
    if (existsSync(candidate)) return candidate;
    const parent = dirname(dir);
    if (parent === dir) throw new Error("curation/sources.json not found");
    dir = parent;
  }
}

const sources = JSON.parse(readFileSync(sourcesPath(), "utf8")) as Sources;

const catalogued = Object.entries(sources.languages).flatMap(
  ([language, { codebases }]) => codebases.map((c) => `${language}/${c.slug}`),
);

describe("CODE_PROJECTS", () => {
  const listed = CODE_PROJECTS.map((p) => `${p.language}/${p.codebase}`);

  it("covers every codebase in curation/sources.json", () => {
    const missing = catalogued.filter((k) => !listed.includes(k));
    expect(
      missing,
      `codebases in sources.json but absent from CODE_PROJECTS — their progress ` +
        `will never sync to the server: ${missing.join(", ")}`,
    ).toEqual([]);
  });

  it("lists no codebase that curation/sources.json does not define", () => {
    const extra = listed.filter((k) => !catalogued.includes(k));
    expect(
      extra,
      `CODE_PROJECTS entries with no source definition: ${extra.join(", ")}`,
    ).toEqual([]);
  });

  it("has no duplicate entries", () => {
    expect(listed).toEqual([...new Set(listed)]);
  });
});

describe("LANGUAGE_LABELS", () => {
  it("labels every language in curation/sources.json", () => {
    const missing = Object.keys(sources.languages).filter(
      (id) => LANGUAGE_LABELS[id] === undefined,
    );
    expect(
      missing,
      `languages without a display label (they render as the raw id): ` +
        `${missing.join(", ")}`,
    ).toEqual([]);
  });

  it("matches the display names in curation/sources.json", () => {
    for (const [id, { displayName }] of Object.entries(sources.languages)) {
      expect(LANGUAGE_LABELS[id], `label mismatch for "${id}"`).toBe(
        displayName,
      );
    }
  });
});
