// SPDX-License-Identifier: AGPL-3.0-only
/**
 * Build-time import/reference graph over a codebase's selected files, feeding
 * the bundle-candidate generator (generate-bundles.ts). Three stages:
 *
 *   analyzeFiles  — cheap per-file facts (import specifiers, container decl,
 *                   top-level declared symbols, identifier references, size
 *                   estimates) via per-language LINE regexes — no parser.
 *   loadAux       — repo-level resolution aids (go.mod module path, composer
 *                   PSR-4, Cargo crate names, npm workspace names + tsconfig
 *                   paths), all best-effort.
 *   resolveEdges  — per-language specifier resolution into weighted file→file
 *                   edges (import weight 3, symbol-reference weight 1, weak
 *                   same-container edges), deduped/accumulated, self-edges
 *                   dropped, sorted output.
 *
 * Deterministic: no wall clock, no randomness; every iteration is over sorted
 * input, so identical trees produce byte-identical downstream candidates.
 */
import { existsSync } from "node:fs";
import { readdir, readFile } from "node:fs/promises";
import { join } from "node:path";
import { LANGUAGE_EXTENSIONS, type LanguageId } from "./languages";

/** Weight of one resolved import edge (split across a multi-file target). */
const IMPORT_WEIGHT = 3;
/** Weight of one symbol-reference edge. */
const SYMBOL_WEIGHT = 1;
/** Weight of a weak same-package/same-dir edge (per direction, per pair). */
const SAME_CONTAINER_WEIGHT = 0.5;
/** Same-container pair edges are skipped above this many files (O(n²) bound). */
const SAME_CONTAINER_MAX_FILES = 40;
/** Symbols must be at least this long to count (skips i/err/ok/self noise). */
const MIN_SYMBOL_LEN = 4;
/** A symbol referenced in more than this many files is "common" — skipped. */
const SYMBOL_COMMON_REF_FILES = 20;
/** Max distinct symbol-edge targets emitted per referencing file. */
const SYMBOL_TARGETS_PER_FILE = 20;

export type FileFacts = {
  path: string;
  /** raw import specifiers as written (relative specs left unresolved) */
  imports: string[];
  /** rust `mod x;` declarations (module-tree edges); empty elsewhere */
  modDecls: string[];
  /** container declaration: go package, java/kotlin package, c#/php namespace */
  container?: string;
  /** top-level declared symbols (>= MIN_SYMBOL_LEN chars) */
  symbols: string[];
  /** identifiers (>= MIN_SYMBOL_LEN chars) appearing in comment-stripped code */
  refs: Set<string>;
  lines: number;
  estTokens: number;
};

export type FileEdge = { from: string; to: string; weight: number };

/* ------------------------------ file analysis ----------------------------- */

/** Word identifiers, numbers, or single punctuation chars (≈ lexical tokens);
 *  same approach as estimate.ts, generalized across languages. */
const TOKEN_RE = /[A-Za-z_]\w*|\d+|[^\s\w]/g;
const IDENT_RE = /[A-Za-z_]\w{3,}/g; // MIN_SYMBOL_LEN and up

type LangSyntax = {
  lineComments: string[];
  blockComment?: [string, string];
  /** per-line import matchers; capture group 1 = the specifier */
  imports: RegExp[];
  /** go `import ( ... )` style block; `line` runs on each in-block line */
  importBlock?: { open: RegExp; close: RegExp; line: RegExp };
  container?: RegExp;
  /** top-level declaration matchers; capture group 1 = the declared symbol */
  decls: RegExp[];
  /** rust `mod x;` matcher */
  modDecl?: RegExp;
};

const C_FAMILY_COMMENTS = {
  lineComments: ["//"],
  blockComment: ["/*", "*/"] as [string, string],
};

const TS_JS_SYNTAX: LangSyntax = {
  ...C_FAMILY_COMMENTS,
  imports: [
    /\bfrom\s+["']([^"']+)["']/,
    /^\s*import\s+["']([^"']+)["']/,
    /\brequire\s*\(\s*["']([^"']+)["']\s*\)/,
    /\bimport\s*\(\s*["']([^"']+)["']\s*\)/,
  ],
  decls: [
    /^export\s+(?:default\s+)?(?:abstract\s+)?(?:async\s+)?(?:function\*?|class|interface|enum|namespace|type|const|let|var)\s+([A-Za-z_$]\w*)/,
    /^(?:abstract\s+)?(?:async\s+)?(?:function\*?|class)\s+([A-Za-z_$]\w*)/,
  ],
};

