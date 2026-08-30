// SPDX-License-Identifier: AGPL-3.0-only
/**
 * Kotlin source-set extractor (plan v3): ONE language-native program,
 * `kintel` (./kintel/Kintel.kt — Kotlin Analysis API (K2) standalone from the
 * pinned Dokka `analysis-kotlin-symbols` fat jar + a PSI index over the
 * dependency `-sources.jar`s), run once per repository over every JVM
 * compilation the committed lock `curation/kotlin/<slug>/intel-modules.json`
 * describes (source roots + Gradle-resolved classpath as Maven coordinates).
 * This adapter only
 *  - probes the pinned toolchain (tools.lock.json: jdk, analysis-kotlin-symbols,
 *    kintel) under $INTEL_TOOLS/kotlin — never the host's java;
 *  - turns the lock into kintel's config (jar + unpacked sources paths from the
 *    $INTEL_TOOLS/kotlin/m2 mirror that `deps.sh clone` filled), runs it, and
 *    hands `IntelFileRecords` (+ a global `lookup`) to the shared join.
 *
 * Origin, docs, structured signatures, members, urls all come from kintel;
 * nothing is parsed or guessed here. `deps.sh clone <dir>` writes the lock
 * (one Gradle run, network) and mirrors the artifacts; `truth()` runs the
 * kotlin-language-server oracle of ctx-eval for the Kotlin eval lines.
 *
 * Portability: the JDK is the pinned Temurin build on both OSes (its
 * JAVA_VERSION is every JDK symbol's def.version), jars are sha1/sha256
 * verified copies of the Maven Central artifacts, kintel writes repo-relative
 * / `<g>:<a>@<v>/…` / `$JDK/<module>/…` paths only and sorts every map.
 * INTEL_KOTLIN_RAW=<out.json> replays a recorded kintel output (e.g. one
 * produced inside the Linux container) through the very same conversion +
 * join.
 */
import { execFile as execFileCb } from "node:child_process";
import { existsSync, mkdtempSync, readFileSync, rmSync, statSync } from "node:fs";
import { readFile, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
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

/* ------------------------------ kintel JSON ------------------------------ */

type RawTypeRef = {
  text: string;
  symbol?: string;
  parts?: { text: string; symbol: string; at: [number, number] }[];
};
type RawParam = {
  name?: string;
  type?: RawTypeRef;
  default?: string;
  variadic?: boolean;
  optional?: boolean;
  doc?: string;
};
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
  exported?: boolean;
  static?: boolean;
};
type RawTypeInfo = {
  shape: string;
  underlying?: RawTypeRef;
  extends?: RawTypeRef[];
  implements?: RawTypeRef[];
  typeParams?: string[];
  members: RawMember[];
  memberTotal?: number;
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
  exported?: boolean;
};
type RawFile = {
  path: string;
  occurrences: { line: number; col: number; len: number; sym: string; role: string }[];
  enclosing: { line: number; endLine: number; sym: string }[];
};
export type RawOut = {
  tool: string;
  kotlin: string;
  jdk: string;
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
    ...(p.default === undefined ? {} : { default: p.default }),
    ...(p.variadic === true ? { variadic: true } : {}),
    ...(p.optional === true ? { optional: true } : {}),
    ...(p.doc === undefined || p.doc === "" ? {} : { doc: p.doc }),
  };
}

function signature(s: RawSig): IntelSignature {
  return {
    ...(s.keyword === undefined ? {} : { keyword: s.keyword }),
    ...(s.modifiers === undefined || s.modifiers.length === 0
      ? {}
      : { modifiers: [...s.modifiers] }),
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
    ...(m.exported === undefined ? {} : { exported: m.exported }),
    ...(m.static === true ? { static: true } : {}),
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
    ...(t.implements === undefined || t.implements.length === 0
      ? {}
      : { implements: t.implements.map(typeRef) }),
    ...(t.typeParams === undefined || t.typeParams.length === 0
      ? {}
      : { typeParams: [...t.typeParams] }),
    members: t.members.map(member),
    memberTotal: Math.max(t.memberTotal ?? 0, t.members.length),
  };
}

/** kintel record → build-side IntelSymbol (pure; ids stay strings). */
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
    exported: raw.exported === true,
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

export type KotlinToolchain = {
  tool: string;
  jdkHome: string;
  /** JAVA_VERSION of the pinned JDK's `release` file (e.g. "21.0.12.1") */
  jdkVersion: string;
  kintelJar: string;
  analysisJar: string;
  m2: string;
  rows: ToolLockRow[];
};

