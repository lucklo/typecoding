// SPDX-License-Identifier: AGPL-3.0-only
/**
 * Python precise tier — the v3 SOURCE SET (plan: intel-per-language-sources, python row):
 *
 *  - scip-python 0.6.6 over the clone, run inside the per-repo venv → occurrences
 *    (UTF-16), symbol identity, roles, enclosing ranges, hover strings;
 *  - griffe 2.2.0 STATIC (`pyintel.py structure`, allow_inspection=False) → every v2
 *    structure field by qualified name: `sig` (params kind/default/annotation with
 *    resolved names, typed receivers, per-param docs from google/numpy/sphinx sections
 *    and httpx-style markdown lists), `type` (shape, bases, members incl. inherited
 *    via the MRO, overload-only members), `declaredType`, docs, definition file:line —
 *    for the corpus, site-packages AND the stdlib (pure-Python sources of the pinned
 *    interpreter + scip-python's typeshed stubs for builtins / C modules), plus a
 *    depth-1 closure of every type a record names so the panel can drill;
 *  - pyright-langserver 1.1.411 (`pyintel.py hover`) → the inferred type of every
 *    unannotated local (`with … as client`, `for x in …`, `x = f()`) as `declaredType`
 *    (v2 defect D2), resolved to symbols by name inside the defining file;
 *  - the pinned interpreter (python-build-standalone 3.13.15): `pyintel.py env`
 *    (dist versions, stdlib names, roots) and `pyintel.py cdocs` (docstrings of
 *    C-implemented stdlib objects; imports stdlib modules only).
 *
 * scip-python facts (0.6.6, verified on httpx):
 *  - occurrences with UTF-16 columns; `symbol_roles` 1 = definition (with
 *    `enclosing_range` on functions/classes), 8 = read; the Import bit is never
 *    set → import lines are recognised from the source;
 *  - SymbolInformation with `documentation[0]` = a fenced ```python hover and
 *    `documentation[1]` = the docstring; no `kind` field; locals of with/for/=
 *    bindings carry NO hover (hence pyright hover);
 *  - stdlib symbols are `python-stdlib 3.11` (bundled typeshed) — the pinned
 *    interpreter's real version is recorded in `tool`/`def.version`;
 *  - site-packages classes reached through a re-export get the PROJECT's package
 *    head — classified by the module's top-level package against the venv's
 *    installed distributions, not by the head;
 *  - relative imports produce module symbols without the package prefix that
 *    are resolved against the corpus file set relative to the importing file.
 *
 * Portability: a `pyrightconfig.json` pinning `pythonPlatform: Linux` (merged with
 * the repo's `[tool.pyright]`) is written into the clone for the duration of the
 * indexer + hover runs and removed afterwards, so macOS and Linux ingests evaluate
 * `sys.platform` branches identically; the tool paths come from $INTEL_TOOLS/python
 * (deps.sh) or the INTEL_PY_* overrides. `INTEL_WORK_DIR` receives index.scip and
 * every helper artefact; `INTEL_PY_REUSE=1` reuses the artefacts found there
 * (Linux-vs-macOS check: artefacts produced in a container, join on the host).
 */
import { execFile as execFileCb, execFileSync } from "node:child_process";
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  realpathSync,
  unlinkSync,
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
} from "../../scip";
import type {
  IntelExtractInput,
  IntelExtractor,
  IntelExtractResult,
  IntelFileRecords,
  IntelSymbol,
} from "../../types";
import { intelToolsDir } from "../tools";
import {
  buildStructure,
  type PyDescribeEntry,
  type PyDescribeV2,
  type PyTypeRefOut,
} from "./structure";

const execFile = promisify(execFileCb);
const HERE = dirname(fileURLToPath(import.meta.url));
const HELPER = join(HERE, "pyintel.py");
const ONE_HOUR_MS = 60 * 60 * 1000;

/* -------------------------------- tools --------------------------------- */
/* Installed by deps.sh under $INTEL_TOOLS/python (never system-wide); every
 * path can be overridden for a one-off run. */

export const PY_VERSION = "3.13.15";
const DOCSTRING_PARSER: Record<string, string> = {
  httpx: "google",
  httpcore: "google",
  fastapi: "google",
  typer: "google",
  pydantic: "google",
  textual: "google",
  flask: "sphinx",
  sqlalchemy: "sphinx",
  scrapy: "sphinx",
  celery: "sphinx",
  loguru: "sphinx",
};

