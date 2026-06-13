// SPDX-License-Identifier: AGPL-3.0-only
import { describe, expect, it } from "vitest";

import {
  CODE_PROJECT_META,
  getCodeProjectMeta,
} from "../../../src/ts/test/code/project-meta";
import { CODE_PROJECTS } from "../../../src/ts/test/code/projects";

/**
 * Every catalogued project must have editorial metadata: a one-sentence
 * `summary` (shown in the codebase picker) and a longer `about` blurb (shown in
 * the file-bar info dialog). This guards both surfaces against a project landing
 * without a description, and keeps `summary` short enough to fit the picker row.
 */
describe("code project metadata", () => {
  it.each(
    CODE_PROJECTS.map((p) => [`${p.language}/${p.codebase}`, p] as const),
  )("%s has a complete summary + about", (_key, p) => {
    const meta = getCodeProjectMeta(p.language, p.codebase);
    expect(
      meta,
      `missing metadata for ${p.language}/${p.codebase}`,
    ).toBeDefined();
    expect(meta?.summary.trim().length).toBeGreaterThan(0);
    expect(meta?.about.trim().length).toBeGreaterThan(0);
    // The picker row reserves room for a one-line summary.
    expect(meta?.summary.length).toBeLessThanOrEqual(140);
    // The dialog blurb is longer than the one-liner but still compact.
    expect(meta?.about.length).toBeLessThanOrEqual(480);
  });

  it("has no metadata entries for unknown projects", () => {
    const known = new Set(
      CODE_PROJECTS.map((p) => `${p.language}/${p.codebase}`),
    );
    // `go/kubernetes` is the dev mock — catalogued in meta but not in the
    // shipped project list; everything else must map to a real project.
    const extras = Object.keys(CODE_PROJECT_META).filter(
      (k) => !known.has(k) && k !== "go/kubernetes",
    );
    expect(extras, `unexpected metadata keys: ${extras.join(", ")}`).toEqual(
      [],
    );
  });
});
