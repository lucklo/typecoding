// SPDX-License-Identifier: AGPL-3.0-only
/**
 * Zig source-set adapter (plan v3): runs `zigintel` (./zigintel.ts — zls
 * headless + tree-sitter-zig at definition sites + build.zig.zon) over the
 * clone with its packages fetched and hands the records to the shared join.
 *
 *  - probe(): the repo's pinned zig + zls (repos.json / build.zig.zon →
 *    tools.lock.json rows) must be installed under $INTEL_TOOLS/zig by
 *    `deps.sh toolchain`; the host's `zig`/`zls` are never used;
 *  - extract(): one zls per repo over the served files in sorted order,
 *    hermetic caches under $INTEL_TOOLS/zig/cache, records converted 1:1
 *    (zigintel already emits build-side `IntelSymbol`s);
 *  - deps(): `deps.sh clone <dir>` (zig build --fetch=all);
 *  - truth(): the zls oracle of ctx-eval (truth-lsp.mjs --only=zig) with the
 *    same pinned binaries.
 *
 * Portability: no host path reaches the output (origin-relative ids/paths);
 * the ONLY host-dependent input is `@import("builtin")` (zls resolves
 * `builtin.os.tag` branches for the host target) — the Linux-vs-macOS diff of
 * the pilot is the gate (results README). INTEL_ZIG_RECORDS=<json> replays a
 * zigintel CLI output (the container leg) through the very same conversion.
 */
