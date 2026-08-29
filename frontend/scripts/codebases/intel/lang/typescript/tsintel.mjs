// SPDX-License-Identifier: AGPL-3.0-only
/**
 * tsintel — the TypeScript/JavaScript language-native intel program.
 *
 * Runs the PINNED TypeScript compiler API (typescript@6.0.3 from
 * `$INTEL_TOOLS/typescript`, never the clone's own copy) over a clone whose
 * dependencies are installed, and writes one JSON document of `IntelRecords`
 * (the build-side v2 shape of intel-spec.md §2 / intel-spec-v2.md §1, with
 * symbol IDS instead of indices) for every served file:
 *
 *   { tool, stats, symbols: { <id>: IntelSymbol }, files: { <rel>: { occurrences, enclosing, … } } }
 *
 * Sources inside this one program (plan v3, per-language source set):
 *  - resolution / occurrences / roles / kind / def location: `checker.getSymbolAtLocation`
 *    on every Identifier (+ module specifiers, JSX names), roles from the parent node;
 *  - structured signature + per-param `@param` docs: call signatures of the
 *    symbol's declared type (`getTypeOfSymbol`, overloads de-duplicated);
 *  - type shape + members incl. inherited: `getDeclaredTypeOfSymbol` →
 *    `getPropertiesOfType`, construct signatures, statics, enum exports,
 *    union constituents — the same path for corpus, lib.*.d.ts, @types/node
 *    and node_modules types;
 *  - origin / version / url: declaration path class (typescript/lib → stdlib,
 *    @types/node → stdlib `node:<module>`, node_modules → external via the
 *    nearest package.json, else corpus) + GitHub permalink / MDN / nodejs.org /
 *    npm urls built from (pkg, version, name) only.
 *
 * Determinism (portability gate): the clone and tools dirs are realpath'd at
 * entry; every emitted string goes through `scrub()` which rewrites
 * `import("<abs>")` type prints to repo-/package-relative form and replaces
 * any surviving absolute prefix with a placeholder (counted in stats.leaks —
 * must be 0). No timestamps, no machine names, sorted keys everywhere.
 *
 * Usage: node tsintel.mjs --job=<job.json>
 *   job = { clone, toolsDir, files: [rel…], language, slug, repo, commit,
 *           out, expectTs?, maxFullTypes?, quiet? }
 */
import { createRequire } from "node:module";
import fs from "node:fs";
import path from "node:path";
import os from "node:os";
import { performance } from "node:perf_hooks";

// ONE source for the version that lands in every sidecar's `tool` string: the
// lock next to this file (the adapter reads the same row and refuses records
// whose tool string differs, so a hardcoded copy here would drift).
const TSINTEL_VERSION = String(
  JSON.parse(fs.readFileSync(new URL("./tools.lock.json", import.meta.url), "utf8")).find((r) => r.tool === "tsintel")?.version ?? "0",
);
const MEMBER_CAP = 60;
const DOC_LINE_CAP = 12;
const OVERLOAD_CAP = 8;
const DEFAULT_TEXT_CAP = 60;

/* ------------------------------- job / setup ------------------------------ */

const argv = process.argv.slice(2);
const argOf = (n) => {
  const a = argv.find((x) => x.startsWith(`--${n}=`));
  return a === undefined ? undefined : a.slice(n.length + 3);
};
const jobPath = argOf("job");
if (jobPath === undefined) {
  console.error("usage: tsintel.mjs --job=<job.json>");
  process.exit(2);
}
const job = JSON.parse(fs.readFileSync(jobPath, "utf8"));
const clone = fs.realpathSync(job.clone);
const toolsDir = fs.realpathSync(job.toolsDir);
const servedFiles = [...job.files].sort();
const servedSet = new Set(servedFiles);
const quiet = job.quiet === true;
const log = (s) => {
  if (!quiet) process.stderr.write(`tsintel: ${s}\n`);
};

const requireTools = createRequire(path.join(toolsDir, "package.json"));
const ts = requireTools("typescript");
if (typeof ts.createProgram !== "function") {
  throw new Error(
    `tsintel: the typescript package at ${toolsDir} has no JS API (${ts.version}) — pin typescript@6.0.3`,
  );
}
if (job.expectTs !== undefined && ts.version !== job.expectTs) {
  throw new Error(
    `tsintel: typescript ${ts.version} at ${toolsDir}, expected ${job.expectTs}`,
  );
}
const tsLibDir = `${fs.realpathSync(path.dirname(requireTools.resolve("typescript/package.json")))}/lib/`;
const typesNodeVersion = (() => {
  try {
    return JSON.parse(
      fs.readFileSync(
        path.join(toolsDir, "node_modules", "@types", "node", "package.json"),
        "utf8",
      ),
    ).version;
  } catch {
    return undefined;
  }
})();

const t0 = performance.now();
const stats = {
  ts: ts.version,
  typesNode: typesNodeVersion,
  configs: 0,
  programs: 0,
  synthesizedPrograms: 0,
  programFiles: 0,
  servedFiles: servedFiles.length,
  filesWithoutProgram: 0,
  identifiers: 0,
  resolved: 0,
  unresolved: 0,
  unresolvedTop: {},
  occurrences: 0,
  symbols: 0,
  fullTypes: 0,
  lightTypes: 0,
  idCollisions: 0,
  leaks: 0,
  // occurrences of a ONE-component host root (`/tmp`, `/wt`, `/build`) that is
  // deliberately NOT rewritten (see hostRoots): host-descriptive, never emitted
  // into a sidecar — an ingest host with such a root must read this number.
  softLeaks: 0,
  wallMs: { programs: 0, walk: 0, structure: 0, total: 0 },
};

/* --------------------------------- utils ---------------------------------- */

const F = ts.SymbolFlags;
const TF =
  ts.TypeFormatFlags.UseAliasDefinedOutsideCurrentScope |
  ts.TypeFormatFlags.WriteArrowStyleSignature |
  ts.TypeFormatFlags.UseSingleQuotesForStringLiteralType;
/** hover-style `(a: T): R` for the one-line signature strings */
const TF_SIG =
  ts.TypeFormatFlags.UseAliasDefinedOutsideCurrentScope |
  ts.TypeFormatFlags.UseSingleQuotesForStringLiteralType;
/** printing the RIGHT-HAND SIDE of a type alias: without this flag the checker
 *  prints the alias by its own name (`type HonoOptions<E> = HonoOptions<E>`) */
const TF_ALIAS_RHS = ts.TypeFormatFlags.InTypeAlias;

const posix = (p) => p.split(path.sep).join("/");
const relClone = (abs) => posix(path.relative(clone, abs));

/** well-known ES / node symbols: the checker's internal member name for a
 *  computed symbol key is `__@iterator@80836` — the trailing number is a
 *  COMPILER-INTERNAL symbol id (it moves when anything else in the program
 *  moves), so it must never reach a sidecar. `[Symbol.iterator]` is what the
 *  source says; a unique symbol declared in code becomes `[<name>]`. */
const WELL_KNOWN_SYMBOLS = new Set([
  "iterator", "asyncIterator", "hasInstance", "isConcatSpreadable", "match", "matchAll",
  "replace", "search", "species", "split", "toPrimitive", "toStringTag", "unscopables",
  "dispose", "asyncDispose", "metadata",
]);
const INTERNAL_SYMBOL_NAME = /__@([A-Za-z_$][\w$]*)@\d+/g;
function unmangle(text) {
  if (typeof text !== "string" || !text.includes("__@")) return text;
  return text.replace(INTERNAL_SYMBOL_NAME, (_m, n) => (WELL_KNOWN_SYMBOLS.has(n) ? `[Symbol.${n}]` : `[${n}]`));
}

/** Rewrites `import("<abs>")` prints and any absolute prefix to placeholders. */
function scrub(text) {
  if (typeof text !== "string") return text;
  let s = unmangle(text);
  if (!s.includes("/")) return s;
  if (s.includes('import("')) {
    s = s.replace(/import\("([^"]+)"\)/g, (m, p) => {
      if (p.startsWith(`${clone}/`)) return `import("${p.slice(clone.length + 1)}")`;
      const nm = p.lastIndexOf("/node_modules/");
      if (nm >= 0) return `import("${p.slice(nm + "/node_modules/".length)}")`;
      if (p.startsWith(tsLibDir)) return `import("typescript/lib/${p.slice(tsLibDir.length)}")`;
      return m;
    });
  }
  if (s.includes(clone)) s = s.split(clone).join("$CLONE");
  if (s.includes(toolsDir)) s = s.split(toolsDir).join("$TOOLS");
  for (const root of hostRoots) {
    if (root.length > 1 && s.includes(root)) {
      stats.leaks++;
      if (leakSamples.length < 10) leakSamples.push(s.slice(0, 200));
      s = s.split(root).join("$ABS");
    }
  }
  for (const root of softRoots) {
    if (s.includes(`${root}/`)) {
      stats.softLeaks++;
      if (softLeakSamples.length < 10) softLeakSamples.push(s.slice(0, 200));
    }
  }
  return s;
}