/** v3 (G4): the ONE shared rule — this module used to read
 *  `process.env["INTEL_TOOLS"] ?? DEFAULT_TOOLS` with no existence check and
 *  no `<repo>/.intel-tools` branch, so `INTEL_TOOLS=""` yielded the relative
 *  path `python`. Re-exported so the conformance test can compare it. */
export { intelToolsDir };
function pyTools(): string {
  return join(intelToolsDir(), "python");
}
function firstExisting(...cands: (string | undefined)[]): string | undefined {
  return cands.find((c) => c !== undefined && c !== "" && existsSync(c));
}
/** the tools venv (griffe) */
function toolsPython(): string {
  const p = firstExisting(
    process.env["INTEL_PY_TOOLS_PYTHON"],
    join(pyTools(), "venv", "bin", "python"),
  );
  if (p === undefined) {
    throw new Error(
      `python intel: tools venv not found (${join(pyTools(), "venv")}) — run lang/python/deps.sh toolchain`,
    );
  }
  return p;
}
function scipBin(): string {
  return (
    firstExisting(process.env["INTEL_SCIP"], join(pyTools(), "bin", "scip")) ??
    "scip"
  );
}
function pyrightBin(): string {
  const p = firstExisting(
    process.env["INTEL_PY_PYRIGHT"],
    join(pyTools(), "npm", "node_modules", ".bin", "pyright-langserver"),
  );
  if (p === undefined) {
    throw new Error(
      "python intel: pyright-langserver not found — run lang/python/deps.sh toolchain (or set INTEL_PY_PYRIGHT)",
    );
  }
  return p;
}
/** scip-python's bundled typeshed (the stubs its symbol strings come from) */
function typeshedDir(): string {
  const bin = realpathSync(scipPythonBin());
  // …/@sourcegraph/scip-python/index.js → dist/typeshed-fallback/stdlib
  let dir = dirname(bin);
  for (let i = 0; i < 4; i++) {
    const cand = join(dir, "dist", "typeshed-fallback", "stdlib");
    if (existsSync(cand)) return cand;
    dir = dirname(dir);
  }
  throw new Error(`python intel: typeshed not found next to ${bin}`);
}
function typeshedCommit(): string {
  try {
    return readFileSync(join(dirname(typeshedDir()), "commit.txt"), "utf8")
      .trim()
      .slice(0, 8);
  } catch {
    return "?";
  }
}
function npmVersion(pkg: string): string {
  try {
    const p = join(pyTools(), "npm", "node_modules", pkg, "package.json");
    return String(
      (JSON.parse(readFileSync(p, "utf8")) as { version: string }).version,
    );
  } catch {
    return "?";
  }
}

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

function venvDir(inputDir?: string, slug?: string): string {
  const fromEnv = process.env["INTEL_PY_VENV"];
  if (fromEnv !== undefined && fromEnv.length > 0) return resolve(fromEnv);
  if (slug !== undefined && existsSync(join(pyTools(), "venvs", slug))) {
    return join(pyTools(), "venvs", slug);
  }
  if (inputDir !== undefined && existsSync(join(inputDir, ".venv"))) {
    return join(inputDir, ".venv");
  }
  throw new Error(
    `python intel: no venv for ${slug ?? "?"} — run lang/python/deps.sh clone <abs clone path> ${slug ?? "<slug>"} (or set INTEL_PY_VENV)`,
  );
}

function venvPython(venv: string): string {
  const p = join(venv, "bin", "python");
  if (!existsSync(p)) throw new Error(`scip-python: ${p} not found`);
  return p;
}