function toolString(rows: ToolLockRow[]): string {
  const kintel = lockRow(rows, "kintel");
  const an = lockRow(rows, "analysis-kotlin-symbols");
  const jdk = lockRow(rows, "jdk");
  return `kintel ${kintel.version} (kotlin-analysis-api via dokka analysis-kotlin-symbols ${an.version}) / temurin jdk ${jdk.version}`;
}

async function firstLine(cmd: string, args: string[]): Promise<string> {
  try {
    const { stdout, stderr } = await execFile(cmd, args, { timeout: 60_000 });
    return (
      `${stdout}\n${stderr}`
        .split("\n")
        .map((l) => l.trim())
        .find((l) => l.length > 0) ?? ""
    );
  } catch (e) {
    return `ERROR ${String(e).slice(0, 200)}`;
  }
}

/** Locate + verify the pinned JDK, analysis jar and kintel. */
export async function probeKotlinToolchain(): Promise<KotlinToolchain> {
  const rows = await readToolsLock(LOCK_PATH);
  const jdk = lockRow(rows, "jdk");
  const an = lockRow(rows, "analysis-kotlin-symbols");
  const kintel = lockRow(rows, "kintel");
  const tools = intelToolsDir();
  const { os, arch } = hostOsArch();
  const kt = join(tools, "kotlin");
  const jdkDir = join(kt, "jdk", `${os}-${arch}`, `jdk-${jdk.version}`);
  const jdkHome =
    process.env["INTEL_JDK"] !== undefined && process.env["INTEL_JDK"] !== ""
      ? process.env["INTEL_JDK"]
      : os === "darwin"
        ? join(jdkDir, "Contents", "Home")
        : jdkDir;
  const hint = `run \`bash ${DEPS_SH.replace(`${REPO_ROOT}/`, "")} toolchain\` (installs temurin ${jdk.version} + analysis-kotlin-symbols ${an.version} + kintel ${kintel.version} into ${kt})`;
  const java = join(jdkHome, "bin", "java");
  if (!existsSync(java)) {
    throw new Error(`pinned JDK ${jdk.version} not found at ${jdkHome}; ${hint}`);
  }
  const releaseFile = join(jdkHome, "release");
  const rel = existsSync(releaseFile) ? readFileSync(releaseFile, "utf8") : "";
  const jdkVersion = /JAVA_VERSION="([^"]+)"/.exec(rel)?.[1] ?? "";
  const want = jdk.version.split("+")[0] ?? jdk.version;
  if (process.env["INTEL_JDK"] === undefined && jdkVersion !== want) {
    throw new Error(
      `JDK at ${jdkHome} reports JAVA_VERSION=${jdkVersion || "?"} (pinned ${want}); ${hint}`,
    );
  }
  const analysisJar = join(kt, "lib", `analysis-kotlin-symbols-${an.version}.jar`);
  if (!existsSync(analysisJar)) {
    throw new Error(`analysis-kotlin-symbols ${an.version} not found at ${analysisJar}; ${hint}`);
  }
  const kintelJar = join(kt, "kintel", "kintel.jar");
  if (!existsSync(kintelJar)) {
    throw new Error(`kintel.jar not found at ${kintelJar}; ${hint}`);
  }
  const line = await firstLine(java, ["-cp", `${kintelJar}:${analysisJar}`, "KintelKt", "-version"]);
  if (line !== `kintel ${kintel.version}`) {
    throw new Error(`pinned kintel ${kintel.version} not found (${kintelJar}: ${line || "no output"}); ${hint}`);
  }
  return {
    tool: toolString(rows),
    jdkHome,
    jdkVersion,
    kintelJar,
    analysisJar,
    m2: join(kt, "m2"),
    rows,
  };
}

/* --------------------------------- lock ---------------------------------- */

export type KotlinLock = {
  generator: string;
  gradle: string;
  kotlin: string;
  compilations: {
    id: string;
    project: string;
    compilation: string;
    platform: string;
    sourceRoots: string[];
    friends: string[];
    projects: string[];
    libs: string[];
    errors?: string[];
  }[];
  artifacts: Record<string, { url: string; sourcesUrl: string; sha1?: string; cachedName?: string }>;
};

export function lockPathFor(slug: string): string {
  return join(REPO_ROOT, "curation", "kotlin", slug, "intel-modules.json");
}

export async function readLock(slug: string): Promise<KotlinLock> {
  const p = lockPathFor(slug);
  if (!existsSync(p)) {
    throw new Error(
      `no Kotlin module lock at ${p} — run \`bash ${DEPS_SH.replace(`${REPO_ROOT}/`, "")} clone <abs clone>\` once (Gradle, network) to write it`,
    );
  }
  return JSON.parse(await readFile(p, "utf8")) as KotlinLock;
}