/** host-specific prefixes that must never reach a record (the clone and
 *  tools dirs are rewritten first; these catch anything else) */
const tmpRoot = (() => {
  try {
    return fs.realpathSync(os.tmpdir());
  } catch {
    return os.tmpdir();
  }
})();
const candidateRoots = [...new Set([os.homedir(), os.tmpdir(), process.cwd(), path.dirname(clone), path.dirname(toolsDir)].map((d) => {
  try {
    return fs.realpathSync(d);
  } catch {
    return d;
  }
}))];
const hostRoots = candidateRoots
  // a one-component root (`/tmp`, `/root`, `/wt` inside a container) is not a
  // host fingerprint and DOES occur in library docs (`chdir('/tmp')` in the
  // @types/node doc of process.chdir): rewriting it made the Linux records
  // differ from macOS. Only ≥2-component roots (`/Users/x`, `/home/x`,
  // `/private/var/folders/…`) are fingerprints.
  .filter((d) => d !== "/" && d.split("/").filter(Boolean).length >= 2)
  .sort((a, b) => b.length - a.length);
/** the one-component WORKING roots we deliberately do NOT rewrite: counted
 *  (never rewritten) so an ingest host that clones into `/build` or `/w` sees a
 *  non-zero `stats.softLeaks` instead of a silent host string in a type.
 *  `os.tmpdir()` is excluded on purpose: `/tmp` occurs in library docs
 *  (`chdir('/tmp')` in @types/node) and would be pure noise. */
const softRoots = [...new Set([process.cwd(), path.dirname(clone), path.dirname(toolsDir)].map((d) => {
  try {
    return fs.realpathSync(d);
  } catch {
    return d;
  }
}))]
  .filter((d) => d !== "/" && d.split("/").filter(Boolean).length === 1 && d !== tmpRoot)
  .sort((a, b) => b.length - a.length);

const collapse = (s) => s.replace(/\s+/g, " ").trim();
const cap = (s, n = DEFAULT_TEXT_CAP) =>
  s.length <= n ? s : `${s.slice(0, n - 1)}…`;

const pkgCache = new Map();
/** nearest package.json with a name above `file` (stops at the clone root / fs root) */
function nearestPkg(file) {
  let dir = path.dirname(file);
  const seen = [];
  while (dir.length > 1) {
    const hit = pkgCache.get(dir);
    if (hit !== undefined) {
      for (const d of seen) pkgCache.set(d, hit);
      return hit === null ? undefined : hit;
    }
    seen.push(dir);
    const pj = path.join(dir, "package.json");
    if (fs.existsSync(pj)) {
      try {
        const p = JSON.parse(fs.readFileSync(pj, "utf8"));
        if (typeof p.name === "string" && p.name.length > 0) {
          const info = { dir, name: p.name, version: String(p.version ?? "") };
          for (const d of seen) pkgCache.set(d, info);
          return info;
        }
      } catch {
        /* unreadable package.json: keep walking */
      }
    }
    dir = path.dirname(dir);
  }
  for (const d of seen) pkgCache.set(d, null);
  return undefined;
}

const NODE_MAJOR = (v) => (v ? String(v).split(".")[0] : "latest");

/** Origin classification of a declaration file (spec §1 `def`). */
const whereCache = new Map();
function classify(file) {
  const hit = whereCache.get(file);
  if (hit !== undefined) return hit;
  let out;
  if (file.startsWith(tsLibDir)) {
    const base = path.basename(file);
    const lib = base.replace(/^lib\.|\.d\.ts$/g, "");
    out = {
      where: "stdlib",
      path: `typescript@${ts.version}/lib/${base}`,
      pkg: `lib.${lib}`,
      module: "typescript",
      version: `typescript ${ts.version}`,
      rank: 1,
      lib,
    };
  } else {
    const nm = file.lastIndexOf("/node_modules/");
    if (nm >= 0) {
      const p = nearestPkg(file);
      const rel = p ? posix(path.relative(p.dir, file)) : file.slice(nm + "/node_modules/".length);
      if (p?.name === "@types/node") {
        const mod = rel.replace(/\.d\.ts$/, "").replace(/^ts\d+\.\d+\//, "");
        out = {
          where: "stdlib",
          path: `@types/node@${p.version}/${rel}`,
          pkg: `node:${mod}`,
          module: "node",
          version: `@types/node ${p.version}`,
          rank: 2,
          nodeModule: mod,
        };
      } else if (p?.name === "typescript" && rel.startsWith("lib/lib.")) {
        // the clone's own typescript copy (reached through a triple-slash
        // reference or `types`): same stdlib namespace, its own version
        const base = path.basename(file);
        const lib = base.replace(/^lib\.|\.d\.ts$/g, "");
        out = {
          where: "stdlib",
          path: `typescript@${p.version}/lib/${base}`,
          pkg: `lib.${lib}`,
          module: "typescript",
          version: `typescript ${p.version}`,
          rank: 1,
          lib,
        };
      } else {
        const name = p?.name ?? rel.split("/").slice(0, rel.startsWith("@") ? 2 : 1).join("/");
        const version = p?.version ?? "";
        out = {
          where: "external",
          path: `${name}@${version}/${rel}`,
          pkg: name,
          module: name,
          version,
          rank: 3,
        };
      }
    } else if (file.startsWith(`${clone}/`)) {
      out = { where: "corpus", path: relClone(file), rank: 0 };
    } else {
      // outside the clone and not under node_modules (should not happen):
      // treat as external with a scrubbed path
      out = { where: "external", path: scrub(file), pkg: "", module: "", version: "", rank: 4 };
      stats.leaks++;
    }
  }
  whereCache.set(file, out);
  return out;
}

function urlFor(cls, name, line) {
  // name = the top-level declaration the symbol hangs off (chain head)
  if (cls.where === "corpus") {
    return job.repo && job.commit
      ? `https://${job.repo}/blob/${job.commit}/${cls.path}${line ? `#L${line}` : ""}`
      : undefined;
  }
  if (cls.where === "stdlib") {
    if (cls.lib !== undefined) {
      // constructed MDN urls (not verified per symbol): DOM libs → Web/API,
      // ES libs → JavaScript global objects
      const head = name.split(".")[0];
      return cls.lib.startsWith("dom") || cls.lib.startsWith("webworker")
        ? `https://developer.mozilla.org/docs/Web/API/${head}`
        : `https://developer.mozilla.org/docs/Web/JavaScript/Reference/Global_Objects/${head}`;
    }
    if (cls.nodeModule !== undefined) {
      const mod = cls.nodeModule.replace(/^globals.*$/, "globals");
      return `https://nodejs.org/docs/latest-v${NODE_MAJOR(cls.version.split(" ")[1])}.x/api/${mod}.html`;
    }
    return undefined;
  }
  if (cls.pkg) return `https://www.npmjs.com/package/${cls.pkg}/v/${cls.version}`;
  return undefined;
}

/** lib.dom / lib.es* doc comments carry the exact per-SYMBOL MDN link
 *  (`[MDN Reference](https://developer.mozilla.org/docs/Web/API/console/error_static)`);
 *  prefer it over the per-PAGE url `urlFor` constructs from the name. */
const MDN_LINK = /https:\/\/developer\.mozilla\.org\/[^\s)\]<>"'`]+/;
function mdnUrlInDoc(doc) {
  if (doc === undefined) return undefined;
  for (const line of doc) {
    const m = MDN_LINK.exec(line);
    if (m) return m[0].replace(/[.,;]+$/, "");
  }
  return undefined;
}

/* ------------------------------ config discovery -------------------------- */

const SKIP_DIRS = new Set(["node_modules", ".git", "dist", "build", "coverage", ".cache", ".next", "out"]);
function findConfigs(dir, acc) {
  let entries;
  try {
    entries = fs.readdirSync(dir, { withFileTypes: true });
  } catch {
    return acc;
  }
  for (const e of entries) {
    if (e.isDirectory()) {
      if (!SKIP_DIRS.has(e.name)) findConfigs(path.join(dir, e.name), acc);
    } else if (/^(tsconfig[\w.-]*|jsconfig[\w.-]*)\.json$/.test(e.name)) {
      acc.push(path.join(dir, e.name));
    }
  }
  return acc;
}

const OVERRIDES = {
  noEmit: true,
  composite: false,
  incremental: false,
  declaration: false,
  declarationMap: false,
  sourceMap: false,
  inlineSourceMap: false,
  tsBuildInfoFile: undefined,
  skipLibCheck: true,
  ignoreDeprecations: "6.0",
  // never let the checker stop early on errors
  noEmitOnError: false,
};

const parseHost = {
  ...ts.sys,
  onUnRecoverableConfigFileDiagnostic: (d) => {
    throw new Error(ts.flattenDiagnosticMessageText(d.messageText, "\n"));
  },
};

