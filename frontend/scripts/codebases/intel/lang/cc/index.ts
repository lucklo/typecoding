// SPDX-License-Identifier: AGPL-3.0-only
/**
 * C + C++ source-set extractor (plan v3, lang/cc — ONE adapter for both
 * languages): the language-native program is `ccintel.py` (libclang through
 * the pinned `clang` python bindings), one TranslationUnit per compile
 * command of `deps.sh clone <dir>` (CMake → compile_commands.json) plus
 * synthesised commands for served headers/sources no TU covers. It emits
 * occurrences (UTF-16 columns), enclosing extents and ONE global symbol
 * table with structured signatures (+ Doxygen `\param` docs), type shapes +
 * members (corpus, vendored and standard-library classes alike), declared
 * types, docs and origin. This adapter only
 *  - probes the toolchain (tools.lock.json: libclang major, bindings pin,
 *    stdlib table pin) and returns a HOST-NEUTRAL tool string;
 *  - runs ccintel (jobs = INTEL_CC_JOBS, default 4) and hands the records +
 *    a global `lookup` to the shared join;
 *  - `deps(clone)` = `deps.sh clone`; `truth()` = the clangd oracle
 *    (ctx-eval/truth-cc.mjs).
 *
 * Portability: standard-library records come from the committed stdlib
 * table (`stdlib/<pin>.json`, produced once on the pinned Linux toolchain),
 * so the same sidecar is written on macOS (Xcode libclang) and Linux
 * (apt.llvm.org clang-21); corpus/vendored records depend only on the clone
 * and the compile flags. Platform-conditional code (`#if __APPLE__`) still
 * follows the HOST — documented per file in the round's README.
 *
 * TARGET (v3 F5, decided): the `cc-stdlib-table` pin is the TARGET a c/cpp
 * sidecar describes, not the machine that produced it. It stays
 * `ubuntu-24.04/clang-21/libstdc++-13/glibc-2.39`, because that is what the
 * committed table contains and what `def.version` of every stdlib record in
 * every existing c/cpp sidecar already says; moving it means regenerating the
 * table AND re-ingesting all of c/cpp, which is a deliberate re-pin, not a
 * side effect of running on a newer box. Consequences, all now enforced here:
 *   - macOS (libc++/Darwin) is a legal, `foreign` ingest host — the table is
 *     what makes its output equal the target's — and its miss rate is
 *     measured and printed on every run (`ccStdlibCoverage`);
 *   - a LINUX host that is not the target (ubuntu-26.04 = libstdc++ 15 /
 *     glibc 2.43) is REFUSED (`ccStdlibPinCheck`), because it looks like the
 *     target and is not: `apply_stdlib_table()` would quietly skeletonise
 *     every symbol the table lacks. `INTEL_CC_ALLOW_STDLIB_MISMATCH=1`
 *     downgrades it to a warning for a deliberate experiment;
 *   - the compile-database producer is pinned too (cmake 3.31.6 tarball into
 *     $INTEL_TOOLS/cc/cmake), so it is not the distro's cmake 4.x.
 */
import { execFile as execFileCb } from "node:child_process";
import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { promisify } from "node:util";
import type {
  IntelEnclosing,
  IntelExtractInput,
  IntelExtractor,
  IntelFileRecords,
  IntelOccurrence,
  IntelSymbol,
} from "../../types";
import { intelToolsDir, lockRow, readToolsLock, REPO_ROOT } from "../tools";

const execFile = promisify(execFileCb);
const here = dirname(fileURLToPath(import.meta.url));
const LOCK_PATH = join(here, "tools.lock.json");
const DEPS_SH = join(here, "deps.sh");
const CCINTEL = join(here, "ccintel.py");
const STDLIB_DIR = join(here, "stdlib");
const ONE_HOUR_MS = 60 * 60 * 1000;

