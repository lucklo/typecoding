// SPDX-License-Identifier: AGPL-3.0-only
/**
 * Java source-set extractor (plan v3): ONE language-native program, `javaintel`
 * (./javaintel — a JavacTask on the pinned Temurin JDK: com.sun.source +
 * javax.lang.model + DocTrees), run once per Maven module of the clone with
 * the classpath Maven printed (`deps.sh clone`). It emits IntelRecords JSON:
 * occurrences (Trees.getElement at every identifier), kinds, structured
 * signatures with per-@param docs, type shapes + members (declared + inherited),
 * declared types, origin (corpus / stdlib · jdk 21.0.12.1+1 · java.base /
 * external · g:a@v) with docs.oracle.com / javadoc.io urls; stdlib and
 * external declaring files are attributed from the JDK's src.zip
 * (--patch-module) and the dependencies' -sources.jar so docs, parameter
 * names and lines are exact. This adapter only
 *  - probes the pinned toolchain (tools.lock.json: jdk, maven, javaintel) —
 *    never the host's java;
 *  - maps served files to Maven modules (deps.json) and runs one javaintel
 *    process per module;
 *  - merges the modules by symbol id (first module wins) and hands
 *    `IntelFileRecords` (+ a global `lookup`) to the shared join.
 *
 * Nothing is parsed or guessed here. `deps.sh` installs the toolchain into
 * $INTEL_TOOLS and resolves a clone's Maven modules; `truth()` runs the jdtls
 * oracle of ctx-eval for the Java eval lines.
 *
 * Portability: the JDK is the same pinned build on both OSes (its version is
 * every stdlib symbol's def.version), paths in the output are repo-relative /
 * "<module>/<pkg>/<Type>.java" / "<g>:<a>@<v>/<pkg>/<Type>.java"; the Maven
 * repository location never reaches the output (deps.json stores m2-relative
 * jar paths). Env: INTEL_TOOLS (tools dir), INTEL_JAVA_WORK_DIR (keep the raw
 * javaintel outputs), INTEL_JAVA_RAW (replay recorded module outputs — the
 * portability leg: Linux output → macOS join), INTEL_JAVA_SKIP_DEPS=1 (do not
 * run `deps.sh clone` first when deps.json already exists).
 */
