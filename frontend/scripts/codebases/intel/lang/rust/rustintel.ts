// SPDX-License-Identifier: AGPL-3.0-only
/**
 * `rustintel` — the Rust source-set program (plan v3): one deterministic
 * pipeline per codebase that emits `IntelRecords` JSON for the shared join.
 *
 *   sources        role
 *   ─────────────  ─────────────────────────────────────────────────────────
 *   rust-analyzer  resolution: every identifier occurrence → canonical symbol,
 *   `scip`         locals/params with inferred types, enclosing ranges, the
 *                  one-line hover signature (over the clone + `cargo vendor
 *                  --locked`, so dependency definitions are documents too)
 *   rustdoc JSON   structure: `sig{params,returns,receiver,typeParams,
 *                  modifiers}`, type shapes + members + impls, docs, public
 *                  paths → docs.rs / doc.rust-lang.org links — workspace crates
 *                  (private items too), every dependency, std/core/alloc from
 *                  the pinned `rust-docs-json` tarball (x86_64-unknown-linux-gnu)
 *   cargo metadata origin: workspace member → corpus, registry → external
 *                  (`<crate>@<version>`, repository), lang crates → stdlib
 *
 * Determinism / portability rules: one pinned nightly (`tools.lock.json`),
 * one analysis target (`x86_64-unknown-linux-gnu`, `--target` on other hosts),
 * `Cargo.lock` from the repo or `curation/rust/<slug>/Cargo.lock`, every
 * absolute path stripped (work dir, vendor dir, registry), rustdoc ids never
 * persisted (keyed by paths/spans), maps iterated in sorted order, no
 * timestamps. The whole output is round-tripped through JSON so the in-process
 * path and the CLI path (Linux leg) are one code path.
 *
 * CLI (used by deps.sh / the Linux leg):
 *   node --import tsx rustintel.ts probe
 *   node --import tsx rustintel.ts extract --clone <dir> --slug <slug> --files <json> --out <records.json>
 */