type CcEnv = {
  os: string;
  arch: string;
  /** this host's own stdlib identity, in the shape of the `cc-stdlib-table` pin
   *  (`ccintel.py stdlib_host_pin`) */
  stdlibHost?: string;
  python: string;
  bindings: string;
  clang: string;
  clangd: string;
  compilerVersion: string;
  libclang: string;
  libclangVersion: string;
  resourceDir: string;
  sysroot: string;
  tool: string;
};

type RawFile = {
  occurrences: [number, number, number, string, string][];
  enclosing: [number, number, string][];
  tu: string;
  errors: number;
};

type RawOut = {
  version: number;
  language: string;
  files: Record<string, RawFile>;
  symbols: Record<string, IntelSymbol>;
  stats: Record<string, number>;
  perTu: { tu: string; ms: number; errors: number; files: number; firstErrors: string[] }[];
};

export type CcToolchain = {
  env: CcEnv;
  python: string;
  /** host-neutral string recorded in every sidecar */
  tool: string;
  stdlibTable: string | undefined;
  stdlibVersion: string;
  /** how this host stands to the target the table names */
  stdlibPin: CcPinVerdict;
};

/* ------------------------- stdlib target vs host ------------------------- */

/**
 * The `cc-stdlib-table` pin names a TARGET, not a host: every c/cpp sidecar
 * says glibc 2.39 / libstdc++ 13 / clang 21 on ubuntu-24.04 whatever machine
 * ran the ingest, because the committed table replaces the host's own stdlib
 * records. A host that is not that target can only supply the symbols the table
 * already has; `apply_stdlib_table()` turns every miss into a `skeleton()` and
 * returns the count as `stdlibSkeleton` — which nothing read (v3 F5.i). Both
 * halves are now loud: the identity comparison below, and the coverage number.
 *
 *  - macOS is `foreign` BY DESIGN (libc++/Darwin SDK vs libstdc++/glibc): it is
 *    the reason the table exists, and it is measured, not refused;
 *  - a Linux host that is not the target is REFUSED — it looks like the target
 *    and is not, which is exactly the silent-degradation case.
 */
export type CcPinVerdict = {
  level: "match" | "foreign" | "refuse";
  message: string;
  /** the ingest host's own stdlib identity, in the same shape as the pin */
  host: string;
  /**
   * v3 (trust finding N5): FALSE when the sidecars this run writes must not be
   * published — today only the `INTEL_CC_ALLOW_STDLIB_MISMATCH=1` override,
   * which lets a Linux host that is NOT the target write records claiming to be
   * the target's. macOS is `foreign` and portable: it is the designed ingest
   * path (it cannot impersonate the target — every symbol the table lacks
   * becomes a skeleton, 57.3 % of them on mimalloc, and is measured on stdout).
   */
  portable: boolean;
  /** env vars whose presence produced this verdict, recorded in the artefact */
  overrides: string[];
};

export function ccStdlibPinCheck(hostPin: string | undefined, tablePin: string, os: string, allowMismatch: boolean): CcPinVerdict {
  const host = hostPin ?? "unknown";
  const pair = `stdlib table target '${tablePin}' vs ingest host '${host}'`;
  if (host === tablePin) {
    return { level: "match", message: `ccintel: ${pair} — host IS the target`, host, portable: true, overrides: [] };
  }
  if (os === "darwin") {
    return {
      level: "foreign",
      message: `ccintel: ${pair} — foreign by design (macOS supplies only the symbols the table already has; the rest are recorded as skeletons)`,
      host,
      portable: true,
      overrides: [],
    };
  }
  const how =
    "run the ingest in an ubuntu:24.04 container, or regenerate the table (INTEL_CC_WRITE_STDLIB_TABLE=<out>), re-pin cc-stdlib-table and re-ingest every c/cpp codebase";
  if (allowMismatch) {
    return {
      level: "foreign",
      message: `ccintel: WARNING ${pair} — MISMATCHED Linux host, allowed by INTEL_CC_ALLOW_STDLIB_MISMATCH=1; sidecars are NOT portable. ${how}`,
      host,
      portable: false,
      overrides: ["INTEL_CC_ALLOW_STDLIB_MISMATCH"],
    };
  }
  return {
    level: "refuse",
    message: `ccintel: ${pair} — a Linux ingest host must BE the target. ${how}; or set INTEL_CC_ALLOW_STDLIB_MISMATCH=1 to produce non-portable sidecars anyway`,
    host,
    portable: false,
    overrides: [],
  };
}