const SYNTAX: Record<LanguageId, LangSyntax> = {
  c: {
    ...C_FAMILY_COMMENTS,
    imports: [/^\s*#\s*include\s+"([^"]+)"/],
    decls: [
      /^(?:typedef\s+)?(?:struct|enum|union)\s+([A-Za-z_]\w*)/,
      /^[A-Za-z_][\w\s*]*?\b([A-Za-z_]\w*)\s*\(/,
    ],
  },
  cpp: {
    ...C_FAMILY_COMMENTS,
    imports: [/^\s*#\s*include\s+"([^"]+)"/],
    decls: [
      /^(?:typedef\s+)?(?:class|struct|enum|union)\s+([A-Za-z_]\w*)/,
      /^[A-Za-z_][\w\s:<>*&]*?\b([A-Za-z_]\w*)\s*\(/,
    ],
  },
  csharp: {
    ...C_FAMILY_COMMENTS,
    imports: [/^\s*(?:global\s+)?using\s+(?:static\s+)?([\w.]+)\s*;/],
    container: /^\s*namespace\s+([\w.]+)/,
    decls: [
      /^\s*(?:\[[^\]]*\]\s*)*(?:[a-z]+\s+)*(?:class|struct|interface|enum|record)\s+([A-Za-z_]\w*)/,
    ],
  },
  go: {
    ...C_FAMILY_COMMENTS,
    imports: [/^import\s+(?:[\w.]+\s+)?"([^"]+)"/],
    importBlock: {
      open: /^import\s*\(/,
      close: /^\)/,
      line: /^\s*(?:[\w.]+\s+)?"([^"]+)"/,
    },
    container: /^package\s+(\w+)/,
    decls: [
      /^func\s+(?:\([^)]*\)\s*)?([A-Za-z_]\w*)/,
      /^type\s+([A-Za-z_]\w*)/,
      /^(?:const|var)\s+([A-Za-z_]\w*)/,
    ],
  },
  java: {
    ...C_FAMILY_COMMENTS,
    imports: [/^import\s+(?:static\s+)?([\w.]+(?:\.\*)?)\s*;/],
    container: /^package\s+([\w.]+)\s*;/,
    decls: [/^(?:[a-z]+\s+)*(?:class|interface|enum|record)\s+([A-Za-z_]\w*)/],
  },
  javascript: TS_JS_SYNTAX,
  kotlin: {
    ...C_FAMILY_COMMENTS,
    imports: [/^import\s+([\w.]+(?:\.\*)?)/],
    container: /^package\s+([\w.]+)/,
    decls: [/^(?:[a-z]+\s+)*(?:fun|class|object|interface)\s+([A-Za-z_]\w*)/],
  },
  php: {
    lineComments: ["//", "#"],
    blockComment: ["/*", "*/"],
    imports: [/^use\s+(?:function\s+|const\s+)?([\w\\]+)/],
    container: /^namespace\s+([\w\\]+)/,
    decls: [
      /^(?:final\s+|abstract\s+|readonly\s+)*(?:class|interface|trait|enum)\s+([A-Za-z_]\w*)/,
      /^function\s+([A-Za-z_]\w*)/,
    ],
  },
  python: {
    lineComments: ["#"],
    imports: [/^\s*from\s+([.\w]+)\s+import/, /^\s*import\s+([.\w]+)/],
    decls: [/^(?:def|class)\s+([A-Za-z_]\w*)/],
  },
  rust: {
    ...C_FAMILY_COMMENTS,
    imports: [/^\s*(?:pub(?:\([^)]*\))?\s+)?use\s+([A-Za-z_][\w:]*)/],
    modDecl: /^\s*(?:pub(?:\([^)]*\))?\s+)?mod\s+([A-Za-z_]\w*)\s*;/,
    decls: [
      /^(?:pub(?:\([^)]*\))?\s+)?(?:unsafe\s+)?(?:async\s+)?(?:fn|struct|enum|trait|union|type|const|static)\s+([A-Za-z_]\w*)/,
    ],
  },
  swift: {
    ...C_FAMILY_COMMENTS,
    imports: [/^import\s+(\w+)/],
    decls: [
      /^(?:[a-z@]\w*\s+)*(?:func|class|struct|enum|protocol|actor|typealias)\s+([A-Za-z_]\w*)/,
    ],
  },
  typescript: TS_JS_SYNTAX,
  zig: {
    // Zig has only `//` line comments (and `///`/`//!` doc), no block comments.
    lineComments: ["//"],
    // Imports are `@import("path.zig")` — usually `const x = @import("…");`.
    imports: [/@import\s*\(\s*"([^"]+)"\s*\)/],
    decls: [
      /^(?:pub\s+)?(?:export\s+|inline\s+|extern\s+(?:"[^"]*"\s+)?)*fn\s+([A-Za-z_]\w*)/,
      /^(?:pub\s+)?(?:export\s+|extern\s+(?:"[^"]*"\s+)?)*(?:const|var)\s+([A-Za-z_]\w*)/,
    ],
  },
};

/** Analyze one file's source into facts. Exported for tests/smoke only. */
export function analyzeSource(
  langId: LanguageId,
  path: string,
  source: string,
): FileFacts {
  const syn = SYNTAX[langId];
  const rawLines = source.split("\n");
  const imports: string[] = [];
  const modDecls: string[] = [];
  const symbols: string[] = [];
  const refs = new Set<string>();
  let container: string | undefined;
  let estTokens = 0;
  let inBlock = false;
  let inImportBlock = false;

  for (const raw of rawLines) {
    let s = raw;

    // Strip block comments (same single-line-state approach as estimate.ts).
    if (syn.blockComment !== undefined) {
      const [open, close] = syn.blockComment;
      if (inBlock) {
        const end = s.indexOf(close);
        if (end === -1) continue;
        s = s.slice(end + close.length);
        inBlock = false;
      }
      const o = s.lastIndexOf(open);
      if (o !== -1 && !s.includes(close, o + open.length)) {
        inBlock = true;
        s = s.slice(0, o);
      }
    }
    for (const lc of syn.lineComments) {
      const i = s.indexOf(lc);
      if (i !== -1) s = s.slice(0, i);
    }
    if (s.trim().length === 0) continue;

    // go-style multi-line import block.
    if (syn.importBlock !== undefined) {
      if (inImportBlock) {
        if (syn.importBlock.close.test(s)) {
          inImportBlock = false;
        } else {
          const m = syn.importBlock.line.exec(s);
          if (m?.[1] !== undefined) imports.push(m[1]);
        }
        continue;
      }
      if (syn.importBlock.open.test(s)) {
        inImportBlock = true;
        continue;
      }
    }

    for (const re of syn.imports) {
      const m = re.exec(s);
      if (m?.[1] !== undefined) imports.push(m[1]);
    }
    if (syn.modDecl !== undefined) {
      const m = syn.modDecl.exec(s);
      if (m?.[1] !== undefined) modDecls.push(m[1]);
    }
    if (container === undefined && syn.container !== undefined) {
      const m = syn.container.exec(s);
      if (m?.[1] !== undefined) container = m[1];
    }
    for (const re of syn.decls) {
      const m = re.exec(s);
      if (m?.[1] !== undefined && m[1].length >= MIN_SYMBOL_LEN) {
        symbols.push(m[1]);
        break; // one decl per line — first matching rule wins
      }
    }
    for (const id of s.match(IDENT_RE) ?? []) refs.add(id);
    estTokens += s.trim().match(TOKEN_RE)?.length ?? 0;
  }

  return {
    path,
    imports,
    modDecls,
    container,
    symbols: [...new Set(symbols)].sort(),
    refs,
    lines: rawLines.length,
    estTokens,
  };
}

/**
 * Analyze `rels` (repo-relative POSIX paths) via the caller-provided reader.
 * Unreadable files are skipped. Map iteration order = sorted paths.
 */
export async function analyzeFiles(
  langId: LanguageId,
  rels: string[],
  read: (rel: string) => Promise<string>,
): Promise<Map<string, FileFacts>> {
  const out = new Map<string, FileFacts>();
  for (const rel of [...rels].sort()) {
    let source: string;
    try {
      source = await read(rel);
    } catch {
      continue; // unreadable — leave the file out of the graph
    }
    out.set(rel, analyzeSource(langId, rel, source));
  }
  return out;
}

/* ------------------------------ aux resolution ---------------------------- */

export type AuxInfo = {
  /** go.mod module path */
  goModule?: string;
  /** PSR-4 namespace prefix -> source dir (composer autoload + autoload-dev) */
  psr4: Array<{ prefix: string; dir: string }>;
  /** crate name (dashes underscored) -> crate root dir ("" = repo root) */
  crates: Array<{ name: string; dir: string }>;
  /** package.json name -> package dir (npm/pnpm workspace members) */
  workspacePackages: Array<{ name: string; dir: string }>;
  /** tsconfig compilerOptions.paths: alias prefix -> first target prefix
   *  ("@/*": ["./src/*"] is stored as alias "@/", target "src/") */
  tsPaths: Array<{ alias: string; target: string }>;
};

/** Directories never descended into when hunting for manifest files. */
const AUX_PRUNE = new Set([
  "node_modules",
  "vendor",
  "target",
  "dist",
  "build",
  "out",
  "third_party",
]);

/** Find files with one of `names` under root, depth-capped, sorted. */
async function findFilesNamed(
  root: string,
  names: Set<string>,
  maxDepth: number,
): Promise<string[]> {
  const out: string[] = [];
  async function recurse(rel: string, depth: number): Promise<void> {
    let entries;
    try {
      entries = await readdir(rel === "" ? root : join(root, rel), {
        withFileTypes: true,
      });
    } catch {
      return;
    }
    for (const e of entries) {
      const childRel = rel === "" ? e.name : `${rel}/${e.name}`;
      if (e.isDirectory()) {
        if (e.name.startsWith(".") || AUX_PRUNE.has(e.name)) continue;
        if (depth < maxDepth) await recurse(childRel, depth + 1);
      } else if (e.isFile() && names.has(e.name)) {
        out.push(childRel);
      }
    }
  }
  await recurse("", 0);
  out.sort((a, b) => (a < b ? -1 : a > b ? 1 : 0));
  return out;
}

async function readTextIfExists(p: string): Promise<string | undefined> {
  if (!existsSync(p)) return undefined;
  try {
    return await readFile(p, "utf8");
  } catch {
    return undefined;
  }
}

function posixDirname(p: string): string {
  const i = p.lastIndexOf("/");
  return i === -1 ? "" : p.slice(0, i);
}

/** Best-effort repo-level resolution aids for `resolveEdges`. */
export async function loadAux(
  langId: LanguageId,
  inputDir: string,
): Promise<AuxInfo> {
  const aux: AuxInfo = {
    psr4: [],
    crates: [],
    workspacePackages: [],
    tsPaths: [],
  };

  if (langId === "go") {
    const gomod = await readTextIfExists(join(inputDir, "go.mod"));
    const m = gomod === undefined ? null : /^module\s+(\S+)/m.exec(gomod);
    if (m?.[1] !== undefined) aux.goModule = m[1];
  }

  if (langId === "php") {
    try {
      const raw = await readTextIfExists(join(inputDir, "composer.json"));
      if (raw !== undefined) {
        const composer = JSON.parse(raw) as {
          autoload?: { "psr-4"?: Record<string, string | string[]> };
          "autoload-dev"?: { "psr-4"?: Record<string, string | string[]> };
        };
        const psr4 = {
          ...(composer.autoload?.["psr-4"] ?? {}),
          ...(composer["autoload-dev"]?.["psr-4"] ?? {}),
        };
        for (const [prefix, dirs] of Object.entries(psr4).sort()) {
          const dir = Array.isArray(dirs) ? dirs[0] : dirs;
          if (typeof dir === "string") {
            aux.psr4.push({ prefix, dir: dir.replace(/\/+$/, "") });
          }
        }
        // longest prefix first, so the most specific namespace wins
        aux.psr4.sort((a, b) => b.prefix.length - a.prefix.length);
      }
    } catch {
      /* malformed composer.json — resolve nothing */
    }
  }

  if (langId === "rust") {
    for (const rel of await findFilesNamed(
      inputDir,
      new Set(["Cargo.toml"]),
      4,
    )) {
      const raw = await readTextIfExists(join(inputDir, rel));
      if (raw === undefined) continue;
      // name under [package] only (workspace/dependency names don't count);
      // `[^[]` spans newlines, so no dotAll flag needed (ES6 target)
      const pkg = /\[package\][^[]*?^\s*name\s*=\s*"([^"]+)"/m.exec(raw);
      if (pkg?.[1] !== undefined) {
        aux.crates.push({
          name: pkg[1].replace(/-/g, "_"),
          dir: posixDirname(rel),
        });
      }
    }
  }

  if (langId === "typescript" || langId === "javascript") {
    for (const rel of await findFilesNamed(
      inputDir,
      new Set(["package.json"]),
      3,
    )) {
      try {
        const raw = await readTextIfExists(join(inputDir, rel));
        if (raw === undefined) continue;
        const pkg = JSON.parse(raw) as { name?: string };
        if (typeof pkg.name === "string" && pkg.name !== "") {
          aux.workspacePackages.push({
            name: pkg.name,
            dir: posixDirname(rel),
          });
        }
      } catch {
        /* malformed package.json — skip */
      }
    }
    try {
      const raw = await readTextIfExists(join(inputDir, "tsconfig.json"));
      if (raw !== undefined) {
        // tsconfig allows comments; strip line comments before parsing.
        const tsconfig = JSON.parse(raw.replace(/^\s*\/\/.*$/gm, "")) as {
          compilerOptions?: { paths?: Record<string, string[]> };
        };
        for (const [alias, targets] of Object.entries(
          tsconfig.compilerOptions?.paths ?? {},
        ).sort()) {
          const target = targets[0];
          if (typeof target === "string") {
            aux.tsPaths.push({
              alias: alias.replace(/\*$/, ""),
              target: target.replace(/^\.\//, "").replace(/\*$/, ""),
            });
          }
        }
      }
    } catch {
      /* malformed/commented tsconfig — skip aliases */
    }
  }

  return aux;
}

/* ------------------------------ edge resolution --------------------------- */

/** Normalize `a/./b`, `a/x/../b` and leading `./` away (POSIX, no fs). */
function normalizePath(p: string): string {
  const out: string[] = [];
  for (const seg of p.split("/")) {
    if (seg === "" || seg === ".") continue;
    if (seg === "..") out.pop();
    else out.push(seg);
  }
  return out.join("/");
}

class EdgeAccumulator {
  private readonly acc = new Map<string, number>();

  add(from: string, to: string | undefined, weight: number): void {
    if (to === undefined || from === to || weight <= 0) return;
    const k = `${from}\u0000${to}`;
    this.acc.set(k, (this.acc.get(k) ?? 0) + weight);
  }

  get size(): number {
    return this.acc.size;
  }

  toEdges(): FileEdge[] {
    return [...this.acc.entries()]
      .map(([k, weight]) => {
        const [from = "", to = ""] = k.split("\u0000");
        return { from, to, weight: Math.round(weight * 1000) / 1000 };
      })
      .sort((a, b) =>
        a.from < b.from
          ? -1
          : a.from > b.from
            ? 1
            : a.to < b.to
              ? -1
              : a.to > b.to
                ? 1
                : 0,
      );
  }
}

/** Weak symmetric edges between all files sharing a group key (dir/package). */
function sameGroupEdges(
  acc: EdgeAccumulator,
  groups: Map<string, string[]>,
): void {
  for (const key of [...groups.keys()].sort()) {
    const files = groups.get(key) ?? [];
    if (files.length < 2 || files.length > SAME_CONTAINER_MAX_FILES) continue;
    const sorted = [...files].sort();
    for (let i = 0; i < sorted.length; i++) {
      for (let j = i + 1; j < sorted.length; j++) {
        const a = sorted[i];
        const b = sorted[j];
        if (a === undefined || b === undefined) continue;
        acc.add(a, b, SAME_CONTAINER_WEIGHT);
        acc.add(b, a, SAME_CONTAINER_WEIGHT);
      }
    }
  }
}

function groupBy(
  facts: Map<string, FileFacts>,
  key: (path: string, f: FileFacts) => string | undefined,
): Map<string, string[]> {
  const groups = new Map<string, string[]>();
  for (const [p, f] of facts) {
    const k = key(p, f);
    if (k === undefined) continue;
    const arr = groups.get(k);
    if (arr === undefined) groups.set(k, [p]);
    else arr.push(p);
  }
  return groups;
}

/** Symbol-reference edges: references to a symbol declared in exactly one
 *  other file, skipping symbols too commonly referenced, capped per file. */
function addSymbolEdges(
  acc: EdgeAccumulator,
  facts: Map<string, FileFacts>,
): void {
  const declarers = new Map<string, string[]>();
  for (const [p, f] of facts) {
    for (const s of f.symbols) {
      const arr = declarers.get(s);
      if (arr === undefined) declarers.set(s, [p]);
      else arr.push(p);
    }
  }
  // unique + not common: exactly one declaring file, few referencing files
  const unique = new Map<string, string>();
  for (const [sym, files] of declarers) {
    if (new Set(files).size !== 1 || files[0] === undefined) continue;
    let refCount = 0;
    for (const f of facts.values()) {
      if (f.refs.has(sym)) refCount++;
      if (refCount > SYMBOL_COMMON_REF_FILES) break;
    }
    if (refCount <= SYMBOL_COMMON_REF_FILES) unique.set(sym, files[0]);
  }
  const symbols = [...unique.keys()].sort();

  for (const [p, f] of facts) {
    const perTarget = new Map<string, number>();
    for (const sym of symbols) {
      const target = unique.get(sym);
      if (target === undefined || target === p || !f.refs.has(sym)) continue;
      perTarget.set(target, (perTarget.get(target) ?? 0) + SYMBOL_WEIGHT);
    }
    // cap per-file fan-out: keep the strongest targets, ties by path
    const kept = [...perTarget.entries()]
      .sort((a, b) => b[1] - a[1] || (a[0] < b[0] ? -1 : 1))
      .slice(0, SYMBOL_TARGETS_PER_FILE);
    for (const [target, weight] of kept) acc.add(p, target, weight);
  }
}

/** First existing candidate path, or undefined. */
function firstExisting(
  fileSet: Set<string>,
  candidates: string[],
): string | undefined {
  for (const c of candidates) {
    const n = normalizePath(c);
    if (fileSet.has(n)) return n;
  }
  return undefined;
}

const TS_JS_PROBE_EXTS = LANGUAGE_EXTENSIONS.typescript;

/** All probe paths for a ts/js specifier resolved to `base` (no extension). */
function tsJsProbes(base: string): string[] {
  const probes: string[] = [base];
  // NodeNext-style "./x.js" written for a "./x.ts" source
  const m = /\.(js|mjs|cjs|jsx)$/.exec(base);
  if (m !== null) {
    const stem = base.slice(0, -m[0].length);
    probes.push(`${stem}.ts`, `${stem}.tsx`, `${stem}.mts`, `${stem}.cts`);
  }
  for (const ext of TS_JS_PROBE_EXTS) probes.push(`${base}${ext}`);
  for (const ext of TS_JS_PROBE_EXTS) probes.push(`${base}/index${ext}`);
  return probes;
}

/**
 * Resolve every file's specifiers into weighted edges. Strategy per language;
 * languages with no path-based imports (swift) — and any codebase whose
 * primary strategy resolved nothing — fall back to symbol-reference edges.
 */
export function resolveEdges(
  langId: LanguageId,
  facts: Map<string, FileFacts>,
  aux: AuxInfo,
): FileEdge[] {
  const acc = new EdgeAccumulator();
  const fileSet = new Set(facts.keys());
  const byDir = groupBy(facts, (p) => posixDirname(p));
  const byContainer = groupBy(facts, (_p, f) => f.container);

  switch (langId) {
    case "go": {
      const mod = aux.goModule;
      for (const [p, f] of facts) {
        for (const spec of f.imports) {
          if (mod === undefined) break;
          if (spec !== mod && !spec.startsWith(`${mod}/`)) continue;
          const dir = spec === mod ? "" : spec.slice(mod.length + 1);
          const targets = (byDir.get(dir) ?? []).filter((t) => t !== p);
          for (const t of targets) {
            acc.add(p, t, IMPORT_WEIGHT / targets.length);
          }
        }
      }
      sameGroupEdges(acc, byDir); // one dir = one package
      break;
    }

    case "python": {
      for (const [p, f] of facts) {
        for (const spec of f.imports) {
          let base: string;
          let hasParent = true;
          if (spec.startsWith(".")) {
            const dots = /^\.+/.exec(spec)?.[0].length ?? 1;
            let dir = posixDirname(p);
            for (let i = 1; i < dots; i++) dir = posixDirname(dir);
            const rest = spec.slice(dots);
            base = rest === "" ? dir : `${dir}/${rest.replace(/\./g, "/")}`;
            hasParent = rest !== "";
            const hit =
              firstExisting(fileSet, [`${base}.py`, `${base}/__init__.py`]) ??
              (hasParent
                ? firstExisting(fileSet, [`${posixDirname(base)}/__init__.py`])
                : undefined);
            acc.add(p, hit, IMPORT_WEIGHT);
            continue;
          }
          const rel = spec.replace(/\./g, "/");
          for (const root of ["", "src"]) {
            base = root === "" ? rel : `${root}/${rel}`;
            const hit =
              firstExisting(fileSet, [`${base}.py`, `${base}/__init__.py`]) ??
              // `from a.b import name` where name is a symbol, not a module
              firstExisting(fileSet, [
                `${posixDirname(base)}.py`,
                `${posixDirname(base)}/__init__.py`,
              ]);
            if (hit !== undefined) {
              acc.add(p, hit, IMPORT_WEIGHT);
              break;
            }
          }
        }
      }
      break;
    }

    case "rust": {
      // Crate table: dir -> crate name; module path -> file, per crate.
      const crates =
        aux.crates.length > 0 ? aux.crates : [{ name: "crate", dir: "" }];
      const crateOf = (p: string): { name: string; dir: string } => {
        let best = { name: "crate", dir: "" };
        for (const c of crates) {
          if (
            (c.dir === "" || p.startsWith(`${c.dir}/`)) &&
            c.dir.length >= best.dir.length
          ) {
            best = c;
          }
        }
        return best;
      };
      // module path (joined "::") -> file, keyed per crate dir
      const modTables = new Map<string, Map<string, string>>();
      const moduleOf = (p: string, crateDir: string): string[] => {
        const inCrate = crateDir === "" ? p : p.slice(crateDir.length + 1);
        const parts = inCrate
          .replace(/^src\//, "")
          .replace(/\.rs$/, "")
          .split("/");
        const last = parts[parts.length - 1];
        if (last === "lib" || last === "main" || last === "mod") parts.pop();
        return parts;
      };
      for (const p of fileSet) {
        const crate = crateOf(p);
        let table = modTables.get(crate.dir);
        if (table === undefined) {
          table = new Map();
          modTables.set(crate.dir, table);
        }
        const mod = moduleOf(p, crate.dir).join("::");
        if (!table.has(mod)) table.set(mod, p);
      }
      const lookupLongest = (
        table: Map<string, string>,
        segs: string[],
      ): string | undefined => {
        for (let n = segs.length; n >= 1; n--) {
          const hit = table.get(segs.slice(0, n).join("::"));
          if (hit !== undefined) return hit;
        }
        return table.get("");
      };
      for (const [p, f] of facts) {
        const crate = crateOf(p);
        const table = modTables.get(crate.dir);
        if (table === undefined) continue;
        const selfMod = moduleOf(p, crate.dir);
        for (const spec of f.imports) {
          const segs = spec.replace(/:+$/, "").split("::").filter(Boolean);
          const head = segs[0];
          if (head === undefined) continue;
          let resolved: string | undefined;
          if (head === "crate") {
            resolved = lookupLongest(table, segs.slice(1));
          } else if (head === "self") {
            resolved = lookupLongest(table, [...selfMod, ...segs.slice(1)]);
          } else if (head === "super") {
            let base = [...selfMod];
            let i = 0;
            while (segs[i] === "super") {
              base = base.slice(0, -1);
              i++;
            }
            resolved = lookupLongest(table, [...base, ...segs.slice(i)]);
          } else {
            // absolute path into a sibling workspace crate
            const target = crates.find((c) => c.name === head);
            const t =
              target === undefined ? undefined : modTables.get(target.dir);
            if (t !== undefined) resolved = lookupLongest(t, segs.slice(1));
          }
          acc.add(p, resolved, IMPORT_WEIGHT);
        }
        // `mod x;` — the declared child module is part of this file's subtree
        for (const child of f.modDecls) {
          const dir = posixDirname(p);
          const stem = (p.split("/").pop() ?? "").replace(/\.rs$/, "");
          const base =
            stem === "lib" || stem === "main" || stem === "mod"
              ? dir
              : `${dir}/${stem}`;
          acc.add(
            p,
            firstExisting(fileSet, [
              `${base}/${child}.rs`,
              `${base}/${child}/mod.rs`,
            ]),
            IMPORT_WEIGHT,
          );
        }
      }
      break;
    }

    case "typescript":
    case "javascript": {
      for (const [p, f] of facts) {
        for (const spec of f.imports) {
          if (spec.startsWith(".")) {
            const base = normalizePath(`${posixDirname(p)}/${spec}`);
            acc.add(p, firstExisting(fileSet, tsJsProbes(base)), IMPORT_WEIGHT);
            continue;
          }
          // tsconfig path aliases ("@/utils" -> "src/utils")
          const alias = aux.tsPaths.find(
            (a) => spec === a.alias || spec.startsWith(a.alias),
          );
          if (alias !== undefined) {
            const base = normalizePath(
              `${alias.target}${spec.slice(alias.alias.length)}`,
            );
            acc.add(p, firstExisting(fileSet, tsJsProbes(base)), IMPORT_WEIGHT);
            continue;
          }
          // workspace package imports ("@scope/pkg" or "@scope/pkg/sub")
          const pkg = aux.workspacePackages.find(
            (w) => spec === w.name || spec.startsWith(`${w.name}/`),
          );
          if (pkg !== undefined) {
            const rest = spec === pkg.name ? "" : spec.slice(pkg.name.length);
            const root = pkg.dir === "" ? "" : `${pkg.dir}/`;
            const bases =
              rest === ""
                ? [`${root}src/index`, `${root}index`, `${root}src/main`]
                : [`${root}src${rest}`, `${root}${rest.slice(1)}`];
            acc.add(
              p,
              firstExisting(fileSet, bases.flatMap(tsJsProbes)),
              IMPORT_WEIGHT,
            );
          }
          // other bare imports (npm deps) are ignored
        }
      }
      break;
    }

    case "c":
    case "cpp": {
      for (const [p, f] of facts) {
        for (const inc of f.imports) {
          acc.add(
            p,
            firstExisting(fileSet, [
              `${posixDirname(p)}/${inc}`,
              inc,
              `include/${inc}`,
              `src/${inc}`,
            ]),
            IMPORT_WEIGHT,
          );
        }
      }
      break;
    }

    case "java":
    case "kotlin": {
      const ext = langId === "java" ? ".java" : ".kt";
      for (const [p, f] of facts) {
        for (const spec of f.imports) {
          if (spec.endsWith(".*")) {
            const pkg = spec.slice(0, -2);
            const targets = (byContainer.get(pkg) ?? []).filter((t) => t !== p);
            for (const t of targets) {
              acc.add(p, t, IMPORT_WEIGHT / targets.length);
            }
            continue;
          }
          const i = spec.lastIndexOf(".");
          if (i === -1) continue;
          const pkg = spec.slice(0, i);
          const cls = spec.slice(i + 1);
          const targets = (byContainer.get(pkg) ?? []).filter((t) =>
            t.endsWith(`/${cls}${ext}`),
          );
          for (const t of targets) acc.add(p, t, IMPORT_WEIGHT);
        }
      }
      sameGroupEdges(acc, byContainer);
      break;
    }

    case "php": {
      for (const [p, f] of facts) {
        for (const spec of f.imports) {
          const ns = `${spec.replace(/^\\+/, "")}\\`; // normalized, ns-terminated
          const hit = aux.psr4.find((r) => ns.startsWith(r.prefix));
          if (hit === undefined) continue;
          const rest = ns.slice(hit.prefix.length, -1).replace(/\\/g, "/");
          const dir = hit.dir === "" ? "" : `${hit.dir}/`;
          acc.add(
            p,
            firstExisting(fileSet, [`${dir}${rest}.php`]),
            IMPORT_WEIGHT,
          );
        }
      }
      break;
    }

    case "csharp": {
      for (const [p, f] of facts) {
        for (const spec of f.imports) {
          const targets = (byContainer.get(spec) ?? []).filter((t) => t !== p);
          for (const t of targets) {
            // a `using` names a namespace, not a file — keep it weak
            acc.add(p, t, SYMBOL_WEIGHT / targets.length);
          }
        }
      }
      break;
    }

    case "swift": {
      addSymbolEdges(acc, facts); // no intra-repo path imports in swift
      break;
    }
  }

  // Universal fallback: a repo whose primary strategy resolved LITTLE still
  // gets a usable graph from symbol references — not only `size === 0`. nginx
  // resolves a token 5 quoted includes over 388 files (all real coupling hides
  // behind <ngx_*.h> include-path headers); tmux/dapper collapse onto a single
  // hub header/namespace the same way. Below ~half an edge per file most files
  // are isolated and clustering starves, so densify with symbol edges (the
  // resolved import edges keep their higher weight).
  if (acc.size < facts.size / 2 && langId !== "swift") {
    addSymbolEdges(acc, facts);
  }

  return acc.toEdges();
}
