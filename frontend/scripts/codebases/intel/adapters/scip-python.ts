// SPDX-License-Identifier: AGPL-3.0-only
/**
 * Python precise-tier extractor: scip-python (pyright-based) over the clone,
 * run inside the venv that has the project installed (`pip install -e .`), plus
 * a deterministic reprocessing of the DEPENDENCIES: every stdlib/site-packages
 * symbol the corpus references is described by `adapters/pyintel.py` under the
 * same pinned interpreter (`inspect.signature`, first docstring paragraph,
 * defining file/line relative to the stdlib / site-packages root).
 *
 * What scip-python gives (0.6.6, verified on httpx):
 *  - occurrences with UTF-16 columns; `symbol_roles` 1 = definition (with
 *    `enclosing_range` on functions/classes), 8 = read; the Import bit is never
 *    set → import lines are recognised from the source;
 *  - SymbolInformation with `documentation[0]` = a fenced ```python hover
 *    (`def f(...) -> T:`, `class C(Base):`, `(class) X`, `(function) def …`,
 *    `(variable) x: T`, or a bare type for locals/variables) and
 *    `documentation[1]` = the docstring; `signature_documentation` is never
 *    set; no `kind` field;
 *  - stdlib symbols are `python-stdlib 3.11` (bundled typeshed) — the venv's
 *    real version is recorded in `tool`/`def.version`;
 *  - site-packages classes reached through a re-export (`httpcore.Request`)
 *    get the PROJECT's package head (`httpx <sha> \`httpcore._models\`/Request#`)
 *    — classified by the module's top-level package against the venv's
 *    installed distributions, not by the head;
 *  - relative imports produce module symbols without the package prefix
 *    (`_client/__init__:`) that are resolved against the corpus file set
 *    relative to the importing file's package (walking up).
 *
 * Environment: `INTEL_PY_VENV` (else `<clone>/.venv`) must point at the venv;
 * `scip-python` and `scip` on PATH (`INTEL_SCIP_PYTHON` overrides the binary);
 * `INTEL_WORK_DIR` (else a temp dir) receives index.scip and the helper i/o.
 */
import { execFile as execFileCb, execFileSync } from "node:child_process";
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { promisify } from "node:util";
import type {
  CodeIntelKind,
  CodeIntelRole,
} from "@monkeytype/schemas/codebases";
import {
  importScipIndex,
  normalizeScipPrintJson,
  parseScipSymbol,
  scipNamespace,
  versionOf,
  type ParsedScipSymbol,
  type ScipAdapter,
  type ScipDefClass,
  type ScipPrintIndex,
  type ScipSymbolInformation,
} from "../scip";
import type {
  IntelExtractInput,
  IntelExtractor,
  IntelExtractResult,
  IntelFileRecords,
  IntelSymbol,
} from "../types";
import {
  buildStructure,
  type PyDescribeEntry,
  type PyDescribeV2,
} from "./py-structure";

const execFile = promisify(execFileCb);
const HERE = dirname(fileURLToPath(import.meta.url));
const HELPER = join(HERE, "pyintel.py");
const ONE_HOUR_MS = 60 * 60 * 1000;

/* ------------------------------ environment ------------------------------ */

export type PyEnvInfo = {
  /** public names of the `builtins` module (scip-python emits unresolved
   *  builtins such as `chr`/`setattr` as definition-less locals) */
  builtins: string[];
  /** sys.stdlib_module_names */
  stdlibModules: string[];
  python: string;
  stdlibDir: string;
  sitePackages: string;
  /** top-level module → distributions providing it */
  dists: Record<string, string[]>;
  /** distribution → version */
  versions: Record<string, string>;
};

function venvDir(inputDir?: string): string {
  const fromEnv = process.env["INTEL_PY_VENV"];
  if (fromEnv !== undefined && fromEnv.length > 0) return resolve(fromEnv);
  if (inputDir !== undefined && existsSync(join(inputDir, ".venv"))) {
    return join(inputDir, ".venv");
  }
  throw new Error(
    "scip-python: no venv — set INTEL_PY_VENV to the venv with the project installed (pip install -e .) or create <clone>/.venv",
  );
}

function venvPython(venv: string): string {
  const p = join(venv, "bin", "python");
  if (!existsSync(p)) throw new Error(`scip-python: ${p} not found`);
  return p;
}

function scipPythonBin(): string {
  return process.env["INTEL_SCIP_PYTHON"] ?? "scip-python";
}

export function readPyEnv(python: string): PyEnvInfo {
  const out = execFileSync(python, [HELPER, "env"], {
    encoding: "utf8",
    timeout: 60_000,
  });
  return JSON.parse(out) as PyEnvInfo;
}

/* --------------------------- symbol → python name ------------------------ */

export type PyName = {
  /** dotted module ("typing", "httpcore._models") */
  module: string;
  /** "Request.headers", "" for the module itself */
  qualname: string;
  /** parameter name when the symbol is a parameter descriptor */
  param?: string;
  /** the symbol with the parameter descriptor stripped (parameters only) */
  parentId?: string;
};

/** SCIP descriptors → (module, qualname[, param]). Consecutive duplicate
 *  names (`typing/TYPE_CHECKING.TYPE_CHECKING.`) are collapsed. */
export function pyNameOf(
  sym: Exclude<ParsedScipSymbol, { local: true }>,
): PyName | undefined {
  const ns: string[] = [];
  const rest: string[] = [];
  let param: string | undefined;
  for (const d of sym.descriptors) {
    if (d.kind === "namespace") {
      ns.push(d.name);
    } else if (d.kind === "meta") {
      continue;
    } // `__init__:` = the module itself
    else if (d.kind === "parameter") {
      param = d.name;
    } else if (d.kind === "typeParameter") {
      continue;
    } else if (rest[rest.length - 1] !== d.name) {
      rest.push(d.name);
    }
  }
  if (ns.length === 0) return undefined;
  const out: PyName = { module: ns.join("."), qualname: rest.join(".") };
  if (param !== undefined) {
    out.param = param;
    out.parentId = sym.raw.replace(/\(([^()]*)\)$/, "");
  }
  return out;
}

