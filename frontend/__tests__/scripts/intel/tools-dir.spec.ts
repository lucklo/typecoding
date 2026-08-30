// SPDX-License-Identifier: AGPL-3.0-only
/**
 * N3 — the tools dir is ONE rule, and both halves of it must answer the same.
 *
 * `deps.sh toolchain` INSTALLS the pinned toolchain into its answer; the
 * extractor LOOKS in `intelToolsDir()`'s answer. When the two differ the
 * install lands somewhere the extractor never reads — the shape that produced
 * `spawn scip-python ENOENT` in the previous round.
 *
 * `lang/tools.ts` used to *claim* the rule was "the same … in every deps.sh".
 * It was not. Measured before this spec existed, with `INTEL_TOOLS` unset, over
 * the three layouts below (11 shells each):
 *
 *   A  sibling corpus + `<repo>/codebase` elsewhere   2 of 11 disagreed
 *      (typescript → `<other>/tools`; rust refused to resolve)
 *   B  neither present                                5 of 11 disagreed
 *      (csharp → `$HOME/.cache/typecode-intel/tools`, php + python → a sibling
 *       they never checked for, rust + typescript refused)
 *   C  no sibling, `<repo>/codebase` → a corpus with tools/   10 of 11 disagreed
 *      (only typescript followed the symlink)
 *
 * After `lang/tools-dir.sh`: 33 of 33 agree. This spec is that measurement,
 * kept — so the claim in the doc comment is a test and not a sentence.
 */
import { execFileSync } from "node:child_process";
import { mkdirSync, mkdtempSync, rmSync, symlinkSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import {
  intelToolsDirFor,
  TOOLS_DIR_SH,
} from "../../../scripts/codebases/intel/lang/tools";

/** every language whose deps.sh must source the shared rule */
const LANGS = [
  "cc",
  "csharp",
  "go",
  "java",
  "kotlin",
  "php",
  "python",
  "rust",
  "swift",
  "typescript",
  "zig",
] as const;

let root: string;
/** layout name -> the repo root inside it */
const repo = new Map<string, string>();
const repoOf = (lay: string): string => {
  const r = repo.get(lay);
  if (r === undefined) throw new Error(`no layout ${lay}`);
  return r;
};

beforeAll(() => {
  root = mkdtempSync(join(tmpdir(), "intel-toolsdir-"));
  for (const lay of ["A", "B", "C"]) {
    repo.set(lay, join(root, lay, "checkout"));
    mkdirSync(repoOf(lay), { recursive: true });
  }
  // A: the dev-Mac layout, plus a `codebase` symlink pointing somewhere else
  mkdirSync(join(root, "A", "typecoding-ctx-corpus", "tools"), {
    recursive: true,
  });
  mkdirSync(join(root, "A", "other", "tools"), { recursive: true });
  mkdirSync(join(root, "A", "other", "codebase"), { recursive: true });
  symlinkSync(
    join(root, "A", "other", "codebase"),
    join(repoOf("A"), "codebase"),
  );
  // B: a fresh host — no sibling corpus, no clone symlink
  // C: the corpus is reachable only through the clone symlink
  mkdirSync(join(root, "C", "corpus", "tools"), { recursive: true });
  mkdirSync(join(root, "C", "corpus", "codebase"), { recursive: true });
  symlinkSync(
    join(root, "C", "corpus", "codebase"),
    join(repoOf("C"), "codebase"),
  );
});

afterAll(() => {
  rmSync(root, { recursive: true, force: true });
});

/** what `lang/<lang>/deps.sh` resolves, by sourcing the same file it does */
function shellAnswer(repoRoot: string, env: Record<string, string>): string {
  return execFileSync(
    "bash",
    ["-c", `. "$1"; intel_tools_dir "$2"`, "bash", TOOLS_DIR_SH, repoRoot],
    { encoding: "utf8", env: { ...process.env, ...env } },
  ).trim();
}

describe("N3 — one tools-dir rule, TypeScript half == shell half", () => {
  for (const lay of ["A", "B", "C"]) {
    it(`layout ${lay}: the shell and intelToolsDirFor() agree`, () => {
      const before = process.env["INTEL_TOOLS"];
      delete process.env["INTEL_TOOLS"];
      try {
        const ts = intelToolsDirFor(repoOf(lay));
        expect(shellAnswer(repoOf(lay), { INTEL_TOOLS: "" })).toBe(ts);
      } finally {
        if (before !== undefined) process.env["INTEL_TOOLS"] = before;
      }
    });
  }

  it("an explicit INTEL_TOOLS wins on both sides, and an EMPTY one does not count as set", () => {
    const before = process.env["INTEL_TOOLS"];
    try {
      process.env["INTEL_TOOLS"] = join(root, "explicit");
      expect(intelToolsDirFor(repoOf("B"))).toBe(join(root, "explicit"));
      expect(
        shellAnswer(repoOf("B"), { INTEL_TOOLS: join(root, "explicit") }),
      ).toBe(join(root, "explicit"));
      // "" is NOT set — the python adapter used to read it as set and produce
      // the relative path `python`
      process.env["INTEL_TOOLS"] = "";
      expect(intelToolsDirFor(repoOf("B"))).toBe(
        join(repoOf("B"), ".intel-tools"),
      );
      expect(shellAnswer(repoOf("B"), { INTEL_TOOLS: "" })).toBe(
        join(repoOf("B"), ".intel-tools"),
      );
    } finally {
      if (before === undefined) delete process.env["INTEL_TOOLS"];
      else process.env["INTEL_TOOLS"] = before;
    }
  });

  it("every language's deps.sh sources the shared rule and hand-writes none", () => {
    const langDir = join(TOOLS_DIR_SH, "..");
    for (const lang of LANGS) {
      const script = execFileSync("cat", [join(langDir, lang, "deps.sh")], {
        encoding: "utf8",
      });
      expect(script, `${lang}/deps.sh must source lang/tools-dir.sh`).toContain(
        '. "$HERE/../tools-dir.sh"',
      );
      // the ONLY assignments left are the shared call and a plain re-export
      const assignments = script
        .split("\n")
        .filter(
          (l) =>
            /(?:^|\s)INTEL_TOOLS=/.test(l) && !l.trimStart().startsWith("#"),
        )
        .map((l) => l.trim());
      expect(
        assignments.filter(
          (l) =>
            !/INTEL_TOOLS="?\$\(intel_tools_dir /.test(l) &&
            !/INTEL_TOOLS="?\$INTEL_TOOLS"?$/.test(l),
        ),
        `${lang}/deps.sh must not resolve the tools dir itself`,
      ).toEqual([]);
    }
  });
});