/** m2 mirror path of an artifact's jar (+ its unpacked sources dir). */
export function artifactPaths(m2: string, coord: string): { jar: string; sources: string | undefined } {
  const [g, a, v] = coord.split(":");
  const dir = join(m2, ...(g ?? "").split("."), a ?? "", v ?? "");
  const sources = join(dir, `${a}-${v}-sources`);
  return { jar: join(dir, `${a}-${v}.jar`), sources: existsSync(sources) ? sources : undefined };
}

type SourceEntry = { url?: string; commit?: string };
async function sourceEntry(slug: string): Promise<SourceEntry> {
  try {
    const raw = JSON.parse(await readFile(join(REPO_ROOT, "curation", "sources.json"), "utf8")) as {
      languages?: Record<string, { codebases?: { slug: string; url?: string; commit?: string }[] }>;
    };
    const cb = raw.languages?.["kotlin"]?.codebases?.find((c) => c.slug === slug);
    return { url: cb?.url, commit: cb?.commit };
  } catch {
    return {};
  }
}

/* -------------------------------- extractor ------------------------------ */

export type KotlinExtractStats = {
  compilations: number;
  artifacts: number;
  artifactsWithSources: number;
  seconds: number;
  bytes: number;
  kintel: Record<string, number>;
};
/** The last extraction's numbers (for cost reports). */
export let lastKotlinExtractStats: KotlinExtractStats | undefined;

