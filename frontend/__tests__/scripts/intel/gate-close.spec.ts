// SPDX-License-Identifier: AGPL-3.0-only
/**
 * v3 — the close round: the commit pin (C1) and the argv-level gate paths (C2).
 *
 * C1. `build-codebases.ts` stamps `index.json.commit` — and every served file's
 *     `original.commit` — from the CLONE's actual HEAD, and nothing compared it
 *     to the SHA `curation/sources.json` pins. `deploy/ingest-all.sh` reaches
 *     that state on its own: `fetch --depth 1 origin <sha>` failing is a
 *     WARNING there, after which the run builds from the remote's
 *     default-branch HEAD. Observed before this round, on the shipped
 *     `c/mimalloc` with `index.json.commit` hand-set to `deadbeef…` against a
 *     pin of `fef6b0dd70f9d7fa0750b0d0b9fbb471203b94cd`:
 *     `--check-intel c mimalloc` → `warnings: 1, problems: 0, EXIT=0`.
 *     Nothing in the corpus recorded which commit of THIS repo built it either,
 *     so "is this corpus current?" was answered by comparing mtimes with commit
 *     timestamps.
 *
 * C2. The argv layer had no test at all. `resolveCodebaseKey` (R3e), the
 *     `--intel-optional` refusal on an empty corpus (R3d), the
 *     `--intel-ingest`/`--intel-optional` contradiction and
 *     `--intel-expect-built` lived inside `build-codebases.ts`, which parses
 *     `process.argv` and calls `main()` at import time — so importing it from a
 *     test runs the dev bootstrap. The decisions now live in
 *     `scripts/codebases/intel/gate.ts`, parameterised by corpus root, ledger
 *     path and catalog path; the tests below drive the REAL entry point
 *     (`runIntelCheck`), not a copy of its logic.
 */