const configs = [];
for (const cfgPath of findConfigs(clone, []).sort()) {
  let parsed;
  try {
    parsed = ts.getParsedCommandLineOfConfigFile(cfgPath, {}, parseHost);
  } catch (e) {
    log(`config ${relClone(cfgPath)} unreadable: ${String(e.message ?? e)}`);
    continue;
  }
  if (!parsed) continue;
  const roots = parsed.fileNames.map((f) => fs.existsSync(f) ? fs.realpathSync(f) : f);
  const served = roots.filter((f) => servedSet.has(relClone(f)));
  if (served.length === 0) continue;
  configs.push({
    rel: relClone(cfgPath),
    dir: path.dirname(cfgPath),
    depth: relClone(cfgPath).split("/").length,
    roots,
    rootSet: new Set(roots),
    options: { ...parsed.options, ...OVERRIDES },
    projectReferences: parsed.projectReferences,
    servedCount: served.length,
  });
}
stats.configs = configs.length;

/** the config for a served file: deepest config dir that is an ancestor of
 *  the file, then fewest roots (a build config over a spec superset), then name */
function configFor(abs) {
  let best;
  for (const c of configs) {
    if (!c.rootSet.has(abs)) continue;
    if (!abs.startsWith(`${c.dir}/`)) continue;
    if (
      best === undefined ||
      c.depth > best.depth ||
      (c.depth === best.depth && c.roots.length < best.roots.length) ||
      (c.depth === best.depth && c.roots.length === best.roots.length && c.rel < best.rel)
    ) {
      best = c;
    }
  }
  return best;
}

const assignment = new Map(); // config key → [abs files]
const leftovers = new Map(); // top dir → [abs files]
for (const rel of servedFiles) {
  const abs = path.join(clone, rel);
  const c = configFor(abs);
  if (c !== undefined) {
    (assignment.get(c.rel) ?? assignment.set(c.rel, []).get(c.rel)).push(abs);
  } else {
    const top = rel.includes("/") ? rel.split("/")[0] : ".";
    (leftovers.get(top) ?? leftovers.set(top, []).get(top)).push(abs);
  }
}

const typeRoots = [
  path.join(clone, "node_modules", "@types"),
  path.join(toolsDir, "node_modules", "@types"),
].filter((d) => fs.existsSync(d));

function synthesizedOptions() {
  return {
    ...OVERRIDES,
    allowJs: true,
    checkJs: false,
    target: ts.ScriptTarget.ES2022,
    module: ts.ModuleKind.ESNext,
    moduleResolution: ts.ModuleResolutionKind.Bundler,
    allowImportingTsExtensions: true,
    resolveJsonModule: true,
    esModuleInterop: true,
    allowSyntheticDefaultImports: true,
    jsx: ts.JsxEmit.Preserve,
    maxNodeModuleJsDepth: 1,
    types: ["node"],
    typeRoots,
    lib: ["lib.es2022.d.ts", "lib.dom.d.ts", "lib.dom.iterable.d.ts"],
    strict: false,
  };
}

/* ------------------------------ program units ----------------------------- */

const units = [];
for (const c of configs) {
  const files = assignment.get(c.rel);
  if (files === undefined) continue;
  units.push({ id: c.rel, rootNames: c.roots, options: c.options, projectReferences: c.projectReferences, files: files.sort(), synthesized: false });
}
for (const [top, files] of [...leftovers.entries()].sort()) {
  units.push({ id: `synthesized:${top}`, rootNames: files.sort(), options: synthesizedOptions(), files: files.sort(), synthesized: true });
}
units.sort((a, b) => (a.id < b.id ? -1 : a.id > b.id ? 1 : 0));

/* ------------------------------ symbol table ------------------------------ */

/** id → record */
const table = new Map();
/** Symbol object → id (weak: symbols of a finished program must be collectable) */
const idOf = new WeakMap();
/** id → declaration key "<file>:<pos>" (collision guard across programs: the
 *  same declaration seen through another program's checker is the SAME id) */
const declKeyOfId = new Map();
/** pending structure work: [symbol, level] */
const queue = [];
const files = {};
const unresolvedTop = new Map();
const leakSamples = [];
const softLeakSamples = [];

let checker; // current program's checker
let program;

// (`ts` is untyped here — createRequire — so predicate chains are written as
// `.some()` over the predicates rather than `||`, which the type-aware lint
// cannot tell from a nullish fallback)
const anyOf = (preds) => (n) => preds.some((f) => f !== undefined && f(n));
const isFunctionLike = anyOf([ts.isFunctionLike, ts.isClassStaticBlockDeclaration]);
const isBlockScope = anyOf([ts.isBlock, ts.isCaseBlock, ts.isForStatement, ts.isForInStatement, ts.isForOfStatement, ts.isCatchClause]);

/** local = declared inside a function body / block (never shared, no url) */
function isLocalDecl(decl) {
  for (let n = decl.parent; n; n = n.parent) {
    if (ts.isSourceFile(n) || ts.isModuleBlock(n) || ts.isModuleDeclaration(n)) return false;
    if (ts.isClassLike(n) || ts.isInterfaceDeclaration(n) || ts.isTypeLiteralNode(n) || ts.isEnumDeclaration(n) || ts.isTypeAliasDeclaration(n)) {
      // members of module-level containers are not local; but a class inside
      // a function is — keep walking to be sure
      continue;
    }
    if (isFunctionLike(n) || isBlockScope(n)) return true;
  }
  return false;
}

function declName(decl) {
  const n = decl.name;
  if (n === undefined) return undefined;
  if (ts.isIdentifier(n) || ts.isPrivateIdentifier(n) || ts.isStringLiteral(n) || ts.isNumericLiteral(n)) return n.text;
  if (ts.isComputedPropertyName(n)) return `[${collapse(n.expression.getText())}]`;
  return collapse(n.getText());
}

/** container chain of a declaration: names of enclosing named declarations */
function chainOf(decl) {
  const names = [];
  for (let n = decl.parent; n && !ts.isSourceFile(n); n = n.parent) {
    if (
      ts.isModuleDeclaration(n) ||
      ts.isClassLike(n) ||
      ts.isInterfaceDeclaration(n) ||
      ts.isEnumDeclaration(n) ||
      ts.isTypeAliasDeclaration(n) ||
      ts.isFunctionDeclaration(n) ||
      ts.isMethodDeclaration(n) ||
      ts.isMethodSignature(n) ||
      ts.isVariableDeclaration(n) ||
      ts.isPropertyAssignment(n) ||
      ts.isPropertyDeclaration(n) ||
      ts.isPropertySignature(n)
    ) {
      const nm = ts.isModuleDeclaration(n) && ts.isStringLiteral(n.name) ? n.name.text : declName(n);
      if (nm !== undefined) names.unshift(nm);
    }
  }
  return names;
}

function primaryDecl(sym) {
  const decls = sym.declarations ?? [];
  if (decls.length === 0) return undefined;
  if (decls.length === 1) return decls[0];
  // corpus < typescript/lib < @types/node < external; then path, then line
  const keyed = decls.map((d) => {
    const sf = d.getSourceFile();
    const cls = classify(sf.fileName);
    return { d, k: [cls.rank, cls.path, d.getStart(sf)] };
  });
  keyed.sort((a, b) => a.k[0] - b.k[0] || (a.k[1] < b.k[1] ? -1 : a.k[1] > b.k[1] ? 1 : 0) || a.k[2] - b.k[2]);
  return keyed[0].d;
}

function nameNodeOf(decl) {
  return decl.name ?? decl;
}

function lineColOf(node) {
  const sf = node.getSourceFile();
  const { line, character } = sf.getLineAndCharacterOfPosition(nameNodeOf(node).getStart(sf));
  return { sf, line, col: character };
}

function kindOf(sym, decl) {
  const f = sym.flags;
  if (f & F.Class) return "class";
  if (f & F.Interface) return "interface";
  if (f & F.TypeAlias) return "type";
  if (f & F.Enum) return "enum";
  if (f & F.EnumMember) return "constant";
  if (f & F.Function) return "function";
  if (f & F.Method) return "method";
  if (f & F.Constructor) return "method";
  if (f & (F.Property | F.Accessor)) return "field";
  if (decl && ts.isParameter(decl)) return "parameter";
  if (decl && ts.isBindingElement(decl)) {
    for (let n = decl.parent; n; n = n.parent) {
      if (ts.isParameter(n)) return "parameter";
      if (ts.isVariableDeclaration(n)) {
        return ts.getCombinedNodeFlags(n) & ts.NodeFlags.Const ? "constant" : "variable";
      }
      if (!ts.isBindingElement(n) && !ts.isObjectBindingPattern(n) && !ts.isArrayBindingPattern(n)) break;
    }
    return "variable";
  }
  if (f & (F.BlockScopedVariable | F.FunctionScopedVariable)) {
    const d = sym.valueDeclaration ?? decl;
    const isConst = d && ts.isVariableDeclaration(d) && ts.getCombinedNodeFlags(d) & ts.NodeFlags.Const;
    return isConst ? "constant" : "variable";
  }
  if (f & F.TypeParameter) return "type";
  if (f & (F.ValueModule | F.NamespaceModule)) {
    return decl && ts.isSourceFile(decl) ? "module" : "module";
  }
  return "unknown";
}