export const kotlinIntelExtractor: IntelExtractor & {  /** the language's `deps.sh clone` phase, run in-process (types.ts
   *  `prepareClone`); the descriptive form lives in `deps` above */
  prepareClone(clone: string, log?: (s: string) => void): Promise<void>;
  /** the kotlin-language-server oracle over the Kotlin eval lines */
  runTruth(opts: { out: string; corpus?: string; clones?: string }): Promise<void>;
} = {
  id: "kintel",
  tier: "precise",
  deps: { script: DEPS_SH },
  truth: { script: "ctx-eval/truth-kotlin.mjs", languages: ["kotlin"] },
  async probe() {
    return (await probeKotlinToolchain()).tool;
  },
  async extract(input: IntelExtractInput) {
    const { inputDir, slug, files, log } = input;
    const tc = await probeKotlinToolchain();
    const root = resolve(inputDir);
    const lock = await readLock(slug);
    const src = await sourceEntry(slug);
    const served = files.filter((f) => f.endsWith(".kt"));
    const artifacts: Record<string, { jar: string; sources: string | null }> = {};
    let withSources = 0;
    for (const coord of Object.keys(lock.artifacts).sort()) {
      const p = artifactPaths(tc.m2, coord);
      if (!existsSync(p.jar)) {
        throw new Error(
          `artifact ${coord} is not mirrored at ${p.jar} — run \`bash ${DEPS_SH.replace(`${REPO_ROOT}/`, "")} clone ${root}\``,
        );
      }
      if (p.sources !== undefined) {
        withSources++;
      }
      artifacts[coord] = { jar: p.jar, sources: p.sources ?? null };
    }
    const compilations = lock.compilations
      .filter((c) => c.platform === "jvm" || c.platform === "androidJvm")
      .map((c) => ({
        id: c.id,
        sourceRoots: c.sourceRoots.filter((r) => existsSync(join(root, r))),
        friends: c.friends,
        projects: c.projects,
        libs: c.libs,
      }))
      .filter((c) => c.sourceRoots.length > 0);
    const config = {
      repoRoot: root,
      repoUrl: src.url ?? null,
      commit: src.commit ?? null,
      jdkHome: tc.jdkHome,
      jdkVersion: tc.jdkVersion,
      files: served,
      compilations,
      artifacts,
    };
    const scratch = mkdtempSync(join(tmpdir(), "kintel-"));
    const configPath = join(scratch, "config.json");
    const outPath = join(scratch, "out.json");
    let out: RawOut;
    let bytes = 0;
    const t0 = Date.now();
    try {
      await writeFile(configPath, `${JSON.stringify(config, null, 1)}\n`);
      const replay = process.env["INTEL_KOTLIN_RAW"];
      if (replay !== undefined && replay !== "") {
        out = JSON.parse(await readFile(replay, "utf8")) as RawOut;
        bytes = statSync(replay).size;
        log(`[kintel] replay ${replay}: ${out.files.length} file(s), ${Object.keys(out.symbols).length} symbol(s)`);
      } else {
        const xmx = process.env["KINTEL_XMX"] ?? "4g";
        log(
          `[kintel] ${compilations.length} compilation(s), ${Object.keys(artifacts).length} artifact(s) (${withSources} with sources), ${served.length} served .kt file(s)`,
        );
        let stderr = "";
        try {
          const r = await execFile(
            join(tc.jdkHome, "bin", "java"),
            [`-Xmx${xmx}`, "-Djava.awt.headless=true", "-cp", `${tc.kintelJar}:${tc.analysisJar}`, "KintelKt", configPath, outPath],
            { cwd: root, timeout: THIRTY_MINUTES, maxBuffer: 64 * 1024 * 1024, env: { ...process.env, JAVA_HOME: tc.jdkHome } },
          );
          stderr = r.stderr;
        } catch (e) {
          const err = e as { code?: number | string; stderr?: string; message?: string };
          const detail = (err.stderr ?? "").length > 0 ? err.stderr ?? "" : (err.message ?? "");
          throw new Error(`kintel failed (exit ${String(err.code)}): ${detail.trim().split("\n").slice(-12).join("\n")}`);
        }
        const summary = stderr.split("\n").filter((l) => l.startsWith("kintel:")).slice(-3);
        for (const l of summary) {
          log(`[kintel] ${l}`);
        }
        out = JSON.parse(await readFile(outPath, "utf8")) as RawOut;
        bytes = statSync(outPath).size;
      }
    } finally {
      if (process.env["INTEL_KOTLIN_KEEP"] === undefined) {
        rmSync(scratch, { recursive: true, force: true });
      } else {
        log(`[kintel] kept ${scratch}`);
      }
    }
    lastKotlinExtractStats = {
      compilations: compilations.length,
      artifacts: Object.keys(artifacts).length,
      artifactsWithSources: withSources,
      seconds: (Date.now() - t0) / 1000,
      bytes,
      kintel: out.stats,
    };
    log(
      `[kintel] ${out.files.length} file(s), ${Object.keys(out.symbols).length} symbol(s), ${(bytes / 1e6).toFixed(1)} MB in ${lastKotlinExtractStats.seconds.toFixed(1)}s; resolved ${out.stats["resolved"] ?? 0}/${out.stats["refs"] ?? 0} refs`,
    );
    // records: per-file tables + one global lookup (memoised conversion)
    const converted = new Map<string, IntelSymbol>();
    const lookup = (id: string): IntelSymbol | undefined => {
      const known = converted.get(id);
      if (known !== undefined) {
        return known;
      }
      const raw = out.symbols[id];
      if (raw === undefined) {
        return undefined;
      }
      const sym = toIntelSymbol(raw);
      converted.set(id, sym);
      return sym;
    };
    const records = new Map<string, IntelFileRecords>();
    for (const f of out.files) {
      const path = f.path;
      const symbols = new Map<string, IntelSymbol>();
      for (const o of f.occurrences) {
        const s = lookup(o.sym);
        if (s !== undefined) {
          symbols.set(o.sym, s);
        }
      }
      for (const e of f.enclosing) {
        const s = lookup(e.sym);
        if (s !== undefined) {
          symbols.set(e.sym, s);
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
    const missing = served.filter((f) => !records.has(f));
    if (missing.length > 0) {
      log(
        `[kintel] ${missing.length} served .kt file(s) belong to no locked JVM compilation (no sidecar): ${missing.slice(0, 8).join(" ")}${missing.length > 8 ? " …" : ""}`,
      );
    }
    return { records, shared: new Map<string, IntelSymbol>() };
  },
  async prepareClone(clone, log = (s) => console.log(s)) {
    const env = { ...process.env, INTEL_TOOLS: intelToolsDir() };
    const { stdout, stderr } = await execFile("bash", [DEPS_SH, "clone", resolve(clone)], {
      env,
      timeout: THIRTY_MINUTES,
      maxBuffer: 64 * 1024 * 1024,
    });
    log(`${stdout}${stderr}`.trim());
  },
  async runTruth({ out, corpus, clones }) {
    const script = join(REPO_ROOT, "frontend", "scripts", "ctx-eval", "truth-kotlin.mjs");
    const args = [script, `--out=${out}`];
    if (corpus !== undefined) {
      args.push(`--corpus=${corpus}`);
    }
    if (clones !== undefined) {
      args.push(`--clones=${clones}`);
    }
    const { stdout } = await execFile(process.execPath, args, {
      cwd: join(REPO_ROOT, "frontend"),
      timeout: THIRTY_MINUTES,
      maxBuffer: 64 * 1024 * 1024,
    });
    console.log(stdout.trim().split("\n").slice(-3).join("\n"));
  },
};
