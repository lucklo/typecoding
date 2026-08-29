// SPDX-License-Identifier: AGPL-3.0-only
/**
 * The tree-sitter FALLBACK intel extractor (tier "fallback").
 *
 * Build-time only, deterministic, no language server: every corpus file is
 * parsed with the SAME grammar the tokenizer uses (one cached parser per
 * grammar, see tokenize.ts), definitions are captured by a per-language query
 * (treesitter-queries.ts), and references on typeable lines are resolved BY
 * NAME with a fixed ranking (definition itself > function-local > import
 * alias / receiver type > same file > same package > imported container >
 * corpus-wide) — each resolution carries a recorded confidence in 0..1.
 *
 * Dependencies are reprocessed with the same extractor: a stdlib / external
 * package that the corpus imports is located through the pinned toolchain
 * (Go: GOROOT + GOMODCACHE via go.mod; Python: the venv's stdlib +
 * site-packages via `python -c`; Zig: `zig env` lib dir) and its SOURCE
 * files are parsed the same way, so `fmt.Errorf`, `typing.cast` or
 * `std.json.fmt` get a real signature + doc. When the toolchain is not
 * available the symbol is still emitted (pkg + deterministic url) with the
 * qualified name as its signature and a lower confidence — the panel shows
 * the tier badge either way, never a guess dressed up as a fact.
 *
 * Determinism: files are processed in sorted order, every candidate list is
 * sorted before ranking, external file sets are sorted, no timestamps or
 * absolute paths reach the records (toolchain roots are stripped to
 * `<pkg>/<file>` / `<module>@<version>/<file>`), and the tool string records
 * the grammar + toolchain versions.
 */
import { execFile } from "node:child_process";
import { existsSync, readFileSync } from "node:fs";
import { readFile, readdir } from "node:fs/promises";
import { createRequire } from "node:module";
import { dirname, join, posix } from "node:path";
import { promisify } from "node:util";
import type {
  CodeIntelKind,
  CodeIntelRole,
} from "@monkeytype/schemas/codebases";
import type { Node, Query, Tree } from "web-tree-sitter";
import {
  grammarKeyForFile,
  type GrammarKey,
  type LanguageId,
} from "../languages";
import {
  compileQuery,
  initTokenizer,
  isTokenizerReady,
  parseFile,
} from "../tokenize";
import {
  buildSignature,
  buildTypeInfo,
  declaredTypeOf,
  detailNode,
  reanchorCapture,
  genericDoc,
  genericRefShape,
  genericSignature,
  headOf,
  memberKindOf,
  memberOf,
  splitParamDocs,
} from "./treesitter-generic";
import {
  PROFILES,
  STRUCTURES,
  stripDocLine,
  type GenericProfile,
  type StructureRule,
} from "./treesitter-profiles";
import {
  GO_BUILTINS,
  PY_BUILTINS,
  SYMBOL_QUERIES,
  escapeGoModulePath,
  isGoStdlibPath,
  type SymbolQuerySpec,
} from "./treesitter-queries";
import type {
  IntelEnclosing,
  IntelExtractInput,
  IntelExtractor,
  IntelFileRecords,
  IntelMember,
  IntelOccurrence,
  IntelSignature,
  IntelSymbol,
  IntelTypeInfo,
  IntelTypeRef,
} from "./types";

/** Grammar row for the fallback tier: the hand-tuned Go/Python/Zig specs, or a
 *  generic PROFILE (which is a SymbolQuerySpec plus the profile-driven rules). */
export function specFor(key: GrammarKey): SymbolQuerySpec | undefined {
  return SYMBOL_QUERIES[key] ?? PROFILES[key];
}
export function profileFor(key: GrammarKey): GenericProfile | undefined {
  return SYMBOL_QUERIES[key] === undefined ? PROFILES[key] : undefined;
}
/** The v2 structure rules of a grammar: a profile's own, or the
 *  structure-only row the hand-tuned grammars (go/python/zig) supply. */
export function structureFor(key: GrammarKey): StructureRule | undefined {
  return profileFor(key)?.structure ?? STRUCTURES[key];
}

/** Which grammars a catalog language's files can be parsed with. */
const LANGUAGE_GRAMMARS: Record<LanguageId, GrammarKey[]> = {
  c: ["c"],
  cpp: ["cpp", "c"],
  csharp: ["csharp"],
  go: ["go"],
  java: ["java"],
  javascript: ["javascript", "typescript", "tsx"],
  kotlin: ["kotlin"],
  php: ["php"],
  python: ["python"],
  rust: ["rust"],
  swift: ["swift"],
  typescript: ["typescript", "tsx", "javascript"],
  zig: ["zig"],
};

const require = createRequire(import.meta.url);
const execFileAsync = promisify(execFile);

/* ------------------------------ data model ------------------------------ */

type Where = "corpus" | "stdlib" | "external";

export type Def = {
  id: string;
  name: string;
  kind: CodeIntelKind;
  container?: string;
  where: Where;
  /** corpus: repo-relative; stdlib: `<pkg>/<file>`; external: `<module>@<version>/<file>` */
  path: string;
  /** 1-based */
  line: number;
  /** 1-based inclusive */
  endLine: number;
  signature: string;
  doc?: string[];
  pkg?: string;
  version?: string;
  url?: string;
  qualifiedName?: string;
  /** function-local definitions are visible only inside these 0-based rows */
  scope?: { start: number; end: number };
  /** declared type (last identifier + optional package qualifier) of a
   *  parameter / field / typed local — drives receiver resolution */
  typeName?: string;
  typeQualifier?: string;
  /** python `from m import a as b` / zig `const X = @import("m").Y` */
  alias?: { module: string; name?: string };
  /** local initialised from a call (`n := time.Now()`, `x = Client()`): the
   *  callee chain, resolved lazily to borrow the callee's result type */
  initCall?: string[];
  /** corpus files only: where the name token sits (for the `def` occurrence) */
  nameRow?: number;
  nameCol?: number;
  exported: boolean;
  /* ---- v2 structure (profile-driven grammars; spec v2 §1) ---- */
  /** structured signature of a function/method */
  sig?: IntelSignature;
  /** type shape + bases; `members` is filled by the per-file post-pass */
  typeInfo?: IntelTypeInfo;
  /** written type of a field / variable / parameter */
  declared?: IntelTypeRef;
  /** how this definition is shown in its container's member list */
  memberKind?: import("@monkeytype/schemas/codebases").CodeIntelMemberKind;
  /** static/class member */
  static?: boolean;
  /** forward declaration / prototype: ranks after a real definition */
  prototype?: boolean;
  /** produced by a profile-driven grammar (v2 structure available) */
  generic?: boolean;
};

type ImportSpec = {
  alias: string;
  spec: string;
  /** python: `from spec import name as alias` */
  name?: string;
  row: number;
  col: number;
  length: number;
};

type RawRef = {
  row: number;
  col: number;
  length: number;
  name: string;
  /** immediate receiver identifier (`p` in p.x, `fmt` in fmt.Errorf) */
  qualifier?: string;
  /** full dotted chain before the name (`["std","json"]` for std.json.fmt) */
  chain?: string[];
  isCall: boolean;
  isType: boolean;
  isBuiltin?: boolean;
  /** struct-literal / field-initializer key (`Width:` / `.headers =`) */
  isFieldKey?: boolean;
  keyType?: string;
  keyTypeQualifier?: string;
  /** appears inside an import statement */
  isImport?: boolean;
};

type ParsedFile = {
  path: string;
  where: Where;
  grammar: GrammarKey;
  defs: Def[];
  /** name -> non-local defs (top-level + members) */
  byName: Map<string, Def[]>;
  /** "Container.name" -> member defs */
  members: Map<string, Def[]>;
  imports: ImportSpec[];
  importByAlias: Map<string, ImportSpec>;
  moduleDoc?: string[];
  /** go: package clause name */
  packageName?: string;
  refs: RawRef[];
  /** function-like defs for enclosing resolution */
  scopes: Def[];
  /** corpus files only: for the deterministic `(` lookahead on refs */
  sourceLines?: string[];
};

type GoModule = { path: string; dir: string; requires: Map<string, string> };

/** A declared type as written in `file` (qualifier = that file's import alias). */
type TypeRef = {
  name: string;
  qualifier?: string;
  file: ParsedFile;
  self?: Def;
};

type Toolchain = {
  go?: {
    goroot: string;
    gomodcache: string;
    version: string;
    modules: GoModule[];
  };
  python?: {
    stdlib: string;
    purelib: string;
    version: string;
    stdlibModules: Set<string>;
    /** top-level import name -> "<dist>@<version>" */
    dists: Map<string, { dist: string; version: string }>;
  };
  zig?: { lib: string; version: string };
  /** profile-driven languages: dependency name -> version (package.json,
   *  Cargo.lock, composer.json) so external symbols carry a real version */
  versions?: Map<string, string>;
  note: string[];
};

/** A resolved package/module of source files (corpus dir, stdlib, external). */
type PackageIndex = {
  key: string;
  where: Where;
  pkg: string;
  version?: string;
  files: ParsedFile[];
  byName: Map<string, Def[]>;
  members: Map<string, Def[]>;
  doc?: string[];
  /** go: the `package X` clause name */
  packageName?: string;
  urlFor: (name: string, container?: string) => string;
};

/* ------------------------------ utilities ------------------------------ */

const cmp = (a: string, b: string): number => (a < b ? -1 : a > b ? 1 : 0);

/** web-tree-sitter 0.25 types child arrays as `(Node | null)[]`. */
const nonNull = (c: Node | null): c is Node => c !== null;

function firstLine(s: string): string {
  const i = s.indexOf("\n");
  return (i < 0 ? s : s.slice(0, i)).replace(/\s+/g, " ").trim();
}

function collapse(s: string): string {
  return s.replace(/\s+/g, " ").trim();
}

/** UTF-16 offsets of every line start (node.startIndex is UTF-16 too). */
function lineStartsOf(source: string): number[] {
  const starts = [0];
  for (let i = 0; i < source.length; i++) {
    if (source.charCodeAt(i) === 10) starts.push(i + 1);
  }
  return starts;
}

function colOf(node: Node, lineStarts: number[]): number {
  return node.startIndex - (lineStarts[node.startPosition.row] ?? 0);
}

function field(node: Node, name: string): Node | null {
  return node.childForFieldName(name);
}

function isField(parent: Node, name: string, node: Node): boolean {
  const f = parent.childForFieldName(name);
  return (
    f !== null &&
    f.startIndex === node.startIndex &&
    f.endIndex === node.endIndex
  );
}

function hasAncestor(node: Node, types: string[]): Node | undefined {
  let n = node.parent;
  while (n !== null) {
    if (types.includes(n.type)) return n;
    n = n.parent;
  }
  return undefined;
}

/** Last identifier of a type node (`*Program` → Program, `term.File` →
 *  {q: term, n: File}, `[]Cmd` → Cmd, `std.json.Stringify.Options` → Options). */
function typeNameOf(typeNode: Node | null): {
  name?: string;
  qualifier?: string;
} {
  if (typeNode === null) return {};
  const text = typeNode.text.replace(/\s+/g, "");
  const m = /([A-Za-z_][\w]*)(?:\.([A-Za-z_][\w]*))?(?:\[.*\])?$/.exec(text);
  if (m === null) return {};
  if (m[2] !== undefined) return { qualifier: m[1], name: m[2] };
  return { name: m[1] };
}

/* --------------------------- definition capture --------------------------- */

const queryCache = new Map<GrammarKey, Query>();

function pkgFile(pkg: string, rel: string): string {
  return join(dirname(require.resolve(`${pkg}/package.json`)), rel);
}

async function symbolQueryFor(
  key: GrammarKey,
  spec: SymbolQuerySpec,
): Promise<Query> {
  const cached = queryCache.get(key);
  if (cached !== undefined) return cached;
  const parts: string[] = [];
  for (const t of spec.tags) {
    parts.push(
      "inline" in t
        ? t.inline
        : await readFile(pkgFile(t.pkg, t.query), "utf8"),
    );
  }
  const q = compileQuery(key, parts.join("\n"));
  queryCache.set(key, q);
  return q;
}

/** Row-adjacent comment run directly above `node` (hopping wrapper parents
 *  when the wrapper has no comment of its own), marker-stripped. */
function commentDocOf(
  node: Node,
  spec: SymbolQuerySpec,
  acceptAny = false,
): string[] | undefined {
  let anchor = node;
  const rule = spec.doc;
  while (
    anchor.parent !== null &&
    (rule.anchorParents ?? []).includes(anchor.parent.type) &&
    !(
      anchor.previousNamedSibling !== null &&
      spec.commentTypes.includes(anchor.previousNamedSibling.type)
    )
  ) {
    anchor = anchor.parent;
  }
  let expectRow = anchor.startPosition.row;
  let n = anchor.previousNamedSibling;
  const out: string[] = [];
  while (n !== null) {
    if ((rule.skipSiblings ?? []).includes(n.type)) {
      expectRow = n.startPosition.row;
      n = n.previousNamedSibling;
      continue;
    }
    // some grammars (tree-sitter-rust) make the trailing newline part of the
    // comment node, so it ENDS at column 0 of the following row
    const endsRow =
      n.endPosition.column === 0 ? n.endPosition.row - 1 : n.endPosition.row;
    if (
      spec.commentTypes.includes(n.type) &&
      endsRow === expectRow - 1 &&
      (acceptAny || rule.accept === undefined || rule.accept.test(n.text))
    ) {
      out.unshift(...n.text.replace(/\n$/, "").split("\n"));
      expectRow = n.startPosition.row;
      n = n.previousNamedSibling;
      continue;
    }
    break;
  }
  if (out.length === 0) return undefined;
  const lines = out
    .filter((l) => rule.dropLine === undefined || !rule.dropLine.test(l.trim()))
    .map((l) =>
      l
        .trim()
        .replace(rule.strip, "")
        .replace(/\s*\*\/$/, ""),
    );
  return trimDoc(lines);
}

function trimDoc(lines: string[]): string[] | undefined {
  while (lines.length > 0 && (lines[0] ?? "").trim() === "") lines.shift();
  while (lines.length > 0 && (lines[lines.length - 1] ?? "").trim() === "") {
    lines.pop();
  }
  return lines.length === 0 ? undefined : lines;
}