function idFor(sym) {
  const known = idOf.get(sym);
  if (known !== undefined) return known;
  const decl = primaryDecl(sym);
  let id;
  if (decl === undefined) {
    id = `ts:unknown:${sym.name}`;
  } else {
    const { sf, line, col } = lineColOf(decl);
    const cls = classify(sf.fileName);
    const name = ts.isSourceFile(decl) ? "" : (declName(decl) ?? sym.name);
    if (ts.isSourceFile(decl)) {
      id = `ts:${cls.where}:${cls.path}`;
    } else if (cls.where === "corpus" && isLocalDecl(decl)) {
      id = `local:${cls.path}:${line + 1}:${col + 1}:${name}`;
    } else {
      const chain = [...chainOf(decl), name].join(".");
      id = `ts:${cls.where}:${cls.path}#${chain}`;
    }
  }
  // collision guard: a different DECLARATION with the same id gets a suffix
  const key = decl === undefined ? `?:${sym.name}` : `${decl.getSourceFile().fileName}:${decl.getStart(decl.getSourceFile())}`;
  const other = declKeyOfId.get(id);
  if (other !== undefined && other !== key && decl !== undefined) {
    // e.g. the same property name in several module-level object literals:
    // disambiguate by declaration position (order-independent)
    stats.idCollisions++;
    const { line, col } = lineColOf(decl);
    id = `${id}@${line + 1}:${col + 1}`;
  }
  declKeyOfId.set(id, key);
  idOf.set(sym, id);
  return id;
}

const docText = (parts) => scrub(ts.displayPartsToString(parts));

function docLines(sym, extraTags = true) {
  let text = "";
  try {
    text = docText(sym.getDocumentationComment(checker));
  } catch {
    text = "";
  }
  const lines = text.split(/\r?\n/).map((l) => l.replace(/\s+$/, ""));
  if (extraTags) {
    let tags = [];
    try {
      tags = sym.getJsDocTags(checker);
    } catch {
      tags = [];
    }
    for (const t of tags) {
      if (!["returns", "return", "deprecated", "see", "since", "default", "throws"].includes(t.name)) continue;
      const tt = collapse(docText(t.text ?? []));
      lines.push(`@${t.name}${tt ? ` ${tt}` : ""}`);
    }
  }
  while (lines.length > 0 && lines[0].trim() === "") lines.shift();
  while (lines.length > 0 && lines[lines.length - 1].trim() === "") lines.pop();
  return lines.length > 0 ? lines.slice(0, DOC_LINE_CAP) : undefined;
}

function firstDocLine(sym) {
  const d = docLines(sym, false);
  return d === undefined ? undefined : d[0];
}

const typeText = (type, node, extraFlags = 0) => scrub(collapse(checker.typeToString(type, node, TF | extraFlags)));

/** the head symbol of a type when it names a declaration a learner can drill into */
function headSymbolOf(type) {
  if (!type) return undefined;
  const alias = type.aliasSymbol;
  if (alias && alias.declarations?.length) return alias;
  const s = type.symbol;
  if (!s || !s.declarations?.length) return undefined;
  if (s.name === "__type" || s.name === "__object" || s.name === "__function" || s.name === "__class") return undefined;
  if (s.flags & (F.Class | F.Interface | F.Enum | F.TypeAlias | F.TypeParameter | F.EnumMember)) return s;
  return undefined;
}

function argsOf(type) {
  if (!type) return [];
  if (type.aliasSymbol && type.aliasTypeArguments) return [...type.aliasTypeArguments];
  if (type.flags & ts.TypeFlags.Object && type.objectFlags & ts.ObjectFlags.Reference) {
    try {
      return [...checker.getTypeArguments(type)];
    } catch {
      return [];
    }
  }
  if (type.isUnion?.() || type.isIntersection?.()) return [...type.types];
  return [];
}

/** TypeRef: text + head symbol id + nested parts with offsets into text */
function typeRefOf(type, node, level) {
  const text = typeText(type, node);
  const out = { text };
  const head = headSymbolOf(type);
  if (head !== undefined) {
    out.symbol = ensure(head, level);
  }
  const parts = [];
  let cursor = head !== undefined ? Math.max(0, text.indexOf(head.name) + head.name.length) : 0;
  const seen = new Set();
  const walk = (t, depth) => {
    if (depth > 2 || parts.length >= 8) return;
    for (const a of argsOf(t)) {
      const h = headSymbolOf(a);
      if (h !== undefined && !seen.has(h)) {
        const re = new RegExp(`(^|[^\\w$])${h.name.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")}(?![\\w$])`);
        const m = re.exec(text.slice(cursor));
        if (m) {
          const at = cursor + m.index + m[1].length;
          parts.push({ text: h.name, symbol: ensure(h, level), at: [at, at + h.name.length] });
          seen.add(h);
          cursor = at + h.name.length;
        }
      }
      walk(a, depth + 1);
    }
  };
  walk(type, 0);
  if (parts.length > 0) {
    parts.sort((a, b) => a.at[0] - b.at[0]);
    out.parts = parts;
  }
  return out;
}

/** parts offsets were computed against the printed text; re-find them in
 *  `newText` (the clause as written) or drop the ones that do not occur */
function refitParts(ref, newText) {
  const out = { text: newText };
  if (ref.symbol !== undefined) out.symbol = ref.symbol;
  const parts = [];
  let cursor = 0;
  for (const p of ref.parts ?? []) {
    const re = new RegExp(`(^|[^\\w$])${p.text.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")}(?![\\w$])`);
    const m = re.exec(newText.slice(cursor));
    if (!m) continue;
    const at = cursor + m.index + m[1].length;
    parts.push({ text: p.text, symbol: p.symbol, at: [at, at + p.text.length] });
    cursor = at + p.text.length;
  }
  if (parts.length > 0) out.parts = parts;
  return out;
}

function modifiersOf(decl) {
  const out = [];
  if (decl && ts.canHaveModifiers(decl)) {
    for (const m of ts.getModifiers(decl) ?? []) {
      const t = ts.tokenToString(m.kind);
      if (t !== undefined) out.push(t);
    }
  }
  return out;
}

function keywordOf(decl) {
  if (decl === undefined) return undefined;
  if (ts.isFunctionDeclaration(decl) || ts.isFunctionExpression(decl)) return "function";
  if (ts.isArrowFunction(decl)) return "=>";
  if (ts.isMethodDeclaration(decl) || ts.isMethodSignature(decl)) return "method";
  if (ts.isConstructorDeclaration(decl) || ts.isConstructSignatureDeclaration(decl)) return "constructor";
  if (ts.isGetAccessor(decl)) return "get";
  if (ts.isSetAccessor(decl)) return "set";
  if (ts.isCallSignatureDeclaration(decl)) return "call";
  if (ts.isFunctionTypeNode(decl)) return "=>";
  return undefined;
}

function paramOf(p, node, level) {
  const d = p.valueDeclaration;
  const out = {};
  let name = p.name;
  if (d && ts.isParameter(d) && !ts.isIdentifier(d.name)) name = cap(collapse(d.name.getText()), 40);
  if (name && !name.startsWith("__")) out.name = name;
  try {
    out.type = typeRefOf(checker.getTypeOfSymbol(p), node, level);
  } catch {
    /* no type */
  }
  if (d && ts.isParameter(d)) {
    if (d.initializer) out.default = scrub(cap(collapse(d.initializer.getText())));
    if (d.dotDotDotToken) out.variadic = true;
    if (checker.isOptionalParameter(d)) out.optional = true;
  }
  const doc = firstDocLine(p);
  if (doc !== undefined) out.doc = doc;
  return out;
}

function typeParamsText(tps, node) {
  if (!tps || tps.length === 0) return undefined;
  return tps.map((tp) => {
    const d = tp.symbol?.declarations?.[0];
    if (d && ts.isTypeParameterDeclaration(d)) return scrub(collapse(d.getText()));
    return typeText(tp, node);
  });
}

function sigOf(sig, node, level) {
  const decl = sig.getDeclaration();
  const out = {};
  const kw = keywordOf(decl);
  if (kw !== undefined) out.keyword = kw;
  const mods = modifiersOf(decl);
  if (mods.length > 0) out.modifiers = mods;
  if (sig.thisParameter) out.receiver = paramOf(sig.thisParameter, node, level);
  const tps = typeParamsText(sig.typeParameters, node);
  if (tps !== undefined) out.typeParams = tps;
  out.params = sig.getParameters().map((p) => paramOf(p, node, level));
  const ret = sig.getReturnType();
  out.returns = [{ type: typeRefOf(ret, node, level) }];
  return out;
}

function sigText(sig, node) {
  return scrub(collapse(checker.signatureToString(sig, node, TF_SIG)));
}

/** unique call signatures of a type (merged declarations duplicate them) */
function callSignatures(type, node) {
  const seen = new Set();
  const out = [];
  for (const s of type.getCallSignatures()) {
    const t = sigText(s, node);
    if (seen.has(t)) continue;
    seen.add(t);
    out.push({ sig: s, text: t });
  }
  return out;
}

