// SPDX-License-Identifier: AGPL-3.0-only
/**
 * TypeScript + JavaScript precise-tier extractor (plan v3 source set):
 * the adapter only RUNS the language-native program `tsintel.mjs` (the pinned
 * TypeScript compiler API over the clone with its dependencies installed)
 * and hands its `IntelRecords` JSON to the shared join — no structure is
 * derived here. Registered for both `typescript` and `javascript` (three
 * "javascript" corpus repos are TypeScript source; JSDoc-typed JS goes through
 * the same checker with `allowJs`).
 *
 * Toolchain (`tools.lock.json`, installed by `deps.sh toolchain` into
 * `$INTEL_TOOLS/typescript`): typescript 6.0.3 (the last release with a JS
 * API — 7.x has none) + @types/node 24.3.0. `probe()` refuses anything else,
 * so the sidecar `tool` string is exactly the lock.
 *
 * Environment: `INTEL_TOOLS` (else `<repo>/codebase/../tools`, i.e. the
 * shared corpus tools dir next to the clones) — the dir that holds
 * `typescript/node_modules`; `INTEL_WORK_DIR` (else `frontend/.cache/intel`)
 * receives the job + records JSON; `INTEL_NODE_HEAP_MB` (default 6144).
 */
import { execFile as execFileCb } from "node:child_process";
import {
  existsSync,
  mkdirSync,
  readFileSync,
  realpathSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { promisify } from "node:util";
import { intelToolsDir as sharedIntelToolsDir } from "../tools";
import type {
  CodeIntelKind,
  CodeIntelRole,
} from "@monkeytype/schemas/codebases";
import type {
  IntelEnclosing,
  IntelExtractInput,
  IntelExtractor,
  IntelExtractResult,
  IntelFileRecords,
  IntelOccurrence,
  IntelSymbol,
} from "../../types";

const execFile = promisify(execFileCb);
const HERE = dirname(fileURLToPath(import.meta.url));
const PROGRAM = join(HERE, "tsintel.mjs");
const DEPS_SH = join(HERE, "deps.sh");
const TRUTH_SCRIPT = resolve(HERE, "../../../../ctx-eval/truth-ts.mjs");
const FRONTEND_ROOT = resolve(HERE, "../../../../..");

export type ToolLockRow = {
  tool: string;
  version: string;
  pin: string;
  linux?: { install: string };
  macos?: { install: string };
  sha256?: string;
};

export function readToolsLock(): ToolLockRow[] {
  return JSON.parse(
    readFileSync(join(HERE, "tools.lock.json"), "utf8"),
  ) as ToolLockRow[];
}

/** v3 (G4): the shared rule. This adapter's private copy resolved
 *  `<repo>/codebase` -> `dirname(realpath)/tools` and THREW when the symlink
 *  was absent; the hardening round left it alone because that branch works
 *  where the shared helper's sibling rule does not. Folding the branch INTO
 *  {@link sharedIntelToolsDir} (candidate 3) keeps that reach for typescript
 *  and gives it to the other twelve languages, so there is now exactly one
 *  rule. On this host both spellings resolve to the same directory. */
export { sharedIntelToolsDir as intelToolsDir };

function pkgVersion(dir: string, pkg: string): string | undefined {
  const pj = join(dir, "node_modules", ...pkg.split("/"), "package.json");
  if (!existsSync(pj)) return undefined;
  try {
    return String((JSON.parse(readFileSync(pj, "utf8")) as { version?: string }).version);
  } catch {
    return undefined;
  }
}

export type TsProbe = {
  tool: string;
  toolsDir: string;
  typescript: string;
  typesNode: string;
  tsintel: string;
};

/** Verify the pinned toolchain; the returned `tool` string is what every
 *  sidecar records (derived from tools.lock.json, spec §2). */
export async function probeTs(): Promise<TsProbe> {
  const lock = readToolsLock();
  const want = (name: string): ToolLockRow => {
    const row = lock.find((r) => r.tool === name);
    if (row === undefined) throw new Error(`tsintel: tools.lock.json has no row for ${name}`);
    return row;
  };
  const tsRow = want("typescript");
  const nodeTypesRow = want("@types/node");
  const tsintelRow = want("tsintel");
  const toolsDir = join(sharedIntelToolsDir(), "typescript");
  const tsVersion = pkgVersion(toolsDir, "typescript");
  if (tsVersion !== tsRow.version) {
    throw new Error(
      `tsintel: typescript ${tsVersion ?? "missing"} at ${toolsDir}, want ${tsRow.version} — run lang/typescript/deps.sh toolchain`,
    );
  }
  const typesNode = pkgVersion(toolsDir, "@types/node");
  if (typesNode !== nodeTypesRow.version) {
    throw new Error(
      `tsintel: @types/node ${typesNode ?? "missing"} at ${toolsDir}, want ${nodeTypesRow.version} — run lang/typescript/deps.sh toolchain`,
    );
  }
  if (!existsSync(PROGRAM)) throw new Error(`tsintel: ${PROGRAM} missing`);
  // the JS API must exist (typescript 7.x ships none)
  const { stdout } = await execFile(
    process.execPath,
    ["-e", `const ts=require(${JSON.stringify(join(toolsDir, "node_modules", "typescript"))});process.stdout.write(typeof ts.createProgram)`],
    { encoding: "utf8", timeout: 60_000 },
  );
  if (stdout.trim() !== "function") {
    throw new Error(`tsintel: typescript at ${toolsDir} has no createProgram (a 7.x install?)`);
  }
  return {
    tool: `typescript-api ${tsRow.version} / @types/node ${nodeTypesRow.version} / tsintel ${tsintelRow.version}`,
    toolsDir,
    typescript: tsRow.version,
    typesNode: nodeTypesRow.version,
    tsintel: tsintelRow.version,
  };
}

/* ------------------------------ records JSON ------------------------------ */

type RecordsFile = {
  version: 1;
  tool: string;
  stats: Record<string, unknown>;
  symbols: Record<string, IntelSymbol & { error?: string }>;
  files: Record<
    string,
    {
      occurrences: [number, number, number, string, CodeIntelRole][];
      enclosing: [number, number, string][];
      identifiers: number;
      resolved: number;
      unresolved: number;
      noProgram?: boolean;
    }
  >;
};

const KINDS = new Set<CodeIntelKind>([
  "function",
  "method",
  "type",
  "struct",
  "interface",
  "class",
  "enum",
  "field",
  "variable",
  "constant",
  "parameter",
  "package",
  "module",
  "unknown",
]);

/** Turn the program's JSON into per-file records sharing ONE symbol table
 *  (the join reads `symbols.get/has` and `lookup`; a shared Map costs nothing). */
export function recordsFromJson(
  doc: RecordsFile,
  files: readonly string[],
): { records: Map<string, IntelFileRecords>; symbols: Map<string, IntelSymbol> } {
  const symbols = new Map<string, IntelSymbol>();
  for (const [id, raw] of Object.entries(doc.symbols)) {
    const { error: _error, ...sym } = raw;
    if (!KINDS.has(sym.kind)) sym.kind = "unknown";
    symbols.set(id, { ...sym, id });
  }
  const lookup = (id: string): IntelSymbol | undefined => symbols.get(id);
  const records = new Map<string, IntelFileRecords>();
  for (const rel of files) {
    const f = doc.files[rel];
    if (f === undefined) continue;
    const occurrences: IntelOccurrence[] = f.occurrences
      .filter((o) => symbols.has(o[3]))
      .map((o) => ({ line: o[0], col: o[1], length: o[2], symbolId: o[3], role: o[4] }));
    const enclosing: IntelEnclosing[] = f.enclosing
      .filter((e) => symbols.has(e[2]))
      .map((e) => ({ line: e[0], endLine: e[1], symbolId: e[2] }));
    records.set(rel, { path: rel, symbols, occurrences, enclosing, lookup });
  }
  return { records, symbols };
}

/* -------------------------------- extractor ------------------------------- */

async function gitMeta(clone: string): Promise<{ repo?: string; commit?: string }> {
  const out: { repo?: string; commit?: string } = {};
  try {
    out.commit = (await execFile("git", ["rev-parse", "HEAD"], { cwd: clone, encoding: "utf8" })).stdout.trim();
  } catch {
    /* not a git clone: no permalinks */
  }
  try {
    const url = (await execFile("git", ["remote", "get-url", "origin"], { cwd: clone, encoding: "utf8" })).stdout.trim();
    out.repo = url
      .replace(/^https?:\/\//, "")
      .replace(/^git@([^:]+):/, "$1/")
      .replace(/\.git$/, "");
  } catch {
    /* no remote */
  }
  return out;
}

export async function extractTs(input: IntelExtractInput): Promise<IntelExtractResult> {
  const { inputDir, language, slug, files, log } = input;
  const probe = await probeTs();
  const clone = realpathSync(inputDir);
  const work = join(
    process.env["INTEL_WORK_DIR"] ?? join(FRONTEND_ROOT, ".cache", "intel"),
    language,
    slug,
  );
  rmSync(work, { recursive: true, force: true });
  mkdirSync(work, { recursive: true });
  const meta = await gitMeta(clone);
  const jobPath = join(work, "job.json");
  const outPath = join(work, "records.json");
  writeFileSync(
    jobPath,
    JSON.stringify({
      clone,
      toolsDir: probe.toolsDir,
      files,
      language,
      slug,
      ...meta,
      out: outPath,
      expectTs: probe.typescript,
    }),
  );
  const heap = process.env["INTEL_NODE_HEAP_MB"] ?? "6144";
  const t0 = Date.now();
  log(`tsintel: ${files.length} served files, ${probe.tool}`);
  // INTEL_TS_RECORDS: reuse a records document produced elsewhere (the
  // portability gate runs tsintel inside a Linux container and joins here)
  const precomputed = process.env["INTEL_TS_RECORDS"];
  if (precomputed !== undefined && precomputed.length > 0) {
    log(`tsintel: using precomputed records ${precomputed}`);
    writeFileSync(outPath, readFileSync(precomputed));
  } else {
    const { stderr } = await execFile(
      process.execPath,
      [`--max-old-space-size=${heap}`, PROGRAM, `--job=${jobPath}`],
      { encoding: "utf8", maxBuffer: 64 * 1024 * 1024, timeout: 2 * 60 * 60 * 1000 },
    );
    for (const line of stderr.split("\n")) {
      if (line.startsWith("tsintel: ") && !line.startsWith("tsintel: program ")) log(line);
    }
  }
  const doc = JSON.parse(readFileSync(outPath, "utf8")) as RecordsFile;
  if (doc.tool !== probe.tool) {
    throw new Error(`tsintel: records tool '${doc.tool}' != probe '${probe.tool}'`);
  }
  const s = doc.stats as { leaks?: number; identifiers?: number; resolved?: number; symbols?: number; programs?: number; filesWithoutProgram?: number };
  if ((s.leaks ?? 0) > 0) {
    throw new Error(`tsintel: ${s.leaks} host path leak(s) in the records (see ${outPath} stats.leakSamples)`);
  }
  log(
    `tsintel: ${s.programs} program(s), ${s.symbols} symbols, ${s.resolved}/${s.identifiers} identifiers resolved, ${s.filesWithoutProgram} file(s) without program, ${((Date.now() - t0) / 1000).toFixed(1)}s`,
  );
  writeFileSync(join(work, "stats.json"), `${JSON.stringify(doc.stats, null, 2)}\n`);
  const { records } = recordsFromJson(doc, files);
  return { records, shared: new Map() };
}

export const tsApiExtractor: IntelExtractor = {
  id: "typescript-api",
  tier: "precise",
  async probe() {
    return (await probeTs()).tool;
  },
  extract: extractTs,
  deps: {
    script: DEPS_SH,
    toolchain: ["toolchain"],
    clone: (clone: string) => ["clone", clone],
  },
  truth: {
    script: TRUTH_SCRIPT,
    languages: ["typescript", "javascript"],
  },
};