function scipPythonBin(): string {
  return (
    firstExisting(
      process.env["INTEL_SCIP_PYTHON"],
      join(pyTools(), "npm", "node_modules", ".bin", "scip-python"),
    ) ?? "scip-python"
  );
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
  if (module === "_typeshed" || module.startsWith("_typeshed.")) {
    // typeshed-only helper stubs (no docs.python.org page)
    const file =
      module === "_typeshed" ? "__init__" : module.slice("_typeshed.".length);
    return `https://github.com/python/typeshed/blob/main/stdlib/_typeshed/${file}.pyi`;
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
  const scip = ((await versionOf(scipBin())).split("\n")[0] ?? "").replace(
    /^scip version\s*/,
    "",
  );
  const griffe = execFileSync(
    toolsPython(),
    ["-c", "import importlib.metadata as m; print(m.version('griffelib'))"],
    { encoding: "utf8", timeout: 30_000 },
  ).trim();
  const py = execFileSync(toolsPython(), ["--version"], {
    encoding: "utf8",
    timeout: 30_000,
  })
    .trim()
    .replace(/^Python\s*/, "python ");
  const pyright = npmVersion("pyright");
  if (!existsSync(pyrightBin())) throw new Error("pyright-langserver missing");
  return `scip-python ${sp} (typeshed ${typeshedCommit()}) / griffe ${griffe} / pyright ${pyright} / ${py} / scip ${scip}`;
}

/* --------------------------- pyright platform pin ------------------------ */

/** Write `<clone>/pyrightconfig.json` = the repo's `[tool.pyright]` (if any) +
 *  `pythonPlatform: Linux`, `pythonVersion: 3.13`, so scip-python/pyright resolve
 *  `sys.platform` / `sys.version_info` branches identically on every host.
 *  Returns the restore function (deletes the file / puts the original back). */
function gitTracks(clone: string, rel: string): boolean | undefined {
  try {
    execFileSync("git", ["-C", clone, "rev-parse", "--git-dir"], {
      stdio: "ignore",
      timeout: 15_000,
    });
  } catch {
    return undefined; // not a git clone: the untracked-leftover rule cannot apply
  }
  try {
    execFileSync(
      "git",
      ["-C", clone, "ls-files", "--error-unmatch", "--", rel],
      { stdio: "ignore", timeout: 15_000 },
    );
    return true;
  } catch {
    return false;
  }
}

function pinPyrightConfig(clone: string, log: (s: string) => void): () => void {
  const target = join(clone, "pyrightconfig.json");
  // A pyrightconfig.json the clone does not track is OUR pin, left behind by an interrupted
  // run — never a repo setting. Reading it as one would make every later ingest faithfully
  // "restore" the leftover and silently shadow the repo's own [tool.pyright]; drop it instead,
  // so the pin is idempotent and the clone is left exactly as it was found.
  const leftover =
    existsSync(target) && gitTracks(clone, "pyrightconfig.json") === false;
  if (leftover) {
    log(
      "[python] discarding an untracked pyrightconfig.json (leftover of an interrupted run)",
    );
  }
  const original =
    existsSync(target) && !leftover ? readFileSync(target, "utf8") : undefined;
  let base: Record<string, unknown> = {};
  if (original !== undefined) {
    try {
      base = JSON.parse(original) as Record<string, unknown>;
    } catch {
      base = {};
    }
  } else if (existsSync(join(clone, "pyproject.toml"))) {
    try {
      const out = execFileSync(
        toolsPython(),
        [
          "-c",
          "import tomllib,json,sys; d=tomllib.load(open(sys.argv[1],'rb')); print(json.dumps(d.get('tool',{}).get('pyright',{})))",
          join(clone, "pyproject.toml"),
        ],
        { encoding: "utf8", timeout: 30_000 },
      );
      base = JSON.parse(out) as Record<string, unknown>;
    } catch {
      base = {};
    }
  }
  const pinned = {
    ...base,
    pythonPlatform: "Linux",
    pythonVersion: PY_VERSION.split(".").slice(0, 2).join("."),
  };
  writeFileSync(target, `${JSON.stringify(pinned, null, 2)}\n`);
  log(
    `[python] pyrightconfig.json pinned (pythonPlatform Linux, ${Object.keys(base).length} repo setting(s) kept)`,
  );
  return () => {
    if (original === undefined) {
      if (existsSync(target)) unlinkSync(target);
    } else {
      writeFileSync(target, original);
    }
  };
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

export const pythonExtractor: IntelExtractor = {
  id: "python-sourceset",
  tier: "precise",
  probe: probeTools,
  deps: { script: join(HERE, "deps.sh") },
  truth: { script: "scripts/ctx-eval/truth.mjs --only=python" },
  async extract(input: IntelExtractInput): Promise<IntelExtractResult> {
    const venv = venvDir(input.inputDir, input.slug);
    const python = venvPython(venv);
    const reuse = process.env["INTEL_PY_REUSE"] === "1";
    const work =
      process.env["INTEL_WORK_DIR"] !== undefined &&
      process.env["INTEL_WORK_DIR"] !== ""
        ? resolve(process.env["INTEL_WORK_DIR"], input.language, input.slug)
        : mkdtempSync(join(tmpdir(), "intel-py-"));
    mkdirSync(work, { recursive: true });
    const envPath = join(work, "env.json");
    const env: PyEnvInfo =
      reuse && existsSync(envPath)
        ? (JSON.parse(readFileSync(envPath, "utf8")) as PyEnvInfo)
        : readPyEnv(python);
    if (!(reuse && existsSync(envPath))) {
      writeFileSync(envPath, `${JSON.stringify(env, null, 1)}\n`);
    }
    if (env.python !== PY_VERSION) {
      input.log(
        `[python] WARNING venv interpreter ${env.python} != pinned ${PY_VERSION} (sidecars will not match other hosts)`,
      );
    }
    const restorePyright = pinPyrightConfig(input.inputDir, input.log);
    try {
      return await extractPinned(input, {
        venv,
        python,
        reuse,
        work,
        env,
        envPath,
        restorePyright,
      });
    } finally {
      restorePyright(); // idempotent; the pin never outlives the extraction
    }
  },
};

type PinnedState = {
  venv: string;
  python: string;
  reuse: boolean;
  work: string;
  env: PyEnvInfo;
  envPath: string;
  restorePyright: () => void;
};

/** Everything after the pyrightconfig pin (scip-python, pyright hover, griffe,
 *  cdocs, structure); the pin is restored by the caller on every exit path. */
async function extractPinned(
  input: IntelExtractInput,
  st: PinnedState,
): Promise<IntelExtractResult> {
  const { venv, python, reuse, work, env, envPath, restorePyright } = st;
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
  const t0 = Date.now();
  if (reuse && existsSync(indexPath)) {
    input.log(`[scip-python] reusing ${indexPath} (INTEL_PY_REUSE=1)`);
  } else {
    input.log(
      `[scip-python] ${scipPythonBin()} ${args.join(" ")} (cwd ${input.inputDir}, venv ${venv})`,
    );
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
  }
  if (!existsSync(indexPath)) {
    throw new Error(`[scip-python] no ${indexPath} produced`);
  }
  const { stdout } = await execFile(scipBin(), ["print", "--json", indexPath], {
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
  let punctuation = 0;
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
      moduleDefs.get(py.module) ?? resolveModuleFile(py.module, path, allKnown);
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
    const fromImports = new Map<string, { module: string; qualname: string }>();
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
      const named = rec.symbols.get(o.symbolId)?.name ?? "";
      // a nameless local (`from . import x` / `from .. import y` bind the bare
      // dots to one) has no component to keep: leave the range alone so that
      // 3c drops it, never shrink it to a zero-length range that would then
      // "name" the empty name and be served on a `.` segment.
      if (ident.includes(".") && named.length > 0) {
        const parts = ident.split(".");
        const wanted = parts.indexOf(named);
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
        s.name.length > 0 &&
        (ident === s.name || (ident.startsWith("@") && ident.endsWith(s.name)));
      if (own) {
        kept.push(o);
        continue;
      }
      if (!/^[A-Za-z_]\w*$/.test(ident)) {
        // not an identifier: `from . import x` / `from .. import y` bind the
        // bare dots to a nameless local, string / f-string interpolations carry
        // no segment — never served (check-intel: segment text must name the symbol)
        punctuation++;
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
        s.signature = paramFromSignature(parseHover(parent).body, name) ?? name;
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
  if (punctuation > 0) {
    input.log(
      `[scip-python] ${punctuation} non-identifier occurrence(s) dropped (relative-import dots, string interpolations)`,
    );
  }

  // 4. pyright hover for every unannotated local defined in a served file
  //    (`with … as client`, `for x in …`, `x = f()`): the inferred type text
  //    becomes `declaredType`, resolved by name inside the defining file.
  const hoverMode = process.env["INTEL_PY_HOVER"] ?? "all";
  const positions: { path: string; line: number; col: number; id: string }[] =
    [];
  if (hoverMode !== "none") {
    for (const [path, rec] of records) {
      for (const [id, s] of rec.symbols) {
        if (!id.startsWith("local:")) continue;
        if (s.kind !== "variable" && s.kind !== "parameter") continue;
        if (s.def.path !== path) continue;
        if (/[:]/.test(s.signature)) continue; // annotated / hover-typed already
        const def = rec.occurrences.find(
          (o) => o.symbolId === id && o.role === "def",
        );
        if (def === undefined) continue;
        positions.push({ path, line: def.line, col: def.col, id });
      }
    }
  }
  positions.sort(
    (a, b) =>
      (a.path < b.path ? -1 : a.path > b.path ? 1 : 0) ||
      a.line - b.line ||
      a.col - b.col,
  );
  const hoverPath = join(work, "hover.json");
  let hovered: Record<string, { kind: string; type: string }> = {};
  if (positions.length > 0) {
    if (reuse && existsSync(hoverPath)) {
      input.log(`[pyright] reusing ${hoverPath}`);
    } else {
      const posPath = join(work, "positions.json");
      writeFileSync(
        posPath,
        JSON.stringify(
          positions.map((p) => ({ path: p.path, line: p.line, col: p.col })),
        ),
      );
      const t2 = Date.now();
      const err = execFileSync(
        toolsPython(),
        [
          HELPER,
          "hover",
          "--clone",
          input.inputDir,
          "--python",
          python,
          "--server",
          pyrightBin(),
          "--positions",
          posPath,
          "--out",
          hoverPath,
        ],
        {
          encoding: "utf8",
          stdio: ["ignore", "pipe", "pipe"],
          timeout: ONE_HOUR_MS,
          maxBuffer: 256 * 1024 * 1024,
        },
      );
      void err;
      input.log(
        `[pyright] hover: ${positions.length} local position(s) in ${((Date.now() - t2) / 1000).toFixed(1)}s`,
      );
    }
    hovered = JSON.parse(readFileSync(hoverPath, "utf8")) as Record<
      string,
      { kind: string; type: string }
    >;
  }
  restorePyright();
  /** identifier tokens of a hover type text → (module, qualname) via the
   *  defining file's own symbol table (imports + definitions), else builtins */
  const builtinTypes = new Set([
    "str",
    "int",
    "float",
    "bool",
    "bytes",
    "bytearray",
    "list",
    "dict",
    "set",
    "frozenset",
    "tuple",
    "object",
    "type",
    "complex",
    "range",
    "memoryview",
    "BaseException",
    "Exception",
    "slice",
  ]);
  const extraNames = new Map<string, { module: string; qualname: string }>();
  const hoverRef = (rec: IntelFileRecords, text: string): PyTypeRefOut => {
    const out: PyTypeRefOut = { text };
    const names: NonNullable<PyTypeRefOut["names"]> = [];
    const byName = new Map<
      string,
      { module: string; qualname: string; hint: string }[]
    >();
    for (const [id, sym] of rec.symbols) {
      if (id.startsWith("local:")) continue;
      if (sym.kind !== "class" && sym.kind !== "type" && sym.kind !== "module") {
        continue;
      }
      const p = parseScipSymbol(baseIdOfLocal(id));
      if (p.local) continue;
      const py = pyNameOf(p);
      if (py === undefined) continue;
      const list = byName.get(sym.name) ?? [];
      list.push({
        module: py.module,
        qualname: py.qualname,
        hint: sym.kind === "module" ? "module" : "class",
      });
      byName.set(sym.name, list);
    }
    for (const m of text.matchAll(/[A-Za-z_][\w.]*/g)) {
      const tok = m[0];
      const start = m.index ?? 0;
      const parts = tok.split(".");
      const last = parts[parts.length - 1] ?? tok;
      const lastAt = start + tok.length - last.length;
      let hit: { module: string; qualname: string; hint: string } | undefined;
      const cands = (byName.get(last) ?? []).filter((c) => c.hint !== "module");
      if (parts.length > 1) {
        const q = parts.slice(0, -1).join(".");
        hit = cands.find(
          (c) =>
            c.module === q ||
            c.module.endsWith(`.${q}`) ||
            c.qualname === `${q}.${last}`,
        );
        if (hit === undefined && env.stdlibModules.includes(parts[0] ?? "")) {
          hit = { module: q, qualname: last, hint: "class" };
        }
      } else if (cands.length === 1) {
        hit = cands[0];
      } else if (cands.length === 0 && builtinTypes.has(tok)) {
        hit = { module: "builtins", qualname: tok, hint: "class" };
      }
      if (hit === undefined) continue;
      names.push({
        at: [lastAt, lastAt + last.length],
        module: hit.module,
        qualname: hit.qualname,
        hint: hit.hint,
      });
      extraNames.set(`${hit.module} ${hit.qualname}`, {
        module: hit.module,
        qualname: hit.qualname,
      });
    }
    if (names.length > 0) out.names = names;
    return out;
  };

  // 5. griffe structure for every referenced (module, qualname[, param]) —
  //    corpus, site-packages and stdlib alike — plus the hover-derived names;
  //    the helper adds a depth-1 closure of every type a record names.
  const structurePath = join(work, "structure.json");
  const parser = DOCSTRING_PARSER[input.slug] ?? "auto";
  const nameEntries = [...needDescribe.values()].map((e) => ({
    module: e.module,
    qualname: e.qualname,
    ...(e.param === undefined ? {} : { param: e.param }),
  }));
  for (const [, n] of extraNames) nameEntries.push(n);
  nameEntries.sort((a, b) => {
    const ka = `${a.module} ${a.qualname} ${"param" in a ? a.param : ""}`;
    const kb = `${b.module} ${b.qualname} ${"param" in b ? b.param : ""}`;
    return ka < kb ? -1 : ka > kb ? 1 : 0;
  });
  const namesPath = join(work, "names.json");
  writeFileSync(
    namesPath,
    JSON.stringify({ files: [...files].sort(), names: nameEntries }),
  );
  type StructureDoc = {
    stats: Record<string, number>;
    roots: string[];
    records: Record<string, PyDescribeV2>;
  };
  let structure: StructureDoc;
  if (reuse && existsSync(structurePath)) {
    input.log(`[griffe] reusing ${structurePath}`);
    structure = JSON.parse(readFileSync(structurePath, "utf8")) as StructureDoc;
  } else {
    const t3 = Date.now();
    execFileSync(
      toolsPython(),
      [
        HELPER,
        "structure",
        "--clone",
        input.inputDir,
        "--env",
        envPath,
        "--names",
        namesPath,
        "--typeshed",
        typeshedDir(),
        "--parser",
        parser,
        "--out",
        structurePath,
      ],
      {
        encoding: "utf8",
        stdio: ["ignore", "pipe", "pipe"],
        timeout: ONE_HOUR_MS,
        maxBuffer: 256 * 1024 * 1024,
      },
    );
    structure = JSON.parse(readFileSync(structurePath, "utf8")) as StructureDoc;
    input.log(
      `[griffe] structure: ${JSON.stringify(structure.stats)} (parser ${parser}, roots ${JSON.stringify(structure.roots)}) in ${((Date.now() - t3) / 1000).toFixed(1)}s`,
    );
  }
  const structKey = (
    module: string,
    qualname: string,
    param?: string,
  ): string =>
    param === undefined
      ? `${module} ${qualname}`
      : `${module} ${qualname} (${param})`;
  const lookupStructure = (
    module: string,
    qualname: string,
    param?: string,
  ): PyDescribeV2 | undefined => {
    const d = structure.records[structKey(module, qualname, param)];
    if (d === undefined || d.error !== undefined) return undefined;
    return d;
  };

  // 6. docstrings of C-implemented stdlib objects (stubs carry none)
  const cdocIn: { module: string; qualname: string }[] = [];
  for (const [key, d] of Object.entries(structure.records)) {
    if (d.error !== undefined) continue;
    const [module, qualname] = key.split(" ");
    if (module === undefined || qualname === undefined || key.includes("(")) {
      continue;
    }
    const top = module.split(".")[0] ?? "";
    if (module !== "builtins" && !env.stdlibModules.includes(top)) continue;
    const needs =
      d.doc === undefined ||
      d.doc.length === 0 ||
      (d.type !== undefined && d.type.members.some((m) => m.doc === undefined));
    if (needs) cdocIn.push({ module, qualname });
  }
  const cdocsPath = join(work, "cdocs.json");
  type CDoc = {
    doc?: string[];
    memberDocs?: Record<string, string>;
    textSignature?: string;
  };
  let cdocs: Record<string, CDoc> = {};
  if (cdocIn.length > 0) {
    if (reuse && existsSync(cdocsPath)) {
      input.log(`[cdocs] reusing ${cdocsPath}`);
    } else {
      const inPath = join(work, "cdocs-in.json");
      writeFileSync(inPath, JSON.stringify(cdocIn));
      const t4 = Date.now();
      execFileSync(
        toolsPython(),
        [
          HELPER,
          "cdocs",
          "--names",
          inPath,
          "--typeshed",
          typeshedDir(),
          "--out",
          cdocsPath,
        ],
        {
          encoding: "utf8",
          stdio: ["ignore", "pipe", "pipe"],
          timeout: 10 * 60 * 1000,
          maxBuffer: 256 * 1024 * 1024,
        },
      );
      input.log(
        `[cdocs] ${cdocIn.length} stdlib object(s) in ${((Date.now() - t4) / 1000).toFixed(1)}s`,
      );
    }
    cdocs = JSON.parse(readFileSync(cdocsPath, "utf8")) as Record<string, CDoc>;
    let merged = 0;
    for (const [key, c] of Object.entries(cdocs)) {
      const d = structure.records[key];
      if (d === undefined || d.error !== undefined) continue;
      if (
        (d.doc === undefined || d.doc.length === 0) &&
        c.doc !== undefined &&
        c.doc.length > 0
      ) {
        d.doc = c.doc;
        merged++;
      }
      if (d.type !== undefined && c.memberDocs !== undefined) {
        for (const m of d.type.members) {
          const md = c.memberDocs[m.name];
          if (m.doc === undefined && md !== undefined) m.doc = md;
        }
      }
      if (
        d.sig === undefined &&
        d.kind !== "class" &&
        d.kind !== "module" &&
        c.textSignature !== undefined &&
        d.signature !== undefined &&
        !d.signature.includes("(")
      ) {
        d.signature = `def ${d.signature}${c.textSignature}`;
      }
    }
    input.log(`[cdocs] merged docs into ${merged} record(s)`);
  }

  // described records by symbol id (the shape buildStructure consumes)
  const described: Record<string, PyDescribeV2> = {};
  let describedOk = 0;
  for (const [id, e] of needDescribe) {
    const d = lookupStructure(e.module, e.qualname, e.param);
    if (d !== undefined) {
      described[id] = d;
      describedOk++;
    }
  }
  for (const p of positions) {
    const h = hovered[`${p.path}:${p.line}:${p.col}`];
    if (h === undefined) continue;
    const rec = records.get(p.path);
    const sym = rec?.symbols.get(p.id);
    if (rec === undefined || sym === undefined) continue;
    const ref = hoverRef(rec, h.type);
    described[p.id] = { kind: sym.kind, declaredType: ref };
    sym.signature = `${sym.name}: ${h.type}`.slice(0, 200);
  }
  input.log(
    `[python] described ${describedOk}/${needDescribe.size} referenced symbol(s), ${Object.keys(hovered).length}/${positions.length} local(s) typed by hover`,
  );
  for (const rec of records.values()) {
    for (const [id, s] of rec.symbols) {
      if (id.startsWith("local:")) continue;
      const d = described[id.replace(/ as [A-Za-z_]\w*$/, "")];
      if (d === undefined || d.error !== undefined) continue;
      if (s.def.where === "corpus") {
        // structure comes from griffe below; docs only when the hover had none
        if (
          (s.doc === undefined || s.doc.length === 0) &&
          d.doc !== undefined &&
          d.doc.length > 0
        ) {
          s.doc = d.doc;
        }
        continue;
      }
      applyDescribe(s, d);
    }
  }
  // 5. a non-corpus `…/Class#method().` id IS a method whatever the hover or
  //    the interpreter said (typing aliases / __origin__ fallbacks describe
  //    `typing.AsyncGenerator.__anext__`-style symbols as plain functions).
  for (const rec of records.values()) {
    for (const [id, s] of rec.symbols) {
      if (s.def.where !== "corpus" && s.kind === "function" && isMethodId(id)) {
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
    describeMore: (entries) => {
      const out: Record<string, PyDescribeV2> = {};
      for (const e of entries) {
        const d = lookupStructure(e.module, e.qualname, e.param);
        if (d !== undefined) out[e.id] = d;
      }
      return out;
    },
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
}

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

/** `<id> as <name>` alias variants → the canonical id. */
function baseIdOfLocal(id: string): string {
  return id.replace(/ as [A-Za-z_]\w*$/, "");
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

/** v2 name kept for the existing tests / registry. */
export const scipPythonExtractor = pythonExtractor;