const isTypeOnly = (sym) =>
  (sym.flags & (F.Interface | F.TypeAlias | F.TypeParameter)) !== 0 && (sym.flags & F.Value) === 0;

function isExportedDecl(decl, sym) {
  if (decl === undefined) return undefined;
  const sf = decl.getSourceFile();
  if (sf.isDeclarationFile) return true;
  if (ts.isSourceFile(decl)) return true;
  if (ts.getCombinedModifierFlags(decl) & ts.ModifierFlags.Export) return true;
  const p = decl.parent;
  if (p && (ts.isClassLike(p) || ts.isInterfaceDeclaration(p) || ts.isTypeLiteralNode(p) || ts.isEnumDeclaration(p))) {
    const mods = modifiersOf(decl);
    return !mods.includes("private") && !mods.includes("protected") && !(sym.name ?? "").startsWith("#");
  }
  if (p && ts.isVariableDeclarationList(p) && p.parent && ts.isVariableStatement(p.parent)) {
    return (ts.getCombinedModifierFlags(p.parent) & ts.ModifierFlags.Export) !== 0;
  }
  return false;
}

function memberOf(m, node, level, isStatic) {
  const d = m.valueDeclaration ?? m.declarations?.[0];
  let mt;
  try {
    mt = checker.getTypeOfSymbol(m);
  } catch {
    mt = undefined;
  }
  const calls = mt ? callSignatures(mt, node) : [];
  const isMethod =
    (m.flags & F.Method) !== 0 ||
    (calls.length > 0 && d !== undefined && anyOf([ts.isMethodSignature, ts.isMethodDeclaration])(d));
  const mods = modifiersOf(d);
  const mname = unmangle(m.name);
  const out = {
    name: mname,
    kind: m.flags & F.EnumMember ? "variant" : isMethod ? "method" : m.flags & F.Accessor ? "property" : "field",
  };
  if (isMethod && calls.length > 0) {
    out.sig = sigOf(calls[0].sig, node, level);
    out.sigText = `${mname}${calls[0].text}${calls.length > 1 ? ` (+${calls.length - 1} overloads)` : ""}`;
  } else if (mt) {
    out.type = typeRefOf(mt, node, level);
  }
  const doc = firstDocLine(m);
  if (doc !== undefined) out.doc = doc;
  if (d !== undefined && m.declarations?.length) out.symbol = ensure(m, level);
  out.exported = !mods.includes("private") && !mods.includes("protected") && !m.name.startsWith("#");
  if (isStatic || mods.includes("static")) out.static = true;
  return out;
}

/** a class is also a value: one constructor row (first unique construct
 *  signature) in front, then its static members */
function classConstructorAndStatics(sym, node, level, members) {
  let ctorType;
  try {
    ctorType = checker.getTypeOfSymbol(sym);
  } catch {
    ctorType = undefined;
  }
  if (!ctorType) return;
  const seen = new Set();
  for (const cs of ctorType.getConstructSignatures()) {
    const t = sigText(cs, node);
    if (seen.has(t)) continue;
    seen.add(t);
    const ctorCount = ctorType.getConstructSignatures().length;
    const mem = { name: "constructor", kind: "constructor", sig: sigOf(cs, node, level), sigText: `new${t}${ctorCount > 1 ? ` (+${ctorCount - 1} overloads)` : ""}` };
    const doc = docText(cs.getDocumentationComment(checker)).split("\n")[0];
    if (doc) mem.doc = doc;
    mem.exported = true;
    members.unshift(mem);
    break;
  }
  let statics = [];
  try {
    statics = checker.getPropertiesOfType(ctorType).filter((s) => !(s.flags & F.Prototype) && s.name !== "prototype");
  } catch {
    statics = [];
  }
  for (const s of statics) members.push(memberOf(s, node, level, true));
}

function typeInfoOf(sym, decl, node, level, full) {
  let declared;
  try {
    declared = checker.getDeclaredTypeOfSymbol(sym);
  } catch {
    return undefined;
  }
  let shape = "other";
  if (sym.flags & F.Class) {
    shape = "class";
  } else if (sym.flags & F.Interface) {
    shape = "interface";
  } else if (sym.flags & F.Enum) {
    shape = "enum";
  } else if (sym.flags & F.TypeAlias) {
    if (declared.isUnion()) shape = "union";
    else if (declared.getCallSignatures().length > 0 && checker.getPropertiesOfType(declared).length === 0) shape = "function";
    else if (declared.flags & ts.TypeFlags.Object) shape = "alias";
    else if (declared.flags & (ts.TypeFlags.Primitive | ts.TypeFlags.Literal | ts.TypeFlags.StringLike | ts.TypeFlags.NumberLike | ts.TypeFlags.BooleanLike)) shape = "primitive";
    else shape = "alias";
  } else if (sym.flags & F.TypeParameter) {
    shape = "other";
  }
  const out = { shape };
  if (decl && (ts.isClassLike(decl) || ts.isInterfaceDeclaration(decl) || ts.isTypeAliasDeclaration(decl))) {
    const tps = decl.typeParameters?.map((tp) => scrub(collapse(tp.getText())));
    if (tps && tps.length > 0) out.typeParams = tps;
    const ext = [];
    const impl = [];
    for (const hc of decl.heritageClauses ?? []) {
      for (const t of hc.types) {
        let ref;
        try {
          ref = refitParts(typeRefOf(checker.getTypeAtLocation(t), node, level), scrub(collapse(t.getText())));
        } catch {
          ref = { text: scrub(collapse(t.getText())) };
        }
        (hc.token === ts.SyntaxKind.ExtendsKeyword ? ext : impl).push(ref);
      }
    }
    if (ext.length > 0) out.extends = ext;
    if (impl.length > 0) out.implements = impl;
  }
  let aliasUnderlying;
  if (sym.flags & F.TypeAlias) {
    // `.text` is filled in at the END of this function on purpose: see the note
    // there — printing a long alias RHS first poisons the member prints.
    aliasUnderlying = { text: "" };
    out.underlying = aliasUnderlying;
    const head = headSymbolOf(declared);
    if (head !== undefined && head !== sym) out.underlying.symbol = ensure(head, level);
  }
  const members = [];
  let total = 0;
  if (full) {
    if (sym.flags & F.Enum) {
      const exps = sym.exports ? [...sym.exports.values()] : [];
      for (const m of exps) {
        if (!(m.flags & F.EnumMember)) continue;
        const v = m.valueDeclaration && ts.isEnumMember(m.valueDeclaration) ? checker.getConstantValue(m.valueDeclaration) : undefined;
        const mem = { name: m.name, kind: "variant" };
        if (v !== undefined) mem.type = { text: typeof v === "string" ? `'${v}'` : String(v) };
        const doc = firstDocLine(m);
        if (doc !== undefined) mem.doc = doc;
        mem.symbol = ensure(m, level);
        mem.exported = true;
        members.push(mem);
      }
    } else if (shape === "union") {
      for (const t of declared.types) {
        const h = headSymbolOf(t);
        const mem = { name: cap(typeText(t, node), 80), kind: "variant" };
        if (h !== undefined) mem.symbol = ensure(h, level);
        members.push(mem);
      }
    } else {
      let props = [];
      try {
        props = checker.getPropertiesOfType(declared).filter((p) => !(p.flags & F.Prototype));
      } catch {
        props = [];
      }
      for (const m of props) members.push(memberOf(m, node, level, false));
      if (sym.flags & F.Class) classConstructorAndStatics(sym, node, level, members);
    }
    // one row per name: instance members win over statics of the same name
    // (EventEmitter.on / WebSocket.OPEN), one constructor row, union
    // constituents that print alike collapse
    const seenNames = new Set();
    const unique = [];
    for (const m of members) {
      if (seenNames.has(m.name)) continue;
      seenNames.add(m.name);
      unique.push(m);
    }
    members.length = 0;
    members.push(...unique);
    total = members.length;
    // exported first, then by name (spec v2 §1) — the join sorts again (idempotent)
    members.sort((a, b) => Number(b.exported === true) - Number(a.exported === true) || (a.name < b.name ? -1 : a.name > b.name ? 1 : 0));
  } else {
    try {
      total = sym.flags & F.Enum ? [...(sym.exports?.values() ?? [])].length : shape === "union" ? declared.types.length : checker.getPropertiesOfType(declared).length;
    } catch {
      total = 0;
    }
  }
  out.members = members.slice(0, MEMBER_CAP);
  out.memberTotal = total;
  // LAST print of this record: a long alias RHS exceeds the checker's 160-char
  // truncation budget and prints nested tuples/objects as `[...]` — and the
  // checker CACHES that truncated form, so every later print of the same nested
  // type is truncated too (verified: hono `src/jsx/dom/render.ts#Context` lost 2
  // of 6 union constituents to `[...]` collapsing when this ran first).
  if (aliasUnderlying !== undefined) aliasUnderlying.text = typeText(declared, node, TF_ALIAS_RHS);
  return out;
}