import { execFile as execFileCb } from "node:child_process";
import { existsSync, mkdtempSync, readFileSync, rmSync, statSync } from "node:fs";
import { readFile, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { basename, dirname, join, resolve } from "node:path";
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
const THIRTY_MINUTES = 30 * 60 * 1000;

/* ------------------------------ javaintel JSON --------------------------- */

type RawTypeRef = {
  text: string;
  symbol?: string;
  parts?: { text: string; symbol: string; at: [number, number] }[];
};
type RawParam = { name?: string; type?: RawTypeRef; variadic?: boolean; doc?: string };
type RawSig = {
  keyword?: string;
  modifiers?: string[];
  receiver?: RawParam;
  typeParams?: string[];
  params: RawParam[];
  returns: RawParam[];
};
type RawMember = {
  name: string;
  kind: string;
  type?: RawTypeRef;
  sig?: RawSig;
  sigText?: string;
  doc?: string;
  symbol?: string;
  exported: boolean;
  static?: boolean;
};
type RawTypeInfo = {
  shape: string;
  extends?: RawTypeRef[];
  implements?: RawTypeRef[];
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
  locals: Record<string, RawSymbol>;
};
type RawOut = {
  tool: string;
  jdk: string;
  module: string;
  files: RawFile[];
  symbols: Record<string, RawSymbol>;
  stats: Record<string, number>;
  firstErrors: string[];
  mismatches: string[];
};

const KINDS = new Set<CodeIntelKind>([
  "function", "method", "type", "struct", "interface", "class", "enum", "field",
  "variable", "constant", "parameter", "package", "module", "unknown",
]);
const MEMBER_KINDS = new Set<CodeIntelMemberKind>([
  "field", "method", "variant", "constant", "property", "constructor", "type", "embedded",
]);
const SHAPES = new Set<CodeIntelTypeShape>([
  "struct", "interface", "class", "enum", "alias", "union", "trait", "primitive",
  "function", "protocol", "record", "other",
]);
const ROLES = new Set<CodeIntelRole>(["def", "call", "ref", "type", "field", "import", "local"]);

function typeRef(r: RawTypeRef): IntelTypeRef {
  const out: IntelTypeRef = { text: r.text };
  if (r.symbol !== undefined) {
    out.symbol = r.symbol;
  }
  if (r.parts !== undefined && r.parts.length > 0) {
    out.parts = r.parts.map((p) => ({ text: p.text, symbol: p.symbol, at: [p.at[0], p.at[1]] }));
  }
  return out;
}

function param(p: RawParam): IntelParam {
  return {
    ...(p.name === undefined || p.name === "" ? {} : { name: p.name }),
    ...(p.type === undefined ? {} : { type: typeRef(p.type) }),
    ...(p.variadic === true ? { variadic: true } : {}),
    ...(p.doc === undefined || p.doc === "" ? {} : { doc: p.doc }),
  };
}

function signature(s: RawSig): IntelSignature {
  return {
    ...(s.keyword === undefined ? {} : { keyword: s.keyword }),
    ...(s.modifiers === undefined || s.modifiers.length === 0 ? {} : { modifiers: [...s.modifiers] }),
    ...(s.receiver === undefined ? {} : { receiver: param(s.receiver) }),
    ...(s.typeParams === undefined || s.typeParams.length === 0 ? {} : { typeParams: [...s.typeParams] }),
    params: s.params.map(param),
    returns: s.returns.map(param),
  };
}

function member(m: RawMember): IntelMember {
  return {
    name: m.name,
    kind: MEMBER_KINDS.has(m.kind as CodeIntelMemberKind) ? (m.kind as CodeIntelMemberKind) : "field",
    ...(m.type === undefined ? {} : { type: typeRef(m.type) }),
    ...(m.sig === undefined ? {} : { sig: signature(m.sig) }),
    ...(m.sigText === undefined ? {} : { sigText: m.sigText }),
    ...(m.doc === undefined || m.doc === "" ? {} : { doc: m.doc }),
    ...(m.symbol === undefined ? {} : { symbol: m.symbol }),
    exported: m.exported,
    ...(m.static === true ? { static: true } : {}),
  };
}

function typeInfo(t: RawTypeInfo): IntelTypeInfo {
  return {
    shape: SHAPES.has(t.shape as CodeIntelTypeShape) ? (t.shape as CodeIntelTypeShape) : "other",
    ...(t.extends === undefined || t.extends.length === 0 ? {} : { extends: t.extends.map(typeRef) }),
    ...(t.implements === undefined || t.implements.length === 0 ? {} : { implements: t.implements.map(typeRef) }),
    ...(t.typeParams === undefined || t.typeParams.length === 0 ? {} : { typeParams: [...t.typeParams] }),
    members: t.members.map(member),
    memberTotal: Math.max(t.memberTotal, t.members.length),
  };
}

/** javaintel record → build-side IntelSymbol (pure; ids stay strings). */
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
    kind: KINDS.has(raw.kind as CodeIntelKind) ? (raw.kind as CodeIntelKind) : "unknown",
    name: raw.name,
    ...(raw.qualifiedName === undefined ? {} : { qualifiedName: raw.qualifiedName }),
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

export type JavaToolchain = {
  tool: string;
  jdkVersion: string;
  javaBin: string;
  jdkSrc: string;
  m2: string;
  workDir: string;
  javaintelClasses: string;
  rows: ToolLockRow[];
};

function toolString(rows: ToolLockRow[]): string {
  const ji = lockRow(rows, "javaintel");
  const jdk = lockRow(rows, "jdk");
  const mvn = lockRow(rows, "maven");
  return `javaintel ${ji.version} (javac front end: com.sun.source + javax.lang.model + DocTrees) / temurin jdk-${jdk.version} / maven ${mvn.version}`;
}

async function firstLine(cmd: string, args: string[]): Promise<string> {
  try {
    const { stdout, stderr } = await execFile(cmd, args, { timeout: 60_000 });
    return `${stdout}\n${stderr}`.split("\n").map((l) => l.trim()).find((l) => l.length > 0) ?? "";
  } catch (e) {
    return `ERROR ${String(e).slice(0, 200)}`;
  }
}

/** Locate + verify the pinned JDK, Maven and javaintel build. */
export async function probeJavaToolchain(): Promise<JavaToolchain> {
  const rows = await readToolsLock(LOCK_PATH);
  const jdk = lockRow(rows, "jdk");
  const ji = lockRow(rows, "javaintel");
  const tools = intelToolsDir();
  const { os, arch } = hostOsArch();
  const osName = os === "darwin" ? "mac" : "linux";
  const archName = arch === "arm64" ? "aarch64" : "x64";
  const jdkDir = join(tools, "java", "jdk", jdk.version, `${osName}-${archName}`);
  const jdkHome = os === "darwin" ? join(jdkDir, "Contents", "Home") : jdkDir;
  const javaBin = join(jdkHome, "bin", "java");
  const jdkSrc = join(tools, "java", "jdk", jdk.version, `${osName}-${archName}-src`);
  const hint = `run \`bash ${DEPS_SH} toolchain\` (installs Temurin ${jdk.version} + Maven + javaintel ${ji.version} into ${tools})`;
  if (!existsSync(javaBin)) {
    throw new Error(`pinned JDK ${jdk.version} not found at ${jdkHome}; ${hint}`);
  }
  const vLine = await firstLine(javaBin, ["-version"]);
  if (!vLine.includes(jdk.version.split("+")[0] ?? jdk.version)) {
    throw new Error(`pinned JDK ${jdk.version} not found (${javaBin}: ${vLine || "no output"}); ${hint}`);
  }
  if (!existsSync(join(jdkSrc, ".complete"))) {
    throw new Error(`JDK source tree not extracted at ${jdkSrc}; ${hint}`);
  }
  const classes = join(tools, "java", "javaintel", "classes");
  const shaFile = join(tools, "java", "javaintel", "source.sha256");
  if (!existsSync(join(classes, "javaintel", "Main.class")) || !existsSync(shaFile)) {
    throw new Error(`javaintel not built at ${classes}; ${hint}`);
  }
  const mvn = join(tools, "java", "maven", `apache-maven-${lockRow(rows, "maven").version}`, "bin", "mvn");
  if (!existsSync(mvn)) {
    throw new Error(`pinned Maven not found at ${mvn}; ${hint}`);
  }
  const jiLine = await firstLine(javaBin, ["-cp", classes, "javaintel.Main", "--version"]);
  if (jiLine !== `javaintel ${ji.version}`) {
    throw new Error(`pinned javaintel ${ji.version} not found (${jiLine || "no output"}); ${hint}`);
  }
  return {
    tool: toolString(rows),
    jdkVersion: jdk.version,
    javaBin,
    jdkSrc,
    m2: join(tools, "java", "m2"),
    workDir: join(tools, "java", "work"),
    javaintelClasses: classes,
    rows,
  };
}

/* -------------------------------- modules -------------------------------- */

type DepsModule = { dir: string; sourceRoots: string[]; classpathFile: boolean; classpath: unknown[]; reactor: string[] };
type DepsJson = { version: number; clone: string; modules: DepsModule[] };

/** Module dir owning a served file = the deepest module whose source root contains it. */
export function moduleOfFile(modules: DepsModule[], rel: string): DepsModule | undefined {
  let best: DepsModule | undefined;
  for (const m of modules) {
    for (const r of m.sourceRoots) {
      if (rel.startsWith(`${r}/`) && (best === undefined || m.dir.length > best.dir.length)) {
        best = m;
      }
    }
  }
  return best;
}

export type JavaModuleResult = {
  module: string;
  files: number;
  symbols: number;
  occurrences: number;
  errors: number;
  seconds: number;
  bytes: number;
};

export type JavaExtractStats = {
  modules: JavaModuleResult[];
  served: number;
  covered: number;
  uncovered: string[];
  symbols: number;
};

/** The last extraction's per-module log (for cost reports). */
export let lastJavaExtractStats: JavaExtractStats | undefined;

async function runModule(
  tc: JavaToolchain,
  root: string,
  depsJson: string,
  mod: DepsModule,
  only: string[],
  scratch: string,
  log: (s: string) => void,
): Promise<{ out: RawOut; result: JavaModuleResult }> {
  const tag = mod.dir.replace(/[^\w.@-]+/g, "_");
  const listPath = join(scratch, `files-${tag}.txt`);
  const outPath = join(scratch, `out-${tag}.json`);
  await writeFile(listPath, `${only.join("\n")}\n`);
  const t0 = Date.now();
  const replayDir = process.env["INTEL_JAVA_RAW"];
  if (replayDir !== undefined && replayDir !== "") {
    const recorded = join(replayDir, `${tag}.json`);
    const out = JSON.parse(await readFile(recorded, "utf8")) as RawOut;
    log(`[javaintel] replay ${recorded}: ${out.files.length} file(s), ${Object.keys(out.symbols).length} symbol(s)`);
    return {
      out,
      result: { module: mod.dir, files: out.files.length, symbols: Object.keys(out.symbols).length, occurrences: out.stats["occurrences"] ?? 0, errors: out.stats["errors"] ?? 0, seconds: 0, bytes: statSync(recorded).size },
    };
  }
  const args = [
    "-Xmx3g",
    "--add-exports", "jdk.compiler/com.sun.tools.javac.tree=ALL-UNNAMED",
    "-cp", tc.javaintelClasses,
    "javaintel.Main",
    "--root", root,
    "--deps", depsJson,
    "--module", mod.dir,
    "--m2", tc.m2,
    "--jdk-src", tc.jdkSrc,
    "--files", listPath,
    "--out", outPath,
  ];
  let stderr = "";
  try {
    const r = await execFile(tc.javaBin, args, { cwd: root, timeout: THIRTY_MINUTES, maxBuffer: 64 * 1024 * 1024, env: { ...process.env, LC_ALL: "C" } });
    stderr = r.stderr;
  } catch (e) {
    const err = e as { code?: number | string; stderr?: string; message?: string };
    const detail = (err.stderr ?? "").length > 0 ? err.stderr ?? "" : (err.message ?? "");
    throw new Error(`javaintel failed on module ${mod.dir} (exit ${String(err.code)}): ${detail.trim().split("\n").slice(-8).join("\n")}`);
  }
  const out = JSON.parse(await readFile(outPath, "utf8")) as RawOut;
  const bytes = statSync(outPath).size;
  const keep = process.env["INTEL_JAVA_WORK_DIR"];
  if (keep !== undefined && keep !== "") {
    // the raw module output plus the file list it was produced from: the pair
    // is what the portability leg replays (run javaintel on the other OS with
    // the same list, then join here with INTEL_JAVA_RAW)
    await writeFile(join(keep, `${tag}.json`), await readFile(outPath));
    await writeFile(join(keep, `files-${tag}.txt`), await readFile(listPath));
    await writeFile(
      join(keep, `cmd-${tag}.txt`),
      `${tc.javaBin} ${args.join(" ")}\n`,
    );
  }
  rmSync(outPath, { force: true });
  const errors = out.stats["errors"] ?? 0;
  if (errors > 0) {
    log(`[javaintel] ${mod.dir}: ${errors} javac error diagnostic(s) — partial resolution for the affected files\n    ${out.firstErrors.slice(0, 4).join("\n    ")}`);
  }
  const result: JavaModuleResult = {
    module: mod.dir,
    files: out.files.length,
    symbols: Object.keys(out.symbols).length,
    occurrences: out.stats["occurrences"] ?? 0,
    errors,
    seconds: (Date.now() - t0) / 1000,
    bytes,
  };
  const passes =
    stderr.length > 0
      ? `\n    ${stderr
          .trim()
          .split("\n")
          .filter((l) => l.includes("pass"))
          .join("\n    ")}`
      : "";
  log(
    `[javaintel] ${mod.dir}: ${result.files} file(s), ${result.occurrences} occurrence(s), ${result.symbols} symbol(s), ${(bytes / 1e6).toFixed(1)} MB in ${result.seconds.toFixed(1)}s${passes}`,
  );
  return { out, result };
}

/* ------------------------------- extractor ------------------------------- */

export const javaIntelExtractor: IntelExtractor & {  /** the language's `deps.sh clone` phase, run in-process (types.ts
   *  `prepareClone`); the descriptive form lives in `deps` above */
  prepareClone(clone: string, log?: (s: string) => void): Promise<void>;
  /** the jdtls oracle over the Java eval lines (ctx-eval/truth-java.mjs) */
  runTruth(opts: { out: string; corpus?: string; clones?: string }): Promise<void>;
} = {
  id: "javaintel",
  tier: "precise",
  deps: { script: DEPS_SH },
  truth: { script: "ctx-eval/truth-java.mjs", languages: ["java"] },
  async probe() {
    return (await probeJavaToolchain()).tool;
  },
  async extract(input: IntelExtractInput) {
    const { inputDir, files, log } = input;
    const tc = await probeJavaToolchain();
    const root = resolve(inputDir);
    const depsJson = join(tc.workDir, basename(root), "deps.json");
    if (!existsSync(depsJson) || process.env["INTEL_JAVA_SKIP_DEPS"] !== "1") {
      if (!existsSync(depsJson) && process.env["INTEL_JAVA_RAW"] !== undefined) {
        throw new Error(`${depsJson} missing — the replay leg needs the deps.json of the recording host`);
      }
      if (process.env["INTEL_JAVA_RAW"] === undefined) {
        await javaIntelExtractor.prepareClone(root, log);
      }
    }
    const deps = JSON.parse(await readFile(depsJson, "utf8")) as DepsJson;
    const served = files.filter((f) => f.endsWith(".java"));
    const byModule = new Map<string, string[]>();
    const uncovered: string[] = [];
    for (const f of served) {
      const m = moduleOfFile(deps.modules, f);
      if (m === undefined) {
        uncovered.push(f);
        continue;
      }
      const list = byModule.get(m.dir) ?? [];
      list.push(f);
      byModule.set(m.dir, list);
    }
    if (uncovered.length > 0) {
      log(`[javaintel] ${uncovered.length} served .java file(s) outside every Maven module's source roots (no sidecar): ${uncovered.slice(0, 6).join(" ")}${uncovered.length > 6 ? " …" : ""}`);
    }
    const mergedFiles = new Map<string, RawFile>();
    const mergedSymbols = new Map<string, RawSymbol>();
    const results: JavaModuleResult[] = [];
    const scratch = mkdtempSync(join(tmpdir(), "javaintel-"));
    try {
      for (const mod of [...deps.modules].sort((a, b) => (a.dir < b.dir ? -1 : 1))) {
        const mine = byModule.get(mod.dir);
        if (mine === undefined || mine.length === 0) {
          continue;
        }
        const { out, result } = await runModule(tc, root, depsJson, mod, mine.sort(), scratch, log);
        results.push(result);
        for (const f of out.files) {
          if (!mergedFiles.has(f.path)) {
            mergedFiles.set(f.path, f);
          }
        }
        for (const [id, sym] of Object.entries(out.symbols)) {
          if (!mergedSymbols.has(id)) {
            mergedSymbols.set(id, sym);
          }
        }
      }
    } finally {
      rmSync(scratch, { recursive: true, force: true });
    }
    const missing = served.filter((f) => !mergedFiles.has(f) && !uncovered.includes(f)).sort();
    if (missing.length > 0) {
      log(`[javaintel] ${missing.length} served file(s) produced no records (not compiled by their module?): ${missing.slice(0, 6).join(" ")}${missing.length > 6 ? " …" : ""}`);
    }
    lastJavaExtractStats = {
      modules: results,
      served: served.length,
      covered: mergedFiles.size,
      uncovered: [...uncovered, ...missing].sort(),
      symbols: mergedSymbols.size,
    };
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
      for (const [id, raw] of Object.entries(f.locals).sort((a, b) => (a[0] < b[0] ? -1 : 1))) {
        symbols.set(id, toIntelSymbol(raw));
      }
      for (const id of f.symbols) {
        if (symbols.has(id)) {
          continue;
        }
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
        occurrences.push({ line: o.line, col: o.col, length: o.len, symbolId: o.sym, role: o.role as CodeIntelRole });
      }
      records.set(path, {
        path,
        symbols,
        occurrences,
        enclosing: f.enclosing.map((e) => ({ line: e.line, endLine: e.endLine, symbolId: e.sym })),
        lookup,
      });
    }
    assertCorpusPathsExist(records, root, log);
    return { records, shared: new Map<string, IntelSymbol>() };
  },
  async prepareClone(clone, log = (s) => console.log(s)) {
    const env = { ...process.env, INTEL_TOOLS: intelToolsDir() };
    const { stdout, stderr } = await execFile("bash", [DEPS_SH, "clone", resolve(clone)], { env, timeout: THIRTY_MINUTES, maxBuffer: 64 * 1024 * 1024 });
    log(`${stdout}${stderr}`.trim());
  },
  async runTruth({ out, corpus, clones }) {
    const script = join(REPO_ROOT, "frontend", "scripts", "ctx-eval", "truth-java.mjs");
    const args = ["--import", "tsx", script, `--out=${out}`];
    if (corpus !== undefined) {
      args.push(`--corpus=${corpus}`);
    }
    if (clones !== undefined) {
      args.push(`--clones=${clones}`);
    }
    const { stdout } = await execFile(process.execPath, args, { cwd: join(REPO_ROOT, "frontend"), timeout: 60 * 60 * 1000, maxBuffer: 64 * 1024 * 1024 });
    console.log(stdout.trim().split("\n").slice(-3).join("\n"));
  },
};

