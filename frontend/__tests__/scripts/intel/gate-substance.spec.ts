// SPDX-License-Identifier: AGPL-3.0-only
/**
 * v3 — `--check-intel` is a gate that can FAIL (adversarial findings G1–G5).
 *
 * The hardening round made "no sidecar file" a problem. Presence of files is a
 * proxy, and it failed twice more:
 *  G1 the whole-corpus sweep enumerated the directories that ALREADY had a
 *     `.intel.json`, so a codebase whose intel build died was skipped and the
 *     sweep exited 0. The list now comes from the corpus ledger
 *     (`curation/intel.json`) + index metadata, not from what is on disk.
 *  G2 33/33 schema-valid but EMPTY sidecars (`symbols: []`, `lines: []`)
 *     passed with 0 warnings and 0 problems while rendering EmptyCard on all
 *     10,709 typeable lines. The gate now checks SUBSTANCE against floors
 *     measured across the sixteen built pilots.
 *  G3 a codebase dir with a `files/` directory and no served file exited 0.
 *  G5 `declaredType` on a callable is legal only where it stands IN FOR a
 *     missing `sig` (0 of the 16 pilots carry both), and the fraction of
 *     callables that do carry a structured `sig` is now floored.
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
  INTEL_REF_LINE_FLOOR,
  INTEL_SIG_RATIO_FLOOR,
  INTEL_SYMBOLS_PER_FILE_FLOOR,
  planIntelSweep,
} from "../../../scripts/codebases/intel/check";
import { intelToolsDir } from "../../../scripts/codebases/intel/lang/tools";
import { toolsDir as csharpToolsDir } from "../../../scripts/codebases/intel/lang/csharp";
import { toolsDir as phpToolsDir } from "../../../scripts/codebases/intel/lang/php/phpintel";
import { intelToolsDir as pythonToolsDir } from "../../../scripts/codebases/intel/lang/python";
import { intelToolsDir as tsToolsDir } from "../../../scripts/codebases/intel/lang/typescript/adapter";
import { intelToolsDir as rustToolsDir } from "../../../scripts/codebases/intel/lang/rust/rustintel";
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

/** `n` served files; the first `withIntel` carry a sidecar. `empty` makes
 *  every sidecar schema-valid but contentless — the G2 shape. */
async function corpusDir(
  n: number,
  withIntel: number,
  empty = false,
): Promise<string> {
  const dir = await mkdtemp(join(tmpdir(), "intel-substance-"));
  made.push(dir);
  await mkdir(join(dir, "files"));
  for (let i = 0; i < n; i++) {
    const fileId = `${String(i).padStart(4, "0")}_tty`;
    await writeFile(
      join(dir, "files", `${fileId}.json`),
      JSON.stringify({ ...structuredClone(FILE), fileId }),
    );
    if (i < withIntel) {
      const intel = structuredClone(INTEL);
      if (empty) {
        intel.symbols = [];
        intel.lines = [];
        delete intel.aliases;
      }
      await writeFile(
        join(dir, "files", `${fileId}.intel.json`),
        JSON.stringify(intel),
      );
    }
  }
  return dir;
}

describe("G2 — sidecars that are PRESENT but empty are a problem", () => {
  it("100% coverage of empty sidecars fails the ref-line floor", async () => {
    const dir = await corpusDir(6, 6, true);
    const r = await checkIntelDir(dir);
    expect(r.stats.filesWithIntel).toBe(6);
    expect(r.stats.typeableLines).toBeGreaterThan(0);
    expect(r.stats.linesWithRef).toBe(0);
    expect(
      r.problems.filter((p) => p.includes("typeable line(s) carry a ref")),
    ).toHaveLength(1);
  });

  it("and the symbols-per-file floor", async () => {
    const r = await checkIntelDir(await corpusDir(6, 6, true));
    expect(
      r.problems.filter((p) => p.includes("symbol(s) per sidecar")),
    ).toHaveLength(1);
  });

  it("a corpus with real sidecars clears both floors", async () => {
    const r = await checkIntelDir(await corpusDir(6, 6));
    expect(r.stats.linesWithRef / r.stats.typeableLines).toBeGreaterThan(
      INTEL_REF_LINE_FLOOR,
    );
    expect(r.stats.symbols / r.stats.filesWithIntel).toBeGreaterThan(
      INTEL_SYMBOLS_PER_FILE_FLOOR,
    );
    expect(r.problems.filter((p) => p.includes("floor"))).toEqual([]);
  });
});

describe("G3 — a codebase directory that serves nothing", () => {
  it("is a problem, not `files: 0/0` and exit 0", async () => {
    const dir = await mkdtemp(join(tmpdir(), "intel-substance-"));
    made.push(dir);
    await mkdir(join(dir, "files"));
    const r = await checkIntelDir(dir);
    expect(r.stats.files).toBe(0);
    expect(
      r.problems.filter((p) => p.includes("serves no file")),
    ).toHaveLength(1);
  });
});

