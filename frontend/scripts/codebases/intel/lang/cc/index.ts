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
};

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
  cached = {
    env,
    python,
    tool: `ccintel ${ccintel.version} / libclang ${libclang.version} (clang-python ${bindings.version}) / stdlib ${stdlib.version}`,
    stdlibTable: existsSync(tablePath) ? tablePath : undefined,
    stdlibVersion: stdlib.version,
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
