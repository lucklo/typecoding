// SPDX-License-Identifier: AGPL-3.0-only
/**
 * Go source-set extractor (plan v3): ONE language-native program, `gointel`
 * (./gointel — go/packages + go/types + go/ast + $GOROOT/src/builtin), run
 * over the clone with its dependencies, per module shard and per FIXED GOOS
 * pass. This adapter only
 *  - probes the pinned toolchain (tools.lock.json: go, gointel) in
 *    $INTEL_TOOLS — a host `go`/`gointel` on PATH needs
 *    INTEL_GO_ALLOW_HOST_TOOLS=1 (a host `gointel` reports its version itself,
 *    so it cannot be pinned by a probe);
 *  - runs the passes (linux/amd64 first, then the rest of GO_PASSES only for
 *    served files the earlier passes did not compile — build-tag files — with
 *    the patterns narrowed to those files' packages);
 *  - merges the passes by symbol id (first pass wins, so the output is a
 *    pure function of the clone + pins, identical on macOS and Linux);
 *  - hands `IntelFileRecords` (+ a global `lookup`) to the shared join.
 *
 * Origin, docs, structured signatures, members, urls all come from gointel;
 * nothing is parsed or guessed here. `deps.sh` installs the toolchain into
 * $INTEL_TOOLS and downloads a clone's modules; `truth()` runs the gopls
 * oracle of ctx-eval for the Go eval lines.
 *
 * Portability: GOOS/GOARCH are fixed per pass (never the host's), gointel
 * forces CGO_ENABLED=0, GOPROXY=off makes a missing dependency fail loudly
 * (run `deps.sh clone <dir>` first), GOCACHE/GOMODCACHE live under
 * $INTEL_TOOLS/go unless the caller overrides them (a warm shared module
 * cache is fine: no path of either reaches the output).
 */