describe("G1 — the sweep enumerates what SHOULD have intel", () => {
  /** a corpus root: `lang/slug` dirs, some with intel, some without */
  async function corpusRoot(
    spec: { key: string; served: number; sidecars: number }[],
  ): Promise<string> {
    const root = await mkdtemp(join(tmpdir(), "intel-root-"));
    made.push(root);
    for (const s of spec) {
      const [lang, slug] = s.key.split("/") as [string, string];
      const dir = join(root, lang, slug);
      await mkdir(join(dir, "files"), { recursive: true });
      for (let i = 0; i < s.served; i++) {
        const fileId = `${String(i).padStart(4, "0")}_tty`;
        await writeFile(
          join(dir, "files", `${fileId}.json`),
          JSON.stringify({ ...structuredClone(FILE), fileId }),
        );
        if (i < s.sidecars) {
          await writeFile(
            join(dir, "files", `${fileId}.intel.json`),
            JSON.stringify(INTEL),
          );
        }
      }
    }
    return root;
  }

  it("visits a registered codebase whose intel build produced NOTHING", async () => {
    const root = await corpusRoot([
      { key: "go/alive", served: 3, sidecars: 3 },
      { key: "zig/dead", served: 3, sidecars: 0 },
      { key: "c/never-had-intel", served: 3, sidecars: 0 },
    ]);
    const plan = await planIntelSweep(
      root,
      new Set(["go/alive", "zig/dead", "kotlin/not-built-here"]),
    );
    expect(plan.check).toEqual(["go/alive", "zig/dead"]);
    expect(plan.dead).toEqual(["zig/dead"]);
    expect(plan.notBuilt).toEqual(["kotlin/not-built-here"]);
    expect(plan.unregistered).toEqual([]);
  });

  it("still visits an unregistered codebase that HAS intel, and says so", async () => {
    const root = await corpusRoot([{ key: "go/stray", served: 3, sidecars: 3 }]);
    const plan = await planIntelSweep(root, new Set());
    expect(plan.check).toEqual(["go/stray"]);
    expect(plan.unregistered).toEqual(["go/stray"]);
  });

  it("visits a codebase whose index DECLARES intel but has no sidecar", async () => {
    const root = await corpusRoot([{ key: "go/declared", served: 3, sidecars: 0 }]);
    await writeFile(
      join(root, "go", "declared", "index.json"),
      JSON.stringify({ intel: { tool: "t", tier: "precise", files: 3 } }),
    );
    const plan = await planIntelSweep(root, new Set());
    expect(plan.check).toEqual(["go/declared"]);
  });
});

describe("G5 — a callable's declaredType stands IN FOR a missing sig", () => {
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
    return warnings.filter((w) => w.includes("declaredType"));
  };

  it("accepts declaredType on a callable with no sig (preact's 49)", () => {
    expect(
      warningsFor(
        withSymbol({
          kind: "method",
          sig: undefined,
          declaredType: { text: "(() => void) | undefined" },
        }),
      ),
    ).toEqual([]);
  });

  it("reports a callable that carries BOTH a sig and a declaredType", () => {
    const w = warningsFor(
      withSymbol({
        kind: "method",
        sig: { params: [], returns: [] },
        declaredType: { text: "(() => void) | undefined" },
      }),
    );
    expect(w).toHaveLength(1);
    expect(w[0]).toContain("already has a sig");
  });

  it("floors the fraction of callables that carry a structured sig", async () => {
    const dir = await corpusDir(6, 6);
    const r = await checkIntelDir(dir);
    // the fixture's own ratio must clear the floor …
    expect(
      r.stats.functionSymbolsWithSig / r.stats.functionSymbols,
    ).toBeGreaterThan(INTEL_SIG_RATIO_FLOOR);
    expect(r.problems.filter((p) => p.includes("structured sig"))).toEqual([]);
  });
});

describe("G4 — every language resolves the tools dir the same way", () => {
  const resolvers: [string, () => string][] = [
    ["csharp", csharpToolsDir],
    ["php", phpToolsDir],
    ["python", pythonToolsDir],
    ["rust", rustToolsDir],
    ["typescript", tsToolsDir],
  ];

  const withEnv = (v: string | undefined, fn: () => void): void => {
    const prev = process.env["INTEL_TOOLS"];
    if (v === undefined) delete process.env["INTEL_TOOLS"];
    else process.env["INTEL_TOOLS"] = v;
    try {
      fn();
    } finally {
      if (prev === undefined) delete process.env["INTEL_TOOLS"];
      else process.env["INTEL_TOOLS"] = prev;
    }
  };

  it("agrees with the shared helper when INTEL_TOOLS is set", () => {
    withEnv("/tmp/some-tools", () => {
      for (const [lang, fn] of resolvers) {
        expect([lang, fn()]).toEqual([lang, intelToolsDir()]);
      }
    });
  });

  it("agrees when INTEL_TOOLS is unset", () => {
    withEnv(undefined, () => {
      for (const [lang, fn] of resolvers) {
        expect([lang, fn()]).toEqual([lang, intelToolsDir()]);
      }
    });
  });

  it('treats INTEL_TOOLS="" as unset, in every language', () => {
    withEnv("", () => {
      for (const [lang, fn] of resolvers) {
        expect([lang, fn()]).toEqual([lang, intelToolsDir()]);
      }
    });
  });
});