/**
 * v3 (trust finding N5): the escape hatch used to leave NO trace. With
 * `INTEL_CC_ALLOW_STDLIB_MISMATCH=1` the build recorded only the TARGET pin
 * (`index.intel.tool: "… stdlib ubuntu-24.04/clang-21/libstdc++-13/glibc-2.39"`)
 * — the same string a legal ingest writes — and `--check-intel` on the result
 * exited 0, although ~22 of its 94 files differ from the legal macOS build. A
 * non-portable corpus was indistinguishable from a portable one afterwards.
 *
 * The tool string now names the ingest host whenever the host is not the
 * target, and names the override when there is one. (Measured on this Mac at
 * `9ba099962`: verdict `foreign`, host `macos-26/appleclang-21/libc++/darwin`,
 * recorded tool string ended at `… stdlib ubuntu-24.04/…` and said neither.)
 */
export function ccToolString(base: string, pin: CcPinVerdict): string {
  if (pin.level === "match") return base;
  const why =
    pin.overrides.length > 0
      ? `MISMATCH allowed by ${pin.overrides.map((o) => `${o}=1`).join(", ")} — NOT portable`
      : `${pin.level} by design`;
  return `${base} (ingest host ${pin.host}, ${why})`;
}

/** Fraction of this run's stdlib records the table could NOT supply. */
export function ccStdlibCoverage(stats: Record<string, number>): { fromTable: number; skeleton: number; total: number; ratio: number } {
  const fromTable = stats["stdlibFromTable"] ?? 0;
  const skeleton = stats["stdlibSkeleton"] ?? 0;
  const total = fromTable + skeleton;
  return { fromTable, skeleton, total, ratio: total === 0 ? 0 : skeleton / total };
}

/**
 * Measured at 96bcc9c51 on macOS arm64 (the corpus ingest host) against the
 * ubuntu-24.04 table: c/mimalloc 143 from table + 192 skeletons = 0.573,
 * cpp/fmt 1030 + 500 = 0.327. macOS is the WORST supported case, so the ceiling
 * sits just above it; it is a backstop for a grossly wrong table, never the
 * primary gate (`ccStdlibPinCheck` is).
 *
 * v3 (trust finding N7), stated rather than silently trusted: this number has
 * the thinnest evidence of any gate on this branch. Its population is **two**
 * corpora and its margin over the worst LEGAL case is **12.7 points** (57.3 %
 * vs 70 %), where the intel floors in `check.ts` keep 26×–45 points over a
 * population of sixteen. It also THROWS, so a heavier-stdlib C++ pilot that
 * lands above 70 % on macOS kills a legitimate ingest rather than flagging it.
 *
 * It is deliberately NOT re-tuned here: there is no third measurement to tune
 * it with, and inventing a wider number from the same two data points would
 * only move the guess. The cheap correct fix is a third and fourth c/cpp pilot
 * measured on macOS before Phase 2 widens the corpus; until then, an ingest it
 * kills is a signal to take that measurement, not to raise the constant.
 */
export const CC_STDLIB_SKELETON_CEILING = 0.7;

function venvPython(): string {
  const fromEnv = process.env["INTEL_CC_VENV"];
  const venv = fromEnv !== undefined && fromEnv !== "" ? resolve(fromEnv) : join(intelToolsDir(), "cc", "venv");
  const py = join(venv, "bin", "python");
  if (!existsSync(py)) {
    throw new Error(`ccintel: no venv at ${venv} — run ${DEPS_SH} toolchain (see --requirements)`);
  }
  return py;
}

