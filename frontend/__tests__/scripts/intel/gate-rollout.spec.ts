// SPDX-License-Identifier: AGPL-3.0-only
/**
 * v3 — wiring the gate in, and the accidental-failure modes an adversary did
 * not have to work for (rollout round: R1, R2, R3a–f, MEDIUM-8).
 *
 * The previous round hardened `--check-intel` against being switched off. This
 * one starts from the observation that nothing ran it — `grep -rn
 * build-codebases .github/workflows/` had no hits, `frontend/package.json`
 * exposed no check script, `deploy/ingest-all.sh` never called it — so every
 * green result was advisory. The gate is now an npm script, a CI step
 * (`--check-intel-ledger`, the half that needs no corpus) and a hard step
 * inside the ingest (`--intel-ingest`).
 *
 * Every case below was observed FAILING first, on `a9215fb6b`:
 *
 *  R2   `index.intel` deleted from a served manifest, 33 sidecars and the
 *       shared doc untouched → `files: 33/33 with sidecar`, `problems: 0`,
 *       `EXIT=0` — while `codebase-controller.ts` returns `undefined` for every
 *       sidecar when that key is absent in a production build. This is what
 *       `deploy/reconcile-manifests.cjs` does on every deploy that heals a
 *       manifest (measured: totals drifted → `FIX`, and `intel` + `intelShared`
 *       are gone from the rewritten file).
 *  R3a  ledger `["zig/gtp_b", …]` for `zig/gtp-b` → the dead directory lands in
 *       `skipped`, the phantom in `notBuilt`, sweep `EXIT=0`, `problems: 0`.
 *  R3c  33 sidecars, every served line flipped `typeable: false` and every
 *       sidecar's `lines` emptied → `lines: n/a of 0 typeable lines`,
 *       `problems: 0`, `EXIT=0`: every substance floor is a ratio and every
 *       ratio is guarded against a zero denominator.
 *  R3e  `--check-intel zig gtp-b --intel-optional` → `EXIT=1` (refused), but
 *       `./gtp-b`, `gtp-b/`, `GTP-B` and `../zig/gtp-b` → `EXIT=0`,
 *       `problems: 0`, all four on the identical registered, dead directory.
 *  R3f  a corpus whose `index.intel.tool` ends `… — NOT portable`, with
 *       `intel-build.json` deleted → `problems: 0`, `EXIT=0`.
 *  M8   `const builtin = @import("builtin"); const bi = builtin;` then
 *       `pub const be = bi.zig_backend` → `hostDependent = false`.
 */