import { execFile as execFileCb } from "node:child_process";
import { existsSync, mkdirSync } from "node:fs";
import { readFile } from "node:fs/promises";
import { dirname, join, relative, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { promisify } from "node:util";
import type {
  IntelExtractInput,
  IntelExtractor,
  IntelFileRecords,
  IntelSymbol,
} from "../../types";
import { hostOsArch, intelToolsDir, readToolsLock, REPO_ROOT, type ToolLockRow } from "../tools";
import { readZonPackages, runZigIntel, type ZigIntelOutput, type ZigIntelStats } from "./zigintel";

const execFile = promisify(execFileCb);
const here = dirname(fileURLToPath(import.meta.url));
const LOCK_PATH = join(here, "tools.lock.json");
const REPOS_PATH = join(here, "repos.json");
const DEPS_SH = join(here, "deps.sh");
const TREE_SITTER_ZIG = "tree-sitter-zig 1.1.2 (6479aa1)";

type RepoPin = { zig: string; zls: string; lib?: "toolchain" | "clone"; note?: string };

/** Zig's own target naming for the tools dir (`zig-<ver>/<os>-<arch>` uses Go-style names like lang/tools.ts). */
export type ZigToolchain = {
  tool: string;
  zigVersion: string;
  zlsVersion: string;
  zig: string;
  zigLib: string;
  zls: string;
  zlsCache: string;
  env: Record<string, string>;
  rows: ToolLockRow[];
};

async function readRepos(): Promise<Record<string, RepoPin>> {
  const raw = JSON.parse(await readFile(REPOS_PATH, "utf8")) as Record<string, RepoPin | string>;
  const out: Record<string, RepoPin> = {};
  for (const [k, v] of Object.entries(raw)) {
    if (typeof v === "object") out[k] = v;
  }
  return out;
}

/** The pinned (zig, zls) pair for a clone: INTEL_ZIG_VERSION > repos.json >
 *  build.zig.zon minimum_zig_version (minor → the lock's patch release). */
export async function pinFor(slug: string, clone: string): Promise<{ zig: string; zls: string; lib: "toolchain" | "clone" }> {
  const rows = await readToolsLock(LOCK_PATH);
  const zigs = rows.filter((r) => r.tool.startsWith("zig-")).map((r) => r.version);
  const zlsFor = (z: string): string | undefined =>
    rows.find((r) => r.tool.startsWith("zls-") && r.linux.install.includes(`toolchain ${z}`))?.version;
  const repos = await readRepos();
  const forced = process.env["INTEL_ZIG_VERSION"];
  const pin = repos[slug];
  let zig = forced !== undefined && forced !== "" ? forced : pin?.zig;
  let zls = forced !== undefined && forced !== "" ? undefined : pin?.zls;
  if (zig === undefined) {
    const zon = join(clone, "build.zig.zon");
    const text = existsSync(zon) ? await readFile(zon, "utf8") : "";
    const m = /\.minimum_zig_version\s*=\s*"(\d+)\.(\d+)/.exec(text);
    if (m !== null) zig = zigs.find((v) => v.startsWith(`${m[1]}.${m[2]}.`));
  }
  if (zig === undefined) {
    throw new Error(`zig: no pinned toolchain for '${slug}' (add it to ${relative(REPO_ROOT, REPOS_PATH)} or set INTEL_ZIG_VERSION)`);
  }
  if (!zigs.includes(zig)) {
    throw new Error(`zig: version ${zig} for '${slug}' has no row in ${relative(REPO_ROOT, LOCK_PATH)}${pin?.note === undefined ? "" : ` (${pin.note})`}`);
  }
  zls = zls ?? zlsFor(zig);
  if (zls === undefined) {
    throw new Error(`zig: no zls row paired with zig ${zig} in ${relative(REPO_ROOT, LOCK_PATH)}`);
  }
  return { zig, zls, lib: pin?.lib ?? "toolchain" };
}

async function firstLine(cmd: string, args: string[], env: Record<string, string>): Promise<string> {
  try {
    const { stdout, stderr } = await execFile(cmd, args, { env, timeout: 60_000 });
    return `${stdout}\n${stderr}`.split("\n").map((l) => l.trim()).find((l) => l.length > 0) ?? "";
  } catch (e) {
    return `ERROR ${String(e).slice(0, 200)}`;
  }
}

/** Locate + verify the pinned zig and zls for a clone; build the run environment. */
export async function probeZigToolchain(slug: string, clone: string): Promise<ZigToolchain> {
  const rows = await readToolsLock(LOCK_PATH);
  const pin = await pinFor(slug, clone);
  const tools = intelToolsDir();
  const { os, arch } = hostOsArch();
  const zigDir = join(tools, "zig", `zig-${pin.zig}`, `${os}-${arch}`);
  const zig = join(zigDir, "zig");
  const zls = join(tools, "zig", `zls-${pin.zls}`, `${os}-${arch}`, "zls");
  const hint = `run \`bash ${relative(REPO_ROOT, DEPS_SH)} toolchain ${pin.zig}\` (installs zig ${pin.zig} + zls ${pin.zls} into ${tools}/zig)`;
  const baseEnv: Record<string, string> = {};
  for (const [k, v] of Object.entries(process.env)) {
    if (v !== undefined) baseEnv[k] = v;
  }
  // caches are per HOST (os-arch), exactly like deps.sh's CACHE_ROOT: a Linux
  // container and the macOS host must never share one zig global cache
  const cacheRoot = join(tools, "zig", "cache", `${os}-${arch}`);
  const env: Record<string, string> = {
    ...baseEnv,
    ZIG_GLOBAL_CACHE_DIR: process.env["ZIG_GLOBAL_CACHE_DIR"] ?? join(cacheRoot, `global-${pin.zig}`),
    ZIG_LOCAL_CACHE_DIR: process.env["ZIG_LOCAL_CACHE_DIR"] ?? join(cacheRoot, "local", slug),
  };
  const zlsCache = process.env["INTEL_ZLS_CACHE"] ?? join(cacheRoot, `zls-${pin.zls}`);
  const zigLine = await firstLine(zig, ["version"], env);
  if (zigLine !== pin.zig) {
    throw new Error(`pinned zig ${pin.zig} not found (${zig}: ${zigLine || "no output"}); ${hint}`);
  }
  const zlsLine = await firstLine(zls, ["--version"], env);
  if (zlsLine !== pin.zls) {
    throw new Error(`pinned zls ${pin.zls} not found (${zls}: ${zlsLine || "no output"}); ${hint}`);
  }
  const zigLib = pin.lib === "clone" ? join(clone, "lib") : join(zigDir, "lib");
  if (!existsSync(join(zigLib, "std", "std.zig"))) {
    throw new Error(`zig lib dir ${zigLib} has no std/std.zig`);
  }
  return {
    tool: `zls ${pin.zls} / zig ${pin.zig} / ${TREE_SITTER_ZIG}`,
    zigVersion: pin.zig,
    zlsVersion: pin.zls,
    zig,
    zigLib,
    zls,
    zlsCache,
    env,
    rows,
  };
}

/* ------------------------------- extractor ------------------------------- */

export type ZigExtractStats = ZigIntelStats & { served: number; covered: number };

/** The last extraction's stats (for cost reports). */
export let lastZigExtractStats: ZigExtractStats | undefined;

/** zigintel output → per-file records + global lookup (pure). */
export function toRecords(out: ZigIntelOutput, files: string[]): Map<string, IntelFileRecords> {
  const table = new Map<string, IntelSymbol>(Object.entries(out.symbols));
  const lookup = (id: string): IntelSymbol | undefined => table.get(id);
  const records = new Map<string, IntelFileRecords>();
  const served = new Set(files);
  for (const f of [...out.files].sort((a, b) => (a.path < b.path ? -1 : a.path > b.path ? 1 : 0))) {
    if (!served.has(f.path)) continue;
    const symbols = new Map<string, IntelSymbol>();
    const ids = new Set<string>();
    for (const o of f.occurrences) ids.add(o.symbolId);
    for (const e of f.enclosing) ids.add(e.symbolId);
    for (const id of [...ids].sort()) {
      const s = table.get(id);
      if (s !== undefined) symbols.set(id, s);
    }
    records.set(f.path, {
      path: f.path,
      symbols,
      occurrences: f.occurrences,
      enclosing: f.enclosing,
      lookup,
    });
  }
  return records;
}

export const zigIntelExtractor: IntelExtractor & {  /** the language's `deps.sh clone` phase, run in-process (types.ts
   *  `prepareClone`); the descriptive form lives in `deps` above */
  prepareClone(clone: string, log?: (s: string) => void): Promise<void>;
  /** the zls oracle over the Zig eval lines (ctx-eval/truth-lsp.mjs --only=zig) */
  runTruth(opts: { slug: string; clone: string; out: string; corpus?: string; clones?: string }): Promise<void>;
} = {
  id: "zigintel",
  tier: "precise",
  deps: { script: DEPS_SH },
  truth: { script: "ctx-eval/truth-lsp.mjs --only=zig", languages: ["zig"] },
  async probe() {
    // the pinned pair is per repo; the probe checks the lock is readable and
    // reports the tree-sitter pin — extract() verifies the repo's toolchain
    const rows = await readToolsLock(LOCK_PATH);
    const zigs = rows.filter((r) => r.tool.startsWith("zig-")).map((r) => r.version);
    return `zigintel (zls + zig ∈ {${zigs.join(", ")}} per repos.json / ${TREE_SITTER_ZIG})`;
  },
  async extract(input: IntelExtractInput) {
    const { inputDir, slug, files, log } = input;
    const root = resolve(inputDir);
    const tc = await probeZigToolchain(slug, root);
    log(`[zigintel] ${tc.tool} (lib ${relative(root, tc.zigLib).startsWith("..") ? tc.zigLib : "clone/lib"})`);
    mkdirSync(tc.zlsCache, { recursive: true });
    mkdirSync(tc.env["ZIG_GLOBAL_CACHE_DIR"] ?? "", { recursive: true });
    mkdirSync(tc.env["ZIG_LOCAL_CACHE_DIR"] ?? "", { recursive: true });
    const served = files.filter((f) => f.endsWith(".zig"));
    let out: ZigIntelOutput;
    const replay = process.env["INTEL_ZIG_RECORDS"];
    if (replay !== undefined && replay !== "") {
      out = JSON.parse(await readFile(replay, "utf8")) as ZigIntelOutput;
      log(`[zigintel] replay ${replay}: ${out.files.length} file(s), ${Object.keys(out.symbols).length} symbol(s) (${out.tool})`);
      if (out.tool !== tc.tool) {
        throw new Error(`replayed records were produced by "${out.tool}", this build pins "${tc.tool}"`);
      }
    } else {
      out = await runZigIntel({
        root,
        slug,
        files: served,
        zig: tc.zig,
        zigLib: tc.zigLib,
        zigVersion: tc.zigVersion,
        zls: tc.zls,
        zlsVersion: tc.zlsVersion,
        zlsCache: tc.zlsCache,
        env: tc.env,
        packages: readZonPackages(root),
        log,
        tool: tc.tool,
      });
    }
    const records = toRecords(out, served);
    lastZigExtractStats = { ...out.stats, served: served.length, covered: records.size };
    const s = out.stats;
    log(
      `[zigintel] ${records.size}/${served.length} file(s): ${s.identifierTokens} identifier token(s), ${s.definitions} resolved, ${s.unresolved} unresolved, ${s.symbols} symbol(s), ${s.members} member(s); zls ms tokens ${s.ms.tokens} / definition ${s.ms.definition} / hover ${s.ms.hover} / documentSymbol ${s.ms.documentSymbol}; tree-sitter ${s.ms.treesitter} ms`,
    );
    return records;
  },
  async prepareClone(clone, log = (s) => console.log(s)) {
    const { stdout, stderr } = await execFile("bash", [DEPS_SH, "clone", clone], { timeout: 20 * 60 * 1000, maxBuffer: 16 * 1024 * 1024 });
    for (const l of `${stdout}\n${stderr}`.split("\n")) {
      if (l.trim().length > 0) log(`[deps.sh] ${l}`);
    }
  },
  async runTruth(opts) {
    const tc = await probeZigToolchain(opts.slug, opts.clone);
    const script = join(REPO_ROOT, "frontend", "scripts", "ctx-eval", "truth-lsp.mjs");
    const args = [
      "--import",
      "tsx",
      script,
      "--only=zig",
      `--out=${opts.out}`,
      `--zls=${tc.zls}`,
      `--zig=${tc.zig}`,
      ...(opts.corpus === undefined ? [] : [`--corpus=${opts.corpus}`]),
      ...(opts.clones === undefined ? [] : [`--clones=${opts.clones}`]),
    ];
    const { stdout } = await execFile(process.execPath, args, { cwd: join(REPO_ROOT, "frontend"), env: tc.env, timeout: 20 * 60 * 1000, maxBuffer: 16 * 1024 * 1024 });
    process.stdout.write(stdout);
  },
};