let cached: CcToolchain | undefined;

export async function probeCcToolchain(): Promise<CcToolchain> {
  if (cached !== undefined) {
    return cached;
  }
  const rows = await readToolsLock(LOCK_PATH);
  const bindings = lockRow(rows, "clang-python");
  const libclang = lockRow(rows, "libclang");
  const stdlib = lockRow(rows, "cc-stdlib-table");
  const ccintel = lockRow(rows, "ccintel");
  const python = venvPython();
  const { stdout } = await execFile(python, [CCINTEL, "probe"], { encoding: "utf8", timeout: 120_000 });
  const env = JSON.parse(stdout) as CcEnv;
  if (env.bindings !== bindings.version) {
    throw new Error(`ccintel: clang python bindings ${env.bindings} != pinned ${bindings.version} (re-run deps.sh toolchain)`);
  }
  if (!/\b21\b/.test(env.libclangVersion)) {
    throw new Error(`ccintel: libclang major must be ${libclang.version} (got ${env.libclangVersion})`);
  }
  const tablePath = join(STDLIB_DIR, `${stdlib.version.replace(/[^\w.+-]+/g, "_")}.json`);
  const hasTable = existsSync(tablePath);
  const allow = (process.env["INTEL_CC_ALLOW_STDLIB_MISMATCH"] ?? "") !== "";
  const stdlibPin = ccStdlibPinCheck(env.stdlibHost, stdlib.version, env.os, allow);
  if (hasTable && stdlibPin.level === "refuse") {
    throw new Error(stdlibPin.message);
  }
  cached = {
    env,
    python,
    tool: ccToolString(
      `ccintel ${ccintel.version} / libclang ${libclang.version} (clang-python ${bindings.version}) / stdlib ${stdlib.version}`,
      stdlibPin,
    ),
    stdlibTable: hasTable ? tablePath : undefined,
    stdlibVersion: stdlib.version,
    stdlibPin,
  };
  return cached;
}

function workDir(slug: string): string {
  const fromEnv = process.env["INTEL_CC_WORK"];
  const base = fromEnv !== undefined && fromEnv !== "" ? resolve(fromEnv) : join(intelToolsDir(), "cc", "work");
  const dir = join(base, slug);
  mkdirSync(dir, { recursive: true });
  return dir;
}

/** GitHub permalinks for vendored (external) definitions: curation/sources.json
 *  knows the repo of every slug; the commit is the clone's HEAD. */
function repoUrlOf(slug: string, language: string): string | undefined {
  try {
    const src = JSON.parse(readFileSync(join(REPO_ROOT, "curation", "sources.json"), "utf8")) as {
      languages: Record<string, { codebases: { slug: string; url?: string }[] }>;
    };
    return src.languages[language]?.codebases.find((c) => c.slug === slug)?.url;
  } catch {
    return undefined;
  }
}

async function headCommit(clone: string): Promise<string | undefined> {
  try {
    const { stdout } = await execFile("git", ["-C", clone, "rev-parse", "HEAD"], { encoding: "utf8" });
    return stdout.trim();
  } catch {
    return undefined;
  }
}