/** queue a symbol for a record at `level` (returns its id) */
function ensure(sym, level) {
  const id = idFor(sym);
  const rec = table.get(id);
  if (rec === undefined) {
    table.set(id, { id, level, pending: true });
    queue.push([sym, level]);
  } else if (rec.pending && level < rec.level) {
    rec.level = level;
  }
  return id;
}

const maxFullTypes = job.maxFullTypes ?? 6000;

function buildRecord(sym, level) {
  const id = idFor(sym);
  const decl = primaryDecl(sym);
  const kind = kindOf(sym, decl);
  const rec = { id, kind, name: sym.name, tier: "precise" };
  if (decl === undefined) {
    rec.signature = sym.name;
    rec.def = { where: "external", path: "" };
    return rec;
  }
  const { sf, line } = lineColOf(decl);
  const cls = classify(sf.fileName);
  const node = decl;
  const isModule = anyOf([ts.isSourceFile, ts.isModuleDeclaration])(decl);
  const chain = chainOf(decl);
  const name = unmangle(
    ts.isSourceFile(decl)
      ? path.basename(sf.fileName).replace(/\.(d\.ts|tsx?|mts|cts|jsx?|mjs|cjs|json)$/, "")
      : // the checker's internal name for a constructor is `__constructor`; the
        // source (and the typed segment) says `constructor`
        sym.flags & F.Constructor
        ? "constructor"
        : (declName(decl) ?? sym.name),
  );
  rec.name = name;
  if (chain.length > 0) rec.qualifiedName = [...chain, name].join(".");
  // def
  rec.def = { where: cls.where, path: cls.path, line: line + 1 };
  if (cls.pkg !== undefined && cls.pkg !== "") rec.def.pkg = cls.pkg;
  if (cls.where === "corpus" && job.repo) rec.def.module = job.repo;
  else if (cls.module) rec.def.module = cls.module;
  if (cls.version) rec.def.version = cls.version;
  const url = id.startsWith("local:") ? undefined : urlFor(cls, chain[0] ?? name, line + 1);
  if (url !== undefined) rec.def.url = url;
  // doc
  const doc = docLines(sym);
  if (doc !== undefined) rec.doc = doc;
  // per-symbol MDN link out of the doc beats the constructed per-page url
  if (cls.where === "stdlib" && cls.lib !== undefined) {
    const exact = mdnUrlInDoc(doc);
    if (exact !== undefined) rec.def.url = exact;
  }
  const exported = id.startsWith("local:") ? false : isExportedDecl(decl, sym);
  if (exported !== undefined) rec.exported = exported;

  const full = level <= 1;
  let signature;
  let aliasDeclared;
  if (isModule) {
    const modName = ts.isSourceFile(decl) ? cls.path : sym.name.replace(/^"|"$/g, "");
    let exportsCount = 0;
    try {
      exportsCount = checker.getExportsOfModule(sym).length;
    } catch {
      exportsCount = 0;
    }
    rec.kind = cls.where === "corpus" || ts.isModuleDeclaration(decl) ? "module" : "package";
    signature = `module ${modName}${exportsCount > 0 ? ` (${exportsCount} exports)` : ""}`;
  } else if (sym.flags & (F.Class | F.Interface | F.TypeAlias | F.Enum | F.TypeParameter)) {
    const tpText = decl.typeParameters ? `<${decl.typeParameters.map((tp) => collapse(tp.getText())).join(", ")}>` : "";
    const kw = sym.flags & F.Class ? "class" : sym.flags & F.Interface ? "interface" : sym.flags & F.Enum ? "enum" : sym.flags & F.TypeAlias ? "type" : "type parameter";
    if (sym.flags & F.TypeAlias) {
      try {
        aliasDeclared = checker.getDeclaredTypeOfSymbol(sym);
      } catch {
        aliasDeclared = undefined;
      }
      signature = `type ${name}${tpText} = …`; // real RHS printed after typeInfoOf below
      if (aliasDeclared && aliasDeclared.getCallSignatures().length > 0) {
        const calls = callSignatures(aliasDeclared, node);
        if (calls.length > 0) rec.sig = sigOf(calls[0].sig, node, level + 1);
      }
    } else if (sym.flags & F.TypeParameter) {
      signature = `${scrub(collapse(decl.getText()))}`;
      const owner = chain.length > 0 ? ` in ${chain[chain.length - 1]}` : "";
      signature = `type parameter ${signature}${owner}`;
    } else {
      signature = `${kw} ${name}${tpText}`;
      if (sym.flags & (F.Class | F.Interface) && decl.heritageClauses) {
        signature += ` ${decl.heritageClauses.map((h) => collapse(h.getText())).join(" ")}`;
      }
    }
    if (!(sym.flags & F.TypeParameter)) {
      const wantFull = full && stats.fullTypes < maxFullTypes;
      const ti = typeInfoOf(sym, decl, node, level + 1, wantFull);
      if (ti !== undefined) {
        rec.type = ti;
        if (wantFull) stats.fullTypes++;
        else stats.lightTypes++;
      }
    }
    // printed after the members for the truncation-cache reason documented in
    // typeInfoOf (the members are the more valuable of the two)
    if (aliasDeclared !== undefined) {
      signature = `type ${name}${tpText} = ${typeText(aliasDeclared, node, TF_ALIAS_RHS)}`;
    }
    // a class is also a value: its statics/ctor live in the type card; a
    // merged function+interface keeps its call signature below
    if (sym.flags & F.Value && !(sym.flags & F.Class) && !(sym.flags & F.Enum)) {
      try {
        const vt = checker.getTypeOfSymbol(sym);
        const calls = callSignatures(vt, node);
        if (calls.length > 0) {
          rec.sig = sigOf(calls[0].sig, node, level + 1);
          signature = `function ${name}${calls[0].text}${calls.length > 1 ? ` (+${calls.length - 1} overloads)` : ""}`;
        }
      } catch {
        /* type-only */
      }
    }
  } else {
    let vt;
    try {
      vt = checker.getTypeOfSymbol(sym);
    } catch {
      vt = undefined;
    }
    const calls = vt ? callSignatures(vt, node) : [];
    const funcLike = (sym.flags & (F.Function | F.Method | F.Constructor)) !== 0 || ts.isFunctionLike(decl);
    if (calls.length > 0 && (funcLike || !(sym.flags & F.EnumMember))) {
      rec.sig = sigOf(calls[0].sig, node, level + 1);
      const more = calls.length > 1 ? ` (+${Math.min(calls.length, OVERLOAD_CAP) - 1} overloads)` : "";
      if (sym.flags & (F.Function | F.Method)) {
        const kw = sym.flags & F.Method ? "method" : "function";
        const owner = chain.length > 0 && sym.flags & F.Method ? `${chain[chain.length - 1]}.` : "";
        signature = `${kw === "method" ? "(method) " : "function "}${owner}${name}${calls[0].text}${more}`;
      } else if (sym.flags & F.Constructor) {
        signature = `constructor ${chain[chain.length - 1] ?? ""}${calls[0].text}${more}`;
      } else {
        const kw = kind === "constant" ? "const" : kind === "parameter" ? "(parameter)" : kind === "field" ? "(property)" : "let";
        signature = `${kw} ${name}: ${vt ? typeText(vt, node) : "…"}`;
        if (calls.length > 1) signature += more;
      }
    } else if (
      sym.flags & F.Constructor &&
      decl !== undefined &&
      (ts.isConstructorDeclaration(decl) || ts.isConstructSignatureDeclaration(decl))
    ) {
      // `getTypeOfSymbol` of a constructor symbol is `any`: the real shape is
      // the signature of its own declaration (`(method) __constructor: any` was
      // all the panel had for every `new X(…)` target)
      let csig;
      try {
        csig = checker.getSignatureFromDeclaration(decl);
      } catch {
        csig = undefined;
      }
      if (csig !== undefined) {
        rec.sig = sigOf(csig, node, level + 1);
        signature = `constructor ${chain.length > 0 ? chain[chain.length - 1] : ""}${sigText(csig, node)}`;
      } else {
        signature = `constructor ${chain.length > 0 ? chain[chain.length - 1] : ""}`;
      }
      // `any` is not a declared type worth showing (and it is all a constructor
      // symbol's own type ever is)
      if (vt && !(vt.flags & ts.TypeFlags.Any)) rec.declaredType = typeRefOf(vt, node, level + 1);
    } else {
      const kw = kind === "constant" ? "const" : kind === "parameter" ? "(parameter)" : kind === "field" ? "(property)" : kind === "method" ? "(method)" : "let";
      signature = `${kw} ${chain.length > 0 && kind === "field" ? `${chain[chain.length - 1]}.` : ""}${name}: ${vt ? typeText(vt, node) : "…"}`;
      if (vt && !(sym.flags & F.EnumMember)) {
        rec.declaredType = typeRefOf(vt, node, level + 1);
      } else if (vt && sym.flags & F.EnumMember) {
        const v = ts.isEnumMember(decl) ? checker.getConstantValue(decl) : undefined;
        signature = `(enum member) ${rec.qualifiedName ?? name}${v !== undefined ? ` = ${typeof v === "string" ? `'${v}'` : v}` : ""}`;
      }
    }
    if (rec.sig !== undefined && kind !== "function" && kind !== "method" && vt) {
      // a const/field holding a function: keep its declared type too
      rec.declaredType = typeRefOf(vt, node, level + 1);
    }
  }
  rec.signature = scrub(collapse(signature ?? name)).slice(0, 200);
  return rec;
}