/* -------------------------------- urls ---------------------------------- */

const BUILTIN_TYPES = new Set([
  "str",
  "int",
  "float",
  "bool",
  "bytes",
  "bytearray",
  "memoryview",
  "list",
  "dict",
  "set",
  "frozenset",
  "tuple",
  "range",
  "complex",
  "object",
  "type",
  "slice",
]);
const BUILTIN_CONSTANTS = new Set([
  "True",
  "False",
  "None",
  "NotImplemented",
  "Ellipsis",
  "__debug__",
]);
const PRIVATE_MODULE_DOCS: Record<string, string> = {
  _codecs: "codecs",
  _warnings: "warnings",
  _collections_abc: "collections.abc",
  genericpath: "os.path",
  posixpath: "os.path",
  ntpath: "os.path",
  _io: "io",
  _socket: "socket",
  _ssl: "ssl",
};

/** Deterministic docs.python.org link for a stdlib symbol (best effort: the
 *  page exists for every public module; fragments follow the docs' own
 *  `module.qualname` convention). */
export function stdlibUrl(
  module: string,
  qualname: string,
  kind: CodeIntelKind,
): string {
  const base = "https://docs.python.org/3/library/";
  if (module === "builtins") {
    const head = qualname.split(".")[0] ?? "";
    if (head === "") return `${base}functions.html`;
    if (BUILTIN_CONSTANTS.has(head)) return `${base}constants.html#${head}`;
    if (BUILTIN_TYPES.has(head)) return `${base}stdtypes.html#${qualname}`;
    if (
      /(Error|Exception|Warning)$|^(BaseException|StopIteration|StopAsyncIteration|GeneratorExit|KeyboardInterrupt|SystemExit)$/.test(
        head,
      )
    ) {
      return `${base}exceptions.html#${head}`;
    }
    if (kind === "class" || kind === "type") {
      return `${base}stdtypes.html#${qualname}`;
    }
    return `${base}functions.html#${head}`;
  }
  let page = PRIVATE_MODULE_DOCS[module] ?? module;
  if (page.startsWith("asyncio.")) {
    page = "asyncio";
  } else if (
    page.startsWith("_") &&
    page !== "__future__" &&
    page !== "_thread"
  ) {
    page = page.slice(1);
  }
  return qualname === ""
    ? `${base}${page}.html`
    : `${base}${page}.html#${module}.${qualname}`;
}

/* ----------------------------- hover parsing ----------------------------- */

const FENCE_RE = /^```[\w+-]*\s*\n([\s\S]*?)\n?```\s*$/;
const HOVER_KIND_RE =
  /^\((module|class|function|method|variable|constant|parameter|property|type alias|type)\)\s*/;

export type Hover = {
  /** hover kind hint, e.g. "class", "function", "variable", "property", "module" */
  hint?: string;
  /** the hover body without the "(kind) " prefix; undefined when absent */
  body?: string;
  /** the docstring (documentation[1..]) */
  doc?: string;
};

export function parseHover(info: ScipSymbolInformation | undefined): Hover {
  const docs = info?.documentation ?? [];
  const out: Hover = {};
  const first = docs[0];
  if (first !== undefined) {
    const m = FENCE_RE.exec(first.trim());
    let body = m?.[1] ?? first.trim();
    // decorator lines precede the def in pyright hovers (`@property\ndef …`,
    // `@contextmanager\ndef …`): only @property carries kind information
    let property = false;
    while (/^@\S.*\n/.test(body)) {
      if (/^@property\b/.test(body)) property = true;
      body = body.replace(/^@[^\n]*\n\s*/, "");
    }
    const h = HOVER_KIND_RE.exec(body);
    if (h?.[1] !== undefined) {
      out.hint = h[1];
      body = body.slice(h[0].length);
    } else if (property) {
      out.hint = "property";
    } else if (/^class\b/.test(body)) {
      out.hint = "class";
    } else if (/^(async\s+)?def\b/.test(body)) {
      out.hint = "function";
    }
    out.body = body.trim();
  }
  const rest = docs.slice(1).filter((d) => !FENCE_RE.test(d.trim()));
  if (rest.length > 0) out.doc = rest.join("\n\n");
  return out;
}

/** One-line, IDE-style signature from the hover body. */
export function signatureFromHover(
  body: string,
  name: string,
  kind: CodeIntelKind,
): string {
  let s = body.replace(/\s+/g, " ").trim();
  if (/^(async def|def|class)\b/.test(s)) {
    s = s
      .replace(/\(\s+/g, "(")
      .replace(/\s+\)/g, ")")
      .replace(/,\s*\)/g, ")")
      .replace(/\s*:\s*$/, "");
    return s;
  }
  if (s.startsWith("module ")) return s;
  // `x: T` / `x: T = v` already names the symbol
  if (new RegExp(`^\\*{0,2}${escapeRe(name)}\\s*[:=]`).test(s)) return s;
  // bare type expression (locals, variables, fields): "name: type"
  const type = s.replace(/^builtins\./, "");
  if (kind === "module") return `module ${type}`;
  return `${name}: ${type}`;
}

function escapeRe(s: string): string {
  return s.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
}

const MAX_DOC_LINES = 12;
const MAX_DOC_CHARS = 900;

/** Docstring → dedented lines, first paragraph first, ≤12 lines / ≤900 chars. */
export function docLines(doc: string | undefined): string[] | undefined {
  if (doc === undefined) return undefined;
  const raw = doc.replace(/\r/g, "").split("\n");
  while (raw.length > 0 && /^\s*(-{3,})?\s*$/.test(raw[0] ?? "")) raw.shift();
  while (raw.length > 0 && (raw[raw.length - 1] ?? "").trim() === "") raw.pop();
  if (raw.length === 0) return undefined;
  const indents = raw
    .filter((l) => l.trim() !== "")
    .map((l) => /^\s*/.exec(l)?.[0].length ?? 0);
  const cut = indents.length > 0 ? Math.min(...indents) : 0;
  const lines = raw.map((l) =>
    l.slice(Math.min(cut, /^\s*/.exec(l)?.[0].length ?? 0)).replace(/\s+$/, ""),
  );
  const out: string[] = [];
  let chars = 0;
  for (const l of lines) {
    if (out.length >= MAX_DOC_LINES || chars + l.length > MAX_DOC_CHARS) break;
    out.push(l);
    chars += l.length;
  }
  while (out.length > 0 && out[out.length - 1] === "") out.pop();
  return out.length > 0 ? out : undefined;
}