export const ccIntelExtractor: IntelExtractor & {  /** the language's `deps.sh clone` phase, run in-process (types.ts
   *  `prepareClone`); the descriptive form lives in `deps` above */
  prepareClone(clone: string, log?: (s: string) => void): Promise<void>;
  /** the clangd oracle over the C/C++ eval lines (ctx-eval/truth-cc.mjs --only=c|cpp) */
  runTruth(opts: { only: "c" | "cpp"; out: string; corpus?: string; clones?: string }): Promise<void>;
} = {
  id: "ccintel",
  tier: "precise",
  deps: { script: DEPS_SH },
  truth: { script: "ctx-eval/truth-cc.mjs", languages: ["c", "cpp"] },
  async probe() {
    return (await probeCcToolchain()).tool;
  },
  // N5: the override must be recorded in the corpus it produced.
  async provenance() {
    const tc = await probeCcToolchain();
    const pin = tc.stdlibPin;
    if (pin.portable && pin.overrides.length === 0) return undefined;
    return {
      portable: pin.portable,
      overrides: pin.overrides,
      host: pin.host,
      target: tc.stdlibVersion,
      note: pin.message,
    };
  },
  async extract(input: IntelExtractInput) {
    const { inputDir, slug, files, language, log } = input;
    const tc = await probeCcToolchain();
    const root = resolve(inputDir);
    const work = workDir(slug);
    const compdb = join(work, "build", "compile_commands.json");
    if (!existsSync(compdb)) {
      log(`ccintel: no compile database for ${slug} — running deps.sh clone`);
      await ccIntelExtractor.prepareClone(root, log);
    }
    const filesPath = join(work, "files.json");
    writeFileSync(filesPath, `${JSON.stringify(files)}\n`);
    const out = join(work, "records.json");
    const logPath = join(work, "ccintel.log");
    const lang = language === "c" ? "c" : "cpp";
    const jobs = process.env["INTEL_CC_JOBS"] ?? "4";
    const args = [
      CCINTEL,
      "extract",
      "--clone",
      root,
      "--compdb",
      compdb,
      "--files",
      filesPath,
      "--lang",
      lang,
      "--out",
      out,
      "--jobs",
      jobs,
      "--stdlib-version",
      tc.stdlibVersion,
      "--log",
      logPath,
    ];
    if (tc.stdlibTable !== undefined) {
      args.push("--stdlib-table", tc.stdlibTable);
    } else {
      log(`ccintel: WARNING no stdlib table for pin '${tc.stdlibVersion}' — stdlib records follow the HOST toolchain (not portable)`);
    }
    const writeTable = process.env["INTEL_CC_WRITE_STDLIB_TABLE"];
    if (writeTable !== undefined && writeTable !== "") {
      args.push("--write-stdlib-table", resolve(writeTable));
    }
    const ext = process.env["INTEL_CC_EXTERNAL_DIRS"];
    if (ext !== undefined && ext !== "") {
      args.push("--external-dirs", ext);
    }
    const repoUrl = repoUrlOf(slug, language);
    const commit = await headCommit(root);
    if (repoUrl !== undefined && commit !== undefined) {
      args.push("--repo-url", repoUrl, "--commit", commit);
    }
    log(`ccintel: ${tc.env.compilerVersion} (${tc.env.os}/${tc.env.arch}); libclang ${tc.env.libclang}; jobs=${jobs}; stdlib table ${tc.stdlibTable ?? "none"}`);
    log(tc.stdlibPin.message);
    const t0 = Date.now();
    // INTEL_CC_RECORDS=<records.json>: join records another host produced (the
    // portability gate runs the extractor in a Linux container and the join here)
    const precomputed = process.env["INTEL_CC_RECORDS"];
    if (precomputed !== undefined && precomputed !== "") {
      log(`ccintel: using precomputed records ${precomputed} (extractor NOT run)`);
    } else {
      writeFileSync(logPath, "");
      await execFile(tc.python, args, { encoding: "utf8", timeout: ONE_HOUR_MS, maxBuffer: 64 * 1024 * 1024 });
      for (const line of readFileSync(logPath, "utf8").split("\n").filter((l) => l.startsWith("ccintel:"))) {
        log(line);
      }
    }
    const raw = JSON.parse(readFileSync(precomputed !== undefined && precomputed !== "" ? resolve(precomputed) : out, "utf8")) as RawOut;
    log(`ccintel: ${Object.keys(raw.files).length} file record(s), ${Object.keys(raw.symbols).length} symbol(s) in ${((Date.now() - t0) / 1000).toFixed(1)}s`);
    if (tc.stdlibTable !== undefined) {
      const cov = ccStdlibCoverage(raw.stats);
      log(
        `ccintel: stdlib coverage ${cov.fromTable}/${cov.total} from the table, ${cov.skeleton} degraded to skeletons (${(cov.ratio * 100).toFixed(1)}%, ceiling ${(CC_STDLIB_SKELETON_CEILING * 100).toFixed(0)}%) — ${tc.stdlibPin.level}`,
      );
      if (cov.total > 0 && cov.ratio > CC_STDLIB_SKELETON_CEILING) {
        throw new Error(
          `ccintel: ${cov.skeleton} of ${cov.total} stdlib records (${(cov.ratio * 100).toFixed(1)}%) are skeletons, above the ${(CC_STDLIB_SKELETON_CEILING * 100).toFixed(0)}% ceiling — ${tc.stdlibPin.message}`,
        );
      }
    }
    const bad = raw.perTu.filter((t) => t.errors > 0);
    if (bad.length > 0) {
      log(`ccintel: ${bad.length} TU(s) parsed with errors (records kept): ${bad.slice(0, 6).map((t) => `${t.tu} (${t.errors}: ${t.firstErrors[0] ?? ""})`).join("; ")}`);
    }
    const symbols = new Map<string, IntelSymbol>(Object.entries(raw.symbols));
    const lookup = (id: string): IntelSymbol | undefined => symbols.get(id);
    const records = new Map<string, IntelFileRecords>();
    for (const rel of files) {
      const f = raw.files[rel];
      if (f === undefined) {
        continue;
      }
      const occurrences: IntelOccurrence[] = [];
      const own = new Map<string, IntelSymbol>();
      for (const [line, col, length, symbolId, role] of f.occurrences) {
        const sym = symbols.get(symbolId);
        if (sym === undefined) {
          continue;
        }
        own.set(symbolId, sym);
        occurrences.push({ line, col, length, symbolId, role: role as IntelOccurrence["role"] });
      }
      const enclosing: IntelEnclosing[] = [];
      for (const [line, endLine, symbolId] of f.enclosing) {
        const sym = symbols.get(symbolId);
        if (sym === undefined) {
          continue;
        }
        own.set(symbolId, sym);
        enclosing.push({ line, endLine, symbolId });
      }
      records.set(rel, { path: rel, symbols: own, occurrences, enclosing, lookup });
    }
    // informational pre-shared set: every structured non-corpus symbol
    const shared = new Map<string, IntelSymbol>();
    for (const [id, sym] of symbols) {
      if (sym.def.where !== "corpus" && (sym.sig !== undefined || sym.type !== undefined || sym.declaredType !== undefined)) {
        shared.set(id, sym);
      }
    }
    return { records, shared };
  },
  async prepareClone(clone, log = (s) => console.log(s)) {
    const { stdout, stderr } = await execFile("bash", [DEPS_SH, "clone", clone], { encoding: "utf8", timeout: ONE_HOUR_MS });
    for (const line of `${stdout}\n${stderr}`.split("\n").filter((l) => l.trim() !== "")) {
      log(line);
    }
  },
  async runTruth({ only, out, corpus, clones }) {
    const script = join(REPO_ROOT, "frontend", "scripts", "ctx-eval", "truth-cc.mjs");
    const args = ["--import", "tsx", script, `--only=${only}`, `--out=${out}`];
    if (corpus !== undefined) {
      args.push(`--corpus=${corpus}`);
    }
    if (clones !== undefined) {
      args.push(`--clones=${clones}`);
    }
    await execFile(process.execPath, args, { encoding: "utf8", cwd: join(REPO_ROOT, "frontend"), timeout: ONE_HOUR_MS });
  },
};