import { execFile as execFileCb } from "node:child_process";
import { existsSync, mkdtempSync, readdirSync, rmSync, statSync } from "node:fs";
import { readFile, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { dirname, join, relative, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { promisify } from "node:util";
import type {
  CodeIntelKind,
  CodeIntelMemberKind,
  CodeIntelRole,
  CodeIntelTypeShape,
} from "@monkeytype/schemas/codebases";
import type {
  IntelExtractInput,
  IntelExtractor,
  IntelFileRecords,
  IntelMember,
  IntelOccurrence,
  IntelParam,
  IntelSignature,
  IntelSymbol,
  IntelTypeInfo,
  IntelTypeRef,
} from "../../types";
import {
  hostOsArch,
  intelToolsDir,
  lockRow,
  readToolsLock,
  REPO_ROOT,
  type ToolLockRow,
} from "../tools";

const execFile = promisify(execFileCb);
const here = dirname(fileURLToPath(import.meta.url));
const LOCK_PATH = join(here, "tools.lock.json");
const DEPS_SH = join(here, "deps.sh");

/** One type-check pass: a FIXED GOOS/GOARCH pair (never the host's). */
export type GoPass = { goos: string; goarch: string };

/**
 * Fixed pass matrix. The FIRST entry is the primary pass of every shard; the
 * others run only for served files no earlier pass compiled (build-tag files)
 * and stop as soon as none is left, so they cost nothing for a repo whose
 * files all build on linux/amd64. The order is fixed and the merge is
 * first-pass-wins, so the output stays a pure function of the clone + pins.
 *
 * The first six cover the GOOS values of the corpus' `_<goos>.go` files and
 * `//go:build` tags; the tail exists because a file that compiles under none
 * of them (`_netbsd.go`, `_aix.go`, `_arm64.go`, `_wasm.go`, a big-endian or
 * 32-bit variant) would otherwise get no precise sidecar at all. Every pair
 * is a real Go platform (`go tool dist list`): aix is ppc64-only, js/wasip1
 * are wasm-only, ios is arm64-only.
 */
export const GO_PASSES: GoPass[] = [
  { goos: "linux", goarch: "amd64" },
  { goos: "darwin", goarch: "amd64" },
  { goos: "windows", goarch: "amd64" },
  { goos: "freebsd", goarch: "amd64" },
  { goos: "solaris", goarch: "amd64" },
  { goos: "plan9", goarch: "amd64" },
  { goos: "netbsd", goarch: "amd64" },
  { goos: "openbsd", goarch: "amd64" },
  { goos: "dragonfly", goarch: "amd64" },
  { goos: "aix", goarch: "ppc64" },
  { goos: "android", goarch: "arm64" },
  { goos: "ios", goarch: "arm64" },
  { goos: "linux", goarch: "arm64" },
  { goos: "linux", goarch: "386" },
  { goos: "linux", goarch: "s390x" },
  { goos: "js", goarch: "wasm" },
  { goos: "wasip1", goarch: "wasm" },
];
/** GOARCH of the primary pass (other arches carry theirs in the pass tag). */
export const GOARCH = "amd64";
const SKIP_DIRS = new Set([".git", "vendor", "testdata", "node_modules"]);
const TWENTY_MINUTES = 20 * 60 * 1000;

/* ------------------------------ gointel JSON ----------------------------- */

type RawTypeRef = {
  text: string;
  symbol?: string;
  parts?: { text: string; symbol: string; at: [number, number] }[];
};
type RawParam = { name?: string; type?: RawTypeRef; variadic?: boolean };
type RawSig = {
  keyword: string;
  receiver?: RawParam;
  typeParams?: string[];
  params: RawParam[];
  returns: RawParam[];
};
type RawMember = {
  name: string;
  kind: string;
  type?: RawTypeRef;
  sigText?: string;
  sig?: RawSig;
  doc?: string;
  symbol?: string;
  exported: boolean;
};
type RawTypeInfo = {
  shape: string;
  underlying?: RawTypeRef;
  extends?: RawTypeRef[];
  typeParams?: string[];
  members: RawMember[];
  memberTotal: number;
};
type RawSymbol = {
  id: string;
  kind: string;
  name: string;
  qualifiedName?: string;
  signature: string;
  doc?: string[];
  def: {
    where: "corpus" | "stdlib" | "external";
    path?: string;
    line?: number;
    pkg?: string;
    module?: string;
    version?: string;
    url?: string;
  };
  sig?: RawSig;
  type?: RawTypeInfo;
  declaredType?: RawTypeRef;
  exported: boolean;
};
type RawFile = {
  path: string;
  symbols: string[];
  occurrences: { line: number; col: number; len: number; sym: string; role: string }[];
  enclosing: { line: number; endLine: number; sym: string }[];
};
type RawOut = {
  tool: string;
  go: string;
  goos: string;
  goarch: string;
  module: string;
  files: RawFile[];
  symbols: Record<string, RawSymbol>;
  stats: Record<string, number>;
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
const MEMBER_KINDS = new Set<CodeIntelMemberKind>([
  "field",
  "method",
  "variant",
  "constant",
  "property",
  "constructor",
  "type",
  "embedded",
]);
const SHAPES = new Set<CodeIntelTypeShape>([
  "struct",
  "interface",
  "class",
  "enum",
  "alias",
  "union",
  "trait",
  "primitive",
  "function",
  "protocol",
  "record",
  "other",
]);
const ROLES = new Set<CodeIntelRole>([
  "def",
  "call",
  "ref",
  "type",
  "field",
  "import",
  "local",
]);

function typeRef(r: RawTypeRef): IntelTypeRef {
  const out: IntelTypeRef = { text: r.text };
  if (r.symbol !== undefined) {
    out.symbol = r.symbol;
  }
  if (r.parts !== undefined && r.parts.length > 0) {
    out.parts = r.parts.map((p) => ({
      text: p.text,
      symbol: p.symbol,
      at: [p.at[0], p.at[1]],
    }));
  }
  return out;
}

function param(p: RawParam): IntelParam {
  return {
    ...(p.name === undefined || p.name === "" ? {} : { name: p.name }),
    ...(p.type === undefined ? {} : { type: typeRef(p.type) }),
    ...(p.variadic === true ? { variadic: true } : {}),
  };
}

function signature(s: RawSig): IntelSignature {
  return {
    keyword: s.keyword,
    ...(s.receiver === undefined ? {} : { receiver: param(s.receiver) }),
    ...(s.typeParams === undefined || s.typeParams.length === 0
      ? {}
      : { typeParams: [...s.typeParams] }),
    params: s.params.map(param),
    returns: s.returns.map(param),
  };
}

function member(m: RawMember): IntelMember {
  return {
    name: m.name,
    kind: MEMBER_KINDS.has(m.kind as CodeIntelMemberKind)
      ? (m.kind as CodeIntelMemberKind)
      : "field",
    ...(m.type === undefined ? {} : { type: typeRef(m.type) }),
    ...(m.sig === undefined ? {} : { sig: signature(m.sig) }),
    ...(m.sigText === undefined ? {} : { sigText: m.sigText }),
    ...(m.doc === undefined || m.doc === "" ? {} : { doc: m.doc }),
    ...(m.symbol === undefined ? {} : { symbol: m.symbol }),
    exported: m.exported,
  };
}

function typeInfo(t: RawTypeInfo): IntelTypeInfo {
  return {
    shape: SHAPES.has(t.shape as CodeIntelTypeShape)
      ? (t.shape as CodeIntelTypeShape)
      : "other",
    ...(t.underlying === undefined ? {} : { underlying: typeRef(t.underlying) }),
    ...(t.extends === undefined || t.extends.length === 0
      ? {}
      : { extends: t.extends.map(typeRef) }),
    ...(t.typeParams === undefined || t.typeParams.length === 0
      ? {}
      : { typeParams: [...t.typeParams] }),
    members: t.members.map(member),
    memberTotal: Math.max(t.memberTotal, t.members.length),
  };
}

/** gointel record → build-side IntelSymbol (pure; ids stay strings). */
export function toIntelSymbol(raw: RawSymbol): IntelSymbol {
  const d = raw.def;
  const def: IntelSymbol["def"] = { where: d.where, path: d.path ?? "" };
  if (d.line !== undefined && d.line > 0) {
    def.line = d.line;
  }
  if (d.pkg !== undefined) {
    def.pkg = d.pkg;
  }
  if (d.version !== undefined && d.version !== "") {
    def.version = d.version;
  }
  if (d.url !== undefined) {
    def.url = d.url;
  }
  if (d.module !== undefined) {
    def.module = d.module;
  }
  const sym: IntelSymbol = {
    id: raw.id,
    kind: KINDS.has(raw.kind as CodeIntelKind)
      ? (raw.kind as CodeIntelKind)
      : "unknown",
    name: raw.name,
    ...(raw.qualifiedName === undefined
      ? {}
      : { qualifiedName: raw.qualifiedName }),
    signature: raw.signature,
    ...(raw.doc === undefined || raw.doc.length === 0 ? {} : { doc: raw.doc }),
    def,
    tier: "precise",
    exported: raw.exported,
  };
  if (raw.sig !== undefined) {
    sym.sig = signature(raw.sig);
  }
  if (raw.type !== undefined) {
    sym.type = typeInfo(raw.type);
  }
  if (raw.declaredType !== undefined) {
    sym.declaredType = typeRef(raw.declaredType);
  }
  return sym;
}

/* ------------------------------- toolchain ------------------------------- */

export type GoToolchain = {
  tool: string;
  goVersion: string;
  goBin: string;
  gointelBin: string;
  env: Record<string, string>;
  rows: ToolLockRow[];
};

function toolString(rows: ToolLockRow[]): string {
  const gointel = lockRow(rows, "gointel");
  const go = lockRow(rows, "go");
  return `gointel ${gointel.version} (go/packages, ${gointel.pin}) / ${go.version}`;
}

async function firstLine(cmd: string, args: string[], env: Record<string, string>): Promise<string> {
  try {
    const { stdout, stderr } = await execFile(cmd, args, { env, timeout: 60_000 });
    return `${stdout}\n${stderr}`
      .split("\n")
      .map((l) => l.trim())
      .find((l) => l.length > 0) ?? "";
  } catch (e) {
    return `ERROR ${String(e).slice(0, 200)}`;
  }
}

/** Locate + verify the pinned go and gointel; build the run environment. */
export async function probeGoToolchain(): Promise<GoToolchain> {
  const rows = await readToolsLock(LOCK_PATH);
  const go = lockRow(rows, "go");
  const gointel = lockRow(rows, "gointel");
  const tools = intelToolsDir();
  const { os, arch } = hostOsArch();
  const goRoot = join(tools, "go", go.version, `${os}-${arch}`, "go");
  const pinnedGo = join(goRoot, "bin", "go");
  const pinnedGointel = join(tools, "go", "bin", `${os}-${arch}`, "gointel");
  // A host binary is only ever used when the operator opts in: `go version`
  // pins the compiler's source, but `gointel -version` is SELF-REPORTED — a
  // stray `gointel 0.1.0` on PATH could emit different records and the
  // sidecars would silently stop being a function of the pins.
  const allowHost = process.env["INTEL_GO_ALLOW_HOST_TOOLS"] === "1";
  const missing = (what: string, path: string): Error =>
    new Error(
      `pinned ${what} not found at ${path}; run \`bash ${relative(REPO_ROOT, DEPS_SH)} toolchain\` (installs go ${go.version} + gointel ${gointel.version} into ${tools}), or set INTEL_GO_ALLOW_HOST_TOOLS=1 to accept a host ${what} on PATH (not reproducible)`,
    );
  const goBin = existsSync(pinnedGo) ? pinnedGo : "go";
  const gointelBin = existsSync(pinnedGointel) ? pinnedGointel : "gointel";
  if (!allowHost && goBin === "go") {
    throw missing("go", pinnedGo);
  }
  if (!allowHost && gointelBin === "gointel") {
    throw missing("gointel", pinnedGointel);
  }
  const baseEnv: Record<string, string> = {};
  for (const [k, v] of Object.entries(process.env)) {
    if (v !== undefined && k !== "GOROOT" && k !== "GOFLAGS") {
      baseEnv[k] = v;
    }
  }
  const env: Record<string, string> = {
    ...baseEnv,
    PATH: `${dirname(goBin) === "." ? "" : `${dirname(goBin)}:`}${process.env["PATH"] ?? ""}`,
    GOTOOLCHAIN: "local",
    GOPROXY: "off",
    GOFLAGS: "",
    GOMODCACHE: process.env["GOMODCACHE"] ?? join(tools, "go", "modcache"),
    GOCACHE: process.env["GOCACHE"] ?? join(tools, "go", "gocache"),
  };
  const hint = `run \`bash ${relative(REPO_ROOT, DEPS_SH)} toolchain\` (installs go ${go.version} + gointel ${gointel.version} into ${tools})`;
  const goLine = await firstLine(goBin, ["version"], env);
  const m = /^go version (go\S+) /.exec(goLine);
  if (m === null || m[1] !== go.version) {
    throw new Error(
      `pinned go ${go.version} not found (${goBin}: ${goLine || "no output"}); ${hint}`,
    );
  }
  const giLine = await firstLine(gointelBin, ["-version"], env);
  if (giLine !== `gointel ${gointel.version}`) {
    throw new Error(
      `pinned gointel ${gointel.version} not found (${gointelBin}: ${giLine || "no output"}); ${hint}`,
    );
  }
  return { tool: toolString(rows), goVersion: go.version, goBin, gointelBin, env, rows };
}

/* -------------------------------- shards --------------------------------- */

/** One `packages.Load`: a module dir + patterns relative to it. */
export type GoShard = { dir: string; patterns: string[] };

/** Every go.mod dir of the clone (vendor/testdata/hidden skipped), sorted. */
export function findGoModules(root: string): string[] {
  const out: string[] = [];
  const walk = (dir: string): void => {
    let entries: string[];
    try {
      entries = readdirSync(dir);
    } catch {
      return;
    }
    if (entries.includes("go.mod")) {
      out.push(dir);
    }
    for (const e of entries.sort()) {
      if (SKIP_DIRS.has(e) || e.startsWith(".") || e.startsWith("_")) {
        continue;
      }
      const p = join(dir, e);
      let st;
      try {
        st = statSync(p);
      } catch {
        continue;
      }
      if (st.isDirectory()) {
        walk(p);
      }
    }
  };
  walk(root);
  return out.sort();
}

function hasGoFiles(dir: string): boolean {
  try {
    return readdirSync(dir).some((n) => n.endsWith(".go"));
  } catch {
    return false;
  }
}

function subdirs(dir: string): string[] {
  try {
    return readdirSync(dir)
      .filter((n) => !n.startsWith(".") && !n.startsWith("_") && !SKIP_DIRS.has(n))
      .filter((n) => {
        try {
          return statSync(join(dir, n)).isDirectory();
        } catch {
          return false;
        }
      })
      .sort();
  } catch {
    return [];
  }
}

/**
 * Split a huge module into per-directory Loads so one process never holds
 * the whole graph (kubernetes: 12.6 GB in one Load — research §5). Every
 * top-level dir of the module becomes `./<dir>/...`; the `split` dirs are
 * split one level further (`./pkg/<sub>/...`); `exclude` dirs (nested
 * workspace modules loaded as their own shards, vendor) are skipped; files
 * in the module root itself get a `.` shard.
 */
export function splitModuleShards(
  moduleDir: string,
  opts: { split: string[]; exclude: string[] },
): GoShard[] {
  const out: GoShard[] = [];
  if (hasGoFiles(moduleDir)) {
    out.push({ dir: moduleDir, patterns: ["."] });
  }
  for (const top of subdirs(moduleDir)) {
    if (opts.exclude.includes(top)) {
      continue;
    }
    if (opts.split.includes(top)) {
      if (hasGoFiles(join(moduleDir, top))) {
        out.push({ dir: moduleDir, patterns: [`./${top}`] });
      }
      for (const sub of subdirs(join(moduleDir, top))) {
        out.push({ dir: moduleDir, patterns: [`./${top}/${sub}/...`] });
      }
    } else {
      out.push({ dir: moduleDir, patterns: [`./${top}/...`] });
    }
  }
  return out;
}

/** Per-slug shard plans for repos whose single Load does not fit in RAM. */
export const SHARD_PLANS: Record<string, (root: string, modules: string[]) => GoShard[]> = {
  // go.work with 31 modules; root module split by top-level dir and pkg/<sub>
  // (≈ 60–90 Loads of 0.3–2 GB sharing one warm GOCACHE, -mod=vendor from
  // vendor/modules.txt); the 30 staging modules are ordinary `./...` shards.
  kubernetes: (root, modules) => [
    ...splitModuleShards(root, {
      split: ["pkg"],
      exclude: ["staging", "vendor", "hack", "_output", "third_party"],
    }),
    ...modules.filter((m) => m !== root).map((m) => ({ dir: m, patterns: ["./..."] })),
  ],
};

export function shardsFor(slug: string, root: string, modules: string[]): GoShard[] {
  const plan = SHARD_PLANS[slug];
  if (plan !== undefined) {
    return plan(root, modules);
  }
  return modules.map((m) => ({ dir: m, patterns: ["./..."] }));
}

/** Does a repo-relative served file fall inside a shard's patterns? */
function inShard(root: string, shard: GoShard, rel: string): boolean {
  const abs = join(root, rel);
  const relToMod = relative(shard.dir, abs);
  if (relToMod.startsWith("..")) {
    return false;
  }
  const dir = dirname(relToMod) === "." ? "" : dirname(relToMod);
  return shard.patterns.some((p) => {
    if (p === "./..." ) {
      return true;
    }
    if (p === ".") {
      return dir === "";
    }
    const body = p.replace(/^\.\//, "");
    if (body.endsWith("/...")) {
      const prefix = body.slice(0, -4);
      return dir === prefix || dir.startsWith(`${prefix}/`);
    }
    return dir === body;
  });
}

/* --------------------------------- runs ---------------------------------- */

export type GoPassResult = {
  goos: string;
  goarch: string;
  files: number;
  symbols: number;
  pkgErrors: number;
  seconds: number;
  bytes: number;
};

async function runPass(
  tc: GoToolchain,
  root: string,
  shard: GoShard,
  pass: GoPass,
  patterns: string[],
  only: string[],
  scratch: string,
  log: (s: string) => void,
  optional = false,
): Promise<{ out: RawOut; result: GoPassResult }> {
  const { goos, goarch } = pass;
  // the primary GOARCH stays out of the tag: pass files recorded before the
  // matrix grew (portability replays) keep their names
  const tag = `${relative(root, shard.dir) || "."}@${goos}${goarch === GOARCH ? "" : `-${goarch}`}`;
  const listPath = join(scratch, `files-${tag.replace(/[^\w.@-]+/g, "_")}.txt`);
  const outPath = join(scratch, `out-${tag.replace(/[^\w.@-]+/g, "_")}.json`);
  await writeFile(listPath, `${only.join("\n")}\n`);
  const args = [
    "-root",
    root,
    "-dir",
    shard.dir,
    "-goos",
    goos,
    "-goarch",
    goarch,
    "-files",
    listPath,
    "-out",
    outPath,
    ...patterns,
  ];
  const t0 = Date.now();
  let stderr = "";
  let code = 0;
  // portability harness: replay pass outputs recorded elsewhere (e.g. inside
  // the Linux container) through the very same merge + join
  const replayDir = process.env["INTEL_GO_PASS_DIR"];
  if (replayDir !== undefined && replayDir !== "") {
    const recorded = join(replayDir, `${tag.replace(/[^\w.@-]+/g, "_")}.json`);
    const out = JSON.parse(await readFile(recorded, "utf8")) as RawOut;
    const bytes = statSync(recorded).size;
    log(`[gointel] replay ${recorded}: ${out.files.length} file(s), ${Object.keys(out.symbols).length} symbol(s)`);
    return {
      out,
      result: { goos, goarch, files: out.files.length, symbols: Object.keys(out.symbols).length, pkgErrors: out.stats["pkgErrors"] ?? 0, seconds: 0, bytes },
    };
  }
  try {
    const r = await execFile(tc.gointelBin, args, {
      cwd: shard.dir,
      env: tc.env,
      timeout: TWENTY_MINUTES,
      maxBuffer: 64 * 1024 * 1024,
    });
    stderr = r.stderr;
  } catch (e) {
    const err = e as { code?: number | string; stderr?: string; message?: string };
    stderr = err.stderr ?? "";
    code = typeof err.code === "number" ? err.code : 1;
    if (code !== 2 || !existsSync(outPath)) {
      const detail = stderr.length > 0 ? stderr : (err.message ?? "");
      // A non-primary pass is a best effort for files the earlier passes did
      // not compile: a platform the clone cannot be loaded for at all leaves
      // those files on the fallback tier instead of failing the whole build.
      if (optional) {
        log(
          `[gointel] ${tag}: pass skipped (exit ${String(err.code)}): ${detail.trim().split("\n").slice(-2).join(" ")}`,
        );
        return {
          out: { tool: "", go: "", goos, goarch, module: "", files: [], symbols: {}, stats: {} },
          result: { goos, goarch, files: 0, symbols: 0, pkgErrors: 0, seconds: (Date.now() - t0) / 1000, bytes: 0 },
        };
      }
      throw new Error(
        `gointel failed on ${tag} (exit ${String(err.code)}): ${detail.trim().split("\n").slice(-8).join("\n")}`,
      );
    }
  }
  const out = JSON.parse(await readFile(outPath, "utf8")) as RawOut;
  const bytes = statSync(outPath).size;
  rmSync(outPath, { force: true });
  const pkgErrors = out.stats["pkgErrors"] ?? 0;
  if (pkgErrors > 0) {
    const lines = stderr
      .split("\n")
      .filter((l) => l.startsWith("pkgerr:"))
      .slice(0, 5)
      .join("\n    ");
    log(`[gointel] ${tag}: ${pkgErrors} package error(s) — partial types for those packages\n    ${lines}`);
  }
  const result: GoPassResult = {
    goos,
    goarch,
    files: out.files.length,
    symbols: Object.keys(out.symbols).length,
    pkgErrors,
    seconds: (Date.now() - t0) / 1000,
    bytes,
  };
  log(
    `[gointel] ${tag} ${patterns.join(" ")}: ${result.files} file(s), ${result.symbols} symbol(s), ${(bytes / 1e6).toFixed(1)} MB in ${result.seconds.toFixed(1)}s`,
  );
  return { out, result };
}

/* ------------------------------- extractor ------------------------------- */

export type GoExtractStats = {
  passes: GoPassResult[];
  served: number;
  covered: number;
  uncovered: string[];
  symbols: number;
};

/** The last extraction's pass log (for cost reports). */
export let lastGoExtractStats: GoExtractStats | undefined;

export const goIntelExtractor: IntelExtractor & {  /** the language's `deps.sh clone` phase, run in-process (types.ts
   *  `prepareClone`); the descriptive form lives in `deps` above */
  prepareClone(clone: string, log?: (s: string) => void): Promise<void>;
  /** the gopls oracle over the Go eval lines (ctx-eval/truth.mjs --only=go) */
  runTruth(opts: { out: string; corpus?: string; clones?: string; gopls?: string }): Promise<void>;
} = {
  id: "gointel",
  tier: "precise",
  deps: { script: DEPS_SH },
  truth: { script: "ctx-eval/truth.mjs --only=go", languages: ["go"] },
  async probe() {
    return (await probeGoToolchain()).tool;
  },
  async extract(input: IntelExtractInput) {
    const { inputDir, slug, files, log } = input;
    const tc = await probeGoToolchain();
    const root = resolve(inputDir);
    const modules = findGoModules(root);
    if (modules.length === 0) {
      throw new Error(`${root}: no go.mod found`);
    }
    const shards = shardsFor(slug, root, modules);
    // deepest go.mod dir owning a served file
    const moduleOf = (rel: string): string | undefined => {
      const abs = join(root, rel);
      let best: string | undefined;
      for (const m of modules) {
        if ((abs.startsWith(`${m}/`) || abs === m) && (best === undefined || m.length > best.length)) {
          best = m;
        }
      }
      return best;
    };
    const uncovered = new Set(files.filter((f) => f.endsWith(".go")));
    const mergedFiles = new Map<string, RawFile>();
    const mergedSymbols = new Map<string, RawSymbol>();
    const passes: GoPassResult[] = [];
    const scratch = mkdtempSync(join(tmpdir(), "gointel-"));
    const merge = (out: RawOut): void => {
      for (const f of out.files) {
        if (!uncovered.has(f.path)) {
          continue;
        }
        mergedFiles.set(f.path, f);
        uncovered.delete(f.path);
      }
      for (const [id, sym] of Object.entries(out.symbols)) {
        if (!mergedSymbols.has(id)) {
          mergedSymbols.set(id, sym);
        }
      }
    };
    try {
      for (const shard of shards) {
        const mine = files.filter(
          (f) => f.endsWith(".go") && moduleOf(f) === shard.dir && inShard(root, shard, f),
        );
        let todo = mine.filter((f) => uncovered.has(f));
        if (todo.length === 0) {
          continue;
        }
        const primary = await runPass(tc, root, shard, GO_PASSES[0] as GoPass, shard.patterns, todo, scratch, log);
        passes.push(primary.result);
        if (primary.result.pkgErrors > 0 && process.env["INTEL_GO_ALLOW_PKG_ERRORS"] !== "1") {
          throw new Error(
            `gointel: ${primary.result.pkgErrors} package error(s) in the primary pass of ${relative(root, shard.dir) || "."} — fix the dependency setup (deps.sh clone) or set INTEL_GO_ALLOW_PKG_ERRORS=1 to accept partial types`,
          );
        }
        merge(primary.out);
        for (const pass of GO_PASSES.slice(1)) {
          todo = mine.filter((f) => uncovered.has(f));
          if (todo.length === 0) {
            break;
          }
          const dirs = [...new Set(todo.map((f) => dirname(relative(shard.dir, join(root, f)))))]
            .sort()
            .map((d) => (d === "." ? "." : `./${d}`));
          const extra = await runPass(tc, root, shard, pass, dirs, todo, scratch, log, true);
          passes.push(extra.result);
          merge(extra.out);
        }
      }
    } finally {
      rmSync(scratch, { recursive: true, force: true });
    }
    const left = [...uncovered].sort();
    if (left.length > 0) {
      log(
        `[gointel] ${left.length} served .go file(s) compiled under none of the ${GO_PASSES.length} fixed GOOS/GOARCH passes (fallback tier, no precise sidecar): ${left.slice(0, 8).join(" ")}${left.length > 8 ? " …" : ""}`,
      );
    }
    lastGoExtractStats = {
      passes,
      served: files.filter((f) => f.endsWith(".go")).length,
      covered: mergedFiles.size,
      uncovered: left,
      symbols: mergedSymbols.size,
    };
    // records: per-file tables + one global lookup (memoised conversion)
    const converted = new Map<string, IntelSymbol>();
    const lookup = (id: string): IntelSymbol | undefined => {
      const known = converted.get(id);
      if (known !== undefined) {
        return known;
      }
      const raw = mergedSymbols.get(id);
      if (raw === undefined) {
        return undefined;
      }
      const sym = toIntelSymbol(raw);
      converted.set(id, sym);
      return sym;
    };
    const records = new Map<string, IntelFileRecords>();
    for (const [path, f] of [...mergedFiles.entries()].sort((a, b) => (a[0] < b[0] ? -1 : 1))) {
      const symbols = new Map<string, IntelSymbol>();
      for (const id of f.symbols) {
        const s = lookup(id);
        if (s !== undefined) {
          symbols.set(id, s);
        }
      }
      const occurrences: IntelOccurrence[] = [];
      for (const o of f.occurrences) {
        if (!ROLES.has(o.role as CodeIntelRole)) {
          continue;
        }
        occurrences.push({
          line: o.line,
          col: o.col,
          length: o.len,
          symbolId: o.sym,
          role: o.role as CodeIntelRole,
        });
      }
      records.set(path, {
        path,
        symbols,
        occurrences,
        enclosing: f.enclosing.map((e) => ({ line: e.line, endLine: e.endLine, symbolId: e.sym })),
        lookup,
      });
    }
    return { records, shared: new Map<string, IntelSymbol>() };
  },
  async prepareClone(clone, log = (s) => console.log(s)) {
    const env = { ...process.env, INTEL_TOOLS: intelToolsDir() };
    const { stdout, stderr } = await execFile("bash", [DEPS_SH, "clone", resolve(clone)], {
      env,
      timeout: TWENTY_MINUTES,
      maxBuffer: 64 * 1024 * 1024,
    });
    log(`${stdout}${stderr}`.trim());
  },
  async runTruth({ out, corpus, clones, gopls }) {
    const script = join(REPO_ROOT, "frontend", "scripts", "ctx-eval", "truth.mjs");
    const args = [script, "--only=go", `--out=${out}`];
    if (corpus !== undefined) {
      args.push(`--corpus=${corpus}`);
    }
    if (clones !== undefined) {
      args.push(`--clones=${clones}`);
    }
    if (gopls !== undefined) {
      args.push(`--gopls=${gopls}`);
    }
    const { stdout } = await execFile(process.execPath, args, {
      cwd: join(REPO_ROOT, "frontend"),
      timeout: 30 * 60 * 1000,
      maxBuffer: 64 * 1024 * 1024,
    });
    console.log(stdout.trim().split("\n").slice(-3).join("\n"));
  },
};