import { mkdtemp, mkdir, writeFile, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { realpathSync } from "node:fs";
import { afterEach, describe, expect, it } from "vitest";
import {
  CodeFile,
  CodeFileIntel,
  CodeIntelShared,
} from "@monkeytype/schemas/codebases";
import {
  checkIntelCommitPin,
  checkIntelBuiltCommit,
  checkIntelDir,
  type IntelCheckReport,
} from "../../../scripts/codebases/intel/check";
import {
  resolveCodebaseKey,
  runIntelCheck,
  catalogueCommits,
} from "../../../scripts/codebases/intel/gate";
import ttyFile from "../../fixtures/intel/v2/0026_tty.json";
import ttyIntel from "../../fixtures/intel/v2/0026_tty.intel.json";
import ttyShared from "../../fixtures/intel/v2/bubbletea.intel-shared.json";

const FILE = ttyFile as unknown as CodeFile;
const INTEL = ttyIntel as unknown as CodeFileIntel;
const SHARED = ttyShared as unknown as CodeIntelShared;

const PIN_A = "a".repeat(40);
const PIN_B = "b".repeat(40);

const made: string[] = [];
afterEach(async () => {
  for (const d of made.splice(0)) {
    await rm(d, { recursive: true, force: true });
  }
});

/** A whole probe host: a corpus root, an intel ledger and a source catalog. */
async function host(): Promise<{
  dir: string;
  root: string;
  ledgerPath: string;
  sourcesPath: string;
  ledger: (keys: string[]) => Promise<void>;
  catalog: (
    entries: { key: string; commit: string | null }[],
  ) => Promise<void>;
  codebase: (
    key: string,
    opts?: {
      n?: number;
      intel?: boolean;
      commit?: string;
      builtCommit?: string;
    },
  ) => Promise<string>;
}> {
  const dir = await mkdtemp(join(tmpdir(), "intel-close-"));
  made.push(dir);
  const root = join(dir, "code_sequential");
  await mkdir(root, { recursive: true });
  const ledgerPath = join(dir, "intel.json");
  const sourcesPath = join(dir, "sources.json");
  const ledger = async (keys: string[]): Promise<void> => {
    await writeFile(ledgerPath, JSON.stringify(keys));
  };
  const catalog = async (
    entries: { key: string; commit: string | null }[],
  ): Promise<void> => {
    const languages: Record<string, unknown> = {};
    for (const e of entries) {
      const [lang, slug] = e.key.split("/") as [string, string];
      const row = (languages[lang] ??= {
        displayName: lang,
        codebases: [] as unknown[],
      }) as { codebases: unknown[] };
      row.codebases.push({
        slug,
        repo: `acme/${slug}`,
        url: `https://example.test/acme/${slug}`,
        license: "MIT",
        commit: e.commit,
      });
    }
    await writeFile(
      sourcesPath,
      JSON.stringify({ allowedLicenses: ["MIT"], languages }),
    );
  };
  const codebase = async (
    key: string,
    opts: {
      n?: number;
      intel?: boolean;
      commit?: string;
      builtCommit?: string;
    } = {},
  ): Promise<string> => {
    const { n = 4, intel = true, commit = PIN_A, builtCommit } = opts;
    const [lang, slug] = key.split("/") as [string, string];
    const cbDir = join(root, lang, slug);
    await mkdir(join(cbDir, "files"), { recursive: true });
    const spine: { order: number; fileId: string; path: string }[] = [];
    for (let i = 0; i < n; i++) {
      const fileId = `f${i}`;
      const file = structuredClone(FILE);
      file.fileId = fileId;
      spine.push({ order: i, fileId, path: `src/f${i}.go` });
      await writeFile(
        join(cbDir, "files", `${fileId}.json`),
        JSON.stringify(file),
      );
      if (intel) {
        const side = structuredClone(INTEL);
        side.fileId = fileId;
        await writeFile(
          join(cbDir, "files", `${fileId}.intel.json`),
          JSON.stringify(side),
        );
      }
    }
    // The fixture's symbols define themselves in the bubbletea files the
    // fixture was cut from; the spine is the authority for a corpus `def`, so
    // carry them (unserved, as a real subset corpus does).
    let order = n;
    for (const sym of INTEL.symbols) {
      const id = "def" in sym ? sym.def?.fileId : undefined;
      if (id !== undefined && !spine.some((e) => e.fileId === id)) {
        spine.push({ order: order++, fileId: id, path: `vendor/${id}.go` });
      }
    }
    await writeFile(join(cbDir, "s.spine.json"), JSON.stringify(spine));
    if (intel) {
      await writeFile(
        join(cbDir, "sh.intel-shared.json"),
        JSON.stringify(SHARED),
      );
    }
    await writeFile(
      join(cbDir, "index.json"),
      JSON.stringify({
        version: 1,
        language: lang,
        codebase: slug,
        repo: `https://example.test/acme/${slug}`,
        commit,
        license: "MIT",
        totals: { tokens: 1, codeLines: 1, files: n },
        spine: "s.spine.json",
        ...(intel
          ? {
              intel: {
                tool: "testintel 1.0",
                tier: "precise",
                files: n,
                ...(builtCommit === undefined ? {} : { builtCommit }),
              },
              intelShared: "sh.intel-shared.json",
            }
          : {}),
      }),
    );
    return cbDir;
  };
  return { dir, root, ledgerPath, sourcesPath, ledger, catalog, codebase };
}

const empty = (dir: string): IntelCheckReport => ({
  dir,
  problems: [],
  warnings: [],
  stats: {} as IntelCheckReport["stats"],
});

/* ------------------------------ C1: the pin ------------------------------- */

describe("C1 — a corpus built from a commit nobody pinned", () => {
  it("a served commit that differs from the pin is a PROBLEM", () => {
    const r = empty("/c");
    checkIntelCommitPin("/c", r, {
      indexReadable: true,
      hasIntel: true,
      served: "deadbeef",
      pinned: PIN_A,
    });
    expect(r.problems.join("\n")).toMatch(
      /built from commit deadbeef but curation\/sources\.json pins a{40}/,
    );
    expect(r.warnings).toEqual([]);
  });

  it("the same commit on both sides says nothing at all", () => {
    const r = empty("/c");
    checkIntelCommitPin("/c", r, {
      indexReadable: true,
      hasIntel: true,
      served: PIN_A,
      pinned: PIN_A,
    });
    expect(r.problems).toEqual([]);
    expect(r.warnings).toEqual([]);
  });

  it("an UNPINNED catalogue entry (commit: null) is a warning, not a problem", () => {
    const r = empty("/c");
    checkIntelCommitPin("/c", r, {
      indexReadable: true,
      hasIntel: true,
      served: PIN_A,
      pinned: null,
    });
    expect(r.problems).toEqual([]);
    expect(r.warnings.join("\n")).toMatch(/pins no commit for it/);
  });

  it("a codebase the catalog does not list is a warning, not a problem", () => {
    const r = empty("/c");
    checkIntelCommitPin("/c", r, {
      indexReadable: true,
      hasIntel: true,
      served: PIN_A,
      pinned: undefined,
    });
    expect(r.warnings.join("\n")).toMatch(/catalogues no such codebase/);
    expect(r.problems).toEqual([]);
  });

  it("a corpus with no intel is not judged on its provenance", () => {
    const r = empty("/c");
    checkIntelCommitPin("/c", r, {
      indexReadable: true,
      hasIntel: false,
      served: "deadbeef",
      pinned: PIN_A,
    });
    expect(r.problems).toEqual([]);
    expect(r.warnings).toEqual([]);
  });

  it("a SAMPLE build says WHY the commit is not a sha", () => {
    const r = empty("/c");
    checkIntelCommitPin("/c", r, {
      indexReadable: true,
      hasIntel: true,
      served: "SAMPLE",
      pinned: PIN_A,
    });
    expect(r.problems.join("\n")).toMatch(
      /"SAMPLE" means the build found no clone/,
    );
  });

  it("checkIntelDir stays silent when the CALLER does not know the pin", async () => {
    const h = await host();
    const dir = await h.codebase("go/x", { commit: "deadbeef" });
    const r = await checkIntelDir(dir);
    expect(r.problems.join("\n")).not.toMatch(/sources\.json pins/);
    expect(r.warnings.join("\n")).not.toMatch(/sources\.json/);
  });

  it("checkIntelDir reports the mismatch once the pin is passed", async () => {
    const h = await host();
    const dir = await h.codebase("go/x", { commit: "deadbeef" });
    const r = await checkIntelDir(dir, { pinnedCommit: PIN_A });
    expect(r.problems.join("\n")).toMatch(/sources\.json pins a{40}/);
  });

  it("a corpus with no builtCommit is warned about; one with it is not", async () => {
    const h = await host();
    const before = await checkIntelDir(await h.codebase("go/a"));
    expect(before.warnings.join("\n")).toMatch(
      /index\.intel records no builtCommit/,
    );
    const after = await checkIntelDir(
      await h.codebase("go/b", { builtCommit: "5eb13efcb" }),
    );
    expect(after.warnings.join("\n")).not.toMatch(/builtCommit/);
  });

  it("builtCommit is only asked of a corpus that has intel", () => {
    const r = empty("/c");
    checkIntelBuiltCommit("/c", r, { hasIntel: false, builtCommit: undefined });
    expect(r.warnings).toEqual([]);
  });

  it("the sweep fails a corpus whose commit is not the pinned one", async () => {
    const h = await host();
    await h.codebase("go/x", { commit: PIN_B, builtCommit: "abc" });
    await h.ledger(["go/x"]);
    await h.catalog([{ key: "go/x", commit: PIN_A }]);
    const opts = {
      root: h.root,
      ledgerPath: h.ledgerPath,
      sourcesPath: h.sourcesPath,
      log: (): void => undefined,
    };
    await expect(runIntelCheck(opts)).rejects.toThrow(/1 problem\(s\)/);
    // the same corpus, at the pin, is clean — the rule fails nothing else
    await h.catalog([{ key: "go/x", commit: PIN_B }]);
    await expect(runIntelCheck(opts)).resolves.toBeUndefined();
  });

  it("catalogueCommits carries the pin, including a null one", async () => {
    const h = await host();
    await h.catalog([
      { key: "zig/x", commit: PIN_A },
      { key: "go/y", commit: null },
    ]);
    const pins = await catalogueCommits(h.sourcesPath);
    expect(pins.get("zig/x")).toBe(PIN_A);
    expect(pins.get("go/y")).toBeNull();
    expect(pins.has("rust/z")).toBe(false);
  });
});

/* --------------------------- C2: the argv layer --------------------------- */

describe("C2 — resolveCodebaseKey (R3e)", () => {
  it("folds every path-equivalent spelling onto one ledger key", async () => {
    const h = await host();
    await h.codebase("zig/gtp-b");
    const spellings = ["gtp-b", "./gtp-b", "gtp-b/", "GTP-B", "../zig/gtp-b"];
    for (const s of spellings) {
      expect(resolveCodebaseKey(h.root, "zig", s).key).toBe("zig/gtp-b");
    }
  });

  it("resolves a codebase that is not built yet, under the REAL root", async () => {
    const h = await host();
    const { key, dir } = resolveCodebaseKey(h.root, "zig", "never-built");
    expect(key).toBe("zig/never-built");
    // the root is resolved first, so a symlinked corpus root (macOS /tmp ->
    // /private/tmp) does not make an unbuilt codebase look like an escape
    expect(dir).toBe(
      join(realpathSync.native(h.root), "zig", "never-built"),
    );
  });

  it("refuses anything that is not one codebase under the root", async () => {
    const h = await host();
    for (const [lang, slug] of [
      ["zig", "a/b"],
      ["zig", ".."],
      ["zig", "../.."],
      ["", "x"],
    ] as const) {
      expect(() => resolveCodebaseKey(h.root, lang, slug)).toThrow(
        /not one codebase directly under the corpus root/,
      );
    }
  });
});

describe("C2 — the flags that decide whether the gate can be waved through", () => {
  const quiet = { log: (): void => undefined };

  it("--intel-ingest and --intel-optional are refused together", async () => {
    const h = await host();
    await h.ledger([]);
    await h.catalog([{ key: "zig/x", commit: PIN_A }]);
    await expect(
      runIntelCheck({
        root: h.root,
        ledgerPath: h.ledgerPath,
        sourcesPath: h.sourcesPath,
        intelIngest: true,
        intelOptional: true,
        ...quiet,
      }),
    ).rejects.toThrow(/contradict each other/);
  });

  it("--intel-optional cannot exempt a REGISTERED codebase, in any spelling", async () => {
    const h = await host();
    await h.codebase("zig/gtp-b", { intel: false });
    await h.ledger(["zig/gtp-b"]);
    await h.catalog([{ key: "zig/gtp-b", commit: PIN_A }]);
    for (const slug of ["gtp-b", "./gtp-b", "gtp-b/", "GTP-B", "../zig/gtp-b"]) {
      await expect(
        runIntelCheck({
          root: h.root,
          ledgerPath: h.ledgerPath,
          sourcesPath: h.sourcesPath,
          langId: "zig",
          slug,
          intelOptional: true,
          ...quiet,
        }),
      ).rejects.toThrow(/cannot exempt zig\/gtp-b/);
    }
  });

  it("--intel-optional exempts an UNREGISTERED one (the documented opt-out)", async () => {
    const h = await host();
    await h.codebase("zig/gtp-b", { intel: false });
    await h.ledger([]);
    await h.catalog([{ key: "zig/gtp-b", commit: PIN_A }]);
    await expect(
      runIntelCheck({
        root: h.root,
        ledgerPath: h.ledgerPath,
        sourcesPath: h.sourcesPath,
        langId: "zig",
        slug: "gtp-b",
        intelOptional: true,
        ...quiet,
      }),
    ).resolves.toBeUndefined();
  });

  it("--intel-optional cannot stand in for an empty corpus (R3d)", async () => {
    const h = await host();
    await h.ledger(["zig/x", "zig/y", "go/z"]);
    await h.catalog([
      { key: "zig/x", commit: PIN_A },
      { key: "zig/y", commit: PIN_A },
      { key: "go/z", commit: PIN_A },
    ]);
    await expect(
      runIntelCheck({
        root: h.root,
        ledgerPath: h.ledgerPath,
        sourcesPath: h.sourcesPath,
        intelOptional: true,
        ...quiet,
      }),
    ).rejects.toThrow(/it cannot stand in for an empty corpus/);
  });

  it("an EMPTY ledger with an empty corpus is the way to say so", async () => {
    const h = await host();
    await h.ledger([]);
    await h.catalog([{ key: "zig/x", commit: PIN_A }]);
    await expect(
      runIntelCheck({
        root: h.root,
        ledgerPath: h.ledgerPath,
        sourcesPath: h.sourcesPath,
        intelOptional: true,
        ...quiet,
      }),
    ).resolves.toBeUndefined();
  });

  it("without --intel-optional an empty corpus fails on its own", async () => {
    const h = await host();
    await h.ledger([]);
    await h.catalog([{ key: "zig/x", commit: PIN_A }]);
    await expect(
      runIntelCheck({
        root: h.root,
        ledgerPath: h.ledgerPath,
        sourcesPath: h.sourcesPath,
        ...quiet,
      }),
    ).rejects.toThrow(/has any intel sidecar/);
  });

  it("--intel-expect-built fails a host serving fewer than it declares", async () => {
    const h = await host();
    await h.codebase("go/x", { builtCommit: "abc" });
    await h.ledger(["go/x"]);
    await h.catalog([{ key: "go/x", commit: PIN_A }]);
    const lines: string[] = [];
    const base = {
      root: h.root,
      ledgerPath: h.ledgerPath,
      sourcesPath: h.sourcesPath,
      log: (l: string): void => void lines.push(l),
    };
    await expect(
      runIntelCheck({ ...base, intelExpectBuilt: 3 }),
    ).rejects.toThrow(/1 problem\(s\)/);
    expect(lines.join("\n")).toMatch(/only 1 codebase\(s\) to check/);
    await expect(
      runIntelCheck({ ...base, intelExpectBuilt: 1 }),
    ).resolves.toBeUndefined();
    await expect(
      runIntelCheck({ ...base, intelExpectBuilt: 0 }),
    ).resolves.toBeUndefined();
  });

  it("--intel-ingest turns 'not built on this host' into a problem (R3b)", async () => {
    const h = await host();
    await h.codebase("go/x", { builtCommit: "abc" });
    await h.ledger(["go/x", "go/gone"]);
    await h.catalog([
      { key: "go/x", commit: PIN_A },
      { key: "go/gone", commit: PIN_A },
    ]);
    const lines: string[] = [];
    const base = {
      root: h.root,
      ledgerPath: h.ledgerPath,
      sourcesPath: h.sourcesPath,
      log: (l: string): void => void lines.push(l),
    };
    await expect(runIntelCheck(base)).resolves.toBeUndefined();
    await expect(runIntelCheck({ ...base, intelIngest: true })).rejects.toThrow(
      /1 problem\(s\)/,
    );
    expect(lines.join("\n")).toMatch(/have no output directory: go\/gone/);
  });

  it("--intel-ingest on a named codebase with no output directory fails", async () => {
    const h = await host();
    await h.ledger(["go/x"]);
    await h.catalog([{ key: "go/x", commit: PIN_A }]);
    await expect(
      runIntelCheck({
        root: h.root,
        ledgerPath: h.ledgerPath,
        sourcesPath: h.sourcesPath,
        langId: "go",
        slug: "x",
        intelIngest: true,
        ...quiet,
      }),
    ).rejects.toThrow(/has no output directory at/);
  });

  it("--check-intel-json records the pin it checked against", async () => {
    const h = await host();
    await h.codebase("go/x", { builtCommit: "abc" });
    await h.ledger(["go/x"]);
    await h.catalog([{ key: "go/x", commit: PIN_A }]);
    const out = join(h.dir, "dump.json");
    await runIntelCheck({
      root: h.root,
      ledgerPath: h.ledgerPath,
      sourcesPath: h.sourcesPath,
      jsonOut: out,
      log: (): void => undefined,
    });
    const doc = JSON.parse(
      await (await import("node:fs/promises")).readFile(out, "utf8"),
    ) as { codebases: { key: string; pinnedCommit: string | null }[] };
    expect(doc.codebases[0]?.key).toBe("go/x");
    expect(doc.codebases[0]?.pinnedCommit).toBe(PIN_A);
  });

  it("a ledger entry naming no catalogued codebase still fails the sweep (R3a)", async () => {
    const h = await host();
    await h.codebase("go/x", { builtCommit: "abc" });
    await h.ledger(["go/x", "go/gtp_b"]);
    await h.catalog([{ key: "go/x", commit: PIN_A }]);
    await expect(
      runIntelCheck({
        root: h.root,
        ledgerPath: h.ledgerPath,
        sourcesPath: h.sourcesPath,
        ...quiet,
      }),
    ).rejects.toThrow(/problem\(s\)/);
  });
});