/**
 * `def.where === "corpus"` means "declared in a file (or a package directory)
 * of this clone", so the path must exist in the clone. The rule that used to
 * break it: an intermediate segment of a foreign package name (`com.google.common`)
 * attributed to the repo with a jar-internal directory as its path. `check.ts`
 * cannot see this class (a package legitimately has no `fileId`), so the
 * extractor asserts it itself — deterministic, and it costs one stat per symbol.
 */
function assertCorpusPathsExist(
  records: Map<string, IntelFileRecords>,
  root: string,
  log: (s: string) => void,
): void {
  const bad = new Set<string>();
  let checked = 0;
  for (const rec of records.values()) {
    for (const sym of rec.symbols.values()) {
      if (sym.def.where !== "corpus") {
        continue;
      }
      checked += 1;
      if (!existsSync(join(root, sym.def.path))) {
        bad.add(`${sym.kind} ${sym.id} → ${sym.def.path}`);
      }
    }
  }
  if (bad.size > 0) {
    const list = [...bad].sort();
    throw new Error(
      `javaintel: ${list.length} corpus symbol(s) name a path that does not exist in the clone:\n    ${list.slice(0, 10).join("\n    ")}${list.length > 10 ? `\n    … ${list.length - 10} more` : ""}`,
    );
  }
  log(`[javaintel] corpus def.path exists in the clone for all ${checked} corpus symbol record(s)`);
}

/** Pinned rows for reports. */
export function javaToolsLock(): ToolLockRow[] {
  return JSON.parse(readFileSync(LOCK_PATH, "utf8")) as ToolLockRow[];
}
