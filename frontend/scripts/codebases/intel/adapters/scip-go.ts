// SPDX-License-Identifier: AGPL-3.0-only
/**
 * Precise Go intel extractor: scip-go over the clone (every nested Go module),
 * PLUS the same indexer over the referenced standard-library packages
 * (GOROOT/src) and the referenced dependency modules (GOMODCACHE), so that
 * stdlib/external symbols carry signature + doc. All runs are joined by the
 * SCIP symbol string, which scip-go makes identical for producer and consumer
 * (`scip-go gomod github.com/golang/go/src go1.27.0 fmt/Errorf().`,
 * `scip-go gomod github.com/charmbracelet/x/term v0.2.2 …/Restore().`).
 *
 * Pipeline (all deterministic, no network once `go mod download` has run):
 *  1. modules = every go.mod in the clone (vendor/testdata skipped), sorted.
 *     Per module: `go mod download` + `scip-go index` with GOFLAGS
 *     `-mod=mod -modfile=<cache copy of go.mod>` so a stale go.sum at the
 *     pinned SHA never rewrites the clone; `--module-version=<commit>`;
 *     document paths re-prefixed with the module dir (`examples/…`).
 *  2. Referenced externals are derived from the occurrences of the SERVED
 *     files: stdlib import paths → one `scip-go index ./fmt ./os …` run in
 *     GOROOT/src (`--module-version=<go version>`); dependency modules →
 *     one run each in their module-cache dir with `--module-version` equal to
 *     the version string scip-go wrote into the consumer's symbols (the
 *     12-char hash of a pseudo-version, `vX.Y.Z` otherwise).
 *  3. Predeclared identifiers (`error`, `nil`, `len`, `append`, `string`…) get
 *     no scip-go occurrence; identifier tokens with a predeclared name and no
 *     occurrence are resolved to `builtin` with signature + doc from
 *     `go doc builtin.<name>` (the pinned toolchain's own text).
 *  4. Everything is merged into one SCIP index and imported by the shared
 *     importer; the records are then refined from the source: import specs
 *     (role `import`, quoted path covered), call vs. value (`(` lookahead),
 *     parameters (declaration inside a `func` signature), package identifiers
 *     named as used in the file, `pkg.Name` qualified names for externals.
 *
 * Machine-specific documents (cgo output under GOCACHE, reported with a
 * `../` path) are dropped; per-document symbol order (which scip-go permutes
 * between runs) never reaches the output because everything is keyed by
 * symbol string and re-sorted by the join.
 */
import { execFile as execFileCb } from "node:child_process";
import {
  copyFileSync,
  existsSync,
  mkdirSync,
  readdirSync,
  readFileSync,
  rmSync,
  statSync,
} from "node:fs";
import { dirname, join, relative, resolve } from "node:path";
import { parseFile } from "../../tokenize";
import { enrichGoRecords } from "./go-enrich";
import { GO_PREDECLARED_TYPES } from "./go-structure";
import { fileURLToPath } from "node:url";
import { promisify } from "node:util";
import type {
  CodeIntelKind,
  CodeIntelRole,
} from "@monkeytype/schemas/codebases";
import {
  importScipIndex,
  normalizeScipJson,
  parseScipSymbol,
  scipNamespace,
  scipQualifiedName,
  versionOf,
  type ScipAdapter,
  type ScipDocument,
  type ScipPrintIndex,
  type ScipSymbolInformation,
} from "../scip";
import type {
  IntelExtractInput,
  IntelExtractor,
  IntelFileRecords,
  IntelOccurrence,
  IntelSymbol,
} from "../types";

/** SCIP symbol id of a predeclared identifier (kind decides the suffix). */
export function builtinSymbolId(
  goVersion: string,
  name: string,
  kind: CodeIntelKind,
): string {
  const suffix =
    kind === "function"
      ? "()."
      : kind === "type" || kind === "interface"
        ? "#"
        : ".";
  return `${SCIP_GO_SCHEME} ${GO_STD_PACKAGE} ${goVersion} ${BUILTIN_PKG}/${name}${suffix}`;
}

const execFile = promisify(execFileCb);

/** scip-go's package name for the standard library (fixed in scip-go). */
export const GO_STD_PACKAGE = "github.com/golang/go/src";
const SCIP_GO_SCHEME = "scip-go gomod";
const BUILTIN_PKG = "builtin";
const SKIP_DIRS = new Set([".git", "vendor", "testdata", "node_modules"]);
const TEN_MINUTES = 10 * 60 * 1000;
const MAX_BUFFER = 256 * 1024 * 1024;
/** Fixed order of GOOS re-index passes for files the host GOOS skips. */
const GOOS_VARIANTS = ["linux", "windows", "freebsd", "solaris", "plan9"];

/** Go predeclared identifiers (spec §Predeclared identifiers). */
export const GO_PREDECLARED = new Set([
  "any",
  "bool",
  "byte",
  "comparable",
  "complex64",
  "complex128",
  "error",
  "float32",
  "float64",
  "int",
  "int8",
  "int16",
  "int32",
  "int64",
  "rune",
  "string",
  "uint",
  "uint8",
  "uint16",
  "uint32",
  "uint64",
  "uintptr",
  "true",
  "false",
  "iota",
  "nil",
  "append",
  "cap",
  "clear",
  "close",
  "complex",
  "copy",
  "delete",
  "imag",
  "len",
  "make",
  "max",
  "min",
  "new",
  "panic",
  "print",
  "println",
  "real",
  "recover",
]);