import { execFile as execFileCb, spawnSync } from "node:child_process";
import {
  cpSync,
  existsSync,
  mkdirSync,
  readdirSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { promisify } from "node:util";
import type {
  CodeIntelKind,
  CodeIntelRole,
} from "@monkeytype/schemas/codebases";
import {
  importScipIndex,
  parseScipSymbol,
  scipKind,
  type ScipAdapter,
  type ScipDefClass,
  type ScipPrintIndex,
  type ScipSymbolInformation,
} from "../../scip";
import type {
  IntelEnclosing,
  IntelExtractInput,
  IntelFileRecords,
  IntelOccurrence,
  IntelSymbol,
  IntelTypeRef,
} from "../../types";
import { intelToolsDir } from "../tools";
import {
  bareTypeName,
  docsRsBase,
  exportedFromSignature,
  fallbackDocUrl,
  isLangCrate,
  keepIdentifierOccurrences,
  localTypeText,
  raJoinKeys,
  refineRoles,
  remapGeneratedImpls,
  rustModules,
  rustQualifiedName,
  rustTail,
  RUST_KEYWORD_TYPES,
  stdDocBase,
  workspaceCrates,
} from "./rust-analyzer";
import type { RaJoinKeys } from "./rust-analyzer";
import {
  buildSignature,
  buildTypeInfo,
  docLines,
  docUrl,
  innerTag,
  intelKindOf,
  isPublic,
  loadRustdocCrate,
  publicPaths,
  RdTable,
  RUSTDOC_FORMAT_VERSION,
  signatureText,
  STD_CRATES,
  TypePrinter,
  type RdCrate,
  type RdEntry,
  type RdInner,
  type RdType,
} from "./rustdoc";
import { decodeScipIndex } from "./scip-proto";

const execFile = promisify(execFileCb);
const ONE_HOUR_MS = 60 * 60 * 1000;
export const RUST_INTEL_ID = "rust-intel";
export const CANONICAL_TARGET = "x86_64-unknown-linux-gnu";

/* ------------------------------- tools.lock ----------------------------- */

export type ToolLockRow = {
  tool: string;
  version: string;
  pin: string;
  sha256?: string;
  linux?: { install: string };
  macos?: { install: string };
  [k: string]: unknown;
};

const here = dirname(fileURLToPath(import.meta.url));
export const TOOLS_LOCK: ToolLockRow[] = JSON.parse(
  readFileSync(join(here, "tools.lock.json"), "utf8"),
) as ToolLockRow[];

function lockRow(tool: string): ToolLockRow {
  const row = TOOLS_LOCK.find((r) => r.tool === tool);
  if (row === undefined) {
    throw new Error(`tools.lock.json: no row for ${tool}`);
  }
  return row;
}

/** `nightly-2026-08-29` */
export const RUST_TOOLCHAIN = lockRow("rust-toolchain").version;
/** the `rustc --version` line the pin must produce (identical on every OS) */
export const RUSTC_VERSION_EXPECTED = lockRow("rust-toolchain").pin;

/** Per-repo analysis settings (recorded in the README, never in the sidecar). */
export const REPO_SETTINGS: Record<
  string,
  { allFeatures?: boolean; cfgs?: string[] }
> = {
  tokio: { allFeatures: true, cfgs: ["tokio_unstable"] },
};

/* ------------------------------ environment ----------------------------- */

const frontendRoot = resolve(here, "../../../../..");
const repoRoot = resolve(frontendRoot, "..");

export function intelCacheDir(): string {
  return (
    process.env["INTEL_CACHE_DIR"] ?? join(frontendRoot, ".cache", "intel")
  );
}

/**
 * The pinned-toolchain directory. Re-exported from the SHARED helper
 * (`lang/tools.ts`) so rust resolves it exactly like the other twelve
 * languages: `$INTEL_TOOLS`, then `<repo>/../typecoding-ctx-corpus/tools` when
 * that exists, then `<repo>/.intel-tools`. The local copy this replaces only
 * read `$INTEL_TOOLS`, so a rust build failed out of the box on the documented
 * dev layout (integration finding F1).
 */
export { intelToolsDir };

function rustupBin(): string {
  const cargoHome = process.env["CARGO_HOME"];
  if (cargoHome !== undefined && existsSync(join(cargoHome, "bin", "rustup"))) {
    return join(cargoHome, "bin", "rustup");
  }
  return "rustup";
}

/** Environment for every cargo / rust-analyzer child process. */
function rustEnv(extra: Record<string, string> = {}): Record<string, string> {
  const env: Record<string, string> = {};
  for (const [k, v] of Object.entries(process.env)) {
    if (v !== undefined) {
      env[k] = v;
    }
  }
  env["RUSTUP_TOOLCHAIN"] = RUST_TOOLCHAIN;
  env["CARGO_TERM_COLOR"] = "never";
  env["CARGO_TERM_PROGRESS_WHEN"] = "never";
  delete env["RUSTFLAGS"];
  delete env["RUSTDOCFLAGS"];
  return { ...env, ...extra };
}

async function run(
  cmd: string,
  args: string[],
  opts: {
    cwd: string;
    env?: Record<string, string>;
    timeoutMs?: number;
    log: (s: string) => void;
    label: string;
    okCodes?: number[];
  },
): Promise<{ stdout: string; stderr: string; ms: number; code: number }> {
  const t0 = Date.now();
  opts.log(
    `[${RUST_INTEL_ID}] ${opts.label}: ${cmd} ${args.join(" ")} (cwd ${opts.cwd})`,
  );
  try {
    const { stdout, stderr } = await execFile(cmd, args, {
      cwd: opts.cwd,
      env: opts.env ?? rustEnv(),
      timeout: opts.timeoutMs ?? ONE_HOUR_MS,
      maxBuffer: 4 * 1024 * 1024 * 1024 - 1,
    });
    const ms = Date.now() - t0;
    opts.log(
      `[${RUST_INTEL_ID}] ${opts.label}: done in ${(ms / 1000).toFixed(1)}s`,
    );
    return { stdout, stderr, ms, code: 0 };
  } catch (e) {
    const err = e as {
      code?: number | string;
      stdout?: string;
      stderr?: string;
      message?: string;
    };
    const code = typeof err.code === "number" ? err.code : -1;
    if (opts.okCodes?.includes(code) === true) {
      const ms = Date.now() - t0;
      opts.log(
        `[${RUST_INTEL_ID}] ${opts.label}: exit ${code} (tolerated) in ${(ms / 1000).toFixed(1)}s`,
      );
      return { stdout: err.stdout ?? "", stderr: err.stderr ?? "", ms, code };
    }
    const tail = (err.stderr ?? err.message ?? "")
      .split("\n")
      .slice(-25)
      .join("\n");
    throw new Error(
      `[${RUST_INTEL_ID}] ${opts.label} failed (exit ${String(err.code)}):\n${tail}`,
    );
  }
}

/* -------------------------------- probe --------------------------------- */

export type RustToolVersions = {
  rustc: string;
  cargo: string;
  rustAnalyzer: string;
  rustAnalyzerBin: string;
  host: string;
  sysroot: string;
  /** directory holding std.json / core.json / alloc.json for the canonical target */
  stdJsonDir: string;
  tool: string;
};

let cachedVersions: Promise<RustToolVersions> | undefined;

function firstLine(s: string): string {
  return (
    s
      .split("\n")
      .map((l) => l.trim())
      .find((l) => l.length > 0 && !l.startsWith("info:")) ?? ""
  );
}

export async function rustToolVersions(): Promise<RustToolVersions> {
  cachedVersions ??= (async () => {
    const rustup = rustupBin();
    const env = rustEnv();
    const tc = async (
      bin: string,
      args: string[],
    ): Promise<{ stdout: string; stderr: string }> => {
      try {
        return await execFile(rustup, ["run", RUST_TOOLCHAIN, bin, ...args], {
          env,
          timeout: 60_000,
        });
      } catch (e: unknown) {
        throw new Error(
          `[${RUST_INTEL_ID}] ${bin} of toolchain ${RUST_TOOLCHAIN} not available (${String((e as Error).message).split("\n")[0]}) — run lang/rust/deps.sh toolchain`,
        );
      }
    };
    const rustcV = firstLine((await tc("rustc", ["-vV"])).stdout);
    const vV = (await tc("rustc", ["-vV"])).stdout;
    const host = /^host: (.+)$/m.exec(vV)?.[1]?.trim() ?? "";
    if (rustcV !== RUSTC_VERSION_EXPECTED) {
      throw new Error(
        `[${RUST_INTEL_ID}] toolchain ${RUST_TOOLCHAIN} is '${rustcV}', tools.lock.json pins '${RUSTC_VERSION_EXPECTED}'`,
      );
    }
    const cargo = firstLine((await tc("cargo", ["--version"])).stdout);
    const sysroot = (await tc("rustc", ["--print", "sysroot"])).stdout.trim();
    const raBin = (
      await execFile(
        rustup,
        ["which", "rust-analyzer", "--toolchain", RUST_TOOLCHAIN],
        { env, timeout: 60_000 },
      ).catch(() => {
        throw new Error(
          `[${RUST_INTEL_ID}] rust-analyzer component missing in ${RUST_TOOLCHAIN} — run lang/rust/deps.sh toolchain`,
        );
      })
    ).stdout.trim();
    const ra = firstLine(
      (await execFile(raBin, ["--version"], { env, timeout: 60_000 })).stdout,
    );
    // the sidecar `tool` string is the lock's version line (same bytes on
    // every OS); the binary must agree with it modulo the commit-hash length
    // (the Linux rust-analyzer component prints 7 hex chars, macOS 9)
    const raLock = lockRow("rust-analyzer").version;
    const raKey = (s: string): string =>
      s.replace(/\(([0-9a-f]{7})[0-9a-f]*\s/, "($1 ");
    if (raKey(ra) !== raKey(raLock)) {
      throw new Error(
        `[${RUST_INTEL_ID}] rust-analyzer of ${RUST_TOOLCHAIN} is '${ra}', tools.lock.json pins '${raLock}'`,
      );
    }
    if (
      !existsSync(join(sysroot, "lib", "rustlib", "src", "rust", "library"))
    ) {
      throw new Error(
        `[${RUST_INTEL_ID}] rust-src component missing in ${RUST_TOOLCHAIN} — run lang/rust/deps.sh toolchain`,
      );
    }
    if (
      host !== CANONICAL_TARGET &&
      !existsSync(join(sysroot, "lib", "rustlib", CANONICAL_TARGET))
    ) {
      throw new Error(
        `[${RUST_INTEL_ID}] rust-std for ${CANONICAL_TARGET} missing in ${RUST_TOOLCHAIN} (host ${host}) — run lang/rust/deps.sh toolchain`,
      );
    }
    // std JSON: the pinned x86_64 tarball (any host), or the sysroot's own
    // component when the host IS the canonical target (prod)
    const lock = lockRow("rust-docs-json");
    const tools = intelToolsDir();
    const candidates = [
      join(tools, "rust", "rust-docs-json", `${lock.version}`),
      host === CANONICAL_TARGET
        ? join(sysroot, "share", "doc", "rust", "json")
        : undefined,
    ].filter((c): c is string => c !== undefined);
    const stdJsonDir = candidates.find((c) => existsSync(join(c, "std.json")));
    if (stdJsonDir === undefined) {
      throw new Error(
        `[${RUST_INTEL_ID}] std/core/alloc rustdoc JSON for ${CANONICAL_TARGET} not found (looked in ${candidates.join(", ")}) — run lang/rust/deps.sh toolchain (tools dir ${tools}; override with $INTEL_TOOLS)`,
      );
    }
    const stdFv = (
      JSON.parse(
        readFileSync(join(stdJsonDir, "std.json"), "utf8")
          .slice(-200)
          .replace(/^[\s\S]*"format_version"/, '{"format_version"'),
      ) as { format_version: number }
    ).format_version;
    if (stdFv !== RUSTDOC_FORMAT_VERSION) {
      throw new Error(
        `[${RUST_INTEL_ID}] std.json format_version ${stdFv} != ${RUSTDOC_FORMAT_VERSION}`,
      );
    }
    return {
      rustc: rustcV,
      cargo,
      rustAnalyzer: ra,
      rustAnalyzerBin: raBin,
      host,
      sysroot,
      stdJsonDir,
      tool: `${RUST_INTEL_ID}: ${raLock} / ${rustcV} / rustdoc-json ${RUSTDOC_FORMAT_VERSION} / ${CANONICAL_TARGET}`,
    };
  })();
  return cachedVersions;
}

/* ------------------------------ work copy ------------------------------- */

function copyTree(src: string, dst: string, keep: Set<string>): void {
  mkdirSync(dst, { recursive: true });
  for (const entry of readdirSync(dst)) {
    if (!keep.has(entry)) {
      rmSync(join(dst, entry), { recursive: true, force: true });
    }
  }
  const skip = new Set([".git", "target", "index.scip", ...keep]);
  for (const entry of readdirSync(src).sort()) {
    if (skip.has(entry)) {
      continue;
    }
    cpSync(join(src, entry), join(dst, entry), {
      recursive: true,
      force: true,
      dereference: false,
      errorOnExist: false,
    });
  }
}

export type WorkDirs = { dir: string; src: string; target: string };

export function workDirsFor(slug: string): WorkDirs {
  const dir = join(intelCacheDir(), "rust", "work", slug);
  return { dir, src: join(dir, "src"), target: join(dir, "target") };
}

/** Copy the clone into the work dir (never written to), add the curated
 *  lock file when the repo has none, vendor the dependencies (offline once
 *  `deps.sh clone` fetched them). */
export async function prepareWorkCopy(
  inputDir: string,
  slug: string,
  log: (s: string) => void,
): Promise<{ w: WorkDirs; vendorMs: number; lockSource: string }> {
  const w = workDirsFor(slug);
  copyTree(inputDir, w.src, new Set(["target", "vendor", ".cargo"]));
  let lockSource = "repo";
  if (!existsSync(join(w.src, "Cargo.lock"))) {
    const curated = join(repoRoot, "curation", "rust", slug, "Cargo.lock");
    if (!existsSync(curated)) {
      throw new Error(
        `[${RUST_INTEL_ID}] ${slug} has no Cargo.lock and no curation/rust/${slug}/Cargo.lock (generate one with \`cargo +${RUST_TOOLCHAIN} generate-lockfile\` and commit it)`,
      );
    }
    cpSync(curated, join(w.src, "Cargo.lock"));
    lockSource = `curation/rust/${slug}/Cargo.lock`;
  }
  mkdirSync(join(w.src, ".cargo"), { recursive: true });
  const vendor = await run(
    rustupBin(),
    ["run", RUST_TOOLCHAIN, "cargo", "vendor", "--locked", "vendor"],
    {
      cwd: w.src,
      log,
      label: "cargo vendor",
    },
  );
  writeFileSync(join(w.src, ".cargo", "config.toml"), vendor.stdout);
  return { w, vendorMs: vendor.ms, lockSource };
}

/* ----------------------------- cargo metadata --------------------------- */

export type CargoPackage = {
  name: string;
  version: string;
  id: string;
  source: string | null;
  manifest_path: string;
  repository: string | null;
  targets: { kind: string[]; name: string }[];
  /** `links = "pcre2"` — a native library the build script compiles/links */
  links?: string | null;
  dependencies?: { name: string; kind?: string | null }[];
};

/** `cargo metadata --filter-platform <canonical target>` resolve graph. */
export type CargoResolve = {
  nodes: {
    id: string;
    deps: { pkg: string; dep_kinds?: { kind?: string | null }[] }[];
  }[];
};

/**
 * Build-dependencies that mean "this crate compiles or probes native code for
 * the analysis target": whether their build script succeeds depends on the
 * HOST (a C cross-compiler for `x86_64-unknown-linux-gnu`, pkg-config data),
 * so the crates they gate may not decide what a sidecar contains.
 */
const NATIVE_BUILD_DEPS = new Set([
  "bindgen",
  "cc",
  "cmake",
  "cxx-build",
  "metadeps",
  "nasm-rs",
  "pkg-config",
  "system-deps",
  "vcpkg",
]);

/**
 * Crates whose rustdoc JSON is host-dependent and therefore may not be used:
 * every package with a native build script (above) plus the closure of
 * packages that depend on one — cargo cannot document a crate whose
 * dependency failed to build. On an x86_64 Linux host those build scripts
 * SUCCEED and cargo emits rustdoc JSON that a macOS / aarch64 host can never
 * produce; dropping the same set on every host keeps the sidecars
 * byte-identical across hosts (the affected symbols keep rust-analyzer's
 * string signatures everywhere). Computed from `cargo metadata
 * --filter-platform <canonical target>`, which is identical on every host
 * (`--offline --locked`, same lock, same feature selection).
 */
export function nativeBuildExclusions(
  packages: CargoPackage[],
  resolve: CargoResolve | undefined,
): { roots: string[]; packages: string[]; crates: Set<string> } {
  const byId = new Map(packages.map((p) => [p.id, p]));
  const excluded = new Set<string>();
  const roots: string[] = [];
  for (const p of packages) {
    if (
      (p.dependencies ?? []).some(
        (d) => d.kind === "build" && NATIVE_BUILD_DEPS.has(d.name),
      )
    ) {
      excluded.add(p.id);
      roots.push(p.name);
    }
  }
  const edges = new Map<string, string[]>();
  for (const n of resolve?.nodes ?? []) {
    edges.set(
      n.id,
      n.deps
        .filter((d) =>
          (d.dep_kinds ?? [{}]).some(
            (k) =>
              k.kind === null || k.kind === undefined || k.kind === "build",
          ),
        )
        .map((d) => d.pkg),
    );
  }
  for (let changed = true; changed; ) {
    changed = false;
    for (const [id, deps] of edges) {
      if (!excluded.has(id) && deps.some((d) => excluded.has(d))) {
        excluded.add(id);
        changed = true;
      }
    }
  }
  const names: string[] = [];
  const crates = new Set<string>();
  for (const id of excluded) {
    const p = byId.get(id);
    if (p === undefined) {
      continue;
    }
    names.push(p.name);
    for (const lib of [
      p.name,
      ...p.targets
        .filter((t) =>
          t.kind.some(
            (k) =>
              k === "lib" || k === "rlib" || k === "proc-macro" || k === "bin",
          ),
        )
        .map((t) => t.name),
    ]) {
      crates.add(lib.replace(/-/g, "_"));
    }
  }
  return {
    roots: [...new Set(roots)].sort(),
    packages: [...new Set(names)].sort(),
    crates,
  };
}

export type CrateMap = {
  /** rustdoc crate name → package */
  byLib: Map<string, CargoPackage>;
  /** package name → package */
  byPkg: Map<string, CargoPackage>;
  workspace: Set<string>;
};

export function buildCrateMap(
  packages: CargoPackage[],
  workspaceIds: string[],
): CrateMap {
  const byLib = new Map<string, CargoPackage>();
  const byPkg = new Map<string, CargoPackage>();
  const ws = new Set(workspaceIds);
  const workspace = new Set<string>();
  for (const p of [...packages].sort((a, b) => (a.id < b.id ? -1 : 1))) {
    byPkg.set(p.name, p);
    const libs = p.targets.filter((t) =>
      t.kind.some(
        (k) => k === "lib" || k === "proc-macro" || k === "rlib" || k === "bin",
      ),
    );
    for (const t of libs) {
      const lib = t.name.replace(/-/g, "_");
      if (!byLib.has(lib)) {
        byLib.set(lib, p);
      }
    }
    if (!byLib.has(p.name.replace(/-/g, "_"))) {
      byLib.set(p.name.replace(/-/g, "_"), p);
    }
    if (ws.has(p.id) || p.source === null) {
      workspace.add(p.name);
    }
  }
  return { byLib, byPkg, workspace };
}

/* ----------------------------- rust-analyzer ---------------------------- */

async function runRustAnalyzer(
  v: RustToolVersions,
  w: WorkDirs,
  slug: string,
  log: (s: string) => void,
): Promise<{ index: ScipPrintIndex; ms: number; bytes: number }> {
  const settings = REPO_SETTINGS[slug] ?? {};
  const cfg: Record<string, unknown> = {
    cargo: {
      targetDir: w.target,
      ...(v.host === CANONICAL_TARGET ? {} : { target: CANONICAL_TARGET }),
      ...(settings.allFeatures === true ? { features: "all" } : {}),
      ...(settings.cfgs !== undefined
        ? {
            cfgs: [...settings.cfgs, "debug_assertions", "miri"],
            extraEnv: {
              RUSTFLAGS: settings.cfgs.map((c) => `--cfg ${c}`).join(" "),
            },
          }
        : {}),
    },
    procMacro: { enable: true },
  };
  const cfgPath = join(w.dir, "ra.json");
  writeFileSync(cfgPath, JSON.stringify(cfg));
  const out = join(w.dir, "index.scip");
  if (process.env["INTEL_RUST_REUSE"] === "1" && existsSync(out)) {
    log(
      `[${RUST_INTEL_ID}] INTEL_RUST_REUSE=1: reusing ${out} (dev only — never for an ingest)`,
    );
    const buf0 = readFileSync(out);
    return {
      index: decodeScipIndex(
        new Uint8Array(buf0.buffer, buf0.byteOffset, buf0.byteLength),
      ),
      ms: 0,
      bytes: buf0.length,
    };
  }
  rmSync(out, { force: true });
  const ra = await run(
    v.rustAnalyzerBin,
    ["scip", ".", "--config-path", cfgPath, "--output", out],
    {
      cwd: w.src,
      log,
      label: "rust-analyzer scip",
    },
  );
  writeFileSync(join(w.dir, "rust-analyzer.stderr.log"), ra.stderr);
  if (!existsSync(out)) {
    throw new Error(`[${RUST_INTEL_ID}] rust-analyzer produced no ${out}`);
  }
  const buf = readFileSync(out);
  const index = decodeScipIndex(
    new Uint8Array(buf.buffer, buf.byteOffset, buf.byteLength),
  );
  return { index, ms: ra.ms, bytes: buf.length };
}

/* ------------------------------- cargo doc ------------------------------ */

/**
 * rustdoc JSON of the whole graph. Two invocations on EVERY host (one code
 * path): the workspace minus its proc-macro members for the canonical
 * target, then each proc-macro member for the host (proc macros only ever
 * exist as host artefacts; documenting them inside a `--target` run makes
 * cargo see the crate twice and refuse with "document output filename
 * collision" — tokio-macros, serde_derive, axum-macros …). Host-built
 * crates (proc-macro members AND proc-macro dependencies such as syn)
 * land in `target/doc`, target crates in `target/<triple>/doc`; when the
 * host is the canonical target both are the same directory.
 */
async function runCargoDoc(
  v: RustToolVersions,
  w: WorkDirs,
  slug: string,
  procMacroMembers: string[],
  log: (s: string) => void,
): Promise<{ jsons: Map<string, string>; ms: number; failed: string[] }> {
  const settings = REPO_SETTINGS[slug] ?? {};
  const cross = v.host !== CANONICAL_TARGET;
  const base = [
    "run",
    RUST_TOOLCHAIN,
    "cargo",
    "doc",
    "--offline",
    "--locked",
    "--document-private-items",
    "--keep-going",
    "-Zunstable-options",
    "--output-format",
    "json",
    "--target-dir",
    w.target,
    ...(settings.allFeatures === true ? ["--all-features"] : []),
  ];
  const mainArgs = [
    ...base,
    "--workspace",
    ...procMacroMembers.flatMap((p) => ["--exclude", p]),
    ...(cross ? ["--target", CANONICAL_TARGET] : []),
  ];
  const flags = (settings.cfgs ?? []).map((c) => `--cfg ${c}`).join(" ");
  const env = rustEnv(
    flags === "" ? {} : { RUSTFLAGS: flags, RUSTDOCFLAGS: flags },
  );
  const targetDocDir = cross
    ? join(w.target, CANONICAL_TARGET, "doc")
    : join(w.target, "doc");
  const hostDocDir = join(w.target, "doc");
  const collect = (): Map<string, string> => {
    // target crates win over a host copy of the same name (RA resolved the target build)
    const jsons = new Map<string, string>();
    for (const dir of [hostDocDir, targetDocDir]) {
      if (!existsSync(dir)) {
        continue;
      }
      for (const name of readdirSync(dir).sort()) {
        if (name.endsWith(".json")) {
          jsons.set(name.slice(0, -5), join(dir, name));
        }
      }
    }
    return jsons;
  };
  const failedIn = (stderr: string): string[] =>
    [...stderr.matchAll(/failed to run custom build command for `([^`]+)`/g)]
      .map((m) => m[1] ?? "")
      .filter((s) => s !== "");
  const stderrLog = join(w.dir, "cargo-doc.stderr.log");
  if (process.env["INTEL_RUST_REUSE"] === "1" && existsSync(targetDocDir)) {
    log(
      `[${RUST_INTEL_ID}] INTEL_RUST_REUSE=1: reusing ${targetDocDir} (dev only — never for an ingest)`,
    );
    const prev = existsSync(stderrLog) ? readFileSync(stderrLog, "utf8") : "";
    return { jsons: collect(), ms: 0, failed: failedIn(prev) };
  }
  const r = await run(rustupBin(), mainArgs, {
    cwd: w.src,
    env,
    log,
    label: "cargo doc (json)",
    okCodes: [101],
  });
  let stderr = r.stderr;
  let ms = r.ms;
  for (const p of procMacroMembers) {
    const pr = await run(rustupBin(), [...base, "-p", p], {
      cwd: w.src,
      env,
      log,
      label: `cargo doc (json, proc-macro ${p})`,
      okCodes: [101],
    });
    stderr += `\n${pr.stderr}`;
    ms += pr.ms;
  }
  writeFileSync(stderrLog, stderr);
  const jsons = collect();
  if (jsons.size === 0) {
    throw new Error(
      `[${RUST_INTEL_ID}] cargo doc produced no JSON under ${targetDocDir}`,
    );
  }
  return { jsons, ms, failed: failedIn(stderr) };
}

/**
 * The symbol of the type a method hangs off, used to give macro-generated
 * members a definition site:
 *   `…io/util/lines/impl#[`Lines<R>`]project().` → `…io/util/lines/Lines#`
 *   `…search/Config#clone().`                    → `…search/Config#`
 * Only type owners (`#`) qualify — a module owner (`/`) has no line to point
 * at, and a non-method descriptor has no owner to borrow from.
 */
export function macroMemberOwner(id: string): string | undefined {
  if (!id.endsWith(").")) {
    return undefined;
  }
  const at = id.lastIndexOf("impl#[");
  if (at >= 0) {
    const close = id.indexOf("]", at);
    if (close < 0) {
      return undefined;
    }
    const bare = bareTypeName(
      id.slice(at + "impl#[".length, close).replace(/`/g, ""),
    );
    return /^[A-Za-z_][A-Za-z0-9_]*$/.test(bare)
      ? `${id.slice(0, at)}${bare}#`
      : undefined;
  }
  return /^(.*#)[^#/]*\([^)]*\)\.$/.exec(id)?.[1];
}

/* --------------------------------- join ---------------------------------- */

export type RustIntelStats = {
  vendorMs: number;
  metadataMs: number;
  rustAnalyzerMs: number;
  cargoDocMs: number;
  joinMs: number;
  scipBytes: number;
  documents: number;
  rustdocCrates: number;
  rustdocFailedBuildScripts: string[];
  /** packages whose rustdoc JSON is host-dependent (native build script) */
  rustdocNativePackages: string[];
  /** crates this host documented and that were dropped for that reason */
  rustdocDroppedCrates: string[];
  /** macro-generated corpus members given their owning type's def line */
  macroMemberOwnerDefs: number;
  lockSource: string;
  occurrencesKept: number;
  occurrencesDropped: number;
  implRemapped: number;
  unresolvedRefs: number;
  l0: number;
  l0Joined: number;
  l0JoinedBySpan: number;
  l0JoinedByKey: number;
  l0JoinedByAltCrate: number;
  l0JoinedByName: number;
  l1: number;
  synthesizedIds: number;
  synthMatchesRa: number;
  synthMismatchesRa: number;
  functions: number;
  functionsWithSig: number;
  types: number;
  typesWithMembers: number;
  vars: number;
  varsWithDeclaredType: number;
  paramDocs: number;
  byOrigin: Record<
    string,
    { symbols: number; sig: number; members: number; doc: number }
  >;
};

export let lastRustIntelStats: RustIntelStats | undefined;

type Ctx = {
  v: RustToolVersions;
  w: WorkDirs;
  crates: CrateMap;
  repoUrl?: string;
  commit?: string;
  table: RdTable;
  printer: TypePrinter;
  /** RA symbol → rustdoc entry */
  raToEntry: Map<string, RdEntry>;
  /** synthesised id → entry (for lookup) */
  synthToEntry: Map<string, RdEntry>;
  publicPathOf: (e: RdEntry) => string[] | undefined;
  stats: RustIntelStats;
};

/** rustdoc crate name of a cargo package: its lib target, else its (first)
 *  bin target (`ripgrep` → `rg`), else the package name with `-` → `_`. */
function libNameOf(crates: CrateMap): (pkg: string) => string {
  return (pkg) => {
    const p = crates.byPkg.get(pkg);
    const lib =
      p?.targets.find(
        (t) => t.kind.includes("lib") || t.kind.includes("proc-macro"),
      ) ?? p?.targets.find((t) => t.kind.includes("bin"));
    return (lib?.name ?? pkg).replace(/-/g, "_");
  };
}

function raHead(ctx: Ctx, crateName: string): string | undefined {
  if (STD_CRATES.has(crateName)) {
    return `rust-analyzer cargo ${crateName} https://github.com/rust-lang/rust/library/${crateName} `;
  }
  const pkg = ctx.crates.byLib.get(crateName);
  if (pkg === undefined) {
    return undefined;
  }
  return `rust-analyzer cargo ${pkg.name} ${pkg.version} `;
}

function quoteDescriptor(name: string): string {
  return /^[A-Za-z_][A-Za-z0-9_]*$/.test(name)
    ? name
    : `\`${name.replace(/`/g, "``")}\``;
}

/** RA-form symbol string for a rustdoc entry that no RA occurrence named. */
function synthesizeId(ctx: Ctx, e: RdEntry): string | undefined {
  const head = raHead(ctx, e.crate.name);
  if (head === undefined) {
    return undefined;
  }
  const tag = innerTag(e.item);
  const suffixFor = (t: string, name: string): string => {
    switch (t) {
      case "function":
        return `${name}().`;
      case "module":
        return `${name}/`;
      case "macro":
        return `${name}!`;
      case "proc_macro":
        return `${name}:`;
      case "constant":
      case "static":
      case "assoc_const":
      case "struct_field":
        return `${name}.`;
      default:
        return `${name}#`;
    }
  };
  const mods = (path: string[]): string =>
    path
      .slice(1, -1)
      .map((m) => `${m}/`)
      .join("");
  if (e.parent === undefined) {
    if (e.path === undefined) {
      return undefined;
    }
    if (tag === "module" && e.path.length === 1) {
      return `${head}crate/`;
    }
    return `${head}${mods(e.path)}${suffixFor(tag, e.path[e.path.length - 1] ?? "")}`;
  }
  const owner = e.parent;
  const name = e.item.name ?? "";
  if (owner.path === undefined) {
    return undefined;
  }
  const ownerMods = mods(owner.path);
  const ownerName = owner.path[owner.path.length - 1] ?? "";
  if (tag === "variant") {
    return `${head}${ownerMods}${ownerName}#${name}#`;
  }
  if (tag === "struct_field") {
    return owner.parent === undefined
      ? `${head}${ownerMods}${ownerName}#${name}.`
      : `${head}${mods(owner.parent.path ?? [])}${owner.parent.path?.[owner.parent.path.length - 1] ?? ""}#${owner.item.name ?? ""}#${name}.`;
  }
  if (e.impl === undefined) {
    // trait's own item
    return `${head}${ownerMods}${ownerName}#${suffixFor(tag, name)}`;
  }
  // impl member: module of the impl block + printed self type / trait
  const implMods = e.crate.moduleOf.get(e.impl.id) ?? owner.path.slice(0, -1);
  const im = (e.impl.inner as Extract<RdInner, { impl: unknown }>).impl;
  const self = ctx.printer.text(e.crate, im.for);
  const trait =
    im.trait === null
      ? ""
      : `[${quoteDescriptor(ctx.printer.printPath(e.crate, im.trait).text)}]`;
  return `${head}${implMods
    .slice(1)
    .map((m) => `${m}/`)
    .join("")}impl#[${quoteDescriptor(self)}]${trait}${suffixFor(tag, name)}`;
}

function idOfEntry(ctx: Ctx, e: RdEntry): string | undefined {
  if (e.raSymbol !== undefined) {
    return e.raSymbol;
  }
  if (e.synthId !== undefined) {
    return e.synthId;
  }
  const id = synthesizeId(ctx, e);
  if (id === undefined) {
    return undefined;
  }
  // an RA symbol of the same string exists → the synthesis matched RA's form
  e.synthId = id;
  if (!ctx.synthToEntry.has(id)) {
    ctx.synthToEntry.set(id, e);
  }
  ctx.stats.synthesizedIds++;
  return id;
}

/** Origin block of a rustdoc entry (no RA symbol needed). */
function defOfEntry(ctx: Ctx, e: RdEntry): IntelSymbol["def"] {
  const crate = e.crate.name;
  const span = e.item.span;
  const line = span === null ? undefined : span.begin[0];
  const url = docUrl(baseUrlOf(ctx, crate), e, ctx.publicPathOf(e));
  if (STD_CRATES.has(crate)) {
    const file =
      span === null ? crate : span.filename.replace(/^library\//, "");
    return {
      where: "stdlib",
      path: file,
      ...(line === undefined ? {} : { line }),
      pkg: crate,
      version: stdVersionLabel(ctx.v),
      ...(url === undefined ? {} : { url }),
      module: crate,
    };
  }
  const pkg = ctx.crates.byLib.get(crate);
  const rel =
    span === null ? undefined : normalizeSpan(ctx, e.crate, span.filename);
  if (pkg !== undefined && ctx.crates.workspace.has(pkg.name)) {
    const path = rel ?? "";
    const gh =
      ctx.repoUrl !== undefined && ctx.commit !== undefined && rel !== undefined
        ? `${ctx.repoUrl}/blob/${ctx.commit}/${rel}${line === undefined ? "" : `#L${line}`}`
        : undefined;
    return {
      where: "corpus",
      path,
      ...(line === undefined ? {} : { line }),
      pkg: pkg.name,
      ...(gh === undefined ? {} : { url: gh }),
      module: pkg.name,
    };
  }
  const name = pkg?.name ?? crate;
  const version = pkg?.version ?? "";
  const extPath =
    rel === undefined
      ? `${name}@${version}`
      : rel.replace(/^vendor\/[^/]+\//, `${name}@${version}/`);
  return {
    where: "external",
    path: extPath,
    ...(line === undefined ? {} : { line }),
    pkg: name,
    version,
    ...(url === undefined ? {} : { url }),
    module: name,
  };
}

function stdVersionLabel(v: RustToolVersions): string {
  // "rustc 1.100.0-nightly (17fd5b8a3 2026-08-28)" → "rust 1.100.0-nightly (2026-08-28)"
  const m = /^rustc (\S+) \(\w+ (\d{4}-\d{2}-\d{2})\)/.exec(v.rustc);
  return m === null
    ? v.rustc.replace(/^rustc /, "rust ")
    : `rust ${m[1]} (${m[2]})`;
}

function baseUrlOf(ctx: Ctx, crate: string): string {
  if (STD_CRATES.has(crate)) {
    return `https://doc.rust-lang.org/nightly/`;
  }
  const pkg = ctx.crates.byLib.get(crate);
  if (
    pkg === undefined ||
    ctx.crates.workspace.has(pkg.name) ||
    pkg.source === null
  ) {
    return "";
  }
  if (pkg.source.startsWith("registry+")) {
    return `https://docs.rs/${pkg.name}/${pkg.version}/`;
  }
  return "";
}

/** rustdoc span filename → RA document path (work-dir prefix stripped). */
function normalizeSpan(
  ctx: Ctx,
  _crate: RdCrate,
  file: string,
): string | undefined {
  const prefix = `${ctx.w.src}/`;
  if (file.startsWith(prefix)) {
    return file.slice(prefix.length);
  }
  if (file.startsWith("/")) {
    return undefined; // registry path of a non-vendored crate (never expected)
  }
  return file;
}

/* ------------------------------ enrichment ------------------------------ */

const TYPE_KINDS = new Set<CodeIntelKind>([
  "type",
  "struct",
  "interface",
  "class",
  "enum",
]);
const FN_KINDS = new Set<CodeIntelKind>(["function", "method"]);
const VAR_KINDS = new Set<CodeIntelKind>([
  "variable",
  "constant",
  "parameter",
  "field",
]);

/** IntelSymbol built from a rustdoc entry alone (L1: members / type chips). */
function symbolFromEntry(
  ctx: Ctx,
  e: RdEntry,
  id: string,
  withMembers: boolean,
): IntelSymbol {
  const item = e.item;
  const inMethodPos = e.parent !== undefined;
  const kind = intelKindOf(item, inMethodPos);
  const name = item.name ?? "";
  const path = e.path ?? [...(e.parent?.path ?? []), name];
  const def = defOfEntry(ctx, e);
  const qn =
    def.where === "corpus" ? path.slice(1).join("::") : path.join("::");
  const sym: IntelSymbol = {
    id,
    kind,
    name,
    ...(qn !== "" && qn !== name ? { qualifiedName: qn } : {}),
    signature: name,
    def,
    tier: "precise",
  };
  applyStructure(ctx, sym, e, withMembers);
  return sym;
}

function applyStructure(
  ctx: Ctx,
  sym: IntelSymbol,
  e: RdEntry,
  withMembers: boolean,
): void {
  const item = e.item;
  const tag = innerTag(item);
  const crate = e.crate;
  sym.exported =
    isPublic(item) ||
    (item.visibility === "default" &&
      e.parent !== undefined &&
      isPublic(e.parent.item));
  const doc = docLines(item.docs);
  if (doc !== undefined) {
    sym.doc = doc;
  }
  if (tag === "function") {
    const fn = (item.inner as Extract<RdInner, { function: unknown }>).function;
    const sig = buildSignature(ctx.printer, crate, item, fn);
    sym.sig = sig;
    sym.signature = signatureText(item.name ?? "", sig);
    ctx.stats.paramDocs += sig.params.filter((p) => p.doc !== undefined).length;
    if (!FN_KINDS.has(sym.kind)) {
      sym.kind = e.parent === undefined ? "function" : "method";
    }
    return;
  }
  if (
    tag === "struct" ||
    tag === "enum" ||
    tag === "union" ||
    tag === "trait" ||
    tag === "type_alias" ||
    tag === "primitive" ||
    tag === "trait_alias"
  ) {
    const info = buildTypeInfo(
      ctx.table,
      ctx.printer,
      e,
      (m) => (withMembers ? idOfEntry(ctx, m) : undefined),
      { methodCap: 60 },
    );
    sym.type = info;
    const kw =
      tag === "type_alias"
        ? "type"
        : tag === "trait_alias"
          ? "trait"
          : tag === "primitive"
            ? "primitive"
            : tag;
    const vis = isPublic(item) ? "pub " : "";
    const generics =
      info.typeParams === undefined
        ? ""
        : `<${info.typeParams.filter((t) => !t.startsWith("where ")).join(", ")}>`;
    sym.signature = `${vis}${kw} ${item.name ?? ""}${generics}${info.underlying !== undefined && tag === "type_alias" ? ` = ${info.underlying.text}` : ""}`;
    if (!TYPE_KINDS.has(sym.kind)) {
      sym.kind = intelKindOf(item, false);
    }
    return;
  }
  let declared: RdType | undefined;
  if (tag === "struct_field") {
    declared = (item.inner as { struct_field: RdType }).struct_field;
  } else if (tag === "constant") {
    declared = (item.inner as { constant: { type: RdType } }).constant.type;
  } else if (tag === "static") {
    declared = (item.inner as { static: { type: RdType } }).static.type;
  } else if (tag === "assoc_const") {
    declared = (item.inner as { assoc_const: { type: RdType } }).assoc_const
      .type;
  }
  if (declared !== undefined) {
    const ref = ctx.printer.print(crate, declared);
    sym.declaredType = ref;
    const kw =
      tag === "static"
        ? "static "
        : tag === "constant" || tag === "assoc_const"
          ? "const "
          : "";
    sym.signature = `${isPublic(item) ? "pub " : ""}${kw}${item.name ?? ""}: ${ref.text}`;
  } else if (tag === "variant") {
    const info =
      e.parent === undefined
        ? undefined
        : buildTypeInfo(ctx.table, ctx.printer, e.parent, () => undefined, {
            methodCap: 0,
          });
    const m = info?.members.find(
      (x) => x.kind === "variant" && x.name === item.name,
    );
    sym.signature = m?.sigText ?? item.name ?? "";
    // the variant's type IS its enum (`Some` → `Option<T>`), drillable
    if (e.parent !== undefined && info !== undefined) {
      const pname = e.parent.item.name ?? "";
      const generics =
        info.typeParams === undefined
          ? ""
          : `<${info.typeParams.filter((t) => !t.startsWith("where ")).join(", ")}>`;
      const pid = idOfEntry(ctx, e.parent);
      sym.declaredType = {
        text: `${pname}${generics}`,
        ...(pid === undefined
          ? {}
          : {
              symbol: pid,
              parts: [{ text: pname, symbol: pid, at: [0, pname.length] }],
            }),
      };
    }
  } else if (tag === "module") {
    sym.signature = `mod ${item.name ?? ""}`;
  } else if (tag === "macro") {
    sym.signature = `macro_rules! ${item.name ?? ""}`;
  } else if (tag === "proc_macro") {
    const k = (item.inner as { proc_macro: { kind: string } }).proc_macro.kind;
    sym.signature =
      k === "derive"
        ? `#[derive(${item.name ?? ""})]`
        : k === "attr"
          ? `#[${item.name ?? ""}]`
          : `${item.name ?? ""}!`;
  }
}

/** Resolve a type NAME (from a hover string) to a known type symbol id. */
function makeNameResolver(
  ctx: Ctx,
  records: Map<string, IntelFileRecords>,
  workspaceTypes: Map<string, string[]>,
): (name: string, rec: IntelFileRecords) => string | undefined {
  const stdCache = new Map<string, string | undefined>();
  const stdLookup = (name: string): string | undefined => {
    if (stdCache.has(name)) {
      return stdCache.get(name);
    }
    let best: RdEntry | undefined;
    for (const crate of ["std", "core", "alloc"]) {
      const list = ctx.table.byName.get(`N:${crate}:T:${name}`) ?? [];
      for (const e of list) {
        if (
          e.parent !== undefined ||
          !isPublic(e.item) ||
          e.path === undefined
        ) {
          continue;
        }
        if (best === undefined || e.path.length < (best.path?.length ?? 99)) {
          best = e;
        }
      }
      if (best !== undefined) {
        break;
      }
    }
    const id = best === undefined ? undefined : idOfEntry(ctx, best);
    stdCache.set(name, id);
    return id;
  };
  const fileTypeIndex = new Map<IntelFileRecords, Map<string, string>>();
  return (name, rec) => {
    let idx = fileTypeIndex.get(rec);
    if (idx === undefined) {
      idx = new Map();
      for (const id of [...rec.symbols.keys()].sort()) {
        const s = rec.symbols.get(id);
        if (
          s !== undefined &&
          TYPE_KINDS.has(s.kind) &&
          !id.startsWith("local:") &&
          !idx.has(s.name)
        ) {
          idx.set(s.name, id);
        }
      }
      fileTypeIndex.set(rec, idx);
    }
    const own = idx.get(name);
    if (own !== undefined) {
      return own;
    }
    const ws = workspaceTypes.get(name);
    if (ws !== undefined && ws.length === 1) {
      return ws[0];
    }
    return stdLookup(name);
  };
}

/** Type text of a hover → IntelTypeRef with names resolved. */
function typeRefFromText(
  text: string,
  resolveName: (n: string) => string | undefined,
): IntelTypeRef {
  const ref: IntelTypeRef = { text };
  const parts: NonNullable<IntelTypeRef["parts"]> = [];
  const re = /[A-Za-z_][A-Za-z0-9_]*/g;
  let m: RegExpExecArray | null;
  while ((m = re.exec(text)) !== null) {
    const name = m[0];
    const before = text[m.index - 1];
    if (
      RUST_KEYWORD_TYPES.has(name) ||
      before === "'" ||
      (/^[a-z0-9_]+$/.test(name) &&
        !/^(u8|u16|u32|u64|u128|usize|i8|i16|i32|i64|i128|isize|f32|f64|bool|char|str)$/.test(
          name,
        ))
    ) {
      continue;
    }
    // skip path qualifiers (`std::`)
    if (text.slice(m.index + name.length, m.index + name.length + 2) === "::") {
      continue;
    }
    const id = resolveName(name);
    if (id === undefined) {
      continue;
    }
    ref.symbol ??= id;
    parts.push({
      text: name,
      symbol: id,
      at: [m.index, m.index + name.length],
    });
  }
  if (parts.length > 0) {
    ref.parts = parts;
  }
  return ref;
}

/* ------------------------------- pipeline ------------------------------- */

export type RustIntelOutput = {
  version: 1;
  tool: string;
  records: Map<string, IntelFileRecords>;
  canonical: Map<string, IntelSymbol>;
};

function readGitInfo(inputDir: string): { commit?: string; repoUrl?: string } {
  const out: { commit?: string; repoUrl?: string } = {};
  try {
    const head = readFileSync(join(inputDir, ".git", "HEAD"), "utf8").trim();
    if (/^[0-9a-f]{40}$/.test(head)) {
      out.commit = head;
    } else if (head.startsWith("ref: ")) {
      const ref = head.slice(5);
      const p = join(inputDir, ".git", ref);
      if (existsSync(p)) {
        out.commit = readFileSync(p, "utf8").trim();
      } else if (existsSync(join(inputDir, ".git", "packed-refs"))) {
        const line = readFileSync(join(inputDir, ".git", "packed-refs"), "utf8")
          .split("\n")
          .find((l) => l.endsWith(` ${ref}`));
        out.commit = line?.split(" ")[0];
      }
    }
    const config = readFileSync(join(inputDir, ".git", "config"), "utf8");
    const m = /\[remote "origin"\][^[]*?url\s*=\s*(\S+)/.exec(config);
    if (m?.[1] !== undefined) {
      out.repoUrl = m[1]
        .replace(/^git@([^:]+):/, "https://$1/")
        .replace(/\.git$/, "");
    }
  } catch {
    /* no git metadata: corpus symbols simply get no permalink */
  }
  return out;
}

export async function runRustIntel(
  input: IntelExtractInput,
): Promise<RustIntelOutput> {
  const { inputDir, slug, log } = input;
  const v = await rustToolVersions();
  const stats: RustIntelStats = {
    vendorMs: 0,
    metadataMs: 0,
    rustAnalyzerMs: 0,
    cargoDocMs: 0,
    joinMs: 0,
    scipBytes: 0,
    documents: 0,
    rustdocCrates: 0,
    rustdocFailedBuildScripts: [],
    rustdocNativePackages: [],
    rustdocDroppedCrates: [],
    macroMemberOwnerDefs: 0,
    lockSource: "",
    occurrencesKept: 0,
    occurrencesDropped: 0,
    implRemapped: 0,
    unresolvedRefs: 0,
    l0: 0,
    l0Joined: 0,
    l0JoinedBySpan: 0,
    l0JoinedByKey: 0,
    l0JoinedByAltCrate: 0,
    l0JoinedByName: 0,
    l1: 0,
    synthesizedIds: 0,
    synthMatchesRa: 0,
    synthMismatchesRa: 0,
    functions: 0,
    functionsWithSig: 0,
    types: 0,
    typesWithMembers: 0,
    vars: 0,
    varsWithDeclaredType: 0,
    paramDocs: 0,
    byOrigin: {},
  };
  lastRustIntelStats = stats;
  const { w, vendorMs, lockSource } = await prepareWorkCopy(
    inputDir,
    slug,
    log,
  );
  stats.vendorMs = vendorMs;
  stats.lockSource = lockSource;
  writeFileSync(
    join(w.dir, "files.json"),
    `${JSON.stringify([...input.files].sort(), null, 0)}\n`,
  );

  // origin table
  const meta = await run(
    rustupBin(),
    [
      "run",
      RUST_TOOLCHAIN,
      "cargo",
      "metadata",
      "--format-version",
      "1",
      "--offline",
      "--locked",
    ],
    { cwd: w.src, log, label: "cargo metadata" },
  );
  stats.metadataMs = meta.ms;
  const metadata = JSON.parse(meta.stdout) as {
    packages: CargoPackage[];
    workspace_members: string[];
  };
  const crates = buildCrateMap(metadata.packages, metadata.workspace_members);

  // host-independent rustdoc set: same lock, same platform filter, same
  // feature selection as the doc run → identical on every host
  const settings = REPO_SETTINGS[slug] ?? {};
  const metaFiltered = await run(
    rustupBin(),
    [
      "run",
      RUST_TOOLCHAIN,
      "cargo",
      "metadata",
      "--format-version",
      "1",
      "--offline",
      "--locked",
      "--filter-platform",
      CANONICAL_TARGET,
      ...(settings.allFeatures === true ? ["--all-features"] : []),
    ],
    { cwd: w.src, log, label: "cargo metadata (platform-filtered)" },
  );
  stats.metadataMs += metaFiltered.ms;
  const platformMeta = JSON.parse(metaFiltered.stdout) as {
    packages: CargoPackage[];
    resolve?: CargoResolve;
  };
  const native = nativeBuildExclusions(
    platformMeta.packages,
    platformMeta.resolve,
  );

  // resolution
  const ra = await runRustAnalyzer(v, w, slug, log);
  stats.rustAnalyzerMs = ra.ms;
  stats.scipBytes = ra.bytes;
  stats.documents = ra.index.documents?.length ?? 0;
  log(
    `[${RUST_INTEL_ID}] rust-analyzer: ${stats.documents} document(s), ${ra.bytes} bytes`,
  );

  // structure
  const procMacroMembers = metadata.packages
    .filter(
      (p) =>
        crates.workspace.has(p.name) &&
        p.targets.some((t) => t.kind.includes("proc-macro")),
    )
    .map((p) => p.name)
    .sort();
  const doc = await runCargoDoc(v, w, slug, procMacroMembers, log);
  stats.cargoDocMs = doc.ms;
  stats.rustdocFailedBuildScripts = doc.failed;
  if (doc.failed.length > 0) {
    log(
      `[${RUST_INTEL_ID}] cargo doc: build script(s) failed for ${doc.failed.join(", ")} — those crates have no rustdoc JSON (string signatures only)`,
    );
  }
  // drop the host-dependent crates whatever this host managed to document
  const dropped: string[] = [];
  for (const name of [...doc.jsons.keys()].sort()) {
    if (native.crates.has(name) && !STD_CRATES.has(name)) {
      doc.jsons.delete(name);
      dropped.push(name);
    }
  }
  stats.rustdocNativePackages = native.packages;
  stats.rustdocDroppedCrates = dropped;
  log(
    `[${RUST_INTEL_ID}] rustdoc: ${native.packages.length} package(s) excluded as host-dependent (native build script: ${native.roots.join(", ") || "none"}); ${dropped.length} documented here and dropped: ${dropped.join(", ") || "none"}`,
  );
  const unexpected = doc.failed.filter(
    (f) => !native.roots.some((r) => f === r || f.startsWith(`${r} `)),
  );
  if (unexpected.length > 0) {
    log(
      `[${RUST_INTEL_ID}] WARNING: build script(s) failed that are NOT in the host-independent exclusion set: ${unexpected.join(", ")} — this host produced less rustdoc JSON than a host where they succeed; sidecars are NOT guaranteed byte-identical`,
    );
  }

  const t0 = Date.now();
  const git = readGitInfo(inputDir);
  const ctxPartial = { v, w, crates, ...git };
  const table = new RdTable((crate, file) =>
    normalizeSpan(ctxPartial as Ctx, crate, file),
  );
  const libName = libNameOf(crates);
  // std first (so `paths` of workspace crates resolve into it), then the rest
  for (const std of ["core", "alloc", "std"]) {
    table.add(loadRustdocCrate(join(v.stdJsonDir, `${std}.json`)));
  }
  for (const name of [...doc.jsons.keys()].sort()) {
    if (STD_CRATES.has(name)) {
      continue;
    }
    table.add(loadRustdocCrate(doc.jsons.get(name) as string));
  }
  stats.rustdocCrates = table.crates.size;
  log(
    `[${RUST_INTEL_ID}] rustdoc: ${table.crates.size} crate(s), ${table.entries.length} item(s)`,
  );

  const pub = new Map<string, ReturnType<typeof publicPaths>>();
  const publicPathOf = (e: RdEntry): string[] | undefined => {
    const owner = e.parent ?? e;
    let p = pub.get(owner.crate.name);
    if (p === undefined) {
      p = publicPaths(owner.crate);
      pub.set(owner.crate.name, p);
    }
    const own = p.own.get(owner.id);
    if (own !== undefined) {
      return own;
    }
    // re-exported from another crate (std::option::Option lives in core)
    if (owner.path !== undefined) {
      for (const [crateName, pp] of pub) {
        const ext = pp.external.get(owner.path.join("::"));
        if (ext !== undefined && crateName === "std") {
          return ext;
        }
      }
      // std re-exports of core/alloc items: `std::<same tail>` when std has it
      if (STD_CRATES.has(owner.crate.name) && owner.crate.name !== "std") {
        const stdPub =
          pub.get("std") ?? publicPaths(table.crates.get("std") as RdCrate);
        pub.set("std", stdPub);
        const ext = stdPub.external.get(owner.path.join("::"));
        if (ext !== undefined) {
          return ext;
        }
      }
    }
    return owner.path;
  };
  const ctx: Ctx = {
    ...ctxPartial,
    table,
    printer: undefined as unknown as TypePrinter,
    raToEntry: new Map(),
    synthToEntry: new Map(),
    publicPathOf,
    stats,
  };
  ctx.printer = new TypePrinter(table, (e) => idOfEntry(ctx, e));

  // RA passes (round 1)
  const infos = new Map<string, ScipSymbolInformation>();
  for (const d of ra.index.documents ?? []) {
    for (const s of d.symbols ?? []) {
      if (!infos.has(s.symbol)) {
        infos.set(s.symbol, s);
      }
    }
  }
  const defSites = new Map<string, { path: string; line: number }>();
  for (const d of [...(ra.index.documents ?? [])].sort((a, b) =>
    a.relativePath < b.relativePath ? -1 : 1,
  )) {
    for (const o of d.occurrences ?? []) {
      if (
        ((o.symbolRoles ?? 0) & 1) !== 0 &&
        !o.symbol.startsWith("local ") &&
        !defSites.has(o.symbol) &&
        o.range[0] !== undefined
      ) {
        defSites.set(o.symbol, { path: d.relativePath, line: o.range[0] + 1 });
      }
    }
  }
  const sources = new Map<string, string | undefined>();
  const readSource = (rel: string): string | undefined => {
    if (!sources.has(rel)) {
      const p = join(inputDir, rel);
      sources.set(rel, existsSync(p) ? readFileSync(p, "utf8") : undefined);
    }
    return sources.get(rel);
  };
  const filtered = keepIdentifierOccurrences(ra.index, (rel) =>
    rel.startsWith("vendor/") ? undefined : readSource(rel),
  );
  stats.occurrencesKept = filtered.kept;
  stats.occurrencesDropped = filtered.dropped;
  // trait table for the derive remap: known traits by bare name (unique)
  const traitByName = new Map<string, string>();
  const ambiguous = new Set<string>();
  const noteTrait = (symbol: string, kind: CodeIntelKind): void => {
    if (kind !== "interface" || !symbol.endsWith("#")) {
      return;
    }
    const p = parseScipSymbol(symbol);
    if (p.local) {
      return;
    }
    const t = rustTail(p);
    if (t.container !== undefined || t.last !== "type") {
      return;
    }
    if (traitByName.has(t.name) && traitByName.get(t.name) !== symbol) {
      ambiguous.add(t.name);
    } else {
      traitByName.set(t.name, symbol);
    }
  };
  for (const [s, info] of [...infos.entries()].sort(([a], [b]) =>
    a < b ? -1 : 1,
  )) {
    noteTrait(s, scipKind(info, parseScipSymbol(s)));
  }
  // std traits are known through rustdoc: synthesise their RA ids
  for (const e of table.entries) {
    if (
      STD_CRATES.has(e.crate.name) &&
      innerTag(e.item) === "trait" &&
      e.parent === undefined &&
      isPublic(e.item)
    ) {
      const id = idOfEntry(ctx, e);
      if (id !== undefined) {
        noteTrait(id, "interface");
      }
    }
  }
  for (const t of ambiguous) {
    traitByName.delete(t);
  }
  // "known" = has a source definition (workspace or vendored document) or a
  // rustdoc entry. A SymbolInformation alone is not enough: rust-analyzer
  // also emits one for phantom derive impls (`json/impl#[Begin][Clone]clone()`
  // with no `impl Clone for Begin` anywhere) — those must fall through to
  // the derive remap (→ the trait's own method), as in round 1.
  const knownSet = (s: string): boolean =>
    defSites.has(s) ||
    ctx.synthToEntry.has(s) ||
    joinRa(ctx, s, defSites, libName) !== undefined;
  const remap = remapGeneratedImpls(filtered.index, knownSet, traitByName);
  stats.implRemapped = remap.remapped;
  stats.unresolvedRefs = remap.unresolved;
  log(
    `[${RUST_INTEL_ID}] occurrences: ${filtered.kept} kept, ${filtered.dropped} operator/misaligned dropped; ${remap.remapped} generated impl method(s) → trait method; ${remap.unresolved} non-local reference(s) occurrence-only`,
  );

  // import with a classify that knows the origin table
  const ws = workspaceCrates(remap.index);
  const kindByTypeName = new Map<string, CodeIntelKind>();
  for (const [s, info] of infos) {
    if (s.endsWith("#")) {
      const p = parseScipSymbol(s);
      if (!p.local) {
        const t = rustTail(p);
        if (t.container === undefined && !kindByTypeName.has(t.name)) {
          kindByTypeName.set(t.name, scipKind(info, p));
        }
      }
    }
  }
  const adapter: ScipAdapter = {
    id: RUST_INTEL_ID,
    probe: async () => v.tool,
    indexer: () => {
      throw new Error("rust-intel runs its own indexer");
    },
    defaultPositionEncoding: "utf8",
    kindOf(info, sym) {
      if (info !== undefined || sym.local) {
        return undefined;
      }
      const tail = rustTail(sym);
      if (tail.last === "method" && tail.container !== undefined) {
        return "method";
      }
      if (tail.last === "type" && tail.variantOf !== undefined) {
        return "constant";
      }
      return undefined;
    },
    classify(sym, c): ScipDefClass {
      const kindOfType = (n: string): CodeIntelKind | undefined =>
        kindByTypeName.get(n);
      if (isLangCrate(sym)) {
        const cls: ScipDefClass = {
          where: "stdlib",
          path: `${sym.packageName}/${rustModules(sym).join("/")}`,
          pkg: sym.packageName,
          version: stdVersionLabel(v),
          module: sym.packageName,
        };
        const url = fallbackDocUrl(
          stdDocBase(sym.packageName),
          sym,
          c.kind,
          kindOfType,
        );
        if (url !== undefined) {
          cls.url = url;
        }
        return cls;
      }
      if (ws.has(sym.packageName) || crates.workspace.has(sym.packageName)) {
        if (c.definedIn !== undefined && !c.definedIn.startsWith("vendor/")) {
          return {
            where: "corpus",
            pkg: sym.packageName,
            module: sym.packageName,
          };
        }
        return {
          where: "corpus",
          path: sym.packageName,
          pkg: sym.packageName,
          module: sym.packageName,
        };
      }
      const prefix = `vendor/${sym.packageName}/`;
      const path =
        c.definedIn !== undefined && c.definedIn.startsWith(prefix)
          ? `${sym.packageName}@${sym.version}/${c.definedIn.slice(prefix.length)}`
          : `${sym.packageName}@${sym.version}/${rustModules(sym).join("/")}`;
      const cls: ScipDefClass = {
        where: "external",
        path,
        pkg: sym.packageName,
        version: sym.version,
        module: sym.packageName,
      };
      const url = fallbackDocUrl(
        docsRsBase(sym.packageName, sym.version),
        sym,
        c.kind,
        kindOfType,
      );
      if (url !== undefined) {
        cls.url = url;
      }
      return cls;
    },
  };
  const files = new Set(input.files);
  const { records, stats: importStats } = importScipIndex(remap.index, {
    adapter,
    files,
    readSource,
    log,
  });
  log(
    `[${RUST_INTEL_ID}] imported ${importStats.documents} document(s), ${importStats.occurrences} occurrence(s), ${importStats.symbols} symbol(s)${importStats.droppedMultiline > 0 ? `, ${importStats.droppedMultiline} multi-line dropped` : ""}`,
  );

  // qualified names + external def lines (round 1)
  const ownerDefs = new Set<string>();
  for (const rec of records.values()) {
    for (const sym of rec.symbols.values()) {
      if (sym.id.startsWith("local:")) {
        if (sym.def.where === "corpus" && sym.def.path === "") {
          sym.def.path = rec.path;
        }
        continue;
      }
      const parsed = parseScipSymbol(sym.id);
      if (parsed.local) {
        continue;
      }
      const q = rustQualifiedName(parsed, sym.def.where !== "corpus");
      if (q !== undefined && q !== sym.name) {
        sym.qualifiedName = q;
      } else {
        delete sym.qualifiedName;
      }
      if (sym.def.where === "external") {
        const d = defSites.get(sym.id);
        if (d !== undefined) {
          sym.def.line = d.line;
        }
      }
    }
  }
  refineRoles(records, readSource);

  // ---- v2 enrichment: L0 = every symbol the served files reference
  const canonical = new Map<string, IntelSymbol>();
  const workspaceTypes = new Map<string, string[]>();
  for (const e of table.entries) {
    if (
      e.parent === undefined &&
      e.path !== undefined &&
      e.cls === "T" &&
      innerTag(e.item) !== "primitive"
    ) {
      const pkg = crates.byLib.get(e.crate.name);
      if (pkg !== undefined && crates.workspace.has(pkg.name)) {
        const name = e.item.name ?? "";
        const id = idOfEntry(ctx, e);
        if (id !== undefined) {
          const list = workspaceTypes.get(name) ?? [];
          if (!list.includes(id)) {
            list.push(id);
          }
          workspaceTypes.set(name, list);
        }
      }
    }
  }
  const resolveName = makeNameResolver(ctx, records, workspaceTypes);
  const origin = (
    where: string,
  ): { symbols: number; sig: number; members: number; doc: number } => {
    const o = stats.byOrigin[where] ?? {
      symbols: 0,
      sig: 0,
      members: 0,
      doc: 0,
    };
    stats.byOrigin[where] = o;
    return o;
  };
  const l0 = new Set<string>();
  for (const rec of records.values()) {
    for (const id of rec.symbols.keys()) {
      l0.add(id);
    }
  }
  stats.l0 = l0.size;
  for (const id of [...l0].sort()) {
    if (id.startsWith("local:")) {
      continue;
    }
    const e = joinRa(ctx, id, defSites, libName);
    if (e !== undefined) {
      stats.l0Joined++;
    }
  }
  // build canonical records for every non-local L0 symbol
  const firstInstance = new Map<string, IntelSymbol>();
  for (const rec of [...records.values()].sort((a, b) =>
    a.path < b.path ? -1 : 1,
  )) {
    for (const [id, sym] of rec.symbols) {
      if (!firstInstance.has(id)) {
        firstInstance.set(id, sym);
      }
    }
  }
  for (const [id, first] of [...firstInstance.entries()].sort(([a], [b]) =>
    a < b ? -1 : 1,
  )) {
    if (id.startsWith("local:")) {
      continue;
    }
    const c: IntelSymbol = { ...first, def: { ...first.def } };
    const e = ctx.raToEntry.get(id);
    if (e !== undefined) {
      const parsed = parseScipSymbol(id);
      const info = infos.get(id);
      const prevDoc = c.doc;
      applyStructure(ctx, c, e, true);
      if (c.doc === undefined && prevDoc !== undefined) {
        c.doc = prevDoc;
      }
      // the RA signature string stays when rustdoc has no better one
      if (
        info?.signatureDocumentation?.text !== undefined &&
        c.sig === undefined &&
        c.type === undefined &&
        c.declaredType === undefined
      ) {
        c.signature = info.signatureDocumentation.text.replace(/\s+/g, " ");
      }
      const def = defOfEntry(ctx, e);
      // keep RA's def path/line for corpus (it is the served coordinate); take rustdoc's origin/url everywhere
      if (c.def.where === "corpus") {
        c.def = {
          ...c.def,
          ...(def.url === undefined ? {} : { url: def.url }),
          module: def.module ?? c.def.module,
        };
        if (c.def.line === undefined && def.line !== undefined) {
          c.def.line = def.line;
          c.def.path = def.path;
        }
      } else {
        c.def = {
          ...def,
          ...(c.def.line !== undefined
            ? { line: c.def.line, path: c.def.path }
            : {}),
        };
        if (def.where === "stdlib" && def.line !== undefined) {
          c.def.line = def.line;
          c.def.path = def.path;
        }
      }
      if (!parsed.local && c.kind === "unknown") {
        c.kind = intelKindOf(e.item, e.parent !== undefined);
      }
    } else {
      // unjoined: derive what we can from the RA hover text
      const info = infos.get(id);
      const exported = exportedFromSignature(
        info?.signatureDocumentation?.text,
      );
      if (exported !== undefined) {
        c.exported = exported;
      }
      if (VAR_KINDS.has(c.kind)) {
        const t = localTypeText(info);
        if (t !== undefined) {
          c.declaredType = typeRefFromText(t, (n) =>
            resolveName(n, firstRecordOf(records, id)),
          );
        }
      }
    }
    canonical.set(id, c);
  }
  // Attribute-macro members (`#[pin_project]` → `project()`/`project_ref()`)
  // have no definition anywhere: no source line and no rustdoc item, so they
  // survive the join without a def line and the panel has nothing to jump to
  // (check.ts: "corpus symbol … has no fileId"). Give them their owning type's
  // definition, the way derive-generated methods get the `#[derive]` line.
  // Runs AFTER the rustdoc join so a symbol that does have a real definition
  // keeps it.
  for (const [id, c] of canonical) {
    if (c.def.where !== "corpus" || c.def.line !== undefined) {
      continue;
    }
    const owner = macroMemberOwner(id);
    const d = owner === undefined ? undefined : defSites.get(owner);
    if (d !== undefined && !d.path.startsWith("vendor/")) {
      c.def = { ...c.def, path: d.path, line: d.line };
      ownerDefs.add(id);
    }
  }
  stats.macroMemberOwnerDefs = ownerDefs.size;
  if (ownerDefs.size > 0) {
    log(
      `[${RUST_INTEL_ID}] ${ownerDefs.size} macro-generated corpus member(s) took their owning type's definition line`,
    );
  }
  // locals: declared type from the hover text, per file
  for (const rec of records.values()) {
    const fileModule = [...rec.symbols.values()].find(
      (s) =>
        !s.id.startsWith("local:") &&
        s.def.where === "corpus" &&
        s.def.path === rec.path,
    )?.def.module;
    for (const [id, sym] of rec.symbols) {
      if (id.startsWith("local:")) {
        const d = ra.index.documents?.find((x) => x.relativePath === rec.path);
        const raw = `local ${id.slice(`local:${rec.path}:`.length)}`;
        const info = d?.symbols?.find((s) => s.symbol === raw);
        // locals + params only: a type parameter's hover (`P: AsRef<Path>`)
        // has the same shape but is a bound, not a declared type
        const t = VAR_KINDS.has(sym.kind) ? localTypeText(info) : undefined;
        if (t !== undefined) {
          sym.declaredType = typeRefFromText(t, (n) => resolveName(n, rec));
        }
        if (fileModule !== undefined && sym.def.where === "corpus") {
          sym.def.module = fileModule;
        }
        continue;
      }
      const c = canonical.get(id);
      if (c === undefined) {
        continue;
      }
      // per-file instance = canonical (the join numbers them per file)
      rec.symbols.set(id, { ...c, def: { ...c.def } });
    }
    rec.lookup = (lid) => lookup(ctx, canonical, lid);
  }
  // coverage stats
  const seen = new Set<string>();
  const count = (s: IntelSymbol): void => {
    if (seen.has(s.id)) {
      return;
    }
    seen.add(s.id);
    const o = origin(s.def.where);
    o.symbols++;
    if (s.sig !== undefined) {
      o.sig++;
    }
    if (s.type !== undefined && s.type.members.length > 0) {
      o.members++;
    }
    if (s.doc !== undefined) {
      o.doc++;
    }
    if (FN_KINDS.has(s.kind)) {
      stats.functions++;
      if (s.sig !== undefined) {
        stats.functionsWithSig++;
      }
    } else if (TYPE_KINDS.has(s.kind)) {
      stats.types++;
      if (s.type !== undefined && s.type.members.length > 0) {
        stats.typesWithMembers++;
      }
    } else if (VAR_KINDS.has(s.kind)) {
      stats.vars++;
      if (s.declaredType !== undefined) {
        stats.varsWithDeclaredType++;
      }
    }
  };
  for (const rec of records.values()) {
    for (const s of rec.symbols.values()) {
      count(s);
    }
  }
  // synthesis self-check: for joined entries, does our RA-form synthesis equal RA's string?
  for (const [raId, e] of ctx.raToEntry) {
    const synth = synthesizeId(ctx, e);
    if (synth === undefined) {
      continue;
    }
    if (synth === raId) {
      stats.synthMatchesRa++;
    } else {
      stats.synthMismatchesRa++;
    }
  }
  stats.joinMs = Date.now() - t0;
  log(
    `[${RUST_INTEL_ID}] v2: L0 ${stats.l0} symbol(s), ${stats.l0Joined} joined to rustdoc (span ${stats.l0JoinedBySpan}, key ${stats.l0JoinedByKey}, other-crate key ${stats.l0JoinedByAltCrate}, name ${stats.l0JoinedByName}); functions with sig ${stats.functionsWithSig}/${stats.functions}, types with members ${stats.typesWithMembers}/${stats.types}, vars with declared type ${stats.varsWithDeclaredType}/${stats.vars}; per-param docs ${stats.paramDocs}; RA-form synthesis check ${stats.synthMatchesRa} match / ${stats.synthMismatchesRa} differ; join ${(stats.joinMs / 1000).toFixed(1)}s`,
  );
  // materialise every L1 symbol the structure names (so the JSON output is complete)
  const pendingL1 = new Set<string>();
  const collect = (s: IntelSymbol): void => {
    const ids: string[] = [];
    const ref = (r: IntelTypeRef | undefined): void => {
      if (r?.symbol !== undefined) {
        ids.push(r.symbol);
      }
      for (const p of r?.parts ?? []) {
        ids.push(p.symbol);
      }
    };
    ref(s.declaredType);
    for (const p of s.sig?.params ?? []) {
      ref(p.type);
    }
    for (const p of s.sig?.returns ?? []) {
      ref(p.type);
    }
    ref(s.sig?.receiver?.type);
    ref(s.type?.underlying);
    for (const x of s.type?.extends ?? []) {
      ref(x);
    }
    for (const x of s.type?.implements ?? []) {
      ref(x);
    }
    for (const m of s.type?.members ?? []) {
      ref(m.type);
      if (m.symbol !== undefined) {
        ids.push(m.symbol);
      }
      for (const p of m.sig?.params ?? []) {
        ref(p.type);
      }
      for (const p of m.sig?.returns ?? []) {
        ref(p.type);
      }
    }
    for (const id of ids) {
      if (!canonical.has(id) && !id.startsWith("local:")) {
        pendingL1.add(id);
      }
    }
  };
  for (const s of canonical.values()) {
    collect(s);
  }
  for (const rec of records.values()) {
    for (const s of rec.symbols.values()) {
      if (s.id.startsWith("local:")) {
        collect(s);
      }
    }
  }
  for (const id of [...pendingL1].sort()) {
    lookup(ctx, canonical, id);
  }
  stats.l1 =
    canonical.size - [...canonical.keys()].filter((k) => l0.has(k)).length;
  // the coverage/cost numbers of this run (read by the conformance suite)
  writeFileSync(
    join(w.dir, "stats.json"),
    `${JSON.stringify(stats, null, 2)}\n`,
  );
  return { version: 1, tool: v.tool, records, canonical };
}

function firstRecordOf(
  records: Map<string, IntelFileRecords>,
  id: string,
): IntelFileRecords {
  for (const rec of records.values()) {
    if (rec.symbols.has(id)) {
      return rec;
    }
  }
  return { path: "", symbols: new Map(), occurrences: [] };
}

/**
 * rust-analyzer files a derive-expanded impl under the workspace package it was
 * expanding FOR (`ripgrep 15.1.0 json/impl#[Begin][Clone]clone()` for
 * grep-printer's json.rs): retry the same keys under every other workspace crate.
 */
function joinByAltCrate(
  ctx: Ctx,
  keys: RaJoinKeys,
  libName: (pkg: string) => string,
  clsOk: (e: RdEntry) => boolean,
): RdEntry | undefined {
  const own = `${keys.crate}::`;
  for (const pkg of [...ctx.crates.workspace].sort()) {
    const lib = `${libName(pkg)}::`;
    if (lib === own) {
      continue;
    }
    for (const k of keys.keys) {
      const e = ctx.table.byKey.get(k.replace(own, lib));
      if (e !== undefined && clsOk(e)) {
        return e;
      }
    }
  }
  return undefined;
}

/** Join one RA symbol to a rustdoc entry (span → key → unique name). */
function joinRa(
  ctx: Ctx,
  id: string,
  defSites: Map<string, { path: string; line: number }>,
  libName: (pkg: string) => string,
): RdEntry | undefined {
  const known = ctx.raToEntry.get(id);
  if (known !== undefined) {
    return known;
  }
  if (id.startsWith("local")) {
    return undefined;
  }
  const parsed = parseScipSymbol(id);
  if (parsed.local) {
    return undefined;
  }
  const name = parsed.descriptors[parsed.descriptors.length - 1]?.name ?? "";
  const tail = rustTail(parsed);
  const clsOk = (e: RdEntry): boolean => {
    const t = innerTag(e.item);
    switch (tail.last) {
      case "method":
        return t === "function";
      case "type":
        return (
          t !== "function" &&
          t !== "struct_field" &&
          t !== "constant" &&
          t !== "static" &&
          t !== "module"
        );
      case "term":
        return (
          t === "struct_field" ||
          t === "constant" ||
          t === "static" ||
          t === "assoc_const"
        );
      case "namespace":
        return t === "module";
      case "macro":
      case "meta":
        return t === "macro" || t === "proc_macro";
      default:
        return false;
    }
  };
  let found: RdEntry | undefined;
  const site = defSites.get(id);
  if (site !== undefined) {
    const cands = (
      ctx.table.bySpan.get(`S:${site.path}:${site.line}`) ?? []
    ).filter((e) => e.item.name === name && clsOk(e));
    if (cands.length >= 1) {
      // trait-impl members at a derive line: prefer the entry whose trait matches
      found =
        cands.find((e) =>
          tail.trait === undefined
            ? e.traitPath === undefined
            : e.traitPath !== undefined &&
              e.traitPath.path.replace(/<.*$/, "").split("::").pop() ===
                tail.trait,
        ) ?? cands[0];
      if (found !== undefined) {
        ctx.stats.l0JoinedBySpan++;
      }
    }
  }
  if (found === undefined) {
    const keys = raJoinKeys(parsed, libName);
    if (keys !== undefined) {
      for (const k of keys.keys) {
        const e = ctx.table.byKey.get(k);
        if (e !== undefined && clsOk(e)) {
          found = e;
          ctx.stats.l0JoinedByKey++;
          break;
        }
      }
      if (found === undefined && ctx.crates.workspace.has(parsed.packageName)) {
        found = joinByAltCrate(ctx, keys, libName, clsOk);
        if (found !== undefined) {
          ctx.stats.l0JoinedByAltCrate++;
        }
      }
      if (found === undefined && keys.nameKey !== undefined) {
        const list = (ctx.table.byName.get(keys.nameKey) ?? []).filter(
          (e) => e.parent === undefined && clsOk(e),
        );
        if (list.length === 1) {
          found = list[0];
          ctx.stats.l0JoinedByName++;
        }
      }
    }
  }
  if (found === undefined) {
    return undefined;
  }
  found.raSymbol ??= id;
  ctx.raToEntry.set(id, found);
  return found;
}

/** Global lookup for the join: canonical L0 records, then rustdoc entries on demand. */
function lookup(
  ctx: Ctx,
  canonical: Map<string, IntelSymbol>,
  id: string,
): IntelSymbol | undefined {
  const known = canonical.get(id);
  if (known !== undefined) {
    return known;
  }
  const e = ctx.synthToEntry.get(id) ?? ctx.raToEntry.get(id);
  if (e === undefined) {
    return undefined;
  }
  const sym = symbolFromEntry(ctx, e, id, true);
  canonical.set(id, sym);
  return sym;
}

/* ----------------------------- serialisation ---------------------------- */

type SerializedRecords = {
  path: string;
  symbols: Record<string, IntelSymbol>;
  occurrences: IntelOccurrence[];
  enclosing?: IntelEnclosing[];
};

export type SerializedOutput = {
  version: 1;
  tool: string;
  records: Record<string, SerializedRecords>;
  canonical: Record<string, IntelSymbol>;
};

function sortedRecord<T>(m: Map<string, T>): Record<string, T> {
  const out: Record<string, T> = {};
  for (const k of [...m.keys()].sort()) {
    out[k] = m.get(k) as T;
  }
  return out;
}

export function serializeOutput(o: RustIntelOutput): SerializedOutput {
  const records: Record<string, SerializedRecords> = {};
  for (const path of [...o.records.keys()].sort()) {
    const r = o.records.get(path) as IntelFileRecords;
    const occurrences = [...r.occurrences].sort(
      (a, b) =>
        a.line - b.line ||
        a.col - b.col ||
        (a.symbolId < b.symbolId ? -1 : a.symbolId > b.symbolId ? 1 : 0),
    );
    const enclosing =
      r.enclosing === undefined
        ? undefined
        : [...r.enclosing].sort(
            (a, b) =>
              a.line - b.line ||
              a.endLine - b.endLine ||
              (a.symbolId < b.symbolId ? -1 : 1),
          );
    records[path] = {
      path: r.path,
      symbols: sortedRecord(r.symbols),
      occurrences,
      ...(enclosing === undefined ? {} : { enclosing }),
    };
  }
  return {
    version: 1,
    tool: o.tool,
    records,
    canonical: sortedRecord(o.canonical),
  };
}

export function deserializeOutput(s: SerializedOutput): RustIntelOutput {
  const canonical = new Map<string, IntelSymbol>(Object.entries(s.canonical));
  const records = new Map<string, IntelFileRecords>();
  for (const [path, r] of Object.entries(s.records)) {
    records.set(path, {
      path: r.path,
      symbols: new Map(Object.entries(r.symbols)),
      occurrences: r.occurrences,
      ...(r.enclosing === undefined ? {} : { enclosing: r.enclosing }),
      lookup: (id) => canonical.get(id),
    });
  }
  return { version: 1, tool: s.tool, records, canonical };
}

/** JSON text of the output (stable key order, `\n`-terminated). */
export function outputJson(o: RustIntelOutput): string {
  return `${JSON.stringify(serializeOutput(o))}\n`;
}

/* ---------------------------------- CLI --------------------------------- */

async function cli(argv: string[]): Promise<void> {
  const arg = (n: string): string | undefined => {
    const i = argv.indexOf(`--${n}`);
    return i >= 0 ? argv[i + 1] : undefined;
  };
  const cmd = argv[0];
  if (cmd === "probe") {
    const v = await rustToolVersions();
    process.stdout.write(
      `${JSON.stringify({ tool: v.tool, rustc: v.rustc, cargo: v.cargo, rustAnalyzer: v.rustAnalyzer, host: v.host, stdJsonDir: v.stdJsonDir }, null, 2)}\n`,
    );
    return;
  }
  if (cmd === "extract") {
    const clone = arg("clone");
    const slug = arg("slug");
    const filesArg = arg("files");
    const out = arg("out");
    if (
      clone === undefined ||
      slug === undefined ||
      filesArg === undefined ||
      out === undefined
    ) {
      throw new Error(
        "usage: rustintel extract --clone <dir> --slug <slug> --files <files.json> --out <records.json>",
      );
    }
    const files = JSON.parse(readFileSync(filesArg, "utf8")) as string[];
    const t0 = Date.now();
    const o = await runRustIntel({
      inputDir: resolve(clone),
      language: "rust",
      slug,
      files,
      log: (s) => process.stderr.write(`${s}\n`),
    });
    mkdirSync(dirname(out), { recursive: true });
    writeFileSync(out, outputJson(o));
    process.stderr.write(
      `[${RUST_INTEL_ID}] wrote ${out} (${o.records.size} file record(s), ${o.canonical.size} canonical symbol(s)) in ${((Date.now() - t0) / 1000).toFixed(1)}s\n`,
    );
    if (lastRustIntelStats !== undefined) {
      writeFileSync(
        `${out}.stats.json`,
        `${JSON.stringify(lastRustIntelStats, null, 2)}\n`,
      );
    }
    return;
  }
  throw new Error("usage: rustintel probe | extract …");
}

const isMain = (() => {
  try {
    return (
      process.argv[1] !== undefined &&
      resolve(process.argv[1]) === fileURLToPath(import.meta.url)
    );
  } catch {
    return false;
  }
})();
if (isMain) {
  cli(process.argv.slice(2)).catch((e: unknown) => {
    process.stderr.write(`${e instanceof Error ? e.message : String(e)}\n`);
    process.exit(1);
  });
}

// kept for adapters/tests that want to shell out to git the same way
export const _internal = {
  spawnSync,
  readGitInfo,
  synthesizeId,
  joinRa,
  typeRefFromText,
};
export type { CodeIntelRole };