/** Python docstring: first string statement of `body`, quotes stripped, dedented. */
function docstringOf(body: Node | null): string[] | undefined {
  if (body === null) return undefined;
  const first = body.namedChildren.find(nonNull);
  if (first === undefined || first.type !== "expression_statement") {
    return undefined;
  }
  const str = first.namedChildren.find(nonNull);
  if (
    str === undefined ||
    (str.type !== "string" && str.type !== "concatenated_string")
  ) {
    return undefined;
  }
  const raw = str.text
    .replace(/^[rRuUbBfF]*("""|'''|"|')/, "")
    .replace(/("""|'''|"|')$/, "");
  const lines = raw.split("\n");
  const indents = lines
    .slice(1)
    .filter((l) => l.trim() !== "")
    .map((l) => /^\s*/.exec(l)?.[0].length ?? 0);
  const indent = indents.length === 0 ? 0 : Math.min(...indents);
  return trimDoc(
    lines.map((l, i) =>
      i === 0 ? l.trim() : l.slice(indent).replace(/\s+$/, ""),
    ),
  );
}

function goSignature(
  node: Node,
  kind: CodeIntelKind,
  name: string,
  container: string | undefined,
): string {
  switch (node.type) {
    case "function_declaration":
    case "method_declaration": {
      const body = field(node, "body");
      return collapse(
        node.text.slice(
          0,
          body === null ? undefined : body.startIndex - node.startIndex,
        ),
      );
    }
    case "type_spec": {
      const t = field(node, "type");
      if (t?.type === "struct_type") return `type ${name} struct`;
      if (t?.type === "interface_type") return `type ${name} interface`;
      return firstLine(`type ${node.text}`);
    }
    case "type_alias":
      return firstLine(`type ${node.text}`);
    case "const_spec":
      return firstLine(`const ${node.text}`);
    case "var_spec":
      return firstLine(`var ${node.text}`);
    case "field_declaration":
      return container === undefined
        ? firstLine(node.text)
        : `${container}.${firstLine(node.text)}`;
    case "method_elem":
      return firstLine(node.text);
    case "parameter_declaration":
    case "variadic_parameter_declaration":
      return firstLine(node.text);
    case "short_var_declaration":
    case "range_clause":
      return firstLine(node.text);
    case "package_clause":
      return `package ${name}`;
    default:
      return kind === "variable" ? `var ${name}` : name;
  }
}

function pySignature(node: Node, name: string): string {
  switch (node.type) {
    case "function_definition": {
      const body = field(node, "body");
      return collapse(
        node.text.slice(
          0,
          body === null ? undefined : body.startIndex - node.startIndex,
        ),
      ).replace(/:\s*$/, "");
    }
    case "class_definition": {
      const body = field(node, "body");
      return collapse(
        node.text.slice(
          0,
          body === null ? undefined : body.startIndex - node.startIndex,
        ),
      ).replace(/:\s*$/, "");
    }
    case "as_pattern": {
      const value = node.namedChildren.find(nonNull);
      const call =
        value?.type === "call"
          ? `${field(value, "function")?.text ?? ""}(…)`
          : firstLine(value?.text ?? "");
      return `with ${call} as ${name}`;
    }
    case "for_statement":
      return firstLine(node.text).replace(/:$/, "");
    default:
      return firstLine(node.text);
  }
}

function zigSignature(node: Node, name: string): string {
  switch (node.type) {
    case "function_declaration": {
      const body = field(node, "body");
      return collapse(
        node.text.slice(
          0,
          body === null ? undefined : body.startIndex - node.startIndex,
        ),
      );
    }
    case "variable_declaration": {
      const line = firstLine(node.text);
      return line.replace(/\s*[{;]$/, "").replace(/\s*=\s*$/, "");
    }
    case "container_field":
    case "parameter":
      return firstLine(node.text);
    default:
      return name;
  }
}

/** Kind + alias of a top-level zig `const`/`var` from its value expression:
 *  `struct {…}` / `enum {…}` / `@import("m")` / `@import("m").A.B` /
 *  `std.mem.Allocator` (a chain alias) / anything else. */
function zigTopLevelDecl(
  value: Node | undefined,
  isConst: boolean,
  name: string,
): { kind: CodeIntelKind; alias?: Def["alias"] } {
  const vt = value?.type;
  const text = value?.text ?? "";
  const imp = /^@import\("([^"]+)"\)((?:\.[A-Za-z_]\w*)*)$/.exec(
    text.replace(/\s+/g, ""),
  );
  if (imp !== null) {
    const tail = (imp[2] ?? "").split(".").filter(Boolean);
    return {
      kind: tail.length === 0 ? "module" : "type",
      alias: {
        module: imp[1] ?? "",
        ...(tail.length > 0 ? { name: tail.join(".") } : {}),
      },
    };
  }
  if (
    vt === "field_expression" &&
    /^[A-Za-z_]\w*(\.[A-Za-z_]\w*)+$/.test(text)
  ) {
    const parts = text.split(".");
    return {
      kind: /^[A-Z]/.test(name) ? "type" : isConst ? "constant" : "variable",
      alias: { module: parts[0] ?? "", name: parts.slice(1).join(".") },
    };
  }
  const kind: CodeIntelKind =
    vt === "struct_declaration" || vt === "opaque_declaration"
      ? "struct"
      : vt === "enum_declaration"
        ? "enum"
        : vt === "union_declaration"
          ? "type"
          : isConst
            ? "constant"
            : "variable";
  return { kind };
}

function isGoBuildIgnored(source: string): boolean {
  return /^\/\/go:build\s+ignore\b/m.test(source.slice(0, 2000));
}

/** Everything the extractor knows about one parsed source file. */
function analyseFile(
  key: GrammarKey,
  spec: SymbolQuerySpec,
  query: Query,
  source: string,
  tree: Tree,
  path: string,
  where: Where,
  wantRefs: boolean,
): ParsedFile {
  const lineStarts = lineStartsOf(source);
  const profile = profileFor(key);
  const root = tree.rootNode;
  const file: ParsedFile = {
    path,
    where,
    grammar: key,
    defs: [],
    byName: new Map(),
    members: new Map(),
    imports: [],
    importByAlias: new Map(),
    refs: [],
    scopes: [],
    ...(wantRefs ? { sourceLines: source.split("\n") } : {}),
  };
  const seen = new Set<string>();
  const localScope = (node: Node): Node | undefined =>
    hasAncestor(node, spec.localScopeTypes);

  for (const m of query.matches(root)) {
    const defCap = m.captures.find((c) => c.name.startsWith("definition."));
    const nameCap = m.captures.find((c) => c.name === "name");
    if (defCap === undefined || nameCap === undefined) continue;
    let kind = spec.kinds[defCap.name];
    if (kind === undefined) continue;
    const nameNode = nameCap.node;
    const node =
      profile === undefined
        ? defCap.node
        : reanchorCapture(profile.structure, defCap.node, nameNode);
    const name = nameNode.text;
    if (name.length === 0) continue;
    const dedupe = `${nameNode.startIndex}:${defCap.name}`;
    if (seen.has(dedupe)) continue;
    seen.add(dedupe);

    let container: string | undefined;
    let scopeNode: Node | undefined;
    let doc: string[] | undefined;
    let signature: string = name;
    let typeInfo: { name?: string; qualifier?: string } = {};
    let alias: Def["alias"];
    let exported = true;
    let isLocal = kind === "parameter" || defCap.name === "definition.local";
    let selfField = false;
    let sigStruct: IntelSignature | undefined;
    let typeStruct: IntelTypeInfo | undefined;
    let declared: IntelTypeRef | undefined;
    let memberKind: Def["memberKind"];
    let isStatic = false;
    let isPrototype = false;

    if (profile !== undefined) {
      // ---- profile-driven grammars (treesitter-profiles.ts) ----
      if (defCap.name === "definition.include") continue; // an import anchor
      const contAnc = hasAncestor(node, Object.keys(profile.containers));
      container =
        contAnc === undefined
          ? undefined
          : (profile.containers[contAnc.type]?.(contAnc)?.text ?? undefined);
      const scopeAnc = hasAncestor(node, spec.localScopeTypes);
      isLocal =
        kind === "parameter" ||
        defCap.name === "definition.local" ||
        defCap.name === "definition.typeparam";
      if (isLocal) {
        scopeNode = scopeAnc ?? node.parent ?? node;
        container = undefined;
      } else if (
        scopeAnc !== undefined &&
        kind !== "module" &&
        kind !== "package"
      ) {
        // a declaration nested in a function body is visible only there
        isLocal = true;
        scopeNode = scopeAnc;
        container = undefined;
      }
      if (container !== undefined && kind === "function") kind = "method";
      const parts = genericDoc(profile, commentDocOf(node, spec));
      doc = parts.doc;
      signature = genericSignature(profile.structure, node);
      if (signature === "") signature = name;
      const dn = detailNode(profile.structure, node, nameNode);
      sigStruct =
        kind === "function" || kind === "method"
          ? buildSignature(profile.structure, dn, parts.params)
          : undefined;
      typeStruct = buildTypeInfo(profile.structure, dn);
      // only a VALUE carries a declared type; a type alias keeps its target
      // in `type.underlying` (check-intel warns on the other shape)
      declared =
        kind === "field" ||
        kind === "variable" ||
        kind === "constant" ||
        kind === "parameter"
          ? declaredTypeOf(profile.structure, dn)
          : undefined;
      exported =
        defCap.name === "definition.typeparam"
          ? false
          : profile.exported(node, name, kind);
      isStatic = profile.isStatic?.(node) === true;
      isPrototype = profile.isPrototype?.(node) === true;
      if (container !== undefined) {
        memberKind = memberKindOf(profile, dn, kind);
      }
      typeInfo = headOf(declared?.text ?? sigStruct?.returns[0]?.type?.text);
    } else if (key === "go") {
      if (defCap.name === "definition.typeparam") {
        scopeNode = hasAncestor(node, [
          "function_declaration",
          "method_declaration",
          "type_spec",
        ]);
        if (scopeNode === undefined) continue;
        isLocal = true;
        signature = firstLine(node.text);
        exported = false;
      } else if (defCap.name === "definition.local") {
        // local declarations only count inside a function body
        scopeNode = localScope(node);
        if (scopeNode === undefined) continue;
      } else if (kind === "parameter") {
        scopeNode = localScope(node);
        if (scopeNode === undefined) continue; // func type / interface method params
        typeInfo = typeNameOf(field(node, "type"));
      } else if (kind === "variable" || kind === "constant") {
        scopeNode = localScope(node);
        if (scopeNode !== undefined) isLocal = true;
        typeInfo = typeNameOf(field(node, "type"));
      } else if (node.type === "method_declaration") {
        const recv = field(node, "receiver")?.namedChildren.find(nonNull);
        container = typeNameOf(
          recv === undefined ? null : field(recv, "type"),
        ).name;
      } else if (
        node.type === "field_declaration" ||
        node.type === "method_elem"
      ) {
        container = hasAncestor(node, ["type_spec"])?.childForFieldName(
          "name",
        )?.text;
        if (
          hasAncestor(node, [
            "func_literal",
            "function_declaration",
            "method_declaration",
          ]) !== undefined
        ) {
          continue; // anonymous struct inside a function
        }
        typeInfo = typeNameOf(field(node, "type"));
      } else if (node.type === "type_spec") {
        if (localScope(node) !== undefined) continue;
        const t = field(node, "type");
        kind =
          t?.type === "struct_type"
            ? "struct"
            : t?.type === "interface_type"
              ? "interface"
              : "type";
      } else if (node.type === "function_declaration") {
        if (localScope(node.parent ?? node) !== undefined) continue;
      }
      if (
        node.type === "function_declaration" ||
        node.type === "method_declaration"
      ) {
        const result = field(node, "result");
        if (result !== null) {
          const results =
            result.type === "parameter_list"
              ? result.namedChildren.filter(nonNull)
              : [result];
          const only = results[0];
          if (results.length === 1 && only !== undefined) {
            typeInfo = typeNameOf(
              only.type === "parameter_declaration"
                ? field(only, "type")
                : only,
            );
          }
        }
      }
      if (defCap.name !== "definition.typeparam") {
        exported = /^[A-Z]/.test(name);
        doc = commentDocOf(node, spec);
        signature = goSignature(node, kind, name, container);
      }
    } else if (key === "python") {
      const cls = hasAncestor(node, ["class_definition"]);
      const fn = hasAncestor(node, ["function_definition", "lambda"]);
      if (defCap.name === "definition.selffield") {
        if (cls === undefined) continue;
        container = field(cls, "name")?.text;
        selfField = true;
        signature = firstLine(node.text);
      } else if (defCap.name === "definition.local") {
        if (fn === undefined) {
          if (cls !== undefined && node.type === "assignment") {
            kind = "field";
            container = field(cls, "name")?.text;
            signature = firstLine(node.text);
          } else if (
            node.type === "assignment" &&
            node.parent?.parent?.type === "module"
          ) {
            kind = /^[A-Z_][A-Z0-9_]*$/.test(name) ? "constant" : "variable";
            signature = firstLine(node.text);
            isLocal = false;
          } else {
            continue;
          }
        } else {
          scopeNode = fn;
          signature = pySignature(node, name);
        }
      } else if (kind === "parameter") {
        scopeNode = fn;
        if (scopeNode === undefined) continue;
        typeInfo = typeNameOf(field(node, "type"));
        signature = firstLine(node.text);
      } else if (node.type === "function_definition") {
        if (fn !== undefined && cls === undefined) continue; // nested function
        if (fn !== undefined && fn.startIndex < (cls?.startIndex ?? -1)) {
          continue;
        }
        if (
          cls !== undefined &&
          (fn === undefined || fn.startIndex > cls.startIndex)
        ) {
          // a method iff the nearest scope is the class body itself
          const direct = hasAncestor(node, [
            "class_definition",
            "function_definition",
          ]);
          if (direct?.type === "class_definition") {
            kind = "method";
            container = field(cls, "name")?.text;
          } else {
            continue;
          }
        }
        doc = docstringOf(field(node, "body"));
        signature = pySignature(node, name);
        typeInfo = typeNameOf(field(node, "return_type"));
      } else if (node.type === "class_definition") {
        if (fn !== undefined) continue;
        if (cls !== undefined) container = field(cls, "name")?.text;
        doc = docstringOf(field(node, "body"));
        signature = pySignature(node, name);
      } else {
        // definition.constant from tags.scm: module-level assignment
        kind = /^[A-Z_][A-Z0-9_]*$/.test(name) ? "constant" : "variable";
        signature = firstLine(node.text);
      }
      exported = !name.startsWith("_");
    } else {
      // zig
      if (node.type === "variable_declaration") {
        const kw = node.children
          .filter(nonNull)
          .find((c) => c.type === "const" || c.type === "var");
        if (kw === undefined) continue;
        const first = node.namedChildren
          .filter(nonNull)
          .find((c) => c.type === "identifier");
        if (first === undefined || first.startIndex !== nameNode.startIndex) {
          continue;
        }
        const fn = localScope(node);
        const value = node.namedChildren
          .filter(nonNull)
          .find(
            (c) => c.startIndex > nameNode.startIndex && c.type !== "comment",
          );
        if (fn !== undefined) {
          scopeNode = fn;
          isLocal = true;
          // a `const X = struct {…}` inside a comptime type function (zig's
          // generics: `pub fn Server(comptime H: type) type { const Executor =
          // struct {…} }`) is a TYPE declaration, not a constant — it is what
          // the member pass hangs a member list on, and `check-intel` flags the
          // mismatch. Scope stays local; only the label follows the value.
          const vt = value?.type;
          kind =
            vt === "struct_declaration" ||
            vt === "opaque_declaration" ||
            vt === "enum_declaration" ||
            vt === "union_declaration"
              ? zigTopLevelDecl(value, true, name).kind
              : kw.type === "const"
                ? "constant"
                : "variable";
        } else {
          const decl = zigTopLevelDecl(value, kw.type === "const", name);
          kind = decl.kind;
          alias = decl.alias;
          const outer = hasAncestor(node, [
            "struct_declaration",
            "enum_declaration",
            "union_declaration",
            "opaque_declaration",
          ]);
          if (outer !== undefined) {
            container =
              field(outer.parent ?? outer, "name")?.text ??
              outer.parent?.namedChildren
                .filter(nonNull)
                .find((c) => c.type === "identifier")?.text;
          }
        }
        exported = node.children.filter(nonNull).some((c) => c.type === "pub");
        doc = commentDocOf(node, spec, false) ?? undefined;
        signature = zigSignature(node, name);
      } else if (node.type === "function_declaration") {
        const outer = hasAncestor(node, [
          "struct_declaration",
          "enum_declaration",
          "union_declaration",
          "opaque_declaration",
        ]);
        if (outer !== undefined) {
          container = outer.parent?.namedChildren
            .filter(nonNull)
            .find((c) => c.type === "identifier")?.text;
          if (container !== undefined) kind = "method";
        }
        if (localScope(node.parent ?? node) !== undefined) continue;
        exported = node.children.filter(nonNull).some((c) => c.type === "pub");
        doc = commentDocOf(node, spec);
        signature = zigSignature(node, name);
        typeInfo = typeNameOf(field(node, "type"));
      } else if (node.type === "container_field") {
        const outer = hasAncestor(node, [
          "struct_declaration",
          "enum_declaration",
          "union_declaration",
          "opaque_declaration",
        ]);
        container = outer?.parent?.namedChildren
          .filter(nonNull)
          .find((c) => c.type === "identifier")?.text;
        typeInfo = typeNameOf(field(node, "type"));
        doc = commentDocOf(node, spec, true);
        signature = zigSignature(node, name);
      } else {
        // parameter
        scopeNode = localScope(node);
        if (scopeNode === undefined) continue;
        typeInfo = typeNameOf(field(node, "type"));
        signature = zigSignature(node, name);
      }
    }

    // v2 structure for the hand-tuned grammars (go/python/zig): same builder,
    // structure-only rules; the signature TEXT stays their own.
    const structure = profile === undefined ? STRUCTURES[key] : undefined;
    if (structure !== undefined) {
      const dn = detailNode(structure, node, nameNode);
      const split = splitParamDocs(doc, structure.paramDoc);
      doc = split.doc;
      if (kind === "function" || kind === "method") {
        sigStruct = buildSignature(structure, dn, split.params);
      }
      typeStruct = buildTypeInfo(structure, dn);
      if (
        kind === "field" ||
        kind === "variable" ||
        kind === "constant" ||
        kind === "parameter"
      ) {
        declared = declaredTypeOf(structure, dn);
      }
      if (container !== undefined) {
        memberKind = memberKindOf(undefined, dn, kind);
      }
    }

    let initCall: string[] | undefined;
    if (typeInfo.name === undefined && (isLocal || selfField)) {
      const init = initializerType(key, node);
      typeInfo = init;
      initCall = init.initCall;
    }
    const line = node.startPosition.row + 1;
    const endLine = node.endPosition.row + 1;
    const scope =
      scopeNode === undefined
        ? undefined
        : {
            start: scopeNode.startPosition.row,
            end: scopeNode.endPosition.row,
          };
    const qualifiedName =
      container === undefined ? undefined : `${container}.${name}`;
    const def: Def = {
      id: `ts:${path}#${container === undefined ? "" : `${container}.`}${name}${isLocal ? `@${line}` : ""}`,
      name,
      kind,
      where,
      path,
      line,
      endLine,
      signature,
      exported,
      nameRow: nameNode.startPosition.row,
      nameCol: colOf(nameNode, lineStarts),
    };
    if (container !== undefined) def.container = container;
    if (qualifiedName !== undefined) def.qualifiedName = qualifiedName;
    if (doc !== undefined) def.doc = doc;
    if (scope !== undefined) def.scope = scope;
    if (typeInfo.name !== undefined) def.typeName = typeInfo.name;
    if (typeInfo.qualifier !== undefined) {
      def.typeQualifier = typeInfo.qualifier;
    }
    if (alias !== undefined) def.alias = alias;
    if (initCall !== undefined) def.initCall = initCall;
    if (profile !== undefined) def.generic = true;
    if (sigStruct !== undefined) def.sig = sigStruct;
    if (typeStruct !== undefined) def.typeInfo = typeStruct;
    if (declared !== undefined) def.declared = declared;
    if (memberKind !== undefined) def.memberKind = memberKind;
    if (isStatic) def.static = true;
    if (isPrototype) def.prototype = true;
    if (kind === "package") file.packageName = name;
    file.defs.push(def);
    if (isLocal || selfField) {
      if (selfField && container !== undefined) {
        push(file.members, `${container}.${name}`, def);
      }
      continue;
    }
    if (container !== undefined) {
      push(file.members, `${container}.${name}`, def);
    } else {
      push(file.byName, name, def);
    }
    if (
      [
        "function",
        "method",
        "class",
        "struct",
        "interface",
        "enum",
        "type",
      ].includes(kind) &&
      endLine > line
    ) {
      file.scopes.push(def);
    }
  }
  // stable order: by position, then name
  file.defs.sort(
    (a, b) =>
      a.line - b.line ||
      (a.nameCol ?? 0) - (b.nameCol ?? 0) ||
      cmp(a.name, b.name),
  );
  attachMembers(file);

  file.moduleDoc = moduleDocOf(key, root, spec);
  collectImports(key, root, file, lineStarts);
  if (wantRefs) collectRefs(key, spec, root, file, lineStarts);
  return file;
}

/** The type a local is initialised with, when it is spelled out:
 *  go `x := &T{…}` / `T{…}`; python `x = T(…)` / `with T(…) as x`; zig
 *  `const x = T.init(…)` / `T{…}`. Deterministic text, not inference. */
function initializerType(
  key: GrammarKey,
  node: Node,
): { name?: string; qualifier?: string; initCall?: string[] } {
  let value: Node | null = null;
  if (key === "go" && node.type === "short_var_declaration") {
    value = field(node, "right")?.namedChildren.find(nonNull) ?? null;
    if (value?.type === "unary_expression") {
      value = value.namedChildren.find(nonNull) ?? null;
    }
    if (value?.type === "composite_literal") {
      return typeNameOf(field(value, "type"));
    }
    if (value?.type === "call_expression") {
      const fn = field(value, "function");
      const chain =
        fn === null || fn === undefined
          ? undefined
          : chainOf(fn, "operand", "field");
      return chain === undefined ? {} : { initCall: chain };
    }
    return {};
  }
  if (key === "python") {
    if (node.type === "assignment") {
      value = field(node, "right");
    } else if (node.type === "as_pattern") {
      value = node.namedChildren.find(nonNull) ?? null;
    }
    if (value?.type === "call") {
      const fn = field(value, "function");
      const chain =
        fn === null ? undefined : chainOf(fn, "object", "attribute");
      const last = chain?.[chain.length - 1];
      if (chain !== undefined && last !== undefined && /^[A-Z]/.test(last)) {
        return {
          name: last,
          ...(chain.length > 1 ? { qualifier: chain[chain.length - 2] } : {}),
        };
      }
      return chain === undefined ? {} : { initCall: chain };
    }
    return {};
  }
  if (key === "zig" && node.type === "variable_declaration") {
    value =
      node.namedChildren
        .filter(nonNull)
        .find((c) => c.type !== "identifier" && c.type !== "comment") ?? null;
    if (value?.type === "call_expression") {
      const fn = field(value, "function");
      const chain = fn === null ? undefined : chainOf(fn, "object", "member");
      return chain === undefined ? {} : { initCall: chain };
    }
  }
  return {};
}

/** How close to the reference the ranked corpus candidate was found. */
type RankScope = "file" | "pkg" | "corpus";

/** Kinds a written type name may legitimately resolve to. */
const TYPE_KINDS: ReadonlySet<string> = new Set([
  "type",
  "struct",
  "class",
  "interface",
  "enum",
]);

/**
 * Narrow the corpus-wide candidates of a BARE (unqualified) identifier before
 * ranking them.
 *
 * `byName` holds top-level definitions AND members, so a bare `Override` sees
 * both the top-level `pub struct Override` and the enum variant
 * `IgnoreMatchInner::Override` declared in another file — and path order alone
 * picked the variant. A bare identifier can only denote a member if the member
 * was imported by name, which the import branch has already tried, so a
 * top-level definition always wins; and a name written in TYPE position can
 * only denote a type. Each filter is applied only when it leaves something
 * behind, so this can never turn a hit into a miss — it only removes candidates
 * that the language forbids at this occurrence.
 */
/** Every directory / file-name segment of a corpus path, with and without the
 *  extension (`crates/ignore/src/overrides.rs` → …, `overrides.rs`,
 *  `overrides`), so a written module segment can be matched against it. */
function pathSegments(p: string): Set<string> {
  const out = new Set<string>();
  for (const s of p.split("/")) {
    out.add(s);
    out.add(s.replace(/\.[^.]+$/, ""));
  }
  return out;
}

function narrowBare(cands: Def[], ref: RawRef): Def[] {
  let out = cands;
  const keep = (f: (d: Def) => boolean): void => {
    const next = out.filter(f);
    if (next.length > 0 && next.length < out.length) out = next;
  };
  if (ref.isType) keep((d) => TYPE_KINDS.has(d.kind));
  keep((d) => d.container === undefined);
  return out;
}

/** Every type reference a served symbol shows (v2 structure), in a fixed
 *  order so the linking pass is deterministic. */
function typeRefsOf(sym: IntelSymbol): IntelTypeRef[] {
  const out: IntelTypeRef[] = [];
  const sig = (g: IntelSignature | undefined): void => {
    if (g === undefined) return;
    if (g.receiver?.type !== undefined) out.push(g.receiver.type);
    for (const p of g.params) if (p.type !== undefined) out.push(p.type);
    for (const p of g.returns) if (p.type !== undefined) out.push(p.type);
  };
  if (sym.declaredType !== undefined) out.push(sym.declaredType);
  sig(sym.sig);
  const t = sym.type;
  if (t !== undefined) {
    if (t.underlying !== undefined) out.push(t.underlying);
    for (const e of t.extends ?? []) out.push(e);
    for (const e of t.implements ?? []) out.push(e);
    for (const m of t.members) {
      if (m.type !== undefined) out.push(m.type);
      sig(m.sig);
    }
  }
  return out;
}

/** Schema cap (CODE_INTEL_MEMBER_CAP); `memberTotal` carries the true count. */
const MEMBER_CAP = 60;

/** v2: fill each type definition's member list from the definitions declared
 *  inside its own extent (same file, container = its name). Deterministic:
 *  exported first, then by name, then by line; duplicates (overloads,
 *  header + body) collapse onto the first. */
function attachMembers(file: ParsedFile): void {
  const byContainer = new Map<string, Def[]>();
  for (const d of file.defs) {
    if (d.container === undefined || d.scope !== undefined) continue;
    push(byContainer, d.container, d);
  }
  for (const d of file.defs) {
    const info = d.typeInfo;
    if (info === undefined) continue;
    // same file, same container name (a Go method sits OUTSIDE its type's
    // extent, a C++ member function outside its class body)
    const cands = (byContainer.get(d.name) ?? [])
      .filter((m) => m.id !== d.id)
      .sort(
        (a, b) =>
          Number(b.exported) - Number(a.exported) ||
          cmp(a.name, b.name) ||
          a.line - b.line,
      );
    const seen = new Set<string>();
    const members: IntelMember[] = [];
    for (const m of cands) {
      if (seen.has(m.name)) continue;
      seen.add(m.name);
      if (members.length < MEMBER_CAP) members.push(memberOf(m));
    }
    info.members = members;
    if (seen.size > members.length) info.memberTotal = seen.size;
  }
}

function push<K, V>(m: Map<K, V[]>, k: K, v: V): void {
  const arr = m.get(k);
  if (arr === undefined) m.set(k, [v]);
  else arr.push(v);
}

function moduleDocOf(
  key: GrammarKey,
  root: Node,
  spec: SymbolQuerySpec,
): string[] | undefined {
  const profile = profileFor(key);
  if (profile !== undefined) {
    if (profile.moduleDoc !== undefined) return profile.moduleDoc(root);
    const out: string[] = [];
    for (const c of root.namedChildren.filter(nonNull)) {
      if (!spec.commentTypes.includes(c.type)) break;
      if (spec.doc.accept !== undefined && !spec.doc.accept.test(c.text)) break;
      out.push(...c.text.split("\n"));
    }
    return trimDoc(out.map((l) => stripDocLine(l)));
  }
  if (key === "python") {
    return docstringOf(root);
  }
  if (key === "go") {
    const pkg = root.namedChildren
      .filter(nonNull)
      .find((c) => c.type === "package_clause");
    return pkg === undefined ? undefined : commentDocOf(pkg, spec);
  }
  // zig: leading `//!` lines
  const out: string[] = [];
  for (const c of root.namedChildren.filter(nonNull)) {
    if (c.type !== "comment") break;
    if (!c.text.startsWith("//!")) break;
    out.push(c.text.replace(/^\/\/!\s?/, ""));
  }
  return trimDoc(out);
}

/* --------------------------------- imports --------------------------------- */

function collectImports(
  key: GrammarKey,
  root: Node,
  file: ParsedFile,
  lineStarts: number[],
): void {
  const add = (s: ImportSpec): void => {
    file.imports.push(s);
    if (!file.importByAlias.has(s.alias)) file.importByAlias.set(s.alias, s);
  };
  const profile = profileFor(key);
  if (profile !== undefined) {
    profile.imports(
      root,
      (a) =>
        add({
          alias: a.alias,
          spec: a.spec,
          ...(a.name === undefined ? {} : { name: a.name }),
          row: a.row,
          col: a.col,
          length: a.length,
        }),
      (n) => colOf(n, lineStarts),
    );
    return;
  }
  if (key === "go") {
    for (const spec of root.descendantsOfType("import_spec").filter(nonNull)) {
      const pathNode = field(spec, "path");
      if (pathNode === null) continue;
      const importPath = pathNode.text.replace(/^["`]|["`]$/g, "");
      const nameNode = field(spec, "name");
      const explicit = nameNode?.text;
      if (explicit === "_" || explicit === ".") continue;
      const last = importPath.split("/").pop() ?? importPath;
      const alias =
        explicit ??
        (/^v\d+$/.test(last)
          ? (importPath.split("/").slice(-2)[0] ?? last)
          : last
        )
          .replace(/^go-/, "")
          .replace(/[-.].*$/, "");
      const anchor = nameNode ?? pathNode;
      add({
        alias,
        spec: importPath,
        row: anchor.startPosition.row,
        col: colOf(anchor, lineStarts),
        length: anchor.text.length,
      });
    }
    return;
  }
  if (key === "python") {
    for (const st of root
      .descendantsOfType([
        "import_statement",
        "import_from_statement",
        "future_import_statement",
      ])
      .filter(nonNull)) {
      if (st.type === "future_import_statement") continue;
      if (st.type === "import_statement") {
        pythonImportStatement(st, add, lineStarts);
        continue;
      }
      const moduleNode = field(st, "module_name");
      if (moduleNode === null) continue;
      const moduleSpec = moduleNode.text.replace(/\s+/g, "");
      // the module itself (a ref on the `from` line)
      const modIdent =
        moduleNode.type === "relative_import"
          ? moduleNode.namedChildren
              .filter(nonNull)
              .find((c) => c.type === "dotted_name")
              ?.namedChildren.find(nonNull)
          : moduleNode.namedChildren.find(nonNull);
      if (modIdent !== undefined) {
        add({
          alias: `\0${moduleSpec}`,
          spec: moduleSpec,
          row: modIdent.startPosition.row,
          col: colOf(modIdent, lineStarts),
          length: modIdent.text.length,
        });
      }
      for (const c of st.namedChildren.filter(nonNull)) {
        if (c.startIndex <= moduleNode.startIndex) continue;
        if (c.type === "dotted_name") {
          const n = c.namedChildren.find(nonNull);
          if (n === undefined) continue;
          add({
            alias: n.text,
            spec: moduleSpec,
            name: n.text,
            row: n.startPosition.row,
            col: colOf(n, lineStarts),
            length: n.text.length,
          });
        } else if (c.type === "aliased_import") {
          const nameNode = field(c, "name");
          const aliasNode = field(c, "alias");
          if (nameNode === null || aliasNode === null) continue;
          add({
            alias: aliasNode.text,
            spec: moduleSpec,
            name: nameNode.text,
            row: aliasNode.startPosition.row,
            col: colOf(aliasNode, lineStarts),
            length: aliasNode.text.length,
          });
          add({
            alias: `\0${nameNode.text}`,
            spec: moduleSpec,
            name: nameNode.text,
            row: nameNode.startPosition.row,
            col: colOf(nameNode, lineStarts),
            length: nameNode.text.length,
          });
        } else if (c.type === "wildcard_import") {
          add({
            alias: "*",
            spec: moduleSpec,
            row: c.startPosition.row,
            col: colOf(c, lineStarts),
            length: 1,
          });
        }
      }
    }
    return;
  }
  // zig: `const x = @import("…")` aliases are definitions with `alias`
  for (const d of file.defs) {
    if (d.alias !== undefined && d.scope === undefined) {
      add({
        alias: d.name,
        spec: d.alias.module,
        ...(d.alias.name === undefined ? {} : { name: d.alias.name }),
        row: d.nameRow ?? 0,
        col: d.nameCol ?? 0,
        length: d.name.length,
      });
    }
  }
}

/* -------------------------------- references -------------------------------- */

/** `import a.b as c` / `import x`: alias anchors for the module names. */
function pythonImportStatement(
  st: Node,
  add: (s: ImportSpec) => void,
  lineStarts: number[],
): void {
  for (const c of st.namedChildren.filter(nonNull)) {
    if (c.type === "dotted_name") {
      const first = c.namedChildren.find(nonNull);
      if (first === undefined) continue;
      add({
        alias: first.text,
        spec: first.text,
        row: first.startPosition.row,
        col: colOf(first, lineStarts),
        length: first.text.length,
      });
    } else if (c.type === "aliased_import") {
      const nameNode = field(c, "name");
      const aliasNode = field(c, "alias");
      if (nameNode === null || aliasNode === null) continue;
      add({
        alias: aliasNode.text,
        spec: nameNode.text,
        row: aliasNode.startPosition.row,
        col: colOf(aliasNode, lineStarts),
        length: aliasNode.text.length,
      });
      const first = nameNode.namedChildren.find(nonNull) ?? nameNode;
      add({
        alias: `\0${first.text}`,
        spec: first.text,
        row: first.startPosition.row,
        col: colOf(first, lineStarts),
        length: first.text.length,
      });
    }
  }
}

function chainOf(
  node: Node,
  objectField: string,
  memberField: string,
): string[] | undefined {
  // returns identifiers of a left-nested selector chain, or undefined when a
  // non-identifier (call, index, …) sits in the chain
  const out: string[] = [];
  let n: Node | null = node;
  while (n !== null) {
    if (n.type === "identifier") {
      out.unshift(n.text);
      return out;
    }
    if (
      n.type === "selector_expression" ||
      n.type === "field_expression" ||
      n.type === "attribute"
    ) {
      const mem = field(n, memberField);
      if (mem === null) return undefined;
      out.unshift(mem.text);
      n = field(n, objectField);
      continue;
    }
    return undefined;
  }
  return undefined;
}

function collectRefs(
  key: GrammarKey,
  spec: SymbolQuerySpec,
  root: Node,
  file: ParsedFile,
  lineStarts: number[],
): void {
  const defAt = new Set(file.defs.map((d) => `${d.nameRow}:${d.nameCol}`));
  const importAt = new Set(file.imports.map((i) => `${i.row}:${i.col}`));
  const emit = (node: Node, extra: Partial<RawRef>): void => {
    const row = node.startPosition.row;
    const col = colOf(node, lineStarts);
    if (defAt.has(`${row}:${col}`) || importAt.has(`${row}:${col}`)) return;
    file.refs.push({
      row,
      col,
      length: node.text.length,
      name: node.text,
      isCall: false,
      isType: false,
      ...extra,
    });
  };
  const profile = profileFor(key);
  for (const node of root
    .descendantsOfType(spec.identifierTypes)
    .filter(nonNull)) {
    const parent = node.parent;
    if (parent === null) continue;
    if (profile !== undefined) {
      const shape = genericRefShape(profile, node);
      if (shape.skip === true) continue;
      emit(node, {
        isCall: shape.isCall,
        isType: shape.isType,
        ...(profile.builtins?.has(node.text) === true ? { isBuiltin: true } : {}),
        ...(shape.isFieldKey === true ? { isFieldKey: true } : {}),
        ...(shape.qualifier === undefined
          ? {}
          : { qualifier: shape.qualifier }),
        ...(shape.chain === undefined ? {} : { chain: shape.chain }),
        ...(shape.keyType === undefined ? {} : { keyType: shape.keyType }),
        ...(shape.keyTypeQualifier === undefined
          ? {}
          : { keyTypeQualifier: shape.keyTypeQualifier }),
      });
      continue;
    }
    if (key === "go") {
      if (node.type === "package_identifier") {
        if (parent.type === "qualified_type") emit(node, {});
        continue;
      }
      if (node.type === "type_identifier") {
        if (parent.type === "type_spec" || parent.type === "type_alias") {
          continue;
        }
        const q =
          parent.type === "qualified_type"
            ? field(parent, "package")?.text
            : undefined;
        emit(node, {
          isType: true,
          ...(q === undefined ? {} : { qualifier: q, chain: [q] }),
          ...(q === undefined && GO_BUILTINS.has(node.text)
            ? { isBuiltin: true }
            : {}),
        });
        continue;
      }
      if (node.type === "field_identifier") {
        if (
          parent.type === "selector_expression" &&
          isField(parent, "field", node)
        ) {
          const operand = field(parent, "operand");
          const chain =
            operand === null ? undefined : chainOf(operand, "operand", "field");
          const isCall =
            parent.parent?.type === "call_expression" &&
            isField(parent.parent, "function", parent);
          const qualifier =
            chain?.[chain.length - 1] ??
            (operand?.type === "call_expression" ? undefined : undefined);
          emit(node, {
            isCall,
            ...(qualifier === undefined ? {} : { qualifier }),
            ...(chain === undefined ? {} : { chain }),
          });
        } else if (
          parent.type === "keyed_element" ||
          parent.type === "literal_element"
        ) {
          emit(node, { isFieldKey: true });
        }
        continue;
      }
      // identifier: `T{Key: v}` keys resolve against the literal's type
      if (
        parent.type === "literal_element" &&
        parent.parent?.type === "keyed_element" &&
        parent.parent.namedChildren.find(nonNull)?.startIndex ===
          parent.startIndex
      ) {
        const lit = hasAncestor(node, ["composite_literal"]);
        const t = lit === undefined ? {} : typeNameOf(field(lit, "type"));
        emit(node, {
          isFieldKey: true,
          ...(t.name === undefined ? {} : { keyType: t.name }),
          ...(t.qualifier === undefined
            ? {}
            : { keyTypeQualifier: t.qualifier }),
        });
        continue;
      }
      const isCall =
        parent.type === "call_expression" && isField(parent, "function", node);
      emit(node, {
        isCall,
        ...(GO_BUILTINS.has(node.text) ? { isBuiltin: true } : {}),
      });
      continue;
    }
    if (key === "python") {
      if (parent.type === "keyword_argument" && isField(parent, "name", node)) {
        continue;
      }
      if (
        parent.type === "dotted_name" ||
        parent.type === "aliased_import" ||
        parent.type === "relative_import" ||
        parent.type === "import_prefix"
      ) {
        // handled by imports (only the anchors recorded there are emitted)
        continue;
      }
      if (parent.type === "attribute" && isField(parent, "attribute", node)) {
        const obj = field(parent, "object");
        const chain =
          obj === null ? undefined : chainOf(obj, "object", "attribute");
        const isCall =
          parent.parent?.type === "call" &&
          isField(parent.parent, "function", parent);
        const qualifier = chain?.[chain.length - 1];
        emit(node, {
          isCall,
          ...(qualifier === undefined ? {} : { qualifier }),
          ...(chain === undefined ? {} : { chain }),
        });
        continue;
      }
      const isCall =
        parent.type === "call" && isField(parent, "function", node);
      const isType = hasAncestor(node, ["type"]) !== undefined;
      emit(node, {
        isCall,
        isType,
        ...(PY_BUILTINS.has(node.text) ? { isBuiltin: true } : {}),
      });
      continue;
    }
    // zig
    if (node.type === "builtin_identifier") {
      emit(node, { isBuiltin: true, isCall: true });
      continue;
    }
    if (
      parent.type === "field_expression" &&
      field(parent, "object") === null
    ) {
      emit(node, { isFieldKey: true });
      continue;
    }
    if (parent.type === "field_expression" && isField(parent, "member", node)) {
      const obj = field(parent, "object");
      const chain = obj === null ? undefined : chainOf(obj, "object", "member");
      const isCall =
        parent.parent?.type === "call_expression" &&
        isField(parent.parent, "function", parent);
      const qualifier = chain?.[chain.length - 1];
      emit(node, {
        isCall,
        isType: !isCall && /^[A-Z]/.test(node.text),
        ...(qualifier === undefined ? {} : { qualifier }),
        ...(chain === undefined ? {} : { chain }),
      });
      continue;
    }
    if (
      parent.type === "field_expression" &&
      field(parent, "object") === null
    ) {
      emit(node, { isFieldKey: true });
      continue;
    }
    const isCall =
      parent.type === "call_expression" && isField(parent, "function", node);
    emit(node, { isCall, isType: !isCall && /^[A-Z]/.test(node.text) });
  }
  file.refs.sort((a, b) => a.row - b.row || a.col - b.col);
}

/* -------------------------------- toolchain -------------------------------- */

async function run(
  cmd: string,
  args: string[],
  cwd?: string,
): Promise<string | undefined> {
  try {
    const { stdout } = await execFileAsync(cmd, args, {
      cwd,
      maxBuffer: 64 << 20,
    });
    return stdout;
  } catch {
    return undefined;
  }
}

async function parseGoMod(
  dir: string,
  rel: string,
): Promise<GoModule | undefined> {
  const p = join(dir, rel, "go.mod");
  if (!existsSync(p)) return undefined;
  const text = await readFile(p, "utf8");
  const mod = /^module\s+(\S+)/m.exec(text)?.[1];
  if (mod === undefined) return undefined;
  const requires = new Map<string, string>();
  for (const m of text.matchAll(/^\s*(?:require\s+)?(\S+\.\S*)\s+(v\S+)/gm)) {
    if (m[1] !== undefined && m[2] !== undefined && !m[1].startsWith("//")) {
      requires.set(m[1], m[2]);
    }
  }
  // replace directives pointing at other modules of the same clone are
  // handled by matching every clone module's path; version replaces are rare
  return { path: mod, dir: rel, requires };
}

/** package.json dependency ranges, cleaned to a version-ish string. */
function packageJsonVersions(
  raw: string | undefined,
  out: Map<string, string>,
  clean: (v: string) => string,
): void {
  if (raw === undefined) {
    return;
  }
  let j: Record<string, Record<string, string> | undefined>;
  try {
    j = JSON.parse(raw) as Record<string, Record<string, string> | undefined>;
  } catch {
    return; // an unparseable manifest just means no versions
  }
  for (const g of ["dependencies", "devDependencies", "peerDependencies"]) {
    for (const [k, v] of Object.entries(j[g] ?? {})) {
      if (!out.has(k)) out.set(k, clean(String(v)));
    }
  }
}

/** Dependency versions from the clone's own manifest (no network, no tool):
 *  package.json (js/ts), Cargo.lock (rust), composer.json (php). */
function detectVersions(
  language: LanguageId,
  inputDir: string,
): Map<string, string> {
  const out = new Map<string, string>();
  const text = (rel: string): string | undefined => {
    try {
      return readFileSync(join(inputDir, rel), "utf8");
    } catch {
      return undefined;
    }
  };
  const clean = (v: string): string => v.replace(/^[\^~>=<\s]+/, "").trim();
  if (language === "typescript" || language === "javascript") {
    packageJsonVersions(text("package.json"), out, clean);
  } else if (language === "rust") {
    const lock = text("Cargo.lock");
    for (const m of (lock ?? "").matchAll(
      /name\s*=\s*"([^"]+)"\s*\nversion\s*=\s*"([^"]+)"/g,
    )) {
      if (m[1] !== undefined && m[2] !== undefined && !out.has(m[1])) {
        out.set(m[1], m[2]);
      }
    }
  } else if (language === "php") {
    const raw = text("composer.json");
    if (raw !== undefined) {
      try {
        const j = JSON.parse(raw) as { require?: Record<string, string> };
        for (const [k, v] of Object.entries(j.require ?? {})) {
          out.set(k, clean(String(v)));
        }
      } catch {
        /* see above */
      }
    }
  }
  return new Map([...out].sort(([a], [b]) => cmp(a, b)));
}

/**
 * HERMETIC mode — the DEFAULT since the audit-fix pass.
 *
 * Three of the thirteen fallback rows — go, python, zig — can read the HOST
 * toolchain (`go env GOROOT/GOMODCACHE`, the venv interpreter, `zig env`) to
 * index stdlib and dependency SOURCE. That is strictly better data, but it
 * makes the sidecar bytes a function of the machine: a box with a different
 * Go, or none at all, produces different bytes for the same clone (measured:
 * 109 of 111 go/bubbletea sidecars differ), and the content it selects is
 * platform-flavoured (`zerrors_darwin_amd64.go`). That breaks the round's
 * byte-identical portability gate, so the tier defaults to skipping those
 * lookups: every language is then a pure function of (clone bytes, grammar
 * version, extractor version) on any host.
 *
 * `INTEL_FALLBACK_COUPLED=1` (equivalently `INTEL_FALLBACK_HERMETIC=0`) opts
 * back into the host lookups for a single-machine ingest that wants the richer
 * data and accepts host-dependent bytes; the host toolchain is then stamped
 * into the sidecar `tool` string. The measured A/B price of each mode is in §5
 * of the row README.
 */
function isHermetic(): boolean {
  if (process.env["INTEL_FALLBACK_HERMETIC"] === "1") return true;
  return (
    process.env["INTEL_FALLBACK_COUPLED"] !== "1" &&
    process.env["INTEL_FALLBACK_HERMETIC"] !== "0"
  );
}

/**
 * The host-toolchain identity that goes INTO the tool string of the three
 * toolchain-coupled languages, so a sidecar always declares what produced it
 * and two builds from different hosts are distinguishable instead of silently
 * different. `hermetic` when the lookup is disabled, `none` when it failed.
 */
async function toolchainStamp(
  language: LanguageId,
): Promise<string | undefined> {
  if (language !== "go" && language !== "python" && language !== "zig") {
    return undefined;
  }
  if (isHermetic()) {
    return "hermetic";
  }
  if (language === "go") {
    const v = /go(\d+\.\d+(?:\.\d+)?)/.exec(
      (await run("go", ["version"])) ?? "",
    );
    return v?.[0] ?? "none";
  }
  if (language === "python") {
    // probe() runs before the clone path is known, so a clone-local
    // `.venv/bin/python` (which detectToolchain would prefer) is not visible
    // here: set INTEL_PYTHON to make the stamp match what indexes the stdlib.
    const py = process.env["INTEL_PYTHON"] ?? "python3";
    const v = /(\d+\.\d+\.\d+)/.exec(
      (await run(py, [
        "-c",
        "import sys;print('%d.%d.%d'%sys.version_info[:3])",
      ])) ?? "",
    );
    return v?.[1] === undefined ? "none" : `python ${v[1]}`;
  }
  const out = await run(process.env["INTEL_ZIG"] ?? "zig", ["env"]);
  const v =
    /\.version\s*=\s*"([^"]+)"/.exec(out ?? "")?.[1] ??
    /"version":\s*"([^"]+)"/.exec(out ?? "")?.[1];
  return v === undefined ? "none" : `zig ${v}`;
}

async function detectToolchain(
  language: LanguageId,
  inputDir: string,
  files: string[],
  log: (s: string) => void,
): Promise<Toolchain> {
  const tc: Toolchain = { note: [] };
  if (
    isHermetic() &&
    (language === "go" || language === "python" || language === "zig")
  ) {
    tc.note.push(
      `${language}: hermetic (default) — host toolchain not consulted, stdlib/external symbols are occurrence-only; INTEL_FALLBACK_COUPLED=1 turns the lookup on`,
    );
    log(
      `treesitter: hermetic mode — no ${language} toolchain lookup (portable bytes, no stdlib source)`,
    );
    if (language === "go") {
      // go.mod still comes from the CLONE, not the host: keep it.
      const modDirs = new Set<string>([""]);
      for (const f of files) {
        let d = posix.dirname(f);
        while (d !== "." && d !== "") {
          modDirs.add(d);
          d = posix.dirname(d);
        }
      }
      const modules: GoModule[] = [];
      for (const d of [...modDirs].sort()) {
        const m = await parseGoMod(inputDir, d);
        if (m !== undefined) modules.push(m);
      }
      tc.go = { goroot: "", gomodcache: "", version: "", modules };
    }
    return tc;
  }
  if (language === "go") {
    const goroot = (await run("go", ["env", "GOROOT"]))?.trim();
    const gomodcache = (await run("go", ["env", "GOMODCACHE"]))?.trim();
    const version = /go(\d+\.\d+(?:\.\d+)?)/.exec(
      (await run("go", ["version"])) ?? "",
    )?.[0];
    const modDirs = new Set<string>([""]);
    for (const f of files) {
      let d = posix.dirname(f);
      while (d !== "." && d !== "") {
        modDirs.add(d);
        d = posix.dirname(d);
      }
    }
    const modules: GoModule[] = [];
    for (const d of [...modDirs].sort()) {
      const m = await parseGoMod(inputDir, d);
      if (m !== undefined) modules.push(m);
    }
    if (
      goroot !== undefined &&
      gomodcache !== undefined &&
      version !== undefined
    ) {
      tc.go = { goroot, gomodcache, version, modules };
      log(
        `treesitter: go toolchain ${version} (GOROOT + GOMODCACHE indexed on demand; ${modules.length} go.mod)`,
      );
    } else {
      tc.go = { goroot: "", gomodcache: "", version: "", modules };
      tc.note.push(
        "go toolchain not found: stdlib/external symbols are occurrence-only",
      );
    }
  } else if (language === "python") {
    const py =
      process.env["INTEL_PYTHON"] ??
      (existsSync(join(inputDir, ".venv/bin/python"))
        ? join(inputDir, ".venv/bin/python")
        : "python3");
    const script = [
      "import json,sys,sysconfig",
      "from importlib import metadata",
      "d={}",
      "for name,dists in metadata.packages_distributions().items():",
      "  for dist in dists:",
      "    d.setdefault(name,{'dist':dist,'version':metadata.version(dist)})",
      "print(json.dumps({'stdlib':sysconfig.get_paths()['stdlib'],'purelib':sysconfig.get_paths()['purelib'],'version':'%d.%d.%d'%sys.version_info[:3],'stdlibModules':sorted(sys.stdlib_module_names),'dists':d}))",
    ].join("\n");
    const out = await run(py, ["-c", script]);
    if (out !== undefined) {
      const j = JSON.parse(out) as {
        stdlib: string;
        purelib: string;
        version: string;
        stdlibModules: string[];
        dists: Record<string, { dist: string; version: string }>;
      };
      tc.python = {
        stdlib: j.stdlib,
        purelib: j.purelib,
        version: j.version,
        stdlibModules: new Set(j.stdlibModules),
        dists: new Map(Object.entries(j.dists).sort(([a], [b]) => cmp(a, b))),
      };
      log(
        `treesitter: python ${j.version} (${py}; ${tc.python.dists.size} installed modules)`,
      );
    } else {
      tc.note.push(
        `python interpreter not usable (${py}): stdlib/external symbols are occurrence-only`,
      );
    }
  } else if (language !== "zig") {
    tc.versions = detectVersions(language, inputDir);
    if (tc.versions.size > 0) {
      log(
        `treesitter: ${tc.versions.size} pinned dependency version(s) from the manifest`,
      );
    }
    tc.note.push(
      `${language}: no toolchain in the fallback tier — stdlib/external symbols carry pkg + url only`,
    );
  } else if (language === "zig") {
    const zig = process.env["INTEL_ZIG"] ?? "zig";
    const out = await run(zig, ["env"]);
    const lib =
      /lib_dir\s*=\s*"([^"]+)"/.exec(out ?? "")?.[1] ??
      /"lib_dir":\s*"([^"]+)"/.exec(out ?? "")?.[1];
    const version =
      /\.version\s*=\s*"([^"]+)"/.exec(out ?? "")?.[1] ??
      /"version":\s*"([^"]+)"/.exec(out ?? "")?.[1];
    if (lib !== undefined && version !== undefined) {
      tc.zig = { lib, version };
      log(`treesitter: zig ${version} (std indexed on demand from ${lib}/std)`);
    } else {
      tc.note.push(
        "zig toolchain not found (set INTEL_ZIG): std symbols are occurrence-only",
      );
    }
  }
  return tc;
}

/* ------------------------------- the extractor ------------------------------- */

class TreesitterExtractor implements IntelExtractor {
  readonly id = "treesitter";
  readonly tier = "fallback" as const;
  private readonly language: LanguageId;
  private readonly grammarVersions = new Map<GrammarKey, string>();
  private tc: Toolchain = { note: [] };
  private inputDir = "";
  private corpusFiles = new Set<string>();
  private readonly parsed = new Map<string, ParsedFile>();
  /** every parsed file (corpus + toolchain) by display path */
  private readonly filesByPath = new Map<string, ParsedFile>();
  private readonly packages = new Map<string, PackageIndex | undefined>();
  /** basename -> sorted corpus paths (profile-driven import resolution) */
  private readonly byBasename = new Map<string, string[]>();
  /** dependency name -> version (profile-driven languages) */
  private versions = new Map<string, string>();
  private log: (s: string) => void = () => undefined;

  constructor(language: LanguageId) {
    this.language = language;
  }

  async probe(): Promise<string> {
    const keys = this.grammarKeys();
    const parts: string[] = [];
    for (const key of keys) {
      const spec = specFor(key);
      if (spec === undefined) {
        throw new Error(`treesitter: no symbol query for grammar '${key}'`);
      }
      const v = grammarVersion(key);
      this.grammarVersions.set(key, v);
      parts.push(
        `${v} ${spec.tags.some((t) => "pkg" in t) ? "tags.scm+extras" : "hand-written query"}`,
      );
    }
    const wts = pkgVersion(
      dirname(require.resolve("web-tree-sitter/tree-sitter.wasm")),
    );
    // go/python/zig read the host toolchain for stdlib SOURCE, so the bytes
    // they produce depend on it: stamp it into the tool string. The other ten
    // grammars have no toolchain and get no stamp.
    const stamp = await toolchainStamp(this.language);
    const tail = stamp === undefined ? "" : `, ${stamp}`;
    return `tree-sitter fallback: ${parts.join(", ")} (web-tree-sitter ${wts}${tail})`;
  }

  private grammarKeys(): GrammarKey[] {
    const keys = (LANGUAGE_GRAMMARS[this.language] ?? []).filter(
      (k) => specFor(k) !== undefined,
    );
    if (keys.length === 0) {
      throw new Error(
        `treesitter: language '${this.language}' has no symbol query`,
      );
    }
    return keys;
  }

  async extract(
    input: IntelExtractInput,
  ): Promise<Map<string, IntelFileRecords>> {
    this.inputDir = input.inputDir;
    this.log = input.log;
    this.corpusFiles = new Set(input.files);
    this.parsed.clear();
    this.filesByPath.clear();
    this.packages.clear();
    this.byBasename.clear();
    for (const rel of [...input.files].sort(cmp)) {
      push(this.byBasename, posix.basename(rel), rel);
    }
    this.tc = await detectToolchain(
      input.language,
      input.inputDir,
      input.files,
      input.log,
    );
    this.versions = this.tc.versions ?? new Map<string, string>();
    for (const n of this.tc.note) input.log(`treesitter: ${n}`);

    // 1. parse every corpus file (sorted → deterministic ids/ordering)
    const files = [...input.files].sort(cmp);
    for (const rel of files) {
      const key = grammarKeyForFile(input.language, rel);
      if (key === undefined || specFor(key) === undefined) continue;
      const source = await readFile(join(input.inputDir, rel), "utf8");
      const pf = await this.parse(key, source, rel, "corpus", true);
      if (pf !== undefined) this.parsed.set(rel, pf);
    }
    input.log(`treesitter: parsed ${this.parsed.size} corpus file(s)`);

    // 2. resolve references per file
    const out = new Map<string, IntelFileRecords>();
    let resolved = 0;
    let unresolved = 0;
    for (const rel of files) {
      const pf = this.parsed.get(rel);
      if (pf === undefined) continue;
      const records = await this.resolveFile(pf);
      resolved += records.occurrences.length;
      unresolved += records.unresolved;
      out.set(rel, records);
    }
    const ext = [...this.packages.values()].filter(
      (p) => p !== undefined && p.where !== "corpus",
    );
    input.log(
      `treesitter: ${resolved} occurrence(s) resolved, ${unresolved} reference(s) unresolved; ${ext.length} stdlib/external package(s) indexed from source (${ext.reduce((n, p) => n + (p?.files.length ?? 0), 0)} files)`,
    );
    return out;
  }

  private async parse(
    key: GrammarKey,
    source: string,
    path: string,
    where: Where,
    wantRefs: boolean,
  ): Promise<ParsedFile | undefined> {
    const spec = specFor(key);
    if (spec === undefined) return undefined;
    if (!isTokenizerReady(key)) await initTokenizer(key);
    const query = await symbolQueryFor(key, spec);
    let tree: Tree;
    try {
      tree = parseFile(key, source);
    } catch {
      return undefined;
    }
    try {
      const pf = analyseFile(
        key,
        spec,
        query,
        source,
        tree,
        path,
        where,
        wantRefs,
      );
      this.filesByPath.set(path, pf);
      return pf;
    } finally {
      tree.delete();
    }
  }

  /* ----------------------------- package lookup ----------------------------- */

  /** Corpus "package": go = directory, python = one module file, zig = one file. */
  private async corpusPackage(
    dirOrFile: string,
  ): Promise<PackageIndex | undefined> {
    const key = `corpus:${dirOrFile}`;
    if (this.packages.has(key)) return this.packages.get(key);
    let files: ParsedFile[];
    if (this.language === "go") {
      files = [...this.parsed.values()].filter(
        (f) =>
          posix.dirname(f.path) === dirOrFile && !f.path.endsWith("_test.go"),
      );
    } else {
      const f = this.parsed.get(dirOrFile);
      files = f === undefined ? [] : [f];
    }
    const idx =
      files.length === 0
        ? undefined
        : buildPackage(key, "corpus", dirOrFile, undefined, files, () => "");
    this.packages.set(key, idx);
    return idx;
  }

  /** Parse every source file of an on-disk directory (stdlib / module cache). */
  private async externalPackage(
    key: string,
    where: Where,
    pkg: string,
    version: string | undefined,
    absDir: string,
    displayPrefix: string,
    urlFor: PackageIndex["urlFor"],
    singleFile = false,
  ): Promise<PackageIndex | undefined> {
    if (this.packages.has(key)) return this.packages.get(key);
    this.packages.set(key, undefined);
    let names: string[];
    try {
      if (singleFile) {
        names = existsSync(absDir) ? [absDir] : [];
      } else {
        const ext =
          this.language === "go"
            ? ".go"
            : this.language === "python"
              ? ".py"
              : ".zig";
        names = (await readdir(absDir))
          .filter(
            (n) =>
              n.endsWith(ext) &&
              !n.endsWith("_test.go") &&
              !n.startsWith("_") &&
              !n.startsWith("."),
          )
          .sort(cmp)
          .map((n) => join(absDir, n));
      }
    } catch {
      return undefined;
    }
    if (this.language === "go") names = orderGoFiles(names);
    const files: ParsedFile[] = [];
    for (const abs of names.slice(0, 200)) {
      const gk = grammarKeyForFile(this.language, abs);
      if (gk === undefined) continue;
      let source: string;
      try {
        source = await readFile(abs, "utf8");
      } catch {
        continue;
      }
      if (source.length > 2_000_000) continue;
      if (this.language === "go" && isGoBuildIgnored(source)) continue;
      const display = `${displayPrefix}${posix.basename(abs)}`;
      const pf = await this.parse(gk, source, display, where, false);
      if (pf === undefined) continue;
      if (
        this.language === "go" &&
        files.length > 0 &&
        pf.packageName !== files[0]?.packageName
      ) {
        continue;
      } // e.g. example_test/main files
      files.push(pf);
    }
    if (files.length === 0) return undefined;
    const idx = buildPackage(key, where, pkg, version, files, urlFor);
    this.packages.set(key, idx);
    this.log(
      `treesitter: indexed ${where} ${pkg}${version === undefined ? "" : `@${version}`} (${files.length} files, ${idx.byName.size} names)`,
    );
    return idx;
  }

  private async goPackage(
    importPath: string,
    fromRel: string,
  ): Promise<PackageIndex | undefined> {
    const go = this.tc.go;
    const modules = go?.modules ?? [];
    // clone module → corpus dir
    for (const m of [...modules].sort(
      (a, b) => b.path.length - a.path.length,
    )) {
      if (importPath === m.path || importPath.startsWith(`${m.path}/`)) {
        const rest =
          importPath === m.path ? "" : importPath.slice(m.path.length + 1);
        const dir =
          posix.join(m.dir === "" ? "." : m.dir, rest).replace(/^\.\/?/, "") ||
          ".";
        return this.corpusPackage(dir === "" ? "." : dir);
      }
    }
    if (go === undefined || go.goroot === "") return undefined;
    if (isGoStdlibPath(importPath)) {
      return this.externalPackage(
        `std:${importPath}`,
        "stdlib",
        importPath,
        go.version,
        join(go.goroot, "src", importPath),
        `${importPath}/`,
        (name, container) =>
          `https://pkg.go.dev/${importPath}#${container === undefined ? name : `${container}.${name}`}`,
      );
    }
    // external: longest require prefix, nearest go.mod first
    const own = modules
      .filter((m) => fromRel.startsWith(m.dir === "" ? "" : `${m.dir}/`))
      .sort((a, b) => b.dir.length - a.dir.length);
    for (const m of [...own, ...modules]) {
      const hit = [...m.requires.entries()]
        .filter(([mp]) => importPath === mp || importPath.startsWith(`${mp}/`))
        .sort((a, b) => b[0].length - a[0].length)[0];
      if (hit === undefined) continue;
      const [modPath, version] = hit;
      const rest =
        importPath === modPath ? "" : importPath.slice(modPath.length + 1);
      const absDir = join(
        go.gomodcache,
        `${escapeGoModulePath(modPath)}@${version}`,
        rest,
      );
      return this.externalPackage(
        `ext:${modPath}@${version}/${rest}`,
        "external",
        importPath,
        version,
        absDir,
        `${modPath}@${version}/${rest === "" ? "" : `${rest}/`}`,
        (name, container) =>
          `https://pkg.go.dev/${importPath}@${version}#${container === undefined ? name : `${container}.${name}`}`,
      );
    }
    return undefined;
  }

  private async pythonModule(
    spec: string,
    fromRel: string,
  ): Promise<PackageIndex | undefined> {
    // relative import → corpus
    let modulePath: string;
    if (spec.startsWith(".")) {
      const dots = /^\.+/.exec(spec)?.[0].length ?? 1;
      let base = posix.dirname(fromRel);
      for (let i = 1; i < dots; i++) base = posix.dirname(base);
      const rest = spec.slice(dots).replace(/\./g, "/");
      modulePath = rest === "" ? base : posix.join(base, rest);
    } else {
      modulePath = spec.replace(/\./g, "/");
    }
    for (const cand of [
      `${modulePath}.py`,
      `${modulePath}/__init__.py`,
      `src/${modulePath}.py`,
      `src/${modulePath}/__init__.py`,
    ]) {
      if (this.corpusFiles.has(cand)) return this.corpusPackage(cand);
    }
    const py = this.tc.python;
    if (py === undefined || spec.startsWith(".")) return undefined;
    const top = spec.split(".")[0] ?? spec;
    const rel = spec.replace(/\./g, "/");
    const tryDirs = async (
      root: string,
      where: Where,
      version: string,
      urlFor: PackageIndex["urlFor"],
    ): Promise<PackageIndex | undefined> => {
      for (const cand of [`${rel}.py`, `${rel}/__init__.py`]) {
        const abs = join(root, cand);
        if (!existsSync(abs)) continue;
        return this.externalPackage(
          `${where}:${spec}`,
          where,
          spec,
          version,
          abs,
          `${posix.dirname(cand) === "." ? "" : `${posix.dirname(cand)}/`}`,
          urlFor,
          true,
        );
      }
      return undefined;
    };
    if (py.stdlibModules.has(top)) {
      return tryDirs(
        py.stdlib,
        "stdlib",
        py.version,
        (name, container) =>
          `https://docs.python.org/${py.version.split(".").slice(0, 2).join(".")}/library/${top}.html#${spec}.${container === undefined ? name : `${container}.${name}`}`,
      );
    }
    const dist = py.dists.get(top);
    if (dist !== undefined) {
      return tryDirs(
        py.purelib,
        "external",
        dist.version,
        () => `https://pypi.org/project/${dist.dist}/${dist.version}/`,
      );
    }
    return undefined;
  }

  /** zig: a module spec is either "std" (→ lib/std/std.zig) or a file path
   *  relative to the importing file (corpus or std). */
  private async zigModule(
    spec: string,
    fromPath: string,
    fromWhere: Where,
  ): Promise<PackageIndex | undefined> {
    const zig = this.tc.zig;
    if (spec === "std") {
      if (zig === undefined) return undefined;
      return this.externalPackage(
        "std:std",
        "stdlib",
        "std",
        zig.version,
        join(zig.lib, "std", "std.zig"),
        "std/",
        zigUrl(zig.version, "std"),
        true,
      );
    }
    if (!spec.endsWith(".zig")) return undefined; // "builtin", package deps from build.zig.zon
    if (fromWhere === "corpus") {
      const rel = posix.normalize(posix.join(posix.dirname(fromPath), spec));
      if (this.corpusFiles.has(rel)) return this.corpusPackage(rel);
      return undefined;
    }
    if (zig === undefined) return undefined;
    // inside std: fromPath is "std/<file>" relative to lib
    const rel = posix.normalize(posix.join(posix.dirname(fromPath), spec));
    const dotted = `std.${rel
      .replace(/^std\//, "")
      .replace(/\.zig$/, "")
      .replace(/\//g, ".")}`;
    return this.externalPackage(
      `std:${rel}`,
      "stdlib",
      dotted,
      zig.version,
      join(zig.lib, rel),
      `${posix.dirname(rel)}/`,
      zigUrl(zig.version, dotted),
      true,
    );
  }

  /* ------------------------------ resolution ------------------------------ */

  private async resolveFile(
    pf: ParsedFile,
  ): Promise<IntelFileRecords & { unresolved: number }> {
    const symbols = new Map<string, IntelSymbol>();
    const occurrences: IntelOccurrence[] = [];
    const enclosing: IntelEnclosing[] = [];
    // A symbol's confidence is the LOWEST confidence of the name-based
    // resolutions that reached it (a definition occurrence is exact and does
    // not count); a symbol only ever reached through its definition is 1.
    const refConf = new Map<string, number>();
    const addSymbol = (def: Def, confidence: number | undefined): string => {
      // a weak (< 0.7) name match onto something DEFINED in this file must not
      // drag the definition's own entry down: it gets a separate entry
      if (
        confidence !== undefined &&
        confidence < 0.7 &&
        def.path === pf.path &&
        def.where === "corpus"
      ) {
        def = { ...def, id: `${def.id}~c${Math.round(confidence * 100)}` };
      }
      if (!symbols.has(def.id)) symbols.set(def.id, toSymbol(def, 1));
      if (confidence !== undefined) {
        refConf.set(def.id, Math.min(refConf.get(def.id) ?? 1, confidence));
      }
      return def.id;
    };
    let unresolved = 0;

    // definitions themselves (an alias definition shows what it aliases)
    for (const d of pf.defs) {
      if (d.nameRow === undefined || d.nameCol === undefined) continue;
      let target: Def = d;
      let conf: number | undefined;
      if (d.alias !== undefined && d.scope === undefined) {
        const owner = await this.corpusPackage(
          this.language === "go" ? posix.dirname(pf.path) : pf.path,
        );
        const followed =
          owner === undefined ? undefined : await this.followAlias(owner, d, 0);
        if (followed !== undefined) {
          target = asNamed(followed.def, d.name);
          conf = followed.confidence;
        }
      }
      const id = addSymbol(target, conf);
      occurrences.push({
        line: d.nameRow,
        col: d.nameCol,
        length: d.name.length,
        symbolId: id,
        role: target === d ? "def" : "import",
      });
    }
    for (const s of pf.scopes) {
      enclosing.push({
        line: s.line - 1,
        endLine: s.endLine - 1,
        symbolId: s.id,
      });
    }
    // import anchors
    for (const imp of pf.imports) {
      if (imp.alias === "*") continue;
      const target = await this.resolveImport(pf, imp);
      if (target === undefined) continue;
      const text =
        pf.sourceLines?.[imp.row]?.slice(imp.col, imp.col + imp.length) ??
        imp.alias.replace(/^\0/, "");
      const id = addSymbol(asNamed(target.def, text), target.confidence);
      occurrences.push({
        line: imp.row,
        col: imp.col,
        length: imp.length,
        symbolId: id,
        role: "import",
      });
    }
    // references
    for (const ref of pf.refs) {
      const r = await this.resolveRef(pf, ref);
      if (r === undefined) {
        unresolved++;
        continue;
      }
      const id = addSymbol(asNamed(r.def, ref.name), r.confidence);
      occurrences.push({
        line: ref.row,
        col: ref.col,
        length: ref.length,
        symbolId: id,
        role: r.role,
      });
    }
    // v2: link the HEAD type of every shown type reference to a symbol, so
    // the panel can drill into it (type chips, member types, param types).
    if (structureFor(pf.grammar) !== undefined) {
      const cache = new Map<string, string | undefined>();
      for (const sym of [...symbols.values()]) {
        if (sym.def.where !== "corpus") continue;
        for (const ref of typeRefsOf(sym)) {
          const head = headOf(ref.text);
          if (head.name === undefined) continue;
          const key = `${head.qualifier ?? ""}|${head.name}`;
          let id = cache.get(key);
          if (!cache.has(key)) {
            id = await this.linkType(pf, head, sym.def.line ?? 1, addSymbol);
            cache.set(key, id);
          }
          if (id !== undefined) ref.symbol = id;
        }
      }
    }
    for (const [id, c] of refConf) {
      const s = symbols.get(id);
      if (s !== undefined) s.confidence = Math.round(c * 100) / 100;
    }
    return { path: pf.path, symbols, occurrences, enclosing, unresolved };
  }

  /** Resolve a WRITTEN type name to a symbol id (same ranking as a reference,
   *  restricted to type-shaped definitions). Returns the id registered by
   *  `add`, or undefined when nothing type-like matches. */
  private async linkType(
    pf: ParsedFile,
    head: { name?: string; qualifier?: string },
    line: number,
    add: (def: Def, confidence: number | undefined) => string,
  ): Promise<string | undefined> {
    const name = head.name;
    if (name === undefined) return undefined;
    const r = await this.resolveRef(pf, {
      row: Math.max(0, line - 1),
      col: 0,
      length: name.length,
      name,
      isCall: false,
      isType: true,
      ...(head.qualifier === undefined
        ? {}
        : { qualifier: head.qualifier, chain: [head.qualifier] }),
    });
    if (r === undefined) return undefined;
    if (!TYPE_KINDS.has(r.def.kind)) return undefined;
    return add(r.def, r.confidence);
  }

  private async packageOfImport(
    pf: ParsedFile,
    imp: ImportSpec,
  ): Promise<PackageIndex | undefined> {
    if (this.language === "go") return this.goPackage(imp.spec, pf.path);
    if (this.language === "python") return this.pythonModule(imp.spec, pf.path);
    if (this.language === "zig") {
      return this.zigModule(imp.spec, pf.path, pf.where);
    }
    return this.genericPackage(pf, imp.spec, imp.name);
  }

  /** profile-driven languages: an import/include/use names a corpus FILE when
   *  one of the profile's candidate paths exists; dependencies are not
   *  indexed (no toolchain in this tier) and become bare `pkg#name` records. */
  private async genericPackage(
    pf: ParsedFile,
    spec: string,
    member?: string,
  ): Promise<PackageIndex | undefined> {
    const profile = profileFor(pf.grammar);
    if (profile === undefined) return undefined;
    const specs = [spec];
    // Java/Kotlin/C# import a PACKAGE plus a type name; the corpus file is the
    // type's own (`com.google.gson` + `TypeAdapterFactory` →
    // …/com/google/gson/TypeAdapterFactory.java)
    if (member !== undefined && profile.pathSep !== undefined) {
      specs.unshift(`${spec}${profile.pathSep}${member}`);
    }
    for (const s of specs) {
      for (const cand of profile.corpusCandidates(s, pf.path)) {
        const hit = this.corpusPathFor(cand);
        if (hit !== undefined) return this.corpusPackage(hit);
      }
    }
    return undefined;
  }

  /** Resolve a candidate path, which may be a `<star>/<suffix>` wildcard. */
  private corpusPathFor(cand: string): string | undefined {
    const clean = posix.normalize(cand);
    if (!clean.includes("*")) {
      return this.corpusFiles.has(clean) ? clean : undefined;
    }
    const suffix = clean.replace(/^\*\/?/, "");
    const base = suffix.split("/").pop() ?? suffix;
    const hits = (this.byBasename.get(base) ?? []).filter(
      (f) => f === suffix || f.endsWith(`/${suffix}`),
    );
    return hits[0];
  }

  /** The symbol an import statement anchor names: a package/module symbol, or
   *  the imported member (`from m import Name`). */
  private async resolveImport(
    pf: ParsedFile,
    imp: ImportSpec,
  ): Promise<{ def: Def; confidence: number } | undefined> {
    const pkg = await this.packageOfImport(pf, imp);
    if (imp.name !== undefined) {
      if (pkg === undefined) {
        return this.language === "zig"
          ? undefined
          : {
              def: this.barePackageMember(imp.spec, imp.name, pf.path),
              confidence: 0.6,
            };
      }
      const hit = await this.memberOfPackage(pkg, imp.name, pf);
      if (hit !== undefined) {
        return { def: hit.def, confidence: Math.min(0.9, hit.confidence) };
      }
      return undefined;
    }
    if (pkg === undefined) {
      return this.language === "zig" && imp.spec !== "std"
        ? undefined
        : { def: this.barePackageSymbol(imp.spec, pf.path), confidence: 0.6 };
    }
    return {
      def: packageSymbol(pkg),
      confidence: pkg.where === "corpus" ? 0.9 : 0.9,
    };
  }

  private barePackageSymbol(spec: string, fromRel: string): Def {
    const { where, pkg, version, url, path } = this.classifyBare(spec, fromRel);
    return {
      id: `ts:pkg:${pkg}`,
      name: pkg.split(/[/.]/).pop() ?? pkg,
      kind:
        this.language === "python" || this.language === "zig"
          ? "module"
          : "package",
      where,
      path,
      line: 1,
      endLine: 1,
      signature: `${this.language === "go" ? "package" : "module"} ${pkg}`,
      pkg,
      ...(version === undefined ? {} : { version }),
      ...(url === undefined ? {} : { url }),
      exported: true,
    };
  }

  private barePackageMember(spec: string, name: string, fromRel: string): Def {
    const { where, pkg, version, url, path } = this.classifyBare(spec, fromRel);
    return {
      id: `ts:pkg:${pkg}#${name}`,
      name,
      kind: "unknown",
      where,
      path,
      line: 1,
      endLine: 1,
      signature: `${pkg}.${name}`,
      qualifiedName: `${pkg}.${name}`,
      pkg,
      ...(version === undefined ? {} : { version }),
      ...(url === undefined
        ? {}
        : {
            url:
              url.replace(/#.*$/, "") +
              (this.language === "go" ? `#${name}` : ""),
          }),
      exported: true,
    };
  }

  /** where/pkg/version/url for a package we could NOT index from source. */
  private classifyBare(
    spec: string,
    fromRel: string,
  ): {
    where: Where;
    pkg: string;
    version?: string;
    url?: string;
    path: string;
  } {
    const profile = profileFor(
      grammarKeyForFile(this.language, fromRel) ??
        (this.grammarKeys()[0] as GrammarKey),
    );
    if (profile !== undefined) {
      const c = profile.classify(spec, { versions: this.versions });
      return {
        where: c.where,
        pkg: c.pkg,
        ...(c.version === undefined ? {} : { version: c.version }),
        ...(c.url === undefined ? {} : { url: c.url }),
        path: c.pkg,
      };
    }
    if (this.language === "go") {
      if (isGoStdlibPath(spec)) {
        return {
          where: "stdlib",
          pkg: spec,
          version: this.tc.go?.version,
          url: `https://pkg.go.dev/${spec}`,
          path: spec,
        };
      }
      const own = (this.tc.go?.modules ?? []).filter((m) =>
        fromRel.startsWith(m.dir === "" ? "" : `${m.dir}/`),
      );
      for (const m of [...own, ...(this.tc.go?.modules ?? [])]) {
        const hit = [...m.requires.entries()]
          .filter(([mp]) => spec === mp || spec.startsWith(`${mp}/`))
          .sort((a, b) => b[0].length - a[0].length)[0];
        if (hit !== undefined) {
          return {
            where: "external",
            pkg: spec,
            version: hit[1],
            url: `https://pkg.go.dev/${spec}@${hit[1]}`,
            path: `${hit[0]}@${hit[1]}/${spec === hit[0] ? "" : spec.slice(hit[0].length + 1)}`,
          };
        }
      }
      return {
        where: "external",
        pkg: spec,
        url: `https://pkg.go.dev/${spec}`,
        path: spec,
      };
    }
    if (this.language === "python") {
      const top = spec.split(".")[0] ?? spec;
      const py = this.tc.python;
      if (
        py?.stdlibModules.has(top) === true ||
        (py === undefined && !spec.startsWith("."))
      ) {
        return {
          where: "stdlib",
          pkg: spec,
          version: py?.version,
          url: `https://docs.python.org/3/library/${top}.html`,
          path: `${spec.replace(/\./g, "/")}.py`,
        };
      }
      const dist = py?.dists.get(top);
      return {
        where: "external",
        pkg: spec,
        version: dist?.version,
        url:
          dist === undefined
            ? undefined
            : `https://pypi.org/project/${dist.dist}/${dist.version}/`,
        path: `${spec.replace(/\./g, "/")}.py`,
      };
    }
    return {
      where: "stdlib",
      pkg: spec,
      version: this.tc.zig?.version,
      url: `https://ziglang.org/documentation/${this.tc.zig?.version ?? "master"}/std/`,
      path: `${spec}/${spec}.zig`,
    };
  }

  /** Find `name` in a package (following python/zig aliases one hop). */
  private async memberOfPackage(
    pkg: PackageIndex,
    name: string,
    from: ParsedFile,
    depth = 0,
  ): Promise<{ def: Def; confidence: number } | undefined> {
    const cands = pkg.byName.get(name);
    if (cands === undefined || cands.length === 0) {
      // python: `from pkg import submodule`
      if (this.language === "python" && pkg.where !== "corpus") {
        return undefined;
      }
      if (this.language === "python") {
        const sub = await this.pythonModule(
          `${pkg.pkg.replace(/\/__init__\.py$|\.py$/, "").replace(/\//g, ".")}.${name}`,
          from.path,
        );
        if (sub !== undefined) {
          return { def: packageSymbol(sub), confidence: 0.85 };
        }
      }
      return undefined;
    }
    const def = cands[0];
    if (def === undefined) return undefined;
    if (def.alias !== undefined && depth < 4) {
      const followed = await this.followAlias(pkg, def, depth);
      if (followed !== undefined) return followed;
    }
    return { def, confidence: 0.9 };
  }

  /** zig `const X = @import("m").A.B` / `const A = std.mem.Allocator`; python `from m import X` re-exports. */
  private async followAlias(
    pkg: PackageIndex,
    def: Def,
    depth: number,
  ): Promise<{ def: Def; confidence: number } | undefined> {
    if (def.alias === undefined) return undefined;
    const from = pkg.files.find((f) => f.path === def.path) ?? pkg.files[0];
    if (from === undefined) return undefined;
    let target: PackageIndex | undefined;
    let chain: string[] = [];
    if (def.alias.module.endsWith(".zig") || def.alias.module === "std") {
      target = await this.zigModule(def.alias.module, from.path, from.where);
      chain = def.alias.name === undefined ? [] : def.alias.name.split(".");
    } else if (this.language === "zig") {
      // chain alias: first element is a file-level alias of the same file
      const head = from.importByAlias.get(def.alias.module);
      if (head === undefined) return undefined;
      target = await this.zigModule(head.spec, from.path, from.where);
      chain = [
        ...(head.name === undefined ? [] : head.name.split(".")),
        ...(def.alias.name ?? "").split(".").filter(Boolean),
      ];
    } else {
      target = await this.pythonModule(def.alias.module, from.path);
      chain = def.alias.name === undefined ? [] : [def.alias.name];
    }
    if (target === undefined) return undefined;
    if (chain.length === 0) {
      return { def: packageSymbol(target), confidence: 0.9 };
    }
    return this.walkChain(target, chain, from, depth + 1);
  }

  /** Resolve `a.b.c` inside a package: member → (alias/container) → member … */
  private async walkChain(
    pkg: PackageIndex,
    chain: string[],
    from: ParsedFile,
    depth: number,
  ): Promise<{ def: Def; confidence: number } | undefined> {
    let cur: PackageIndex = pkg;
    let container: Def | undefined;
    for (let i = 0; i < chain.length; i++) {
      const name = chain[i] ?? "";
      const last = i === chain.length - 1;
      let def: Def | undefined;
      if (container !== undefined) {
        def = cur.members.get(`${container.name}.${name}`)?.[0];
        if (def === undefined) return undefined;
      } else {
        const hit = cur.byName.get(name)?.[0];
        if (hit === undefined) {
          if (this.language === "python") {
            const sub = await this.pythonModule(
              `${cur.pkg}.${name}`,
              from.path,
            );
            if (sub === undefined) return undefined;
            cur = sub;
            if (last) return { def: packageSymbol(sub), confidence: 0.85 };
            continue;
          }
          return undefined;
        }
        def = hit;
      }
      if (def.alias !== undefined && depth < 4) {
        const followed = await this.followAlias(cur, def, depth);
        if (followed === undefined) {
          return last ? { def, confidence: 0.85 } : undefined;
        }
        if (last) return followed;
        // continue inside the aliased package/container
        const nextPkg = this.packages.get(
          pkgKeyOfDef(followed.def, this.language),
        );
        if (followed.def.kind === "module" && nextPkg !== undefined) {
          cur = nextPkg;
          container = undefined;
        } else {
          const owner = this.packages.get(
            pkgKeyOfDef(followed.def, this.language),
          );
          if (owner === undefined) return undefined;
          cur = owner;
          container = followed.def;
        }
        continue;
      }
      if (last) return { def, confidence: 0.85 };
      if (def.kind === "module") {
        const nextPkg = this.packages.get(pkgKeyOfDef(def, this.language));
        if (nextPkg === undefined) return undefined;
        cur = nextPkg;
        container = undefined;
      } else {
        container = def;
      }
    }
    return undefined;
  }

  /** Innermost function-like scope containing a row. */
  private scopeAt(pf: ParsedFile, row: number): Def | undefined {
    let best: Def | undefined;
    for (const s of pf.scopes) {
      if (row + 1 < s.line || row + 1 > s.endLine) continue;
      if (best === undefined || s.endLine - s.line < best.endLine - best.line) {
        best = s;
      }
    }
    return best;
  }

  /** Local/parameter named `name` visible at `row` (innermost, latest before the row). */
  private localAt(pf: ParsedFile, name: string, row: number): Def | undefined {
    let best: Def | undefined;
    for (const d of pf.defs) {
      if (d.scope === undefined || d.name !== name) continue;
      if (row < d.scope.start || row > d.scope.end) continue;
      if (d.line - 1 > row) continue;
      const span = d.scope.end - d.scope.start;
      const bestSpan =
        best?.scope === undefined
          ? Infinity
          : best.scope.end - best.scope.start;
      if (
        best === undefined ||
        span < bestSpan ||
        (span === bestSpan && d.line > best.line)
      ) {
        best = d;
      }
    }
    return best;
  }

  /** The declared/result type of a definition, with the file whose imports
   *  the qualifier refers to. */
  private typeOfDef(def: Def): TypeRef | undefined {
    if (["class", "struct", "type", "interface", "enum"].includes(def.kind)) {
      const file = this.fileOf(def);
      return file === undefined
        ? undefined
        : { name: def.name, file, self: def };
    }
    if (def.typeName === undefined) return undefined;
    const file = this.fileOf(def);
    if (file === undefined) return undefined;
    return {
      name: def.typeName,
      ...(def.typeQualifier === undefined
        ? {}
        : { qualifier: def.typeQualifier }),
      file,
    };
  }

  private fileOf(def: Def): ParsedFile | undefined {
    return this.parsed.get(def.path) ?? this.filesByPath.get(def.path);
  }

  /** The package a (parsed) file belongs to, when it was loaded as one. */
  private packageOfFile(file: ParsedFile): PackageIndex | undefined {
    for (const p of this.packages.values()) {
      if (p !== undefined && p.files.includes(file)) return p;
    }
    return undefined;
  }

  /** Member `name` of a type reference. */
  private async memberOfType(
    t: TypeRef,
    name: string,
    pf: ParsedFile,
    depth = 0,
  ): Promise<{ def: Def; confidence: number } | undefined> {
    if (depth > 4) return undefined;
    if (t.qualifier !== undefined) {
      const imp = t.file.importByAlias.get(t.qualifier);
      if (imp === undefined) return undefined;
      const pkg = await this.packageOfImport(t.file, imp);
      return pkg === undefined
        ? undefined
        : this.walkChain(pkg, [t.name, name], t.file, 0);
    }
    if (t.file.where === "corpus") {
      const typeDef = t.self ?? t.file.byName.get(t.name)?.[0];
      if (typeDef?.alias !== undefined) {
        const owner = await this.corpusPackage(
          this.language === "go" ? posix.dirname(t.file.path) : t.file.path,
        );
        const followed =
          owner === undefined
            ? undefined
            : await this.followAlias(owner, typeDef, 0);
        const ft =
          followed === undefined ? undefined : this.typeOfDef(followed.def);
        if (ft !== undefined && ft.file !== t.file) {
          return this.memberOfType(ft, name, pf, depth + 1);
        }
        if (followed !== undefined && followed.def.kind === "module") {
          const pkg = this.packages.get(
            pkgKeyOfDef(followed.def, this.language),
          );
          const hit = pkg?.byName.get(name)?.[0];
          return hit === undefined ? undefined : { def: hit, confidence: 0.85 };
        }
      }
      return this.memberByType(pf, t.name, name);
    }
    const pkg = this.packageOfFile(t.file);
    if (pkg === undefined) return undefined;
    if (t.self?.kind === "module") {
      const hit = pkg.byName.get(name)?.[0];
      return hit === undefined ? undefined : { def: hit, confidence: 0.85 };
    }
    return this.walkChain(pkg, [t.name, name], t.file, 0);
  }

  /** Type of the receiver expression `chain` (`p`, `p.ttyInput`, `self.conn`)
   *  at `row`, walking declared field/result types — text, not inference. */
  private async typeOfChain(
    pf: ParsedFile,
    chain: string[],
    row: number,
    depth = 0,
  ): Promise<TypeRef | undefined> {
    const head = chain[0];
    if (head === undefined || depth > 3) return undefined;
    let cur: TypeRef | undefined;
    const profile = profileFor(pf.grammar);
    if (profile !== undefined && profile.refs.selfNames.includes(head)) {
      const c = this.containerAt(pf, row);
      cur = c === undefined ? undefined : { name: c.name, file: pf, self: c };
    } else if (this.language === "python" && (head === "self" || head === "cls")) {
      const c = this.containerAt(pf, row);
      cur = c === undefined ? undefined : { name: c.name, file: pf, self: c };
    } else {
      const local =
        this.localAt(pf, head, row) ??
        (this.language === "python" ? undefined : pf.byName.get(head)?.[0]);
      if (
        local?.alias !== undefined ||
        local?.kind === "package" ||
        local?.kind === "module"
      ) {
        return undefined;
      }
      if (local !== undefined) {
        cur = this.typeOfDef(local);
        if (
          cur === undefined &&
          local.initCall !== undefined &&
          local.initCall.length > 0
        ) {
          const call = local.initCall;
          const r = await this.resolveRef(
            pf,
            {
              row: local.line - 1,
              col: 0,
              length: 0,
              name: call[call.length - 1] ?? "",
              isCall: true,
              isType: false,
              ...(call.length > 1
                ? { qualifier: call[call.length - 2], chain: call.slice(0, -1) }
                : {}),
            },
            depth + 1,
          );
          cur = r === undefined ? undefined : this.typeOfDef(r.def);
        }
      } else if (this.language === "zig" && head === "self") {
        const c = this.containerAt(pf, row);
        cur = c === undefined ? undefined : { name: c.name, file: pf, self: c };
      }
    }
    for (let i = 1; i < chain.length && cur !== undefined; i++) {
      const m = await this.memberOfType(cur, chain[i] ?? "", pf, depth);
      cur = m === undefined ? undefined : this.typeOfDef(m.def);
    }
    return cur;
  }

  /** Same-file struct/class containing the row (for `self`/receiver members). */
  private containerAt(pf: ParsedFile, row: number): Def | undefined {
    let best: Def | undefined;
    for (const s of pf.scopes) {
      if (!["class", "struct", "enum", "type", "interface"].includes(s.kind)) {
        continue;
      }
      if (row + 1 < s.line || row + 1 > s.endLine) continue;
      if (best === undefined || s.endLine - s.line < best.endLine - best.line) {
        best = s;
      }
    }
    return best;
  }

  /** Every non-local corpus definition of `name`, in parse order. */
  private corpusDefs(name: string, keep?: (d: Def) => boolean): Def[] {
    const out: Def[] = [];
    for (const f of this.parsed.values()) {
      for (const d of f.byName.get(name) ?? []) {
        if (keep === undefined || keep(d)) out.push(d);
      }
    }
    return out;
  }

  private rankCorpus(
    cands: Def[],
    pf: ParsedFile,
  ): { def: Def; confidence: number; scope: RankScope } | undefined {
    if (cands.length === 0) return undefined;
    const dir = posix.dirname(pf.path);
    const paths = orderGoFiles([...new Set(cands.map((d) => d.path))]);
    const rank = new Map(paths.map((p, i) => [p, i] as const));
    const sorted = [...cands].sort(
      (a, b) =>
        (rank.get(a.path) ?? 0) - (rank.get(b.path) ?? 0) || a.line - b.line,
    );
    const sameFile = sorted.find((d) => d.path === pf.path);
    if (sameFile !== undefined) {
      return { def: sameFile, confidence: 0.85, scope: "file" };
    }
    const samePkg = sorted.filter(
      (d) =>
        posix.dirname(d.path) === dir &&
        !d.path.endsWith("_test.go") &&
        !d.path.includes("_test"),
    );
    const firstInPkg = samePkg[0];
    if (firstInPkg !== undefined) {
      // several GOOS/GOARCH variants of one declaration: same signature, pick the portable one
      const variants = new Set(
        samePkg.map((d) =>
          posix.basename(d.path).replace(/_(\w+)\.go$/, ".go"),
        ),
      );
      return {
        def: firstInPkg,
        confidence:
          samePkg.length === 1 ? 0.75 : variants.size === 1 ? 0.7 : 0.5,
        scope: "pkg",
      };
    }
    const distinct = new Set(sorted.map((d) => d.path)).size;
    const def = sorted[0];
    if (def === undefined) return undefined;
    return {
      def,
      confidence: distinct === 1 ? 0.5 : distinct <= 3 ? 0.35 : 0.25,
      scope: "corpus",
    };
  }

  /** Member `name` of container `typeName` (any corpus file; prefer this file/pkg). */
  private memberByType(
    pf: ParsedFile,
    typeName: string,
    name: string,
  ): { def: Def; confidence: number } | undefined {
    const key = `${typeName}.${name}`;
    const cands: Def[] = [];
    for (const f of this.parsed.values()) {
      for (const d of f.members.get(key) ?? []) cands.push(d);
    }
    const r = this.rankCorpus(cands, pf);
    return r === undefined
      ? undefined
      : { def: r.def, confidence: Math.min(0.9, r.confidence + 0.1) };
  }

  /** Member `name` of ANY container (qualifier type unknown). */
  private memberByName(
    pf: ParsedFile,
    name: string,
    wantCall: boolean,
  ): { def: Def; confidence: number } | undefined {
    const cands: Def[] = [];
    for (const f of this.parsed.values()) {
      for (const d of f.defs) {
        if (
          d.container === undefined ||
          d.name !== name ||
          d.scope !== undefined
        ) {
          continue;
        }
        if (
          wantCall
            ? d.kind !== "method" && d.kind !== "function" && d.kind !== "field"
            : d.kind === "method"
        ) {
          continue;
        }
        cands.push(d);
      }
    }
    if (cands.length === 0) return undefined;
    const distinctContainers = new Set(
      cands.map((d) => `${d.path}#${d.container}`),
    ).size;
    const r = this.rankCorpus(cands, pf);
    if (r === undefined) return undefined;
    // The qualifier's type is UNKNOWN here: `x.foo()` where nothing in the file
    // says what `x` is. One container in the whole corpus declaring `foo`, or a
    // declaration in THIS file, forces the pick; several containers in other
    // files is a coin flip between same-named members of unrelated types, and
    // that is how a reference lands on a real but WRONG symbol
    // (`command_builder.async_stderr()` → `DecompressionReaderBuilder` instead
    // of `CommandReaderBuilder`). Decline instead of guessing: an uncovered
    // segment is a smaller lie than a confident wrong answer.
    if (distinctContainers > 1 && r.scope !== "file") return undefined;
    return { def: r.def, confidence: Math.min(r.confidence, 0.55) };
  }

  private async resolveRef(
    pf: ParsedFile,
    ref: RawRef,
    depth = 0,
  ): Promise<
    { def: Def; confidence: number; role: CodeIntelRole } | undefined
  > {
    const name = ref.name;
    const roleFor = (def: Def): CodeIntelRole => {
      if (def.kind === "parameter" || def.scope !== undefined) return "local";
      if (def.kind === "package" || def.kind === "module") return "import";
      if (ref.isCall) return "call";
      // `f[T](x)` / `T(x)` conversions / decorators: a callable followed by `(`
      // after an optional `[…]` is a call — a source lookahead, no inference
      if (
        ["function", "method", "class"].includes(def.kind) &&
        calledAt(pf, ref)
      ) {
        return "call";
      }
      if (def.kind === "field") return "field";
      if (
        ref.isType ||
        ["type", "struct", "interface", "class", "enum"].includes(def.kind)
      ) {
        return "type";
      }
      return "ref";
    };
    const done = (
      r: { def: Def; confidence: number } | undefined,
    ): { def: Def; confidence: number; role: CodeIntelRole } | undefined =>
      r === undefined ? undefined : { ...r, role: roleFor(r.def) };

    // ---- qualified: pkg.Name / recv.member / a.b.c ----
    if (ref.qualifier !== undefined) {
      const q = ref.qualifier;
      const chain = ref.chain ?? [q];
      const head = chain[0] ?? q;
      // (a) head is an import alias / module → walk the chain inside it
      const imp = pf.importByAlias.get(head);
      const headLocal = this.localAt(pf, head, ref.row);
      if (
        imp !== undefined &&
        headLocal === undefined &&
        !(
          this.language === "python" &&
          imp.name !== undefined &&
          chain.length === 1 &&
          false
        )
      ) {
        const pkg = await this.packageOfImport(pf, imp);
        const tail = [
          ...(imp.name === undefined ? [] : imp.name.split(".")),
          ...chain.slice(1),
          name,
        ];
        if (pkg !== undefined) {
          const r = await this.walkChain(pkg, tail, pf, 0);
          if (r !== undefined) return done(r);
          if (chain.length === 1 && imp.name === undefined) {
            return done({ def: this.bareMemberOf(pkg, name), confidence: 0.5 });
          }
        } else if (
          chain.length === 1 &&
          imp.name === undefined &&
          this.language !== "zig"
        ) {
          return done({
            def: this.barePackageMember(imp.spec, name, pf.path),
            confidence: 0.6,
          });
        }
      }
      // (b) receiver with a declared type: `p *Program`, `self: *Response`,
      //     python `self`, and chains through declared field/result types
      //     (`p.ttyInput.Fd()`, `n := time.Now(); n.Truncate()`)
      if (depth <= 3) {
        const t = await this.typeOfChain(pf, chain, ref.row, depth);
        if (t !== undefined) {
          const r = await this.memberOfType(t, name, pf);
          if (r !== undefined) return done(r);
        }
      }
      // (c) chain through a same-file/corpus symbol (zig `httpz.ContentType.JSON` where httpz is an alias def; go `p.ttyInput.Fd()` unknown types)
      if (chain.length >= 1) {
        const headDef = pf.byName.get(head)?.[0];
        if (headDef?.alias !== undefined) {
          const owner = await this.corpusPackage(
            this.language === "go" ? posix.dirname(pf.path) : pf.path,
          );
          if (owner !== undefined) {
            const r = await this.walkChain(owner, [...chain, name], pf, 0);
            if (r !== undefined) return done(r);
          }
        }
        if (
          this.language === "python" &&
          headDef !== undefined &&
          headDef.kind === "class"
        ) {
          const r = this.memberByType(pf, head, name);
          if (r !== undefined && chain.length === 1) return done(r);
        }
      }
      // (d) a QUALIFIED PATH into the standard library (`std::path::PathBuf`,
      //     `java.util.List`): the head names no local and no import, and the
      //     profile classifies it as stdlib — emit the module member record.
      const profile = profileFor(pf.grammar);
      const sep = profile?.pathSep;
      if (
        sep !== undefined &&
        imp === undefined &&
        headLocal === undefined &&
        chain.length >= 1 &&
        pf.byName.get(head) === undefined &&
        profile?.classify(head, { versions: this.versions }).where === "stdlib"
      ) {
        return done({
          def: this.barePackageMember(chain.join(sep), name, pf.path),
          confidence: 0.55,
        });
      }
      // (d2) a QUALIFIED PATH written out in full into the CORPUS:
      //      `ignore::overrides::Override::empty()`, `com.foo.Bar.baz()`. The
      //      head names no import, no local and no same-file symbol, so the
      //      chain is a module path that may end in a type name. Both shapes
      //      are checked against something the source states — the container
      //      name, or the file path the module segment names — never a bare
      //      same-name guess.
      if (
        imp === undefined &&
        headLocal === undefined &&
        pf.byName.get(head) === undefined
      ) {
        const last = chain[chain.length - 1];
        if (last !== undefined) {
          // (i) the tail is a member of a corpus type NAMED by the last segment
          const byType = this.memberByType(pf, last, name);
          if (byType !== undefined) return done(byType);
          // (ii) the last segment names the module: keep only definitions
          //      whose file path carries that segment
          const cands = narrowBare(
            this.corpusDefs(name, (d) => pathSegments(d.path).has(last)),
            ref,
          );
          // the written path must single one file out: two files under a
          // `searcher/` directory both carrying a `BinaryDetection` is a coin
          // flip again, and this branch exists to stop those
          const r =
            new Set(cands.map((d) => d.path)).size === 1
              ? this.rankCorpus(cands, pf)
              : undefined;
          if (r !== undefined) {
            return done({ def: r.def, confidence: Math.max(r.confidence, 0.7) });
          }
        }
      }
      // (e) member by name only
      return done(this.memberByName(pf, name, ref.isCall));
    }

    // ---- field key in a struct literal / initializer ----
    if (ref.isFieldKey === true) {
      if (ref.keyType !== undefined) {
        const r = await this.memberOfType(
          {
            name: ref.keyType,
            ...(ref.keyTypeQualifier === undefined
              ? {}
              : { qualifier: ref.keyTypeQualifier }),
            file: pf,
          },
          name,
          pf,
        );
        if (r !== undefined) {
          return { def: r.def, confidence: r.confidence, role: "field" };
        }
      }
      const here = this.containerAt(pf, ref.row);
      if (here !== undefined) {
        const r = this.memberByType(pf, here.name, name);
        if (r !== undefined) {
          return {
            def: r.def,
            confidence: Math.min(r.confidence, 0.6),
            role: "field",
          };
        }
      }
      const r = this.memberByName(pf, name, false);
      return r === undefined
        ? undefined
        : {
            def: r.def,
            confidence: Math.min(r.confidence, 0.5),
            role: "field",
          };
    }

    // ---- unqualified ----
    const local = this.localAt(pf, name, ref.row);
    if (local !== undefined) {
      return { def: local, confidence: 0.9, role: "local" };
    }
    // import alias used bare (`typing`, `fmt` as an operand is handled above; python `Client`)
    const imp = pf.importByAlias.get(name);
    if (imp !== undefined) {
      const r = await this.resolveImport(pf, imp);
      if (r !== undefined) return done(r);
    }
    // same file (aliases followed)
    const same = pf.byName.get(name)?.[0];
    if (same !== undefined) {
      if (same.alias !== undefined) {
        const owner = await this.corpusPackage(
          this.language === "go" ? posix.dirname(pf.path) : pf.path,
        );
        const followed =
          owner === undefined
            ? undefined
            : await this.followAlias(owner, same, 0);
        if (followed !== undefined) {
          return done({ def: followed.def, confidence: 0.85 });
        }
      }
      return done({ def: same, confidence: 0.85 });
    }
    // profile grammars: a bare method/field name inside its own type
    if (profileFor(pf.grammar) !== undefined) {
      const here = this.containerAt(pf, ref.row);
      if (here !== undefined) {
        const r = this.memberByType(pf, here.name, name);
        if (r !== undefined) return done(r);
      }
    }
    // builtins (before other packages: `len` / `error` / `@import`)
    if (ref.isBuiltin === true) {
      const b = await this.builtin(name, pf);
      if (b !== undefined) return done(b);
    }
    // python wildcard imports: `from m import *`
    if (this.language === "python") {
      for (const w of pf.imports.filter((i) => i.alias === "*")) {
        const pkg = await this.packageOfImport(pf, w);
        const r =
          pkg === undefined
            ? undefined
            : await this.memberOfPackage(pkg, name, pf);
        if (r !== undefined) return done({ def: r.def, confidence: 0.7 });
      }
    }
    // same package / corpus-wide
    let r = this.rankCorpus(narrowBare(this.corpusDefs(name), ref), pf);
    if (r !== undefined && r.def.alias !== undefined) {
      const owner = await this.corpusPackage(
        this.language === "go" ? posix.dirname(r.def.path) : r.def.path,
      );
      const followed =
        owner === undefined
          ? undefined
          : await this.followAlias(owner, r.def, 0);
      if (followed !== undefined) {
        r = { def: followed.def, confidence: r.confidence, scope: r.scope };
      }
    }
    if (r !== undefined && (this.language !== "go" || r.confidence >= 0.75)) {
      return done(r);
    }
    if (r !== undefined && this.language === "go") return done(r);
    return undefined;
  }

  private bareMemberOf(pkg: PackageIndex, name: string): Def {
    return {
      id: `ts:pkg:${pkg.pkg}#${name}`,
      name,
      kind: "unknown",
      where: pkg.where,
      path: pkg.files[0]?.path ?? pkg.pkg,
      line: 1,
      endLine: 1,
      signature: `${pkg.packageName ?? pkg.pkg}.${name}`,
      qualifiedName: `${pkg.packageName ?? pkg.pkg}.${name}`,
      pkg: pkg.pkg,
      ...(pkg.version === undefined ? {} : { version: pkg.version }),
      url: pkg.urlFor(name),
      exported: true,
    };
  }

  private async builtin(
    name: string,
    pf: ParsedFile,
  ): Promise<{ def: Def; confidence: number } | undefined> {
    const profile = profileFor(pf.grammar);
    if (profile !== undefined) {
      const c = profile.builtinPkg?.(name);
      if (c === undefined) return undefined;
      return {
        def: {
          id: `ts:pkg:${c.pkg}#${name}`,
          name,
          kind:
            profile.builtinKind?.(name) ??
            (/^[A-Z]/.test(name) ? "type" : "function"),
          where: c.where,
          path: c.pkg,
          line: 1,
          endLine: 1,
          signature: `${c.pkg}::${name}`,
          qualifiedName: `${c.pkg}::${name}`,
          pkg: c.pkg,
          ...(c.version === undefined ? {} : { version: c.version }),
          ...(c.url === undefined ? {} : { url: c.url }),
          exported: true,
        },
        confidence: 0.8,
      };
    }
    if (this.language === "go") {
      const pkg = await this.goPackage("builtin", pf.path);
      const hit = pkg?.byName.get(name)?.[0];
      if (hit !== undefined) return { def: hit, confidence: 0.9 };
      return {
        def: {
          id: `ts:pkg:builtin#${name}`,
          name,
          kind: "unknown",
          where: "stdlib",
          path: "builtin/builtin.go",
          line: 1,
          endLine: 1,
          signature: `builtin.${name}`,
          qualifiedName: `builtin.${name}`,
          pkg: "builtin",
          url: `https://pkg.go.dev/builtin#${name}`,
          exported: true,
          ...(this.tc.go?.version === undefined || this.tc.go.version === ""
            ? {}
            : { version: this.tc.go.version }),
        },
        confidence: 0.6,
      };
    }
    if (this.language === "python") {
      const v = this.tc.python?.version;
      const anchor = /^[A-Z]/.test(name)
        ? `exceptions.html#${name}`
        : `functions.html#${name}`;
      return {
        def: {
          id: `ts:pkg:builtins#${name}`,
          name,
          kind: /^[A-Z]/.test(name) ? "class" : "function",
          where: "stdlib",
          path: "builtins",
          line: 1,
          endLine: 1,
          signature: `builtins.${name}`,
          qualifiedName: `builtins.${name}`,
          pkg: "builtins",
          url: `https://docs.python.org/${v === undefined ? "3" : v.split(".").slice(0, 2).join(".")}/library/${anchor}`,
          exported: true,
          ...(v === undefined ? {} : { version: v }),
        },
        confidence: 0.7,
      };
    }
    // zig `@import` etc.
    const v = this.tc.zig?.version;
    return {
      def: {
        id: `ts:pkg:builtin#${name}`,
        name,
        kind: "function",
        where: "stdlib",
        path: "builtin",
        line: 1,
        endLine: 1,
        signature: name,
        qualifiedName: name,
        pkg: "builtin",
        url: `https://ziglang.org/documentation/${v ?? "master"}/#${name.slice(1)}`,
        exported: true,
        ...(v === undefined ? {} : { version: v }),
      },
      confidence: 0.7,
    };
  }
}

/* --------------------------------- helpers --------------------------------- */

/** check-intel's rule: the served segment text names the symbol exactly, or
 *  is a quoted/qualified form ending with it. */
function namesMatch(text: string, name: string): boolean {
  if (text === name) return true;
  const unquoted = text.replace(/^["'`]+|["'`]+$/g, "");
  if (unquoted === name) return true;
  if (unquoted.endsWith(name)) {
    const before = unquoted[unquoted.length - name.length - 1];
    return before !== undefined && !/[\w$]/.test(before);
  }
  return false;
}

/** A definition reached through an alias (`const X = @import("m").Y`,
 *  `import a.b as c`, `from m import A as B`): keep the target's signature,
 *  doc and location but name it as the source text spells it. */
function asNamed(def: Def, text: string): Def {
  if (namesMatch(text, def.name)) return def;
  return {
    ...def,
    id: `${def.id}~as:${text}`,
    name: text,
    qualifiedName: def.qualifiedName ?? def.name,
  };
}

/** Is the identifier at `ref` immediately followed (after an optional
 *  balanced `[…]`) by `(`? */
function calledAt(pf: ParsedFile, ref: RawRef): boolean {
  const text = pf.sourceLines?.[ref.row];
  if (text === undefined) return false;
  let i = ref.col + ref.length;
  if (text[i] === "[") {
    let depth = 0;
    for (; i < text.length; i++) {
      if (text[i] === "[") {
        depth++;
      } else if (text[i] === "]" && --depth === 0) {
        i++;
        break;
      }
    }
  }
  return text[i] === "(";
}

function pkgKeyOfDef(def: Def, language: LanguageId): string {
  if (def.where === "corpus") {
    return `corpus:${language === "go" ? posix.dirname(def.path) : def.path}`;
  }
  if (language === "zig") {
    return def.pkg === "std" ? "std:std" : `std:${def.path}`;
  }
  return `${def.where === "stdlib" ? "std" : "ext"}:${def.pkg ?? ""}`;
}

/** `version` of the package.json in `dir` (web-tree-sitter's exports map hides
 *  its package.json from require, so it is read as a file). */
function pkgVersion(dir: string): string {
  return (
    JSON.parse(readFileSync(join(dir, "package.json"), "utf8")) as {
      version: string;
    }
  ).version;
}

function grammarVersion(key: GrammarKey): string {
  if (key === "zig") return "tree-sitter-zig 1.1.2 (6479aa1, vendored)";
  const pkg =
    key === "tsx"
      ? "tree-sitter-typescript"
      : key === "csharp"
        ? "tree-sitter-c-sharp"
        : `tree-sitter-${key}`;
  return `${pkg} ${pkgVersion(dirname(require.resolve(`${pkg}/package.json`)))}`;
}

/** GOOS/GOARCH-suffixed files sort after their portable siblings so the
 *  portable definition wins the "first" slot deterministically. */
function orderGoFiles(names: string[]): string[] {
  const rank = (n: string): number => {
    const b = posix.basename(n).replace(/\.go$/, "");
    if (
      /_(windows|plan9|js|wasip1|wasm|aix|solaris|illumos|android|ios|dragonfly|freebsd|netbsd|openbsd)(_\w+)?$/.test(
        b,
      )
    ) {
      return 3;
    }
    if (/_(linux|darwin)(_\w+)?$/.test(b)) return 2;
    if (/_(unix|posix|other)(_\w+)?$/.test(b)) return 1;
    return 0;
  };
  return [...names].sort((a, b) => rank(a) - rank(b) || cmp(a, b));
}

function buildPackage(
  key: string,
  where: Where,
  pkg: string,
  version: string | undefined,
  files: ParsedFile[],
  urlFor: PackageIndex["urlFor"],
): PackageIndex {
  const byName = new Map<string, Def[]>();
  const members = new Map<string, Def[]>();
  for (const f of files) {
    for (const [n, ds] of f.byName) for (const d of ds) push(byName, n, d);
    for (const [n, ds] of f.members) for (const d of ds) push(members, n, d);
  }
  for (const ds of byName.values()) {
    ds.sort((a, b) => cmp(a.path, b.path) || a.line - b.line);
  }
  for (const ds of members.values()) {
    ds.sort((a, b) => cmp(a.path, b.path) || a.line - b.line);
  }
  const docFile =
    files.find(
      (f) =>
        f.moduleDoc !== undefined &&
        (where !== "stdlib" ||
          f.moduleDoc.some((l) => l.startsWith("Package ")) ||
          !f.path.endsWith(".go")),
    ) ?? files.find((f) => f.moduleDoc !== undefined);
  const idx: PackageIndex = {
    key,
    where,
    pkg,
    files,
    byName,
    members,
    urlFor,
    ...(version === undefined ? {} : { version }),
    ...(docFile?.moduleDoc === undefined ? {} : { doc: docFile.moduleDoc }),
    ...(files[0]?.packageName === undefined
      ? {}
      : { packageName: files[0].packageName }),
  };
  // decorate external defs with pkg/version/url (corpus defs keep their path)
  if (where !== "corpus") {
    for (const f of files) {
      for (const d of f.defs) {
        d.pkg = pkg;
        if (version !== undefined) d.version = version;
        d.url = urlFor(d.name, d.container);
        d.qualifiedName = `${idx.packageName ?? pkg.split("/").pop() ?? pkg}.${d.container === undefined ? "" : `${d.container}.`}${d.name}`;
        d.id = `ts:${where === "stdlib" ? "std" : "ext"}:${pkg}${version === undefined ? "" : `@${version}`}#${d.container === undefined ? "" : `${d.container}.`}${d.name}${d.scope === undefined ? "" : `@${d.path}:${d.line}`}`;
      }
    }
  }
  return idx;
}

function packageSymbol(pkg: PackageIndex): Def {
  const isGo = pkg.files[0]?.grammar === "go";
  const name =
    pkg.where === "corpus"
      ? (pkg.packageName ??
        pkg.pkg
          .replace(/\.(py|zig)$/, "")
          .split("/")
          .pop() ??
        pkg.pkg)
      : isGo
        ? (pkg.packageName ?? pkg.pkg.split("/").pop() ?? pkg.pkg)
        : (pkg.pkg.split(/[./]/).pop() ?? pkg.pkg);
  const first =
    pkg.files.find(
      (f) => f.moduleDoc !== undefined && f.moduleDoc === pkg.doc,
    ) ?? pkg.files[0];
  const dotted =
    pkg.where === "corpus" && !isGo
      ? pkg.pkg.replace(/\/__init__\.py$|\.(py|zig)$/, "").replace(/\//g, ".")
      : pkg.pkg;
  return {
    id: pkg.where === "corpus" ? `ts:${pkg.pkg}#` : `ts:pkg:${pkg.pkg}`,
    name,
    kind: isGo ? "package" : "module",
    where: pkg.where,
    path:
      pkg.where === "corpus"
        ? isGo
          ? (first?.path ?? pkg.pkg)
          : pkg.pkg
        : (first?.path ?? pkg.pkg),
    line: 1,
    endLine: 1,
    qualifiedName: name,
    signature: isGo
      ? `package ${name}${pkg.where === "stdlib" || pkg.pkg === name ? "" : ` ("${pkg.pkg}")`}`
      : `module ${dotted}`,
    ...(pkg.doc === undefined ? {} : { doc: pkg.doc }),
    ...(pkg.where === "corpus" ? {} : { pkg: pkg.pkg }),
    ...(pkg.version === undefined || pkg.where === "corpus"
      ? {}
      : { version: pkg.version }),
    ...(pkg.where === "corpus"
      ? {}
      : { url: pkg.urlFor("").replace(/#.*$/, "") }),
    exported: true,
  };
}

function zigUrl(version: string, dotted: string): PackageIndex["urlFor"] {
  return (name, container) =>
    `https://ziglang.org/documentation/${version}/std/#${dotted}${container === undefined ? "" : `.${container}`}${name === "" ? "" : `.${name}`}`;
}

function toSymbol(def: Def, confidence: number): IntelSymbol {
  const sym: IntelSymbol = {
    id: def.id,
    kind: def.kind,
    name: def.name,
    signature: def.signature,
    def: { where: def.where, path: def.path },
    tier: "fallback",
    confidence: Math.round(confidence * 100) / 100,
  };
  if (def.line > 0 && !(def.kind === "package" || def.kind === "module")) {
    sym.def.line = def.line;
  }
  if (def.qualifiedName !== undefined) sym.qualifiedName = def.qualifiedName;
  if (def.doc !== undefined) sym.doc = def.doc;
  sym.exported = def.exported;
  if (def.sig !== undefined) sym.sig = structuredClone(def.sig);
  if (def.typeInfo !== undefined) sym.type = structuredClone(def.typeInfo);
  if (def.declared !== undefined) {
    sym.declaredType = structuredClone(def.declared);
  }
  if (def.pkg !== undefined) sym.def.pkg = def.pkg;
  if (def.version !== undefined) sym.def.version = def.version;
  if (def.url !== undefined) sym.def.url = def.url;
  return sym;
}

/** One extractor per language (the tool string names that language's grammar). */
export function createTreesitterExtractor(
  language: LanguageId,
): IntelExtractor {
  return new TreesitterExtractor(language);
}

export const treesitterExtractor = createTreesitterExtractor("go");