const GO_KEYWORDS = new Set([
  "break",
  "case",
  "chan",
  "const",
  "continue",
  "default",
  "defer",
  "else",
  "fallthrough",
  "for",
  "func",
  "go",
  "goto",
  "if",
  "import",
  "interface",
  "map",
  "package",
  "range",
  "return",
  "select",
  "struct",
  "switch",
  "type",
  "var",
]);

/* ------------------------------- helpers -------------------------------- */

/** "v0.0.0-20260525132238-948f4557a654" → "948f4557a654"; "v0.2.2" → "v0.2.2".
 *  scip-go writes the pseudo-version's 12-char hash into symbol strings. */
export function scipGoVersionKey(version: string): string {
  const m = /\d{14}-([0-9a-f]{12})$/.exec(version);
  return m?.[1] ?? version;
}

/** Is (line0, col) inside a `func` signature (receiver, params, results)? The
 *  text from the last `func` keyword before the position up to the position
 *  must have an open `(` and no `{` at depth 0. Looks back ≤ 16 lines for
 *  multi-line parameter lists. */
export function isParameterDecl(
  lines: string[],
  line0: number,
  col: number,
): boolean {
  let pre = (lines[line0] ?? "").slice(0, col);
  for (let k = line0 - 1; k >= 0 && k >= line0 - 16; k--) {
    if (/\bfunc\b/.test(pre)) {
      break;
    }
    pre = `${lines[k] ?? ""}\n${pre}`;
  }
  const idx = pre.search(/\bfunc\b(?![\w$])/);
  if (idx < 0) {
    return false;
  }
  // last `func` before the position
  let last = idx;
  const re = /\bfunc\b/g;
  let m: RegExpExecArray | null;
  while ((m = re.exec(pre)) !== null) {
    last = m.index;
  }
  const seg = pre.slice(last);
  let depth = 0;
  for (const ch of seg) {
    if (ch === "(") depth++;
    else if (ch === ")") depth--;
    else if (ch === "{" && depth <= 0) return false;
  }
  return depth > 0;
}

/** Does an identifier ending at `end` on `text` get called? `(` after optional
 *  spaces, or a generic instantiation `[…](`. */
export function isCalled(text: string, end: number): boolean {
  let i = end;
  while (i < text.length && (text[i] === " " || text[i] === "\t")) {
    i++;
  }
  if (text[i] === "(") return true;
  if (text[i] === "[") {
    let depth = 0;
    for (; i < text.length; i++) {
      if (text[i] === "[") {
        depth++;
      } else if (text[i] === "]") {
        depth--;
        if (depth === 0) {
          i++;
          break;
        }
      }
    }
    while (i < text.length && (text[i] === " " || text[i] === "\t")) {
      i++;
    }
    return text[i] === "(";
  }
  return false;
}

/** Is this source line an import spec (`"fmt"`, `uv "github.com/x/y"`,
 *  `import "os"`, `_ "embed"`, `. "math"`)? */
export function isImportSpecLine(text: string): boolean {
  return /^\s*(?:import\s+)?(?:[\w.]+\s+)?"[^"]+"\s*(?:\/\/.*)?$/.test(text);
}

/** Identifier tokens outside comments/strings/runes, excluding selector
 *  members (`x.name`), keywords and struct/call keys (`name:`). */
export function scanIdentifiers(
  source: string,
): { line: number; col: number; text: string }[] {
  const out: { line: number; col: number; text: string }[] = [];
  const lines = source.split("\n");
  let inBlockComment = false;
  let inRawString = false;
  for (let li = 0; li < lines.length; li++) {
    const text = lines[li] ?? "";
    let i = 0;
    while (i < text.length) {
      const ch = text[i] ?? "";
      if (inBlockComment) {
        const e = text.indexOf("*/", i);
        if (e < 0) {
          break;
        }
        inBlockComment = false;
        i = e + 2;
        continue;
      }
      if (inRawString) {
        const e = text.indexOf("`", i);
        if (e < 0) {
          break;
        }
        inRawString = false;
        i = e + 1;
        continue;
      }
      if (ch === "/" && text[i + 1] === "/") {
        break;
      }
      if (ch === "/" && text[i + 1] === "*") {
        inBlockComment = true;
        i += 2;
        continue;
      }
      if (ch === "`") {
        inRawString = true;
        i++;
        continue;
      }
      if (ch === '"' || ch === "'") {
        i++;
        while (i < text.length && text[i] !== ch) {
          if (text[i] === "\\") {
            i++;
          }
          i++;
        }
        i++;
        continue;
      }
      if (/[A-Za-z_]/.test(ch)) {
        let j = i + 1;
        while (j < text.length && /[\w]/.test(text[j] ?? "")) {
          j++;
        }
        const ident = text.slice(i, j);
        const prev = text.slice(0, i).replace(/\s+$/, "");
        const next = text.slice(j).replace(/^\s+/, "");
        const isKey =
          next.startsWith(":") &&
          !next.startsWith(":=") &&
          !/^\s*(case|default)\b/.test(text);
        const isMember = prev.endsWith(".") && !prev.endsWith("...");
        if (!GO_KEYWORDS.has(ident) && !isMember && !isKey) {
          out.push({ line: li, col: i, text: ident });
        }
        i = j;
        continue;
      }
      if (/[0-9]/.test(ch)) {
        let j = i + 1;
        while (j < text.length && /[\w.]/.test(text[j] ?? "")) {
          j++;
        }
        i = j;
        continue;
      }
      i++;
    }
  }
  return out;
}