import { mkdtemp, mkdir, writeFile, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { CodeFile, CodeFileIntel } from "@monkeytype/schemas/codebases";
import {
  checkIntelDir,
  checkIntelLedgerRegistry,
  checkIntelPointers,
  checkIntelToolPortability,
  parseIntelLedger,
  planIntelSweep,
  type IntelCheckReport,
} from "../../../scripts/codebases/intel/check";
import {
  generatedBuiltinBindings,
  initialisedFromGeneratedBuiltin,
} from "../../../scripts/codebases/intel/lang/zig/zigintel";
import ttyFile from "../../fixtures/intel/v2/0026_tty.json";
import ttyIntel from "../../fixtures/intel/v2/0026_tty.intel.json";

const FILE = ttyFile as unknown as CodeFile;
const INTEL = ttyIntel as unknown as CodeFileIntel;

const made: string[] = [];
afterEach(async () => {
  for (const d of made.splice(0)) {
    await rm(d, { recursive: true, force: true });
  }
});

/** A served codebase: n files, n sidecars, a spine and a manifest. */
async function corpusDir(
  opts: {
    n?: number;
    intel?: boolean;
    /** `false` = write no `index.intel` (the reconcile-manifests clobber) */
    declareIntel?: boolean;
    tool?: string;
    /** every served line `typeable: false` and every sidecar's `lines` emptied */
    zeroTypeable?: boolean;
  } = {},
): Promise<string> {
  const {
    n = 4,
    intel = true,
    declareIntel = true,
    tool = "testintel 1.0",
    zeroTypeable = false,
  } = opts;
  const dir = await mkdtemp(join(tmpdir(), "intel-rollout-"));
  made.push(dir);
  await mkdir(join(dir, "files"));
  const spine: { fileId: string; path: string }[] = [];
  for (let i = 0; i < n; i++) {
    const fileId = `${String(i).padStart(4, "0")}_tty`;
    const file = structuredClone(FILE);
    file.fileId = fileId;
    if (zeroTypeable) {
      for (const chunk of file.chunks) {
        for (const line of chunk.lines) {
          line.typeable = false;
          for (const seg of line.segments) seg.typeable = false;
        }
      }
    }
    spine.push({ fileId, path: file.original.path });
    await writeFile(join(dir, "files", `${fileId}.json`), JSON.stringify(file));
    if (intel) {
      const side = structuredClone(INTEL);
      if (zeroTypeable) side.lines = [];
      await writeFile(
        join(dir, "files", `${fileId}.intel.json`),
        JSON.stringify(side),
      );
    }
  }
  await writeFile(join(dir, "s.spine.json"), JSON.stringify(spine));
  const index: Record<string, unknown> = {
    version: 1,
    language: "zig",
    codebase: "x",
    repo: "https://example.test/x",
    commit: "0".repeat(40),
    license: "MIT",
    totals: { tokens: 1, codeLines: 1, files: n },
    spine: "s.spine.json",
  };
  if (intel && declareIntel) {
    index["intel"] = { tool, tier: "precise", files: n };
  }
  await writeFile(join(dir, "index.json"), JSON.stringify(index));
  return dir;
}

const empty = (dir: string): IntelCheckReport => ({
  dir,
  problems: [],
  warnings: [],
  stats: {} as IntelCheckReport["stats"],
});

/* ------------------------------- R2 -------------------------------------- */

describe("R2 — a served manifest must still point at the intel on disk", () => {
  it("sidecars with no index.intel pointer is a PROBLEM (the deploy clobber)", async () => {
    const dir = await corpusDir({ n: 4, declareIntel: false });
    const r = await checkIntelDir(dir);
    expect(r.problems.join("\n")).toMatch(
      /4 intel sidecar\(s\) on disk but index\.json has no "intel" pointer/,
    );
  });

  it("the same corpus WITH the pointer has no such problem", async () => {
    const dir = await corpusDir({ n: 4 });
    const r = await checkIntelDir(dir);
    expect(r.problems.join("\n")).not.toMatch(/no "intel" pointer/);
  });

  it("the rule is symmetric: a pointer with no artefacts is a half-sync", () => {
    const r = empty("/c");
    checkIntelPointers("/c", r, {
      indexReadable: true,
      declaresIntel: true,
      declaresShared: true,
      intelSidecars: 0,
      sharedDocs: 0,
    });
    expect(r.problems).toHaveLength(2);
    expect(r.problems[0]).toMatch(/declares "intel" but no \*\.intel\.json/);
    expect(r.problems[1]).toMatch(
      /declares "intelShared" but no \*\.intel-shared\.json/,
    );
  });

  it("a shared doc on disk with no intelShared pointer is a PROBLEM", () => {
    const r = empty("/c");
    checkIntelPointers("/c", r, {
      indexReadable: true,
      declaresIntel: true,
      declaresShared: false,
      intelSidecars: 3,
      sharedDocs: 1,
    });
    expect(r.problems.join("\n")).toMatch(
      /1 \*\.intel-shared\.json on disk but index\.json has no "intelShared" pointer/,
    );
  });

  it("a codebase with no intel at all is not accused of losing a pointer", () => {
    const r = empty("/c");
    checkIntelPointers("/c", r, {
      indexReadable: true,
      declaresIntel: false,
      declaresShared: false,
      intelSidecars: 0,
      sharedDocs: 0,
    });
    expect(r.problems).toEqual([]);
  });

  it("an unreadable index is left to the rule that already reports it", () => {
    const r = empty("/c");
    checkIntelPointers("/c", r, {
      indexReadable: false,
      declaresIntel: false,
      declaresShared: false,
      intelSidecars: 9,
      sharedDocs: 1,
    });
    expect(r.problems).toEqual([]);
  });
});

/* ------------------------------- R3a ------------------------------------- */

describe("R3a — a ledger entry that names nothing is loud", () => {
  const P = "/repo/curation/intel.json";
  const catalogued = new Set(["zig/gtp-b", "zig/http.zig", "rust/ripgrep"]);

  it("the one-character typo is a problem, and is named", () => {
    const out = checkIntelLedgerRegistry(
      new Set(["zig/gtp_b", "zig/http.zig"]),
      catalogued,
      P,
    );
    expect(out).toHaveLength(1);
    expect(out[0]).toMatch(
      /1 entry\/entries name no catalogued codebase: zig\/gtp_b/,
    );
  });

  it("a correct ledger is silent", () => {
    expect(
      checkIntelLedgerRegistry(new Set(["zig/gtp-b"]), catalogued, P),
    ).toEqual([]);
  });

  it("several bad entries are all named, sorted", () => {
    const out = checkIntelLedgerRegistry(
      new Set(["zig/nope", "go/gone", "zig/http.zig"]),
      catalogued,
      P,
    );
    expect(out[0]).toMatch(
      /2 entry\/entries name no catalogued codebase: go\/gone, zig\/nope/,
    );
  });

  it("a duplicated entry throws rather than being folded away by the Set", () => {
    expect(() =>
      parseIntelLedger('["zig/http.zig", "zig/http.zig"]', P),
    ).toThrow(/1 duplicate entry\/entries \(zig\/http\.zig\)/);
  });
});

/* ------------------------------- R3b ------------------------------------- */

describe("R3b — 'not built here' is a fact about the host, not about an ingest", () => {
  it("a registered codebase with no directory is notBuilt, never a skip", async () => {
    const root = await mkdtemp(join(tmpdir(), "intel-sweep-"));
    made.push(root);
    const plan = await planIntelSweep(root, new Set(["zig/gone", "zig/also"]));
    expect(plan.notBuilt).toEqual(["zig/also", "zig/gone"]);
    expect(plan.check).toEqual([]);
    expect(plan.dead).toEqual([]);
  });
});

/* ------------------------------- R3c ------------------------------------- */

describe("R3c — zero typeable lines is not a healthy corpus", () => {
  it("a corpus nobody can type a line of FAILS instead of skipping every floor", async () => {
    const dir = await corpusDir({ n: 4, zeroTypeable: true });
    const r = await checkIntelDir(dir);
    expect(r.stats.typeableLines).toBe(0);
    expect(r.problems.join("\n")).toMatch(
      /0 typeable line\(s\) across 4 served file\(s\)/,
    );
  });

  it("the healthy fixture has typeable lines and does not fire the rule", async () => {
    const dir = await corpusDir({ n: 4 });
    const r = await checkIntelDir(dir);
    expect(r.stats.typeableLines).toBeGreaterThan(0);
    expect(r.problems.join("\n")).not.toMatch(/0 typeable line\(s\)/);
  });
});

/* ------------------------------- R3f ------------------------------------- */

describe("R3f — the mark that TRAVELS with the corpus is the one that is checked", () => {
  const TOOL =
    "ccintel 0.1.0 / stdlib ubuntu-24.04 (ingest host ubuntu-26.04, " +
    "MISMATCH allowed by INTEL_CC_ALLOW_STDLIB_MISMATCH=1 — NOT portable)";

  it("index.intel.tool naming a non-portable build is a problem on its own", () => {
    const r = empty("/c");
    checkIntelToolPortability("/c", r, TOOL);
    expect(r.problems).toHaveLength(1);
    expect(r.problems[0]).toMatch(/records a NON-PORTABLE build/);
  });

  it("an ordinary tool string is silent, and so is an absent one", () => {
    const r = empty("/c");
    checkIntelToolPortability("/c", r, "zigintel (zls 0.16.0)");
    checkIntelToolPortability("/c", r, undefined);
    expect(r.problems).toEqual([]);
  });

  it("deleting intel-build.json no longer clears the corpus", async () => {
    const dir = await corpusDir({ n: 4, tool: TOOL });
    const r = await checkIntelDir(dir); // no intel-build.json written at all
    expect(r.problems.join("\n")).toMatch(/records a NON-PORTABLE build/);
  });
});

/* ------------------------------ MEDIUM-8 --------------------------------- */

describe("MEDIUM-8 — a generated-builtin binding survives being re-bound", () => {
  const be = "pub const be = bi.zig_backend";

  it("the intermediate re-binding is host-dependent", () => {
    const text = `const builtin = @import("builtin");\nconst bi = builtin;\n${be}`;
    const b = generatedBuiltinBindings(text);
    expect([...b]).toEqual(["builtin", "bi"]);
    expect(initialisedFromGeneratedBuiltin(be, b)).toBe(true);
  });

  it("a chain of re-bindings closes transitively", () => {
    const text = `const builtin = @import("builtin");\nconst a = builtin;\nconst b = a;\nconst bi = b;\n${be}`;
    expect([...generatedBuiltinBindings(text)].sort()).toEqual([
      "a",
      "b",
      "bi",
      "builtin",
    ]);
  });

  it("the direct and inline spellings still hold", () => {
    const direct = 'const builtin = @import("builtin");';
    expect(
      initialisedFromGeneratedBuiltin(
        "pub const be = builtin.zig_backend",
        generatedBuiltinBindings(direct),
      ),
    ).toBe(true);
    expect(
      initialisedFromGeneratedBuiltin(
        'pub const os = @import("builtin").os.tag',
        generatedBuiltinBindings(""),
      ),
    ).toBe(true);
  });

  it("an ordinary std re-binding is NOT adopted as builtin", () => {
    const text = 'const std = @import("std");\nconst s = std;\n';
    const b = generatedBuiltinBindings(text);
    expect([...b]).toEqual([]);
    expect(
      initialisedFromGeneratedBuiltin("const alloc = s.mem.Allocator", b),
    ).toBe(false);
  });

  it("std.builtin is still not the generated builtin", () => {
    expect([
      ...generatedBuiltinBindings('const sb = @import("std").builtin;'),
    ]).toEqual([]);
  });
});