/* ------------------------------ occurrence walk --------------------------- */

const DECL_WITH_NAME = anyOf([
  ts.isVariableDeclaration,
  ts.isFunctionDeclaration,
  ts.isFunctionExpression,
  ts.isClassDeclaration,
  ts.isClassExpression,
  ts.isInterfaceDeclaration,
  ts.isTypeAliasDeclaration,
  ts.isEnumDeclaration,
  ts.isEnumMember,
  ts.isMethodDeclaration,
  ts.isMethodSignature,
  ts.isPropertyDeclaration,
  ts.isPropertySignature,
  ts.isPropertyAssignment,
  ts.isParameter,
  ts.isBindingElement,
  ts.isTypeParameterDeclaration,
  ts.isModuleDeclaration,
  ts.isGetAccessor,
  ts.isSetAccessor,
  ts.isNamespaceImport,
  ts.isImportClause,
  ts.isImportSpecifier,
  ts.isImportEqualsDeclaration,
  ts.isJsxAttribute,
]);

function roleOf(node, sym, isLocal) {
  const p = node.parent;
  if (p === undefined) return "ref";
  if (ts.isImportSpecifier(p) || ts.isImportClause(p) || ts.isNamespaceImport(p) || ts.isImportEqualsDeclaration(p)) return "import";
  if (ts.isExportSpecifier(p)) return "ref";
  if (DECL_WITH_NAME(p) && p.name === node) {
    if (ts.isJsxAttribute(p)) return "field";
    return "def";
  }
  if (ts.isShorthandPropertyAssignment(p) && p.name === node) return "ref";
  // call: f(), new F(), a.b(), tag`…`, @dec
  let callee = node;
  let q = p;
  if ((ts.isPropertyAccessExpression(q) && q.name === node) || (ts.isQualifiedName(q) && q.right === node)) {
    callee = q;
    q = q.parent;
  }
  if (q !== undefined) {
    if ((ts.isCallExpression(q) || ts.isNewExpression(q)) && q.expression === callee) return "call";
    if (ts.isTaggedTemplateExpression(q) && q.tag === callee) return "call";
    if (ts.isDecorator(q) && q.expression === callee) return "call";
    if (ts.isJsxOpeningLikeElement(q) && q.tagName === callee) return "call";
    if (ts.isJsxClosingElement(q) && q.tagName === callee) return "ref";
  }
  // type position
  for (let up = p; up !== undefined; up = up.parent) {
    if (ts.isQualifiedName(up) || ts.isPropertyAccessExpression(up)) continue;
    if (ts.isTypeReferenceNode(up) || ts.isExpressionWithTypeArguments(up) || ts.isTypeQueryNode(up) || ts.isTypePredicateNode(up) || ts.isImportTypeNode(up)) {
      return ts.isTypeQueryNode(up) ? "ref" : "type";
    }
    if (ts.isHeritageClause(up)) return "type";
    break;
  }
  if (isTypeOnly(sym)) return "type";
  if (ts.isPropertyAccessExpression(p) && p.name === node) return "field";
  if (ts.isJsxAttribute(p) && p.name === node) return "field";
  if (isLocal) return "local";
  return "ref";
}

function moduleSpecifierSymbol(lit) {
  const p = lit.parent;
  if (p === undefined) return undefined;
  const isSpec =
    Boolean(anyOf([ts.isImportDeclaration, ts.isExportDeclaration])(p) && p.moduleSpecifier === lit) ||
    Boolean(ts.isCallExpression(p) && (p.expression.kind === ts.SyntaxKind.ImportKeyword || (ts.isIdentifier(p.expression) && p.expression.text === "require")) && p.arguments[0] === lit) ||
    Boolean(ts.isExternalModuleReference(p) && p.expression === lit);
  if (!isSpec) return undefined;
  try {
    return checker.getSymbolAtLocation(lit);
  } catch {
    return undefined;
  }
}

function walkFile(sf, rel) {
  const occurrences = [];
  const enclosing = [];
  const unresolvedHere = new Map();
  let identifiers = 0;
  let resolved = 0;
  const posOf = (node) => sf.getLineAndCharacterOfPosition(node.getStart(sf));

  const noteEnclosing = (node, sym) => {
    if (sym === undefined) return;
    const start = sf.getLineAndCharacterOfPosition(node.getStart(sf)).line;
    const end = sf.getLineAndCharacterOfPosition(node.getEnd()).line;
    enclosing.push([start, end, ensure(sym, 0)]);
  };

  const visit = (node) => {
    if (ts.isIdentifier(node) || ts.isPrivateIdentifier(node)) {
      const p = node.parent;
      // skip: labels, `import x = require()` keywords, property names of
      // object binding patterns are still symbols (binding element)
      if (p && (ts.isLabeledStatement(p) || ts.isBreakOrContinueStatement(p)) && p.label === node) return;
      if (node.text === "undefined" || node.text === "globalThis") return;
      identifiers++;
      let sym;
      try {
        sym = checker.getSymbolAtLocation(node);
        if (sym === undefined && p && ts.isShorthandPropertyAssignment(p) && p.name === node) sym = checker.getShorthandAssignmentValueSymbol(p);
        if (sym === undefined && p && ts.isExportSpecifier(p)) sym = checker.getExportSpecifierLocalTargetSymbol(p);
        if (sym === undefined && p && ts.isBindingElement(p) && p.propertyName === node) sym = undefined;
      } catch {
        sym = undefined;
      }
      let importRole = false;
      if (sym !== undefined && sym.flags & F.Alias) {
        importRole = true;
        let target;
        try {
          target = checker.getAliasedSymbol(sym);
        } catch {
          target = undefined;
        }
        if (target !== undefined && target.flags !== 0 && target.name !== "unknown" && (target.declarations?.length ?? 0) > 0) sym = target;
        else if (target !== undefined && (target.flags === 0 || target.name === "unknown")) sym = undefined;
      }
      if (sym === undefined || (sym.declarations?.length ?? 0) === 0 || sym.name.startsWith("__")) {
        // no symbol, or an internal one (`__index` for index signatures,
        // `__type`, `__computed`): the panel would show nothing useful
        unresolvedHere.set(node.text, (unresolvedHere.get(node.text) ?? 0) + 1);
        return;
      }
      resolved++;
      let id = ensure(sym, 0);
      const isLocal = id.startsWith("local:");
      let role = roleOf(node, sym, isLocal);
      if (importRole && p && (ts.isImportSpecifier(p) || ts.isImportClause(p) || ts.isNamespaceImport(p))) role = "import";
      if (node.text !== sym.name && !isLocal && !ts.isPrivateIdentifier(node)) {
        // renamed import / export alias / default import: the segment shows
        // the ALIAS name, so a twin record carries it (same def, sig, type)
        const twin = `alias:${id}:${node.text}`;
        if (!table.has(twin)) table.set(twin, { id: twin, level: 0, pending: true, aliasOf: id, aliasName: node.text });
        id = twin;
      }
      const { line, character } = posOf(node);
      occurrences.push([line, character, node.getWidth(sf), id, role]);
      return;
    }
    if (node.kind === ts.SyntaxKind.ThisKeyword) {
      // `this` inside a class body (or a function with a declared `this`
      // type): a per-class receiver record (kind parameter, declaredType =
      // the class) so the panel shows what `this` is and can drill into it
      let t;
      try {
        t = checker.getTypeAtLocation(node);
      } catch {
        t = undefined;
      }
      if (t !== undefined && t.flags & ts.TypeFlags.TypeParameter) {
        try {
          t = checker.getApparentType(t);
        } catch {
          t = undefined;
        }
      }
      const head = t === undefined ? undefined : headSymbolOf(t);
      if (head !== undefined) {
        identifiers++;
        resolved++;
        const ownerId = ensure(head, 0);
        const id = `this:${ownerId}`;
        if (!table.has(id)) {
          table.set(id, { id, level: 0, pending: true, thisOf: ownerId, thisType: typeRefOf(t, node, 1), thisText: typeText(t, node) });
        }
        const { line, character } = posOf(node);
        occurrences.push([line, character, node.getWidth(sf), id, "local"]);
      }
      return;
    }
    if (ts.isStringLiteral(node) || ts.isNoSubstitutionTemplateLiteral(node)) {
      const msym = moduleSpecifierSymbol(node);
      if (msym !== undefined && (msym.declarations?.length ?? 0) > 0) {
        identifiers++;
        resolved++;
        const modId = ensure(msym, 0);
        const spec = node.text;
        const modRec = table.get(modId);
        // name must be what the segment shows (`'./compose'`): a per-specifier
        // twin record when the module's own name does not end the specifier
        let id = modId;
        const modName = modRec?.name ?? (msym.declarations?.[0] && ts.isSourceFile(msym.declarations[0]) ? path.basename(msym.declarations[0].fileName).replace(/\.(d\.ts|tsx?|mts|cts|jsx?|mjs|cjs|json)$/, "") : msym.name.replace(/^"|"$/g, ""));
        if (!(spec === modName || spec.endsWith(`/${modName}`))) {
          id = `import:${modId}:${spec}`;
          if (!table.has(id)) table.set(id, { id, level: 0, pending: true, importOf: modId, spec });
        }
        const { line, character } = posOf(node);
        occurrences.push([line, character, node.getWidth(sf), id, "import"]);
      }
      return;
    }
    // enclosing ranges
    if (ts.isFunctionDeclaration(node) || ts.isMethodDeclaration(node) || ts.isConstructorDeclaration(node) || ts.isGetAccessor(node) || ts.isSetAccessor(node) || ts.isClassDeclaration(node) || ts.isInterfaceDeclaration(node) || ts.isTypeAliasDeclaration(node) || ts.isEnumDeclaration(node) || ts.isModuleDeclaration(node) || ts.isMethodSignature(node)) {
      let s;
      try {
        s = node.name ? checker.getSymbolAtLocation(node.name) : (node.symbol ?? undefined);
      } catch {
        s = undefined;
      }
      if (s === undefined && ts.isConstructorDeclaration(node) && node.parent && node.parent.name) {
        try {
          const cls = checker.getSymbolAtLocation(node.parent.name);
          s = cls?.members?.get("__constructor");
        } catch {
          s = undefined;
        }
      }
      if (s !== undefined && (s.declarations?.length ?? 0) > 0) noteEnclosing(node, s);
    } else if ((ts.isVariableDeclaration(node) || ts.isPropertyDeclaration(node) || ts.isPropertyAssignment(node)) && node.initializer && (ts.isArrowFunction(node.initializer) || ts.isFunctionExpression(node.initializer) || ts.isClassExpression(node.initializer))) {
      let s;
      try {
        s = ts.isIdentifier(node.name) ? checker.getSymbolAtLocation(node.name) : undefined;
      } catch {
        s = undefined;
      }
      if (s !== undefined && (s.declarations?.length ?? 0) > 0) noteEnclosing(node, s);
    }
    ts.forEachChild(node, visit);
  };
  visit(sf);
  stats.identifiers += identifiers;
  stats.resolved += resolved;
  let unresolvedCount = 0;
  for (const [k, v] of unresolvedHere) {
    unresolvedCount += v;
    unresolvedTop.set(k, (unresolvedTop.get(k) ?? 0) + v);
  }
  stats.unresolved += unresolvedCount;
  occurrences.sort((a, b) => a[0] - b[0] || a[1] - b[1] || (a[3] < b[3] ? -1 : a[3] > b[3] ? 1 : 0));
  enclosing.sort((a, b) => a[0] - b[0] || a[1] - b[1] || (a[2] < b[2] ? -1 : a[2] > b[2] ? 1 : 0));
  stats.occurrences += occurrences.length;
  files[rel] = { occurrences, enclosing, identifiers, resolved, unresolved: unresolvedCount };
}