/** Parse `go doc builtin.<name>` output into signature + doc + kind. */
export function parseGoDoc(
  name: string,
  output: string,
): { signature: string; doc: string[]; kind: CodeIntelKind } | undefined {
  const lines = output.replace(/\r/g, "").split("\n");
  let i = 0;
  while (i < lines.length && (lines[i] ?? "").trim() === "") {
    i++;
  }
  if (/^package\s/.test(lines[i] ?? "")) {
    i++;
  }
  while (i < lines.length && (lines[i] ?? "").trim() === "") {
    i++;
  }
  const sig: string[] = [];
  while (i < lines.length) {
    const l = lines[i] ?? "";
    if (l.trim() === "" || l.startsWith("    ")) {
      break;
    }
    sig.push(l);
    i++;
  }
  if (sig.length === 0) {
    return undefined;
  }
  const doc: string[] = [];
  while (i < lines.length) {
    const l = lines[i] ?? "";
    if (l.trim() === "") {
      if (doc.length > 0) {
        doc.push("");
      }
      i++;
      continue;
    }
    if (!l.startsWith("    ")) {
      break;
    }
    doc.push(l.slice(4).replace(/\s+$/, ""));
    i++;
  }
  while (doc.length > 0 && doc[doc.length - 1] === "") {
    doc.pop();
  }
  const head = sig[0] ?? "";
  const kw = /^(func|type|var|const)\b/.exec(head)?.[1];
  let signature: string;
  if (head.trim().endsWith("(") && sig.length > 1) {
    // grouped decl: pick the member naming `name`
    const member = sig
      .slice(1)
      .find((l) => new RegExp(`^\\s*${name}\\b`).test(l));
    signature = `${kw ?? ""} ${(member ?? "").trim()}`.trim();
  } else {
    signature = sig.join(" ");
  }
  signature = signature
    .replace(/\s*\/\/.*$/, "")
    .replace(/\s+/g, " ")
    .trim();
  let kind: CodeIntelKind = "unknown";
  if (kw === "func") {
    kind = "function";
  } else if (kw === "var") {
    kind = "variable";
  } else if (kw === "const") {
    kind = "constant";
  } else if (kw === "type") {
    kind = /^type \w+ interface\b/.test(signature) ? "interface" : "type";
  }
  return { signature, doc, kind };
}

export function pkgGoDevUrl(
  importPath: string,
  version: string | undefined,
  kind: CodeIntelKind,
  name: string,
  qualifiedName: string | undefined,
): string {
  const base = `https://pkg.go.dev/${importPath}${version === undefined ? "" : `@${version}`}`;
  if (kind === "package") {
    return base;
  }
  if (kind === "field") {
    const owner = qualifiedName?.split(".")[0];
    return owner === undefined ? base : `${base}#${owner}`;
  }
  return `${base}#${qualifiedName ?? name}`;
}

/* ------------------------------ processes ------------------------------- */

type GoModule = {
  path: string;
  version: string | null;
  dir: string | null;
  main?: boolean;
};

async function run(
  cmd: string,
  args: string[],
  opts: {
    cwd: string;
    env?: Record<string, string>;
    timeoutMs?: number;
    maxBuffer?: number;
  },
): Promise<{ stdout: string; stderr: string }> {
  return execFile(cmd, args, {
    cwd: opts.cwd,
    env: { ...process.env, ...opts.env },
    timeout: opts.timeoutMs ?? TEN_MINUTES,
    maxBuffer: opts.maxBuffer ?? MAX_BUFFER,
  });
}

function parseGoListModules(stdout: string): GoModule[] {
  const out: GoModule[] = [];
  let depth = 0;
  let start = -1;
  for (let i = 0; i < stdout.length; i++) {
    const ch = stdout[i];
    if (ch === "{") {
      if (depth === 0) {
        start = i;
      }
      depth++;
    } else if (ch === "}") {
      depth--;
      if (depth === 0 && start >= 0) {
        const o = JSON.parse(stdout.slice(start, i + 1)) as {
          Path: string;
          Version?: string;
          Dir?: string;
          Main?: boolean;
          Replace?: { Path: string; Version?: string; Dir?: string };
        };
        const rep = o.Replace;
        out.push({
          path: o.Path,
          version: rep?.Version ?? o.Version ?? null,
          dir: rep?.Dir ?? o.Dir ?? null,
          ...(o.Main === true ? { main: true } : {}),
        });
        start = -1;
      }
    }
  }
  return out;
}