function kindFromHint(
  hint: string | undefined,
  sym: ParsedScipSymbol,
  fallback: CodeIntelKind,
): CodeIntelKind {
  const inType =
    !sym.local && sym.descriptors[sym.descriptors.length - 2]?.kind === "type";
  switch (hint) {
    case "module":
      return "module";
    case "class":
      return "class";
    case "function":
    case "method":
      return inType ? "method" : "function";
    case "property":
      return "field";
    case "variable":
      return inType ? "field" : "variable";
    case "constant":
      return "constant";
    case "parameter":
      return "parameter";
    case "type alias":
    case "type":
      return "type";
    default:
      return fallback;
  }
}

/* ------------------------------- adapter -------------------------------- */

type ClassifyEnv = {
  projectName: string;
  projectVersion: string;
  env: PyEnvInfo;
  /** first path component of every corpus/package file that is a package */
  corpusPackages: Set<string>;
};

function makeAdapter(cx: ClassifyEnv): ScipAdapter {
  return {
    id: "scip-python",
    probe: probeTools,
    indexer: () => ({ cmd: scipPythonBin(), args: [] }),
    defaultPositionEncoding: "utf16",
    kindOf(_info, sym) {
      if (sym.local) return undefined;
      const last = sym.descriptors[sym.descriptors.length - 1];
      if (last?.kind === "meta" && last.name === "__init__") return "module";
      if (last?.kind === "type") return "class";
      return undefined;
    },
    classify(sym, ctx): ScipDefClass {
      const py = pyNameOf(sym);
      const module = py?.module ?? scipNamespace(sym).replace(/\//g, ".");
      const top = module.split(".")[0] ?? "";
      const qual = py?.qualname ?? "";
      const stdlibByModule =
        sym.packageName === cx.projectName &&
        !cx.corpusPackages.has(top) &&
        cx.env.stdlibModules.includes(top);
      if (sym.packageName === "python-stdlib" || stdlibByModule) {
        return {
          where: "stdlib",
          path: module,
          pkg: module,
          version: `python${cx.env.python}`,
          url: stdlibUrl(module, qual, ctx.kind),
        };
      }
      const extDist = (dist: string, version: string): ScipDefClass => ({
        where: "external",
        path: `${dist}@${version}/${module.replace(/\./g, "/")}.py`,
        pkg: module,
        version,
        url: `https://pypi.org/project/${dist}/${version}/`,
      });
      if (ctx.definedIn !== undefined) return { where: "corpus", pkg: module };
      if (sym.packageName !== cx.projectName) {
        const version = cx.env.versions[sym.packageName] ?? sym.version;
        return extDist(sym.packageName, version);
      }
      // project head, not defined here: a site-packages module reached through
      // a re-export, or a relative module symbol (resolved later).
      if (!cx.corpusPackages.has(top)) {
        const dist = cx.env.dists[top]?.[0];
        if (dist !== undefined) {
          return extDist(dist, cx.env.versions[dist] ?? "");
        }
      }
      return { where: "corpus", pkg: module };
    },
  };
}

async function probeTools(): Promise<string> {
  const sp = await versionOf(scipPythonBin());
  const scip = (await versionOf("scip")).replace(/^scip version\s*/, "");
  let py = "python ?";
  try {
    const venv = venvDir();
    py = (await versionOf(venvPython(venv))).replace(/^Python\s*/, "python ");
  } catch {
    // the venv is per clone; extract() insists on it
  }
  return `scip-python ${sp} (typeshed python-stdlib 3.11) / ${py} / scip ${scip} / pyintel inspect`;
}

/* ----------------------------- post-processing --------------------------- */

/** 0-based lines that belong to an import statement (incl. parenthesised
 *  continuation lines and backslash continuations). */
export function importLines(source: string): Set<number> {
  const out = new Set<number>();
  const lines = source.split("\n");
  let depth = 0;
  let inImport = false;
  for (let i = 0; i < lines.length; i++) {
    const t = lines[i] ?? "";
    if (!inImport && /^\s*(from\s+[\w.]+\s+import\b|import\s+[\w.]+)/.test(t)) {
      inImport = true;
      depth = 0;
    }
    if (!inImport) continue;
    out.add(i);
    for (const ch of t.replace(/#.*$/, "")) {
      if (ch === "(") depth++;
      else if (ch === ")") depth--;
    }
    const continued = /\\\s*$/.test(t);
    if (depth <= 0 && !continued) inImport = false;
  }
  return out;
}

/** Resolve a dotted module to a corpus file: absolute first, then relative to
 *  the importing file's package walking up (`from .._models import` in
 *  httpx/_transports/default.py → httpx/_models.py). */
export function resolveModuleFile(
  dotted: string,
  fromPath: string,
  known: Set<string>,
): string | undefined {
  const rel = dotted.replace(/\./g, "/");
  const tryAt = (dir: string): string | undefined => {
    const p = dir === "" ? rel : `${dir}/${rel}`;
    if (known.has(`${p}.py`)) return `${p}.py`;
    if (known.has(`${p}/__init__.py`)) return `${p}/__init__.py`;
    return undefined;
  };
  const abs = tryAt("");
  if (abs !== undefined) return abs;
  let dir = fromPath.includes("/")
    ? fromPath.slice(0, fromPath.lastIndexOf("/"))
    : "";
  for (;;) {
    const hit = tryAt(dir);
    if (hit !== undefined) return hit;
    if (dir === "") return undefined;
    dir = dir.includes("/") ? dir.slice(0, dir.lastIndexOf("/")) : "";
  }
}

/** Parameter line of a fenced `def` hover: `  method: str,` → `method: str`. */
function paramFromSignature(
  body: string | undefined,
  param: string,
): string | undefined {
  if (body === undefined) return undefined;
  const re = new RegExp(
    `(?:^|[(,]\\s*)(\\*{0,2}${escapeRe(param)}\\s*(?::[^,)=]+)?(?:\\s*=\\s*[^,)]+)?)\\s*[,)]`,
  );
  const m = re.exec(body.replace(/\s+/g, " "));
  return m?.[1]?.trim();
}

/* ------------------------------- extractor ------------------------------- */

export const scipPythonExtractor: IntelExtractor = {
  id: "scip-python",
  tier: "precise",
  probe: probeTools,
  async extract(input: IntelExtractInput): Promise<IntelExtractResult> {
    const venv = venvDir(input.inputDir);
    const python = venvPython(venv);
    const env = readPyEnv(python);
    const work =
      process.env["INTEL_WORK_DIR"] !== undefined &&
      process.env["INTEL_WORK_DIR"] !== ""
        ? resolve(process.env["INTEL_WORK_DIR"], input.language, input.slug)
        : mkdtempSync(join(tmpdir(), "intel-py-"));
    mkdirSync(work, { recursive: true });
    const projectVersion = execFileSync("git", ["rev-parse", "HEAD"], {
      cwd: input.inputDir,
      encoding: "utf8",
    }).trim();
    const projectName = input.slug;
    const indexPath = join(work, "index.scip");

    // 1. scip-python in the venv (it finds site-packages via the `python` on PATH)
    const args = [
      "index",
      ".",
      "--project-name",
      projectName,
      "--project-version",
      projectVersion,
      "--output",
      indexPath,
      "--quiet",
    ];
    input.log(
      `[scip-python] ${scipPythonBin()} ${args.join(" ")} (cwd ${input.inputDir}, venv ${venv})`,
    );
    const t0 = Date.now();
    await execFile(scipPythonBin(), args, {
      cwd: input.inputDir,
      env: {
        ...process.env,
        PATH: `${join(venv, "bin")}:${process.env["PATH"] ?? ""}`,
        VIRTUAL_ENV: venv,
      },
      timeout: ONE_HOUR_MS,
      maxBuffer: 256 * 1024 * 1024,
    });
    input.log(
      `[scip-python] indexer finished in ${((Date.now() - t0) / 1000).toFixed(1)}s`,
    );
    if (!existsSync(indexPath)) {
      throw new Error(`[scip-python] no ${indexPath} produced`);
    }
    const { stdout } = await execFile("scip", ["print", "--json", indexPath], {
      maxBuffer: 4 * 1024 * 1024 * 1024 - 1,
      timeout: 30 * 60 * 1000,
    });
    const index: ScipPrintIndex = normalizeScipPrintJson(JSON.parse(stdout));

    // 2. generic import
    const files = new Set(input.files);
    const corpusPackages = new Set<string>();
    for (const f of files) {
      const top = f.split("/")[0] ?? "";
      if (f.includes("/") && files.has(`${top}/__init__.py`)) {
        corpusPackages.add(top);
      }
    }
    const cx: ClassifyEnv = {
      projectName,
      projectVersion,
      env,
      corpusPackages,
    };
    const adapter = makeAdapter(cx);
    const sources = new Map<string, string>();
    const readSource = (rel: string): string | undefined => {
      let s = sources.get(rel);
      if (s === undefined) {
        const p = join(input.inputDir, rel);
        if (!existsSync(p)) return undefined;
        s = readFileSync(p, "utf8");
        sources.set(rel, s);
      }
      return s;
    };
    const { records, stats } = importScipIndex(index, {
      adapter,
      files,
      readSource,
      log: input.log,
    });
    input.log(
      `[scip-python] imported ${stats.documents} document(s), ${stats.occurrences} occurrence(s), ${stats.symbols} symbol(s)${
        stats.droppedMultiline > 0
          ? `, ${stats.droppedMultiline} multi-line dropped`
          : ""
      }`,
    );

    // SymbolInformation by symbol (non-local) + per-document locals; module
    // definitions (`X/__init__:` at line 1 of its file).
    const infos = new Map<string, ScipSymbolInformation>();
    const docInfos = new Map<string, Map<string, ScipSymbolInformation>>();
    const knownDocs = new Set<string>();
    const moduleDefs = new Map<string, string>(); // dotted module → doc path
    const moduleSymbolIds = new Map<string, string>(); // dotted module → its own `X/__init__:` symbol
    for (const d of index.documents ?? []) {
      knownDocs.add(d.relativePath);
      const mine = new Map<string, ScipSymbolInformation>();
      for (const s of d.symbols ?? []) {
        if (s.symbol.startsWith("local ")) mine.set(s.symbol, s);
        else if (!infos.has(s.symbol)) infos.set(s.symbol, s);
      }
      docInfos.set(d.relativePath, mine);
      for (const o of d.occurrences ?? []) {
        if (((o.symbolRoles ?? 0) & 1) === 0) continue;
        const sym = parseScipSymbol(o.symbol);
        if (sym.local) continue;
        const last = sym.descriptors[sym.descriptors.length - 1];
        if (last?.kind === "meta" && last.name === "__init__") {
          const py = pyNameOf(sym);
          if (py !== undefined && !moduleDefs.has(py.module)) {
            moduleDefs.set(py.module, d.relativePath);
            moduleSymbolIds.set(py.module, o.symbol);
          }
        }
      }
    }
    for (const s of index.externalSymbols ?? []) {
      if (!s.symbol.startsWith("local ") && !infos.has(s.symbol)) {
        infos.set(s.symbol, s);
      }
    }
    const allKnown = new Set([...files, ...knownDocs]);

    // 3. per-record refinement
    const needDescribe = new Map<string, PyDescribeEntry>();
    let misresolved = 0;
    let rebound = 0;
    // top-level corpus definitions by name (for repairing `pkg.Name` references
    // that scip-python 0.6.6 binds to the wrong re-exported symbol)
    const defsByName = new Map<string, Set<string>>();
    for (const d of index.documents ?? []) {
      for (const o of d.occurrences ?? []) {
        if (((o.symbolRoles ?? 0) & 1) === 0 || o.symbol.startsWith("local ")) {
          continue;
        }
        const sym = parseScipSymbol(o.symbol);
        if (sym.local) continue;
        const py = pyNameOf(sym);
        if (
          py === undefined ||
          py.param !== undefined ||
          py.qualname.includes(".") ||
          py.qualname === ""
        ) {
          continue;
        }
        let set = defsByName.get(py.qualname);
        if (set === undefined) defsByName.set(py.qualname, (set = new Set()));
        set.add(o.symbol);
      }
    }
    const builtinNames = new Set(env.builtins ?? []);
    const symbolFromAnyRecord = (id: string): IntelSymbol | undefined => {
      for (const r of records.values()) {
        const s = r.symbols.get(id);
        if (s !== undefined) return { ...s, def: { ...s.def } };
      }
      return undefined;
    };
    /** A definition-less local: an imported stdlib/site-packages name the
     *  indexer left unbound (`from urllib.parse import urlencode`), or a
     *  builtin (`chr`) — both described under the pinned interpreter. */
    const classifyLocal = (
      s: IntelSymbol,
      baseId: string,
      hover: Hover,
      fromImports: Map<string, { module: string; qualname: string }>,
    ): CodeIntelKind => {
      let kind: CodeIntelKind = "variable";
      if (s.def.path !== "") return kind;
      const imported = fromImports.get(s.name);
      if (imported !== undefined) {
        const top = imported.module.split(".")[0] ?? "";
        const dist = env.dists[top]?.[0];
        if (dist !== undefined) {
          const version = env.versions[dist] ?? "";
          s.def = {
            where: "external",
            path: `${dist}@${version}/${imported.module.replace(/\./g, "/")}.py`,
            pkg: imported.module,
            version,
            url: `https://pypi.org/project/${dist}/${version}/`,
          };
        } else if (env.stdlibModules.includes(top)) {
          s.def = {
            where: "stdlib",
            path: imported.module,
            pkg: imported.module,
            version: `python${env.python}`,
            url: stdlibUrl(imported.module, imported.qualname, kind),
          };
        }
        if (s.def.where !== "corpus") {
          s.qualifiedName = `${imported.module}.${imported.qualname}`;
          if (!needDescribe.has(baseId)) {
            needDescribe.set(baseId, {
              id: baseId,
              module: imported.module,
              qualname: imported.qualname,
            });
          }
        }
      } else if (builtinNames.has(s.name)) {
        kind =
          hover.hint === "class"
            ? "class"
            : hover.hint === "function"
              ? "function"
              : kind;
        s.def = {
          where: "stdlib",
          path: "builtins",
          pkg: "builtins",
          version: `python${env.python}`,
          url: stdlibUrl("builtins", s.name, kind),
        };
        s.qualifiedName = `builtins.${s.name}`;
        if (!needDescribe.has(baseId)) {
          needDescribe.set(baseId, {
            id: baseId,
            module: "builtins",
            qualname: s.name,
          });
        }
      }
      return kind;
    };
    /** Relative / re-exported module symbol → the corpus file it names (and
     *  the file's own module symbol, so the doc/def come from one place). */
    const resolveCorpusModule = (
      s: IntelSymbol,
      sym: Exclude<ParsedScipSymbol, { local: true }>,
      path: string,
      hover: Hover,
    ): string | undefined => {
      const py = pyNameOf(sym);
      if (py === undefined || s.def.where !== "corpus") return undefined;
      const file =
        moduleDefs.get(py.module) ??
        resolveModuleFile(py.module, path, allKnown);
      if (file === undefined) return undefined;
      s.def.path = file;
      s.def.line = 1;
      const canonical = moduleSymbolIds.get(py.module);
      if (canonical === undefined) return undefined;
      const chover = parseHover(infos.get(canonical));
      if (chover.doc !== undefined) hover.doc = chover.doc;
      return canonical;
    };
    /** `qualifier.Name` → the one top-level corpus definition of `Name` inside
     *  package `qualifier` (cloned into `rec` when another file defines it). */
    const uniqueTopLevelDef = (
      rec: IntelFileRecords,
      ident: string,
      qualifier: string,
    ): string | undefined => {
      const cands = [...(defsByName.get(ident) ?? [])]
        .filter((id) => {
          const p = parseScipSymbol(id);
          if (p.local) return false;
          const m = pyNameOf(p)?.module ?? "";
          return m === qualifier || m.startsWith(`${qualifier}.`);
        })
        .sort();
      const id = cands.length === 1 ? cands[0] : undefined;
      if (id === undefined) return undefined;
      if (!rec.symbols.has(id)) {
        const clone = symbolFromAnyRecord(id);
        if (clone !== undefined) rec.symbols.set(id, clone);
      }
      return rec.symbols.has(id) ? id : undefined;
    };
    for (const [path, rec] of records) {
      const source = readSource(path) ?? "";
      const srcLines = source.split("\n");
      const imports = importLines(source);
      // `import X as Y` / `from M import X as Y` → Y: X (per file)
      const aliases = new Map<string, string>();
      for (const i of imports) {
        for (const m of (srcLines[i] ?? "").matchAll(
          /([\w.]+)\s+as\s+([A-Za-z_]\w*)/g,
        )) {
          const target = m[1]?.split(".").pop();
          if (target !== undefined && m[2] !== undefined) {
            aliases.set(m[2], target);
          }
        }
      }
      // `from M import a, b as c` → a: M / c: M (imported names the indexer left
      // as definition-less locals are resolved through the interpreter)
      const fromImports = new Map<
        string,
        { module: string; qualname: string }
      >();
      for (const i of imports) {
        const m = /^\s*from\s+([\w.]+)\s+import\s+\(?([^)]*)/.exec(
          srcLines[i] ?? "",
        );
        if (m?.[1] === undefined || m[1].startsWith(".")) continue;
        for (const item of (m[2] ?? "").split(",")) {
          const im = /^\s*([A-Za-z_]\w*)(?:\s+as\s+([A-Za-z_]\w*))?\s*$/.exec(
            item,
          );
          if (im?.[1] !== undefined) {
            fromImports.set(im[2] ?? im[1], { module: m[1], qualname: im[1] });
          }
        }
      }
      // 3a. module symbols are named by their last component (`parse` for
      //     `urllib.parse`); unresolved-import locals (`import rich.console`
      //     with rich absent) by their first
      for (const s of rec.symbols.values()) {
        const sym = parseScipSymbol(localForm(s.id));
        if (sym.local) {
          if (s.name.includes(".")) s.name = s.name.split(".")[0] ?? s.name;
          continue;
        }
        const last = sym.descriptors[sym.descriptors.length - 1];
        if (last?.kind === "meta" && last.name === "__init__") {
          const py = pyNameOf(sym);
          if (py !== undefined) {
            s.kind = "module";
            s.qualifiedName = py.module;
            s.name = py.module.split(".").pop() ?? s.name;
          }
        }
      }
      // 3b. occurrence ranges vs the tokenizer's segments: relative/dotted
      //     module ranges (`._client`, `urllib.parse`) shrink to the component
      //     that names the symbol; plain decorators (`@property`,
      //     `@contextlib.contextmanager`) are ONE segment starting at the `@`,
      //     so the callee's range grows to cover it.
      for (const o of rec.occurrences) {
        const text = srcLines[o.line] ?? "";
        const ident = text.slice(o.col, o.col + o.length);
        if (ident.includes(".")) {
          const s = rec.symbols.get(o.symbolId);
          const parts = ident.split(".");
          const wanted = s === undefined ? -1 : parts.indexOf(s.name);
          const keep = wanted >= 0 ? wanted : parts.length - 1;
          let col = o.col;
          for (let i = 0; i < keep; i++) col += (parts[i]?.length ?? 0) + 1;
          o.col = col;
          o.length = parts[keep]?.length ?? 0;
        }
        const trimmed = text.replace(/\s+$/, "");
        const at = /^\s*@/.test(trimmed) ? trimmed.indexOf("@") : -1;
        if (
          at >= 0 &&
          o.col + o.length === trimmed.length &&
          /^@[\w.]+$/.test(trimmed.slice(at))
        ) {
          o.length = o.col + o.length - at;
          o.col = at;
        }
      }
      // 3c. the served segment must NAME the symbol (check-intel). Where the
      //     source identifier differs from the symbol's own name: an import
      //     alias gets a per-name variant of the symbol (`<scip symbol> as
      //     <name>`, still canonical and deterministic); a `pkg.Name` reference
      //     that the indexer bound to another re-exported symbol is re-bound
      //     to the UNIQUE top-level corpus definition of that name in that
      //     package; anything else is DROPPED — never served as a wrong answer.
      const kept: typeof rec.occurrences = [];
      for (const o of rec.occurrences) {
        const s = rec.symbols.get(o.symbolId);
        if (s === undefined) continue;
        const text = srcLines[o.line] ?? "";
        const ident = text.slice(o.col, o.col + o.length);
        const own =
          ident === s.name || (ident.startsWith("@") && ident.endsWith(s.name));
        if (own || !/^[A-Za-z_]\w*$/.test(ident)) {
          kept.push(o); // (strings / f-string interpolations: the join drops those itself)
          continue;
        }
        if (aliases.get(ident) === s.name) {
          const alias = `${o.symbolId} as ${ident}`;
          if (!rec.symbols.has(alias)) {
            rec.symbols.set(alias, {
              ...s,
              def: { ...s.def },
              id: alias,
              name: ident,
            });
          }
          o.symbolId = alias;
          kept.push(o);
          continue;
        }
        const qualifier = /([A-Za-z_][\w.]*)\.\s*$/.exec(
          text.slice(0, o.col),
        )?.[1];
        const target =
          qualifier !== undefined && !o.symbolId.startsWith("local:")
            ? uniqueTopLevelDef(rec, ident, qualifier)
            : undefined;
        if (target !== undefined) {
          o.symbolId = target;
          rebound++;
          kept.push(o);
          continue;
        }
        misresolved++;
        if (misresolved <= 5) {
          input.log(
            `[scip-python] dropped mis-resolved occurrence ${path}:${o.line + 1} '${ident}' → ${s.qualifiedName ?? s.name}`,
          );
        }
      }
      rec.occurrences = kept;
      // 3d. kinds, signatures, docs; relative module symbols → corpus files
      const remap = new Map<string, string>();
      for (const [id, s] of rec.symbols) {
        const baseId = id.replace(/ as [A-Za-z_]\w*$/, "");
        const sym = parseScipSymbol(localForm(baseId));
        const info = sym.local
          ? docInfos.get(path)?.get(localForm(baseId))
          : infos.get(baseId);
        const hover = parseHover(info);
        let kind: CodeIntelKind = s.kind;
        if (sym.local) {
          kind = classifyLocal(s, baseId, hover, fromImports);
        } else {
          kind = kindFromHint(hover.hint, sym, kind);
          const last = sym.descriptors[sym.descriptors.length - 1];
          if (last?.kind === "parameter") kind = "parameter";
          if (last?.kind === "meta" && last.name === "__init__") {
            kind = "module";
          }
        }
        s.kind = kind;
        if (!sym.local && kind === "module") {
          const canonical = resolveCorpusModule(s, sym, path, hover);
          if (canonical !== undefined && canonical !== baseId) {
            remap.set(
              id,
              id === baseId ? canonical : `${canonical} as ${s.name}`,
            );
          }
        } else if (
          !sym.local &&
          (s.def.where === "stdlib" || s.def.where === "external")
        ) {
          const py = pyNameOf(sym);
          if (py !== undefined && py.qualname !== "") {
            s.qualifiedName =
              py.param === undefined
                ? `${py.module}.${py.qualname}`
                : `${py.module}.${py.qualname}.${py.param}`;
          }
        }
        if (
          sym.local &&
          s.def.path === "" &&
          hover.hint === "function" &&
          hover.body !== undefined &&
          /^[A-Za-z_]\w*\s*:/.test(hover.body)
        ) {
          kind = "parameter"; // keyword argument at a call site (`request(method=…)`)
          s.kind = kind;
        }
        const name = s.name;
        if (hover.body !== undefined) {
          s.signature = signatureFromHover(hover.body, name, kind);
        } else if (kind === "module") {
          s.signature = `module ${s.qualifiedName ?? name}`;
        } else if (kind === "parameter" && !sym.local) {
          const py = pyNameOf(sym);
          const parent =
            py?.parentId !== undefined ? infos.get(py.parentId) : undefined;
          s.signature =
            paramFromSignature(parseHover(parent).body, name) ?? name;
        } else {
          s.signature = name;
        }
        const doc = docLines(hover.doc);
        if (doc !== undefined) s.doc = doc;
        else delete s.doc;
        if (
          !sym.local &&
          (s.def.where === "stdlib" || s.def.where === "external")
        ) {
          const py = pyNameOf(sym);
          if (py !== undefined && !needDescribe.has(baseId)) {
            needDescribe.set(baseId, {
              id: baseId,
              module: py.module,
              qualname: py.qualname,
              ...(py.param === undefined ? {} : { param: py.param }),
            });
          }
        } else if (
          !sym.local &&
          s.def.where === "corpus" &&
          kind !== "module" &&
          s.def.path !== "" &&
          files.has(s.def.path)
        ) {
          // v2: corpus definitions are parsed (never imported) — AST mode
          const py = pyNameOf(sym);
          if (
            py !== undefined &&
            py.qualname !== "" &&
            !needDescribe.has(baseId)
          ) {
            needDescribe.set(baseId, {
              id: baseId,
              module: py.module,
              qualname: py.qualname,
              ...(py.param === undefined ? {} : { param: py.param }),
              file: join(input.inputDir, s.def.path),
            });
          }
        }
      }
      for (const [from, to] of remap) {
        const s = rec.symbols.get(from);
        if (s === undefined) continue;
        rec.symbols.delete(from);
        if (!rec.symbols.has(to)) rec.symbols.set(to, { ...s, id: to });
      }
      for (const o of rec.occurrences) {
        const to = remap.get(o.symbolId);
        if (to !== undefined) o.symbolId = to;
      }
      // 3e. roles: import lines, call-vs-value by source lookahead
      for (const o of rec.occurrences) {
        const s = rec.symbols.get(o.symbolId);
        if (s === undefined) continue;
        if (o.role === "def") continue;
        if (imports.has(o.line)) {
          o.role = "import";
          continue;
        }
        const text = srcLines[o.line] ?? "";
        const after = text.slice(o.col + o.length).replace(/^\s+/, "");
        o.role = refineRole(o.role, s.kind, after.startsWith("("));
      }
    }
    if (rebound > 0) {
      input.log(
        `[scip-python] ${rebound} 'pkg.Name' occurrence(s) re-bound to the unique top-level definition of that name`,
      );
    }
    if (misresolved > 0) {
      input.log(
        `[scip-python] ${misresolved} mis-resolved occurrence(s) dropped (indexer bound a name to a different symbol)`,
      );
    }

    // 4. dependency reprocessing under the pinned interpreter (import mode)
    //    + corpus definitions parsed in AST mode (v2 structure)
    const runPyintel = (
      entries: PyDescribeEntry[],
      tag: string,
    ): Record<string, PyDescribeV2> => {
      const sorted = [...entries].sort((a, b) => (a.id < b.id ? -1 : 1));
      const inPath = join(work, `pyintel-in${tag}.json`);
      writeFileSync(inPath, JSON.stringify(sorted));
      const t1 = Date.now();
      const out = execFileSync(python, [HELPER, "inspect"], {
        input: readFileSync(inPath, "utf8"),
        encoding: "utf8",
        maxBuffer: 1024 * 1024 * 1024,
        timeout: 10 * 60 * 1000,
      });
      writeFileSync(join(work, `pyintel-out${tag}.json`), out);
      const described = JSON.parse(out) as Record<string, PyDescribeV2>;
      let ok = 0;
      let sig = 0;
      let doc = 0;
      let errors = 0;
      let ssig = 0;
      let stype = 0;
      for (const d of Object.values(described)) {
        if (d.error !== undefined) {
          errors++;
          continue;
        }
        ok++;
        if (d.signature !== undefined) sig++;
        if (d.doc !== undefined && d.doc.length > 0) doc++;
        if (d.sig !== undefined) ssig++;
        if (d.type !== undefined) stype++;
      }
      input.log(
        `[pyintel${tag}] described ${ok}/${sorted.length} symbol(s) in ${((Date.now() - t1) / 1000).toFixed(1)}s (${sig} signatures, ${doc} docstrings, ${ssig} structured sigs, ${stype} type shapes, ${errors} unresolved)`,
      );
      return described;
    };
    const described: Record<string, PyDescribeV2> =
      needDescribe.size > 0 ? runPyintel([...needDescribe.values()], "") : {};
    for (const rec of records.values()) {
      for (const [id, s] of rec.symbols) {
        if (s.def.where === "corpus") continue; // AST mode: v2 structure only
        const d = described[id.replace(/ as [A-Za-z_]\w*$/, "")];
        if (d === undefined || d.error !== undefined) continue;
        applyDescribe(s, d);
      }
    }
    // 5. a non-corpus `…/Class#method().` id IS a method whatever the hover or
    //    the interpreter said (typing aliases / __origin__ fallbacks describe
    //    `typing.AsyncGenerator.__anext__`-style symbols as plain functions).
    for (const rec of records.values()) {
      for (const [id, s] of rec.symbols) {
        if (
          s.def.where !== "corpus" &&
          s.kind === "function" &&
          isMethodId(id)
        ) {
          s.kind = "method";
        }
      }
    }

    // 6. v2 structure (spec v2 §1–§3): structured signatures, type shapes,
    //    members, declared types, resolved type refs; the shared table.
    const moduleOf = (def: IntelSymbol["def"]): string | undefined => {
      const pkg = def.pkg;
      if (pkg === undefined || pkg === "") return undefined;
      return def.where === "stdlib" ? pkg : (pkg.split(".")[0] ?? pkg);
    };
    const { shared, stats: v2 } = buildStructure({
      records,
      described,
      env,
      index,
      nameOf: (id) => {
        const sym = parseScipSymbol(id);
        if (sym.local) return undefined;
        const py = pyNameOf(sym);
        if (py === undefined || py.param !== undefined) return undefined;
        return { module: py.module, qualname: py.qualname };
      },
      describeMore: (entries) => runPyintel(entries, "-2"),
      makeSymbol: (id, module, qualname, d) => {
        const top = module.split(".")[0] ?? "";
        const name = qualname.split(".").pop() ?? module;
        const kind: CodeIntelKind = d.kind ?? "unknown";
        let def: IntelSymbol["def"];
        if (module === "builtins" || env.stdlibModules.includes(top)) {
          def = {
            where: "stdlib",
            path: module,
            pkg: module,
            version: `python${env.python}`,
            url: stdlibUrl(module, qualname, kind),
          };
        } else {
          const dist = env.dists[top]?.[0];
          if (dist === undefined) return undefined;
          const version = env.versions[dist] ?? "";
          def = {
            where: "external",
            path: `${dist}@${version}/${module.replace(/\./g, "/")}.py`,
            pkg: module,
            version,
            url: `https://pypi.org/project/${dist}/${version}/`,
          };
        }
        const sym: IntelSymbol = {
          id,
          kind,
          name,
          qualifiedName: `${module}.${qualname}`,
          signature: d.signature ?? name,
          def,
          tier: "precise",
        };
        applyDescribe(sym, d);
        return sym;
      },
      log: input.log,
    });
    for (const rec of records.values()) {
      for (const s of rec.symbols.values()) {
        const m = moduleOf(s.def);
        if (m !== undefined) s.def.module = m;
      }
    }
    for (const s of shared.values()) {
      const m = moduleOf(s.def);
      if (m !== undefined) s.def.module = m;
    }
    input.log(
      `[py-structure] ${v2.withSig} sig, ${v2.withType} type (${v2.members} members, ${v2.membersLinked} linked), ${v2.withDeclaredType} declaredType; type refs ${v2.refsResolved}/${v2.refs} resolved; second pass ${v2.secondPass}; shared ${v2.shared}; cloned ${v2.cloned}`,
    );
    return { records, shared };
  },
};

/** `…/Type#name().` (a method descriptor directly under a type descriptor). */
function isMethodId(id: string): boolean {
  const raw = id.replace(/ as [A-Za-z_]\w*$/, "");
  if (raw.startsWith("local")) return false;
  try {
    const sym = parseScipSymbol(raw);
    if (sym.local) return false;
    const ds = sym.descriptors;
    const last = ds[ds.length - 1];
    const prev = ds[ds.length - 2];
    return last?.kind === "method" && prev?.kind === "type";
  } catch {
    return false;
  }
}

/** The importer keys locals as `local:<path>:<N>`; SCIP's own form is `local N`. */
function localForm(id: string): string {
  return id.startsWith("local:") ? id.replace(/^local:[^:]*:/, "local ") : id;
}

function refineRole(
  role: CodeIntelRole,
  kind: CodeIntelKind,
  called: boolean,
): CodeIntelRole {
  if (role === "import" || role === "local") return role;
  switch (kind) {
    case "function":
    case "method":
      return called ? "call" : "ref";
    case "class":
    case "type":
    case "struct":
    case "interface":
    case "enum":
      return called ? "call" : "type";
    case "field":
      return "field";
    case "module":
    case "package":
      return "ref";
    default:
      return role === "call" ? "ref" : role;
  }
}

/** Merge the inspect result into a stdlib/external symbol: the typeshed hover
 *  signature wins when it is a real def/class signature; docstring, file/line
 *  and dist version come from the interpreter. */
function applyDescribe(s: IntelSymbol, d: PyDescribeV2): void {
  const hoverIsReal =
    /^(async def|def|class|@property|module)\b/.test(s.signature) ||
    (/^[\w*]+\s*:/.test(s.signature) && s.kind !== "parameter");
  if (d.signature !== undefined && (!hoverIsReal || s.signature === s.name)) {
    s.signature = d.signature;
  } else if (
    d.signature !== undefined &&
    d.kind === "class" &&
    /^class\b/.test(d.signature) &&
    /^[\w.]+: [\w.]+$/.test(s.signature)
  ) {
    // a class referenced only from annotations hovers as `str: str`
    s.signature = d.signature;
  }
  if ((s.kind === "unknown" || s.kind === "variable") && d.kind !== undefined) {
    s.kind = d.kind;
  }
  if (d.kind !== undefined && s.kind !== d.kind) {
    // trust the interpreter for property-vs-method and constant-vs-variable
    if (
      d.kind === "field" ||
      d.kind === "constant" ||
      (d.kind === "method" && s.kind === "function") ||
      (d.kind === "function" && s.kind === "method")
    ) {
      s.kind = d.kind;
    }
  }
  if (
    (s.doc === undefined || s.doc.length === 0) &&
    d.doc !== undefined &&
    d.doc.length > 0
  ) {
    s.doc = d.doc;
  }
  if (d.file !== undefined) {
    if (s.def.where === "external") {
      const dist = d.dist ?? s.def.pkg?.split(".")[0] ?? "";
      const version = d.version ?? s.def.version ?? "";
      s.def.path = `${dist}@${version}/${d.file}`;
      if (d.version !== undefined) s.def.version = d.version;
    } else {
      s.def.path = d.file;
    }
    // the path was just replaced: a line the hover gave for another file must
    // not survive (pyintel drops `line` when the definition file disagrees)
    if (d.line !== undefined) s.def.line = d.line;
    else delete s.def.line;
  }
}