/* ---------------------------------- main ---------------------------------- */

for (const unit of units) {
  const tp = performance.now();
  program = ts.createProgram({ rootNames: unit.rootNames, options: unit.options, projectReferences: unit.projectReferences });
  checker = program.getTypeChecker();
  stats.programs++;
  if (unit.synthesized) stats.synthesizedPrograms++;
  stats.programFiles += program.getSourceFiles().length;
  stats.wallMs.programs += performance.now() - tp;
  log(`program ${unit.id}: ${unit.rootNames.length} roots / ${program.getSourceFiles().length} files, ${unit.files.length} served (${((performance.now() - tp) / 1000).toFixed(1)}s)`);
  const tw = performance.now();
  for (const abs of unit.files) {
    const rel = relClone(abs);
    const sf = program.getSourceFile(abs);
    if (sf === undefined) {
      stats.filesWithoutProgram++;
      files[rel] = { occurrences: [], enclosing: [], identifiers: 0, resolved: 0, unresolved: 0, noProgram: true };
      continue;
    }
    walkFile(sf, rel);
  }
  stats.wallMs.walk += performance.now() - tw;
  // structure for every symbol reached through THIS program's checker
  const tsr = performance.now();
  let guard = 0;
  while (queue.length > 0) {
    const [sym, level] = queue.shift();
    const id = idFor(sym);
    const rec = table.get(id);
    if (rec === undefined || !rec.pending) continue;
    if (level > 2) {
      table.delete(id);
      continue;
    }
    let built;
    try {
      built = buildRecord(sym, level);
    } catch (e) {
      built = { id, kind: "unknown", name: sym.name, signature: sym.name, def: { where: "external", path: "" }, tier: "precise", error: String(e.message ?? e).slice(0, 120) };
    }
    table.set(id, built);
    if (++guard > 2_000_000) throw new Error("tsintel: structure queue did not converge");
  }
  // twins: per-specifier module names and renamed imports/exports
  for (const [id, rec] of table) {
    if (rec.pending && rec.importOf !== undefined) {
      const m = table.get(rec.importOf);
      if (m !== undefined && !m.pending) {
        table.set(id, { ...m, id, name: rec.spec, qualifiedName: rec.spec });
      } else {
        table.delete(id);
      }
    } else if (rec.pending && rec.thisOf !== undefined) {
      const m = table.get(rec.thisOf);
      if (m !== undefined && !m.pending) {
        table.set(id, {
          id,
          kind: "parameter",
          name: "this",
          qualifiedName: `${m.qualifiedName ?? m.name}.this`,
          signature: scrub(collapse(`this: ${rec.thisText}`)).slice(0, 200),
          def: { ...m.def },
          tier: "precise",
          declaredType: rec.thisType,
          exported: false,
        });
      } else {
        table.delete(id);
      }
    } else if (rec.pending && rec.aliasOf !== undefined) {
      const m = table.get(rec.aliasOf);
      if (m !== undefined && !m.pending) {
        const t = { ...m, id, name: rec.aliasName };
        t.qualifiedName = m.qualifiedName !== undefined ? `${m.qualifiedName} (as ${rec.aliasName})` : `${m.name} (as ${rec.aliasName})`;
        table.set(id, t);
      } else {
        table.delete(id);
      }
    }
  }
  stats.wallMs.structure += performance.now() - tsr;
  // free the program before the next one
  program = undefined;
  checker = undefined;
  if (global.gc) global.gc();
}

for (const rel of servedFiles) {
  if (files[rel] === undefined) {
    stats.filesWithoutProgram++;
    files[rel] = { occurrences: [], enclosing: [], identifiers: 0, resolved: 0, unresolved: 0, noProgram: true };
  }
}

// drop occurrences whose symbol was never materialised (level > 2 cut) and
// dangling ids inside structure are left to the join (it omits `symbol`)
const symbolsOut = {};
for (const id of [...table.keys()].sort()) {
  const r = table.get(id);
  if (r === undefined || r.pending) continue;
  delete r.level;
  delete r.pending;
  symbolsOut[id] = r;
}
stats.symbols = Object.keys(symbolsOut).length;
const top = [...unresolvedTop.entries()].sort((a, b) => b[1] - a[1] || (a[0] < b[0] ? -1 : 1)).slice(0, 25);
stats.unresolvedTop = Object.fromEntries(top);
stats.leakSamples = leakSamples.slice(0, 10);
stats.softRoots = softRoots;
if (softLeakSamples.length > 0) stats.softLeakSamples = softLeakSamples.slice(0, 10);
stats.wallMs.total = Math.round(performance.now() - t0);
for (const k of Object.keys(stats.wallMs)) stats.wallMs[k] = Math.round(stats.wallMs[k]);
stats.maxRssMb = Math.round(process.resourceUsage().maxRSS / 1024);

const filesOut = {};
for (const rel of Object.keys(files).sort()) filesOut[rel] = files[rel];

const tool = `typescript-api ${ts.version} / @types/node ${typesNodeVersion ?? "?"} / tsintel ${TSINTEL_VERSION}`;
const doc = { version: 1, tool, language: job.language, slug: job.slug, stats, symbols: symbolsOut, files: filesOut };
fs.mkdirSync(path.dirname(job.out), { recursive: true });
fs.writeFileSync(job.out, `${JSON.stringify(doc)}\n`);
log(`done: ${stats.symbols} symbols, ${stats.occurrences} occurrences, ${stats.resolved}/${stats.identifiers} identifiers resolved, ${stats.leaks} leaks, ${stats.wallMs.total} ms, ${stats.maxRssMb} MB`);
if (!quiet) process.stderr.write(`${JSON.stringify({ ...stats, unresolvedTop: undefined })}\n`);