function findGoModules(root: string): string[] {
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
      if (SKIP_DIRS.has(e) || e.startsWith(".")) {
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

const isMachineSpecific = (rel: string): boolean =>
  rel.startsWith("../") || rel.startsWith("/") || /^[A-Za-z]:[\\/]/.test(rel);

function prefixDocs(index: ScipPrintIndex, prefix: string): ScipDocument[] {
  const out: ScipDocument[] = [];
  for (const d of index.documents ?? []) {
    if (isMachineSpecific(d.relativePath)) {
      continue;
    }
    out.push({
      ...d,
      relativePath:
        prefix === "" ? d.relativePath : `${prefix}/${d.relativePath}`,
    });
  }
  return out;
}

function sanitize(s: string): string {
  return s.replace(/[^\w.@-]+/g, "_");
}

/* ------------------------------ extractor ------------------------------- */

export type ScipGoExtractStats = {
  modules: { dir: string; documents: number; seconds: number }[];
  stdlibPackages: string[];
  stdlibDocuments: number;
  stdlibSeconds: number;
  deps: {
    module: string;
    version: string;
    documents: number;
    seconds: number;
    ok: boolean;
    error?: string;
  }[];
  builtins: string[];
  builtinOccurrences: number;
  externalSymbolsReferenced: number;
  externalSymbolsWithInfo: number;
};

/** Last run's timings/coverage (for the README / results json). */
export let lastScipGoStats: ScipGoExtractStats | undefined;
/** Last run's v2 enrichment coverage. */
export let lastScipGoV2Stats: import("./go-enrich").GoEnrichStats | undefined;

/** `(b []byte) (n int, err error)` — the parameter/return part of a sig. */
function sigTextOf(sig: import("../types").IntelSignature): string {
  const one = (p: import("../types").IntelParam): string =>
    [
      p.name,
      p.type === undefined
        ? undefined
        : `${p.variadic === true ? "..." : ""}${p.type.text}`,
    ]
      .filter((x) => x !== undefined)
      .join(" ");
  const params = `(${sig.params.map(one).join(", ")})`;
  if (sig.returns.length === 0) {
    return params;
  }
  if (sig.returns.length === 1 && sig.returns[0]?.name === undefined) {
    return `${params} ${one(sig.returns[0] ?? {})}`;
  }
  return `${params} (${sig.returns.map(one).join(", ")})`;
}

async function probeVersions(): Promise<{ tool: string; goVersion: string }> {
  const scipGo = (await versionOf("scip-go")).trim();
  const goLine = await versionOf("go", ["version"]);
  const goVersion = /\b(go\d+\.\d+(?:\.\d+)?(?:[a-z]+\d+)?)\b/.exec(
    goLine,
  )?.[1];
  if (goVersion === undefined) {
    throw new Error(`cannot parse \`go version\`: ${goLine}`);
  }
  const scipLine = await versionOf("scip");
  const scip = /\b(v\d[\w.-]*)/.exec(scipLine)?.[1] ?? scipLine;
  if (!/^\d/.test(scipGo)) {
    throw new Error(
      `scip-go not found or unexpected --version output: ${scipGo}`,
    );
  }
  return { tool: `scip-go ${scipGo} / ${goVersion} / scip ${scip}`, goVersion };
}

export const scipGoExtractor: IntelExtractor = {
  id: "scip-go",
  tier: "precise",
  async probe() {
    return (await probeVersions()).tool;
  },
  async extract(
    input: IntelExtractInput,
  ): Promise<Map<string, IntelFileRecords>> {
    const { inputDir, slug, log } = input;
    const { goVersion } = await probeVersions();
    const goEnvBase = { GOTOOLCHAIN: "local", GOFLAGS: "" };
    const goroot = (
      await run("go", ["env", "GOROOT"], { cwd: inputDir, env: goEnvBase })
    ).stdout.trim();
    const commit = (
      await run("git", ["rev-parse", "HEAD"], { cwd: inputDir })
    ).stdout.trim();
    let remote = slug;
    try {
      const url = (
        await run("git", ["remote", "get-url", "origin"], { cwd: inputDir })
      ).stdout.trim();
      remote = url
        .replace(/^https?:\/\//, "")
        .replace(/^git@([^:]+):/, "$1/")
        .replace(/\.git$/, "");
    } catch {
      /* no remote: the slug is a stable stand-in (does not affect symbols) */
    }
    const frontendRoot = resolve(
      dirname(fileURLToPath(import.meta.url)),
      "../../../..",
    );
    const cacheDir = join(frontendRoot, ".cache", "intel", "go", slug);
    rmSync(cacheDir, { recursive: true, force: true });
    mkdirSync(cacheDir, { recursive: true });
    const stats: ScipGoExtractStats = {
      modules: [],
      stdlibPackages: [],
      stdlibDocuments: 0,
      stdlibSeconds: 0,
      deps: [],
      builtins: [],
      builtinOccurrences: 0,
      externalSymbolsReferenced: 0,
      externalSymbolsWithInfo: 0,
    };
    lastScipGoStats = stats;

    const printIndex = async (file: string): Promise<ScipPrintIndex> => {
      const { stdout } = await run("scip", ["print", "--json", file], {
        cwd: cacheDir,
        maxBuffer: 4 * 1024 * 1024 * 1024 - 1,
      });
      return normalizeScipJson(JSON.parse(stdout));
    };

    /** Index one Go module dir with a cache copy of go.mod/go.sum (the module
     *  itself is never written to). */
    const indexModule = async (
      moduleDir: string,
      key: string,
      args: {
        moduleVersion: string;
        remote: string;
        download: boolean;
        env?: Record<string, string>;
      },
    ): Promise<{ index: ScipPrintIndex; seconds: number }> => {
      const work = join(cacheDir, key);
      mkdirSync(work, { recursive: true });
      copyFileSync(join(moduleDir, "go.mod"), join(work, "go.mod"));
      if (existsSync(join(moduleDir, "go.sum"))) {
        copyFileSync(join(moduleDir, "go.sum"), join(work, "go.sum"));
      }
      const env = {
        ...goEnvBase,
        ...args.env,
        GOFLAGS: `-mod=mod -modfile=${join(work, "go.mod")}`,
      };
      const t0 = Date.now();
      if (args.download) {
        await run("go", ["mod", "download"], { cwd: moduleDir, env });
      }
      const out = join(work, "index.scip");
      await run(
        "scip-go",
        [
          "index",
          `--module-version=${args.moduleVersion}`,
          `--repository-remote=${args.remote}`,
          `--go-version=${goVersion}`,
          "--quiet",
          "-o",
          out,
        ],
        { cwd: moduleDir, env },
      );
      const seconds = (Date.now() - t0) / 1000;
      if (!existsSync(out)) {
        throw new Error(`scip-go produced no ${out}`);
      }
      return { index: await printIndex(out), seconds };
    };

    // 1. the clone's modules
    const served = new Set(input.files);
    const moduleDirs = findGoModules(inputDir);
    if (moduleDirs.length === 0) {
      throw new Error(`[scip-go] no go.mod under ${inputDir}`);
    }
    const corpusDocs: ScipDocument[] = [];
    const externalSymbols: ScipSymbolInformation[] = [];
    /** document relativePath → absolute source path (v2 definition sites) */
    const absPathByDoc = new Map<string, string>();
    const registerDocs = (
      docs: ScipDocument[],
      baseDir: string,
      prefix: string,
    ): void => {
      for (const d of docs) {
        const rel =
          prefix === ""
            ? d.relativePath
            : d.relativePath.slice(prefix.length + 1);
        absPathByDoc.set(d.relativePath, join(baseDir, rel));
      }
    };
    const goListByModule = new Map<string, GoModule[]>();
    for (const dir of moduleDirs) {
      const rel = relative(inputDir, dir).split("\\").join("/");
      const key = `mod-${rel === "" ? "root" : sanitize(rel)}`;
      log(
        `[scip-go] module ${rel === "" ? "." : rel}: go mod download + scip-go index`,
      );
      const { index, seconds } = await indexModule(dir, key, {
        moduleVersion: commit,
        remote,
        download: true,
      });
      const docs = prefixDocs(index, rel);
      registerDocs(docs, inputDir, "");
      corpusDocs.push(...docs);
      externalSymbols.push(...(index.externalSymbols ?? []));
      stats.modules.push({
        dir: rel === "" ? "." : rel,
        documents: docs.length,
        seconds,
      });
      log(`[scip-go]   ${docs.length} document(s) in ${seconds.toFixed(1)}s`);
      const env = {
        ...goEnvBase,
        GOFLAGS: `-mod=mod -modfile=${join(cacheDir, key, "go.mod")}`,
      };
      const { stdout } = await run("go", ["list", "-m", "-json", "all"], {
        cwd: dir,
        env,
      });
      goListByModule.set(rel, parseGoListModules(stdout));
    }

    // 1b. build-tagged files the host GOOS does not compile (tty_windows.go,
    //     termios_bsd.go …): re-index their module under a FIXED list of GOOS
    //     values and keep, per file, the first pass that produced a document.
    const moduleRels = moduleDirs.map((d) =>
      relative(inputDir, d).split("\\").join("/"),
    );
    const moduleOf = (file: string): number => {
      let best = -1;
      let bestLen = -1;
      moduleRels.forEach((rel, i) => {
        if (
          (rel === "" || file.startsWith(`${rel}/`)) &&
          rel.length > bestLen
        ) {
          best = i;
          bestLen = rel.length;
        }
      });
      return best;
    };
    const covered = new Set(corpusDocs.map((d) => d.relativePath));
    let uncovered = input.files.filter((f) => !covered.has(f));
    for (const goos of GOOS_VARIANTS) {
      if (uncovered.length === 0) {
        break;
      }
      const modules = [...new Set(uncovered.map(moduleOf))]
        .filter((i) => i >= 0)
        .sort();
      for (const i of modules) {
        const dir = moduleDirs[i];
        const rel = moduleRels[i];
        if (dir === undefined || rel === undefined) {
          continue;
        }
        const key = `mod-${rel === "" ? "root" : sanitize(rel)}-${goos}`;
        log(
          `[scip-go] module ${rel === "" ? "." : rel} under GOOS=${goos} for ${uncovered.filter((f) => moduleOf(f) === i).length} uncovered file(s)`,
        );
        const { index, seconds } = await indexModule(dir, key, {
          moduleVersion: commit,
          remote,
          download: false,
          env: { GOOS: goos },
        });
        const docs = prefixDocs(index, rel).filter(
          (d) => !covered.has(d.relativePath) && served.has(d.relativePath),
        );
        for (const d of docs) {
          covered.add(d.relativePath);
        }
        registerDocs(docs, inputDir, "");
        corpusDocs.push(...docs);
        stats.modules.push({
          dir: `${rel === "" ? "." : rel} (GOOS=${goos})`,
          documents: docs.length,
          seconds,
        });
        log(
          `[scip-go]   +${docs.length} document(s) in ${seconds.toFixed(1)}s`,
        );
      }
      uncovered = input.files.filter((f) => !covered.has(f));
    }
    if (uncovered.length > 0) {
      log(
        `[scip-go] ${uncovered.length} served file(s) compile under none of the GOOS variants: ${uncovered.join(", ")}`,
      );
    }

    // 2. referenced externals (from the served documents only)
    const stdPkgs = new Set<string>();
    const depKeys = new Map<
      string,
      { packageName: string; versionKey: string }
    >();
    const referenced = new Set<string>();
    for (const d of corpusDocs) {
      if (!served.has(d.relativePath)) {
        continue;
      }
      for (const o of d.occurrences ?? []) {
        const sym = parseScipSymbol(o.symbol);
        if (sym.local || sym.version === commit) {
          continue;
        }
        referenced.add(o.symbol);
        const ns = sym.descriptors[0];
        if (sym.packageName === GO_STD_PACKAGE) {
          if (ns?.kind === "namespace" && ns.name !== "" && ns.name !== "C") {
            stdPkgs.add(ns.name);
          }
        } else if (sym.packageName !== "") {
          depKeys.set(`${sym.packageName}@${sym.version}`, {
            packageName: sym.packageName,
            versionKey: sym.version,
          });
        }
      }
    }
    stats.externalSymbolsReferenced = referenced.size;

    // 2a. stdlib
    const extDocs: ScipDocument[] = [];
    const stdSrc = join(goroot, "src");
    const stdList = [...stdPkgs].sort().filter((p) => {
      const ok = existsSync(join(stdSrc, p));
      if (!ok) {
        log(`[scip-go] stdlib package ${p} not under ${stdSrc} — skipped`);
      }
      return ok;
    });
    stats.stdlibPackages = stdList;
    if (stdList.length > 0) {
      log(
        `[scip-go] stdlib: scip-go index ${stdList.length} package(s) in ${stdSrc}`,
      );
      const out = join(cacheDir, "std.scip");
      const t0 = Date.now();
      await run(
        "scip-go",
        [
          "index",
          `--module-version=${goVersion}`,
          `--go-version=${goVersion}`,
          "--repository-remote=github.com/golang/go",
          "--skip-tests",
          "--quiet",
          "-o",
          out,
          ...stdList.map((p) => `./${p}`),
        ],
        { cwd: stdSrc, env: goEnvBase },
      );
      stats.stdlibSeconds = (Date.now() - t0) / 1000;
      const index = await printIndex(out);
      const docs = prefixDocs(index, "");
      registerDocs(docs, stdSrc, "");
      stats.stdlibDocuments = docs.length;
      extDocs.push(...docs);
      log(
        `[scip-go]   ${docs.length} document(s) in ${stats.stdlibSeconds.toFixed(1)}s`,
      );
    }

    // 2b. dependencies from the module cache
    const depDirs = new Map<
      string,
      { path: string; version: string; dir: string }
    >();
    for (const mods of goListByModule.values()) {
      for (const m of mods) {
        if (m.main === true || m.version === null || m.dir === null) {
          continue;
        }
        const key = `${m.path}@${scipGoVersionKey(m.version)}`;
        if (!depDirs.has(key)) {
          depDirs.set(key, { path: m.path, version: m.version, dir: m.dir });
        }
      }
    }
    const fullVersionByKey = new Map<string, string>();
    for (const key of [...depKeys.keys()].sort()) {
      const dep = depDirs.get(key);
      const ref = depKeys.get(key);
      if (dep === undefined || ref === undefined) {
        log(
          `[scip-go] dependency ${key} is not in any module's build list — occurrence-only`,
        );
        stats.deps.push({
          module: key,
          version: "",
          documents: 0,
          seconds: 0,
          ok: false,
          error: "not in build list",
        });
        continue;
      }
      fullVersionByKey.set(key, dep.version);
      if (!existsSync(join(dep.dir, "go.mod"))) {
        log(
          `[scip-go] dependency ${key} has no go.mod in ${dep.dir} — occurrence-only`,
        );
        stats.deps.push({
          module: dep.path,
          version: dep.version,
          documents: 0,
          seconds: 0,
          ok: false,
          error: "no go.mod",
        });
        continue;
      }
      log(`[scip-go] dependency ${dep.path}@${dep.version}: scip-go index`);
      try {
        const { index, seconds } = await indexModule(
          dep.dir,
          `dep-${sanitize(key)}`,
          {
            moduleVersion: ref.versionKey,
            remote: dep.path,
            download: true,
          },
        );
        const docs = prefixDocs(index, `${dep.path}@${dep.version}`);
        registerDocs(docs, dep.dir, `${dep.path}@${dep.version}`);
        extDocs.push(...docs);
        stats.deps.push({
          module: dep.path,
          version: dep.version,
          documents: docs.length,
          seconds,
          ok: true,
        });
        log(`[scip-go]   ${docs.length} document(s) in ${seconds.toFixed(1)}s`);
      } catch (e) {
        const firstLine =
          e instanceof Error ? e.message.split("\n")[0] : undefined;
        const msg = firstLine ?? (e instanceof Error ? e.message : String(e));
        log(`[scip-go]   FAILED (${msg}) — occurrence-only`);
        stats.deps.push({
          module: dep.path,
          version: dep.version,
          documents: 0,
          seconds: 0,
          ok: false,
          error: msg,
        });
      }
    }

    // 3. merge + import. scip-go writes an interface's method specification
    //    as a term (`Iface#Method.`, kind MethodSpecification) but every call
    //    site as a method (`Iface#Method().`): unify on the method form.
    const merged: ScipPrintIndex = {
      documents: [...corpusDocs, ...extDocs],
      externalSymbols,
    };
    const specToMethod = new Map<string, string>();
    for (const d of merged.documents ?? []) {
      for (const s of d.symbols ?? []) {
        if (
          (s.kind === 67 || s.kind === "MethodSpecification") &&
          /#[^#./()]+\.$/.test(s.symbol)
        ) {
          specToMethod.set(s.symbol, `${s.symbol.slice(0, -1)}().`);
        }
      }
    }
    if (specToMethod.size > 0) {
      for (const d of merged.documents ?? []) {
        for (const s of d.symbols ?? []) {
          s.symbol = specToMethod.get(s.symbol) ?? s.symbol;
        }
        for (const o of d.occurrences ?? []) {
          o.symbol = specToMethod.get(o.symbol) ?? o.symbol;
        }
      }
    }
    const infoSet = new Set<string>();
    for (const d of merged.documents ?? []) {
      for (const s of d.symbols ?? []) {
        infoSet.add(s.symbol);
      }
    }
    stats.externalSymbolsWithInfo = [...referenced].filter((s) =>
      infoSet.has(s),
    ).length;
    log(
      `[scip-go] ${stats.externalSymbolsWithInfo}/${stats.externalSymbolsReferenced} referenced stdlib/dependency symbol(s) carry signature+doc`,
    );

    const sources = new Map<string, string | undefined>();
    const readSource = (rel: string): string | undefined => {
      if (!sources.has(rel)) {
        const p = join(inputDir, rel);
        sources.set(rel, existsSync(p) ? readFileSync(p, "utf8") : undefined);
      }
      return sources.get(rel);
    };
    const adapter: ScipAdapter = {
      id: "scip-go",
      probe: async () => (await probeVersions()).tool,
      indexer: () => ({ cmd: "scip-go", args: [] }),
      classify(sym, ctx) {
        const ns = scipNamespace(sym);
        if (sym.version === commit) {
          return { where: "corpus", pkg: ns, module: sym.packageName };
        }
        const q = scipQualifiedName(sym);
        if (sym.packageName === GO_STD_PACKAGE) {
          return {
            where: "stdlib",
            path: ctx.definedIn ?? ns,
            pkg: ns,
            version: sym.version,
            url: pkgGoDevUrl(ns, undefined, ctx.kind, ctx.name, q),
            module: "std",
          };
        }
        const full =
          fullVersionByKey.get(`${sym.packageName}@${sym.version}`) ??
          sym.version;
        return {
          where: "external",
          path: ctx.definedIn ?? `${sym.packageName}@${full}`,
          pkg: ns,
          version: full,
          url: pkgGoDevUrl(ns, full, ctx.kind, ctx.name, q),
          module: sym.packageName,
        };
      },
      defaultPositionEncoding: "utf8",
    };
    const { records, stats: importStats } = importScipIndex(merged, {
      adapter,
      files: served,
      readSource,
      log,
    });
    log(
      `[scip-go] imported ${importStats.documents} document(s), ${importStats.occurrences} occurrence(s), ${importStats.symbols} symbol(s)`,
    );

    // 4. source-driven refinement
    const builtinNames = new Set<string>();
    const pendingBuiltins: {
      rel: string;
      line: number;
      col: number;
      text: string;
    }[] = [];
    for (const [rel, rec] of records) {
      const source = readSource(rel);
      if (source === undefined) {
        continue;
      }
      const lines = source.split("\n");
      refineRecords(rec, lines);
      const coveredCols = new Set(
        rec.occurrences.map((o) => `${o.line}:${o.col}`),
      );
      for (const id of scanIdentifiers(source)) {
        if (
          !GO_PREDECLARED.has(id.text) ||
          coveredCols.has(`${id.line}:${id.col}`)
        ) {
          continue;
        }
        builtinNames.add(id.text);
        pendingBuiltins.push({ rel, ...id });
      }
    }
    // 5. v2 structure: signatures / type shapes / members / declared types
    //    from the definition sites + the merged symbol table (go-enrich.ts)
    const builtinSource = readFileSync(
      join(goroot, "src", BUILTIN_PKG, "builtin.go"),
      "utf8",
    );
    const enriched = enrichGoRecords({
      index: merged,
      records,
      absPathOf: (rel) => absPathByDoc.get(rel),
      adapter,
      builtinId: (name) => builtinSymbolId(goVersion, name, "type"),
      parse: (src) => parseFile("go", src),
      builtinSource,
      log,
    });
    lastScipGoV2Stats = enriched.stats;
    for (const name of enriched.stats.builtinTypes) {
      builtinNames.add(name);
    }

    // builtins: signature + doc from the pinned toolchain's `go doc`
    const builtinSymbols = new Map<string, IntelSymbol>();
    for (const name of [...builtinNames].sort()) {
      const { stdout } = await run("go", ["doc", `${BUILTIN_PKG}.${name}`], {
        cwd: inputDir,
        env: goEnvBase,
      });
      const parsed = parseGoDoc(name, stdout);
      if (parsed === undefined) {
        log(`[scip-go] go doc builtin.${name}: unparsable — skipped`);
        continue;
      }
      const id = builtinSymbolId(goVersion, name, parsed.kind);
      const sym: IntelSymbol = {
        id,
        kind: parsed.kind,
        name,
        qualifiedName: `${BUILTIN_PKG}.${name}`,
        signature: parsed.signature,
        ...(parsed.doc.length > 0 ? { doc: parsed.doc } : {}),
        def: {
          where: "stdlib",
          path: `${BUILTIN_PKG}/${BUILTIN_PKG}.go`,
          pkg: BUILTIN_PKG,
          version: goVersion,
          url: `https://pkg.go.dev/${BUILTIN_PKG}#${name}`,
          module: "std",
        },
        tier: "precise",
        exported: true,
      };
      const typeInfo = GO_PREDECLARED_TYPES.has(name)
        ? enriched.builtinTypeInfos.get(name)
        : undefined;
      if (typeInfo !== undefined) {
        // interface methods of a builtin (error.Error) get a synthetic,
        // drillable method symbol of their own
        const members = typeInfo.members.map((m) => {
          if (m.kind !== "method" || m.sig === undefined) {
            return m;
          }
          const mid = `${SCIP_GO_SCHEME} ${GO_STD_PACKAGE} ${goVersion} ${BUILTIN_PKG}/${name}#${m.name}().`;
          const recv = { type: { text: name, symbol: id } };
          enriched.canonical.set(mid, {
            id: mid,
            kind: "method",
            name: m.name,
            qualifiedName: `${name}.${m.name}`,
            signature: `func (${name}).${m.name}${sigTextOf(m.sig)}`,
            def: { ...sym.def },
            tier: "precise",
            sig: { ...m.sig, receiver: recv },
            exported: true,
          });
          return { ...m, symbol: mid };
        });
        sym.type = { ...typeInfo, members };
      }
      builtinSymbols.set(name, sym);
      enriched.canonical.set(id, sym);
    }
    stats.builtins = [...builtinSymbols.keys()];
    for (const b of pendingBuiltins) {
      const sym = builtinSymbols.get(b.text);
      const rec = records.get(b.rel);
      if (sym === undefined || rec === undefined) {
        continue;
      }
      if (!rec.symbols.has(sym.id)) {
        rec.symbols.set(sym.id, sym);
      }
      const text = readSource(b.rel)?.split("\n")[b.line] ?? "";
      const role: CodeIntelRole =
        sym.kind === "function"
          ? isCalled(text, b.col + b.text.length)
            ? "call"
            : "ref"
          : sym.kind === "type" || sym.kind === "interface"
            ? "type"
            : "ref";
      rec.occurrences.push({
        line: b.line,
        col: b.col,
        length: b.text.length,
        symbolId: sym.id,
        role,
      });
      stats.builtinOccurrences++;
    }
    log(
      `[scip-go] builtins: ${stats.builtins.length} predeclared identifier(s) documented from \`go doc\`, ${stats.builtinOccurrences} occurrence(s)`,
    );
    return records;
  },
};

/** Import specs, call-vs-value, parameters, package names, qualified names. */
export function refineRecords(rec: IntelFileRecords, lines: string[]): void {
  const occurrences: IntelOccurrence[] = [];
  const importSymbols = new Map<string, IntelSymbol>();
  const packageNameFromCode = new Map<string, string>();
  // pass 1: names packages get in this file (first non-import use, source order)
  const sorted = [...rec.occurrences].sort(
    (a, b) => a.line - b.line || a.col - b.col,
  );
  for (const o of sorted) {
    const sym = rec.symbols.get(o.symbolId);
    if (sym === undefined || sym.kind !== "package") {
      continue;
    }
    const text = lines[o.line] ?? "";
    if (isImportSpecLine(text)) {
      continue;
    }
    if (!packageNameFromCode.has(o.symbolId)) {
      packageNameFromCode.set(o.symbolId, text.slice(o.col, o.col + o.length));
    }
  }
  for (const [id, sym] of rec.symbols) {
    if (sym.kind === "package") {
      const importPath = sym.def.pkg ?? sym.name;
      const used =
        packageNameFromCode.get(id) ?? importPath.split("/").pop() ?? sym.name;
      sym.name = used;
      sym.qualifiedName = importPath;
      sym.signature = `package ${used}`; // gopls hover form; the import path is the qualifiedName
      continue;
    }
    if (sym.def.where !== "corpus" && sym.qualifiedName === undefined) {
      const pkgLast = (sym.def.pkg ?? "").split("/").pop();
      if (pkgLast !== undefined && pkgLast !== "") {
        sym.qualifiedName = `${pkgLast}.${sym.name}`;
      }
    }
  }
  // pass 2: occurrences
  for (const o of sorted) {
    const sym = rec.symbols.get(o.symbolId);
    if (sym === undefined) {
      occurrences.push(o);
      continue;
    }
    const text = lines[o.line] ?? "";
    const end = o.col + o.length;
    let occ: IntelOccurrence = { ...o };
    if (
      text[o.col - 1] === '"' &&
      text[end] === '"' &&
      sym.kind === "package"
    ) {
      // the quoted import path: cover the quotes; a path that does not end
      // with the identifier used in code gets its own import-spec symbol
      occ = { ...o, col: o.col - 1, length: o.length + 2, role: "import" };
      const importPath = text.slice(o.col, end);
      if (!(importPath === sym.name || importPath.endsWith(`/${sym.name}`))) {
        const importId = `import:${sym.id}`;
        if (!importSymbols.has(importId)) {
          importSymbols.set(importId, {
            ...sym,
            id: importId,
            name: importPath,
            qualifiedName: importPath,
          });
        }
        occ.symbolId = importId;
      }
    } else if (sym.kind === "package" && isImportSpecLine(text)) {
      occ = { ...o, role: "import" };
    } else if (o.role === "call" && !isCalled(text, end)) {
      occ = { ...o, role: "ref" };
    } else if (
      o.role === "def" &&
      sym.id.startsWith("local:") &&
      sym.kind === "variable"
    ) {
      if (isParameterDecl(lines, o.line, o.col)) {
        sym.kind = "parameter";
      }
    }
    occurrences.push(occ);
  }
  for (const [id, sym] of importSymbols) {
    rec.symbols.set(id, sym);
  }
  rec.occurrences = occurrences;
}
