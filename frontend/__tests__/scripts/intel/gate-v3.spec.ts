// SPDX-License-Identifier: AGPL-3.0-only
/**
 * The integration-hardening rules (v3):
 *  H2 `--check-intel` is the post-ingest GATE, so a codebase it is pointed at
 *     that carries no sidecars at all — or fewer than {@link
 *     INTEL_COVERAGE_FLOOR} of the files that could carry one — is a PROBLEM,
 *     not silence. Before this the gate could not fail: a build that died
 *     printed `files: 0/96 … problems: 0` and exited 0.
 *  L2 a served file that HAS identifier tokens and no sidecar is named in a
 *     warning, so the tree-sitter tier cannot drop 8 of 399 files silently.
 *  M1 `declaredType` is legal on a callable kind (an optional method property
 *     types as `(() => void) | undefined`, which no `sig` can express) and
 *     still reported on a kind that IS a type.
 */
import { mkdtemp, mkdir, writeFile, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import {
  CodeFile,
  CodeFileIntel,
  CodeIntelShared,
  CodeIntelSymbol,
} from "@monkeytype/schemas/codebases";
import {
  checkFileIntel,
  checkIntelDir,
  emptyIntelStats,
  INTEL_COVERAGE_FLOOR,
} from "../../../scripts/codebases/intel/check";
import { shardSharedDoc } from "../../../scripts/codebases/intel/shared";
import ttyFile from "../../fixtures/intel/v2/0026_tty.json";
import ttyIntel from "../../fixtures/intel/v2/0026_tty.intel.json";
import ttyShared from "../../fixtures/intel/v2/bubbletea.intel-shared.json";

const FILE = ttyFile as unknown as CodeFile;
const INTEL = ttyIntel as unknown as CodeFileIntel;
const SHARED = ttyShared as unknown as CodeIntelShared;

const made: string[] = [];
afterEach(async () => {
  for (const d of made.splice(0)) {
    await rm(d, { recursive: true, force: true });
  }
});

/**
 * A codebase output dir with `n` served files (copies of the bubbletea tty
 * fixture under distinct fileIds) of which the first `withIntel` carry a
 * sidecar. No index.json: the check warns about that and carries on, which is
 * exactly the state a died-halfway build leaves behind.
 */
async function corpusDir(n: number, withIntel: number): Promise<string> {
  const dir = await mkdtemp(join(tmpdir(), "intel-gate-"));
  made.push(dir);
  await mkdir(join(dir, "files"));
  for (let i = 0; i < n; i++) {
    const fileId = `${String(i).padStart(4, "0")}_tty`;
    const file = { ...structuredClone(FILE), fileId };
    await writeFile(join(dir, "files", `${fileId}.json`), JSON.stringify(file));
    if (i < withIntel) {
      await writeFile(
        join(dir, "files", `${fileId}.intel.json`),
        JSON.stringify(INTEL),
      );
    }
  }
  return dir;
}

describe("H2 — the post-ingest gate can fail", () => {
  it("a codebase with ZERO sidecars is a problem, not silence", async () => {
    const dir = await corpusDir(4, 0);
    const r = await checkIntelDir(dir);
    expect(r.stats.files).toBe(4);
    expect(r.stats.filesWithIntel).toBe(0);
    expect(
      r.problems.filter((p) => p.includes("0 intel sidecar(s) for 4")),
    ).toHaveLength(1);
  });

  it("`requireIntel: false` keeps the deliberate --intel=off path clean", async () => {
    const dir = await corpusDir(4, 0);
    const r = await checkIntelDir(dir, { requireIntel: false });
    expect(r.problems).toEqual([]);
    expect(r.warnings.some((w) => w.includes("0 intel sidecar(s)"))).toBe(true);
  });

  it("coverage under the floor is a problem", async () => {
    const dir = await corpusDir(10, 3);
    const r = await checkIntelDir(dir);
    expect(3 / 10).toBeLessThan(INTEL_COVERAGE_FLOOR);
    expect(
      r.problems.filter((p) => p.includes("only 3/10 sidecar-capable")),
    ).toHaveLength(1);
  });

  it("coverage over the floor is not", async () => {
    const dir = await corpusDir(10, 8);
    const r = await checkIntelDir(dir);
    expect(8 / 10).toBeGreaterThan(INTEL_COVERAGE_FLOOR);
    expect(r.problems.filter((p) => p.includes("floor"))).toEqual([]);
  });
});

describe("L2 — an uncovered served file is NAMED", () => {
  it("warns once per dropped file, with its fileId", async () => {
    const dir = await corpusDir(10, 8);
    const r = await checkIntelDir(dir);
    expect(r.stats.filesNotCovered).toBe(2);
    const dropped = r.warnings.filter((w) =>
      w.includes("no intel sidecar (not covered)"),
    );
    expect(dropped).toHaveLength(2);
    expect(dropped[0]).toContain("0008_tty");
    expect(dropped[1]).toContain("0009_tty");
  });
});

describe("I1 — the shard budget covers the shard descriptor, and the cut is even", () => {
  /** Long ids are what makes the omitted `shard` descriptor visible: it holds
   *  TWO of them. python/sqlalchemy's ids are ~150 chars, and its first shard
   *  came out 300 B over the cap. */
  const doc = (n: number, pad: number, idPad: number): CodeIntelShared => {
    const symbols: Record<string, CodeIntelSymbol> = {};
    for (let i = 0; i < n; i++) {
      const id = `scip python sqlalchemy 2.1.0 ${"lib/sqlalchemy/orm/".repeat(idPad)}mod${String(i).padStart(5, "0")}/Cls#meth().`;
      symbols[id] = {
        id,
        kind: "class",
        name: `Sym${i}`,
        signature: "x".repeat(pad),
        def: { where: "external", path: "p" },
        tier: "precise",
      };
    }
    return {
      version: 1,
      language: "python",
      codebase: "sqlalchemy",
      commit: "c",
      tool: "t",
      symbols,
    };
  };

  it("every SERIALIZED shard is under the cap, descriptor included", () => {
    const out = shardSharedDoc(doc(2000, 300, 8), 100_000);
    expect(out.length).toBeGreaterThan(1);
    for (const shard of out) {
      expect(Buffer.byteLength(JSON.stringify(shard))).toBeLessThanOrEqual(
        100_000,
      );
      // the descriptor really is the part that used to overflow
      expect(shard.shard).toBeDefined();
    }
  });

  it("balances: no shard is a rounding-error tail", () => {
    const out = shardSharedDoc(doc(2000, 300, 8), 100_000);
    const bytes = out.map((s) => Buffer.byteLength(JSON.stringify(s)));
    const smallest = Math.min(...bytes);
    const biggest = Math.max(...bytes);
    // brim-full greedy gave clikt 8,380,009 B + 37,386 B (0.4 %)
    expect(smallest / biggest).toBeGreaterThan(0.8);
  });

  it("balancing never costs an extra shard", () => {
    for (const n of [50, 500, 2000]) {
      const d = doc(n, 300, 8);
      const total = Buffer.byteLength(JSON.stringify(d));
      const out = shardSharedDoc(d, 100_000);
      expect(out.length).toBeLessThanOrEqual(
        Math.ceil(total / 100_000) + 1,
      );
      // and every record survives exactly once, still in id order
      expect(out.flatMap((x) => Object.keys(x.symbols))).toEqual(
        Object.keys(d.symbols),
      );
    }
  });

  it("stays deterministic", () => {
    const a = shardSharedDoc(doc(2000, 300, 8), 100_000).map((x) => x.shard);
    const b = shardSharedDoc(doc(2000, 300, 8), 100_000).map((x) => x.shard);
    expect(a).toEqual(b);
  });
});

describe("M1 — declaredType on a callable kind", () => {
  const withSymbol = (sym: Partial<CodeIntelSymbol>): CodeFileIntel => {
    const intel = structuredClone(INTEL);
    const s = intel.symbols[0] as CodeIntelSymbol;
    intel.symbols[0] = { ...s, ...sym } as CodeIntelSymbol;
    return intel;
  };
  const warningsFor = (intel: CodeFileIntel): string[] => {
    const warnings: string[] = [];
    checkFileIntel(FILE, intel, {
      stats: { ...emptyIntelStats(), files: 1, filesWithIntel: 1 },
      problems: [],
      warnings,
      loadFile: () => undefined,
      shared: SHARED,
      language: "go",
    });
    return warnings.filter((w) => w.includes("has declaredType but kind"));
  };

  it("is accepted on a method (an optional method property has no sig)", () => {
    expect(
      warningsFor(
        withSymbol({
          kind: "method",
          declaredType: { text: "(() => void) | undefined" },
        }),
      ),
    ).toEqual([]);
  });

  it("is accepted on a function", () => {
    expect(
      warningsFor(
        withSymbol({ kind: "function", declaredType: { text: "() => void" } }),
      ),
    ).toEqual([]);
  });

  it("is still reported on a kind that IS a type (python typing.Optional)", () => {
    expect(
      warningsFor(
        withSymbol({ kind: "class", declaredType: { text: "object" } }),
      ),
    ).toHaveLength(1);
  });
});
