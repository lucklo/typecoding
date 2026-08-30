// SPDX-License-Identifier: AGPL-3.0-only
/**
 * zigintel — the Zig source-set program (plan v3, research/zig.md §3):
 *
 *   zls (headless, matching the repo's pinned Zig)  = the RESOLVER
 *     semanticTokens/full  → every identifier occurrence + syntactic kind
 *     definition           → where it is declared (corpus / <zig lib>/std / zig-pkg)
 *     hover @ definition   → declaration text, resolved type, doc, `Go to […]`
 *                            links = resolved type-ref targets
 *     documentSymbol       → container path (canonical id), members, enclosing
 *   tree-sitter-zig at the definition site  = the STRUCTURAL parser
 *     structured `sig` (params name/type/comptime/anytype/variadic, returns,
 *     modifiers), container fields (type/default), `///` docs incl. per-param
 *     docs, container shape
 *   build.zig.zon + `zig env`               = ORIGIN / version / url
 *
 * Everything is a pure function of (clone + fetched packages + pinned
 * toolchain): corpus files are opened in sorted order, one zls per repo,
 * only the first hover block (the declaration) and the first resolved-type
 * block are used (later instantiation blocks depend on analysis order),
 * absolute paths never reach the output (origin-relative paths + ids), the
 * symbol table is emitted in id order.
 *
 * Output (`ZigIntelOutput`): per-file occurrences/enclosing + one global
 * symbol table of build-side `IntelSymbol`s (ids as strings) — exactly what
 * the shared join consumes through the adapter (lang/zig/index.ts).
 *
 * CLI (portability harness / cost measurement — the adapter calls
 * `runZigIntel` in-process):
 *   node --import tsx zigintel.ts --root <clone> --files <list.txt>
 *        --zig <zig exe> --zls <zls exe> --zls-cache <dir> --out <json>
 *        [--slug <slug>] [--zig-version <v>] [--zls-version <v>]
 */
import { existsSync, readdirSync, readFileSync, writeFileSync } from "node:fs";
import { basename, dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import type { Node, Tree } from "web-tree-sitter";
import type {
  CodeIntelKind,
  CodeIntelMemberKind,
  CodeIntelRole,
  CodeIntelTypeShape,
} from "@monkeytype/schemas/codebases";
import { initTokenizer, parseFile } from "../../../tokenize";
import {
  fileUri,
  hoverText,
  LspClient,
  openDocument,
  uriToPath,
  type LspHover,
  type LspLocation,
} from "../../lsp";
import type {
  IntelEnclosing,
  IntelMember,
  IntelOccurrence,
  IntelParam,
  IntelSignature,
  IntelSymbol,
  IntelTypeInfo,
  IntelTypeRef,
} from "../../types";

/* --------------------------------- types --------------------------------- */

export type ZigPackage = {
  name: string;
  /** from the `name-version-hash` id (0.14+) or the dep's own zon */
  version: string;
  /** on-disk directory name (`websocket-0.1.0-ZPIS…`) */
  dir: string;
  url?: string;
  /** deterministic permalink base: `https://github.com/o/r/blob/<sha>` */
  permalink?: string;
};

export type ZigIntelOptions = {
  root: string;
  slug: string;
  /** repo-relative served .zig files (sorted by the caller or here) */
  files: string[];
  zig: string;
  zigLib: string;
  zigVersion: string;
  zls: string;
  zlsVersion: string;
  /** zls global_cache_path (build runner, builtin.zig) — hermetic */
  zlsCache: string;
  /** ZIG_GLOBAL_CACHE_DIR / ZIG_LOCAL_CACHE_DIR … for zls' child zig */
  env: Record<string, string>;
  packages: ZigPackage[];
  log: (s: string) => void;
  /** the exact tool string recorded in every sidecar */
  tool: string;
};

export type ZigRawFile = {
  path: string;
  occurrences: IntelOccurrence[];
  enclosing: IntelEnclosing[];
};

export type ZigIntelStats = {
  files: number;
  tokens: number;
  identifierTokens: number;
  definitions: number;
  unresolved: number;
  symbols: number;
  hovers: number;
  members: number;
  linksResolved: number;
  linksUnresolved: number;
  docsOpened: number;
  ms: { tokens: number; definition: number; hover: number; documentSymbol: number; treesitter: number; total: number };
};

export type ZigIntelOutput = {
  tool: string;
  zig: string;
  zls: string;
  files: ZigRawFile[];
  /** id → symbol, keys sorted */
  symbols: Record<string, IntelSymbol>;
  stats: ZigIntelStats;
};

/* ------------------------------ LSP shapes ------------------------------- */

type LspPos = { line: number; character: number };
type LspRange = { start: LspPos; end: LspPos };
type DocumentSymbol = {
  name: string;
  detail?: string;
  kind: number;
  range: LspRange;
  selectionRange: LspRange;
  children?: DocumentSymbol[];
};
type FlatSym = {
  sym: DocumentSymbol;
  /** ancestors first, self last */
  chain: DocumentSymbol[];
  depth: number;
};

const SK_METHOD = 6; // zls: `test` blocks
const SK_FIELD = 8;
const SK_FUNCTION = 12;
const SK_VARIABLE = 13;
const SK_CONSTANT = 14;
const SK_ENUM_MEMBER = 22;

/** token types that name something resolvable */
const ID_TYPES = new Set([
  "namespace",
  "type",
  "class",
  "enum",
  "interface",
  "struct",
  "typeParameter",
  "parameter",
  "variable",
  "property",
  "enumMember",
  "function",
  "method",
  "errorTag",
  "builtin",
]);
const TYPE_TOKENS = new Set(["type", "class", "enum", "interface", "struct", "typeParameter", "namespace"]);
const IDENT = /^@?[A-Za-z_]\w*$/;
const MAX_DOC_LINES = 12;

/* ------------------------------- documents ------------------------------- */

export type Origin =
  | { where: "corpus"; path: string }
  | { where: "stdlib"; path: string; module: string; version: string; fqn: string }
  | { where: "external"; path: string; module: string; version: string; pkg: ZigPackage; rest: string };

type Doc = {
  abs: string;
  origin: Origin;
  text: string;
  lines: string[];
  lineStarts: number[];
  flat: FlatSym[];
  tree?: Tree;
  opened: boolean;
};

function lineStartsOf(source: string): number[] {
  const starts = [0];
  for (let i = 0; i < source.length; i++) {
    if (source.charCodeAt(i) === 10) starts.push(i + 1);
  }
  return starts;
}

function flatten(syms: DocumentSymbol[], chain: DocumentSymbol[], out: FlatSym[]): void {
  for (const s of syms) {
    const c = [...chain, s];
    out.push({ sym: s, chain: c, depth: chain.length });
    if (s.children !== undefined && s.children.length > 0) flatten(s.children, c, out);
  }
}

/** path-derived fqn of a std file: std/json/Stringify.zig → std.json.Stringify */
function stdFqnOf(rel: string): string {
  const noExt = rel.replace(/\.zig$/, "");
  if (noExt === "std/std") return "std";
  return noExt.split("/").join(".");
}

/**
 * The doc fqn of a std file is NOT always its path: std re-exports some files
 * member-by-member (`pub const DebugAllocator = @import("heap/debug_allocator.zig").DebugAllocator;`
 * → `std.heap.DebugAllocator`, never `std.heap.debug_allocator.DebugAllocator`)
 * and some under a different name (`pub const PriorityDequeue =
 * @import("priority_dequeue.zig").PriorityDequeue;`). The re-export table is
 * read once from the PINNED `lib/std` itself (deterministic, same bytes on
 * every host — only unconditional `pub const X = @import("…")[.M];` counts, so
 * no host-conditional `switch (native_os)` import can enter it).
 */
export type StdReexports = {
  /** whole-file re-export: `std/json.zig` → `std.json` */
  file: Map<string, string>;
  /** member re-export: `std/json/dynamic.zig#Value` → `std.json.Value` */
  member: Map<string, string>;
  /** files that appear only as member re-exports (no page of their own) */
  memberOnly: Set<string>;
};

const REEXPORT_RE = /\bpub const (\w+)\s*=\s*@import\("([^"]+\.zig)"\)(?:\.(\w+))?\s*;/g;

/** Shorter fqn wins, then lexicographic — never the filesystem's order. */
function keepShorter(map: Map<string, string>, key: string, fqn: string): void {
  const cur = map.get(key);
  if (cur === undefined || fqn.length < cur.length || (fqn.length === cur.length && fqn < cur)) {
    map.set(key, fqn);
  }
}

/** Scan `<zig lib>/std` for the re-export table above (≈ 550 files, ~17 MB). */
export function readStdReexports(stdRoot: string): StdReexports {
  const out: StdReexports = { file: new Map(), member: new Map(), memberOnly: new Set() };
  if (!existsSync(join(stdRoot, "std.zig"))) return out;
  const files: string[] = [];
  const walk = (dir: string): void => {
    const entries = readdirSync(dir, { withFileTypes: true });
    entries.sort((a, b) => (a.name < b.name ? -1 : a.name > b.name ? 1 : 0));
    for (const e of entries) {
      const p = join(dir, e.name);
      if (e.isDirectory()) walk(p);
      else if (e.name.endsWith(".zig")) files.push(p);
    }
  };
  walk(stdRoot);
  const relOf = (abs: string): string => `std/${abs.slice(stdRoot.length + 1).split("\\").join("/")}`;
  for (const abs of files) {
    let text: string;
    try {
      text = readFileSync(abs, "utf8");
    } catch {
      continue;
    }
    const ownerFqn = stdFqnOf(relOf(abs));
    const dir = dirname(abs);
    REEXPORT_RE.lastIndex = 0;
    let m: RegExpExecArray | null;
    while ((m = REEXPORT_RE.exec(text)) !== null) {
      const target = resolve(dir, m[2] ?? "");
      if (!target.startsWith(`${stdRoot}/`)) continue;
      const rel = relOf(target);
      const fqn = `${ownerFqn}.${m[1] ?? ""}`;
      if (m[3] === undefined) {
        keepShorter(out.file, rel, fqn);
      } else {
        keepShorter(out.member, `${rel}#${m[3]}`, fqn);
        out.memberOnly.add(rel);
      }
    }
  }
  for (const rel of out.file.keys()) out.memberOnly.delete(rel);
  return out;
}

/**
 * Doc fqn of a std symbol, or undefined when the file is not addressable in
 * the generated docs at all (a member-re-exported file has no page of its own,
 * so `std.json.static` must not be linked).
 */
export function stdDocFqn(
  tbl: StdReexports,
  rel: string,
  tail: readonly string[],
): string | undefined {
  if (rel === "std/std.zig") return ["std", ...tail].join(".");
  const first = tail[0];
  if (first !== undefined) {
    const ma = tbl.member.get(`${rel}#${first}`);
    if (ma !== undefined) return [ma, ...tail.slice(1)].join(".");
  }
  const fa = tbl.file.get(rel);
  if (fa !== undefined) return [fa, ...tail].join(".");
  // member-re-exported file (no page of its own) → no url rather than a wrong one
  if (tbl.memberOnly.has(rel)) return undefined;
  return [stdFqnOf(rel), ...tail].join(".");
}

const PKG_DIR = /^([A-Za-z_][\w.]*?)-(\d[\w.+-]*?)-([A-Za-z0-9_-]{16,})$/;

/* ------------------------------ hover parse ------------------------------ */

type ParsedHover = {
  /** first ```zig block, raw (multi-line) */
  decl: string;
  /** second ```zig block, `(…)` stripped, when it looks like a resolved type */
  resolved?: string;
  doc: string[];
  /** `Go to [Name](file://…#L12)` targets */
  links: { name: string; abs: string; line: number }[];
};

function parseHover(md: string): ParsedHover {
  const blocks: string[] = [];
  const re = /```zig\n([\s\S]*?)\n```/g;
  let last = 0;
  let m: RegExpExecArray | null;
  while ((m = re.exec(md)) !== null) {
    blocks.push(m[1] ?? "");
    last = m.index + m[0].length;
  }
  const rest = blocks.length === 0 ? md : md.slice(last);
  const links: ParsedHover["links"] = [];
  const goto = /\[([^\]]+)\]\((file:\/\/[^)#]+)#L(\d+)\)/g;
  while ((m = goto.exec(rest)) !== null) {
    links.push({ name: m[1] ?? "", abs: uriToPath(m[2] ?? ""), line: Number(m[3]) });
  }
  // zls' `Go to [Name](file://…#L12)` link LABEL can span several lines (it
  // inlines the declaration, e.g. a whole `enum(u8) {…}` body), so dropping the
  // lines that START with "Go to [" leaves the tail — including the absolute
  // file:// uri — inside `doc`. Remove the whole construct first; `trimDoc`
  // then drops anything that still carries a host path (portability gate).
  const doc = rest
    .replace(/Go to \[[\s\S]*?\]\(file:\/\/[^)]*\)/g, "")
    .split("\n")
    .filter((l) => !/^\s*Go to \[/.test(l))
    .map((l) => l.replace(/\s+$/, ""));
  const decl = blocks[0] ?? md.split("\n")[0] ?? "";
  const second = blocks[1];
  let resolved: string | undefined;
  if (second !== undefined && /^\([\s\S]*\)$/.test(second.trim())) {
    resolved = second.trim().slice(1, -1).trim();
  }
  return { decl, resolved, doc: trimDoc(doc), links };
}

function trimDoc(lines: string[]): string[] {
  // no absolute host path may ever reach a sidecar (spec §3 / portability gate)
  const out = lines.filter((l) => !l.includes("file://"));
  while (out.length > 0 && (out[0] ?? "").trim() === "") out.shift();
  while (out.length > 0 && (out[out.length - 1] ?? "").trim() === "") out.pop();
  return out.slice(0, MAX_DOC_LINES);
}

function collapse(s: string): string {
  return s.replace(/\s+/g, " ").trim();
}

/** `*const Self` / `?*Response` / `[]const u8` / `Allocator.Error![]u8` → head identifier */
function headIdent(typeText: string): string | undefined {
  let t = typeText.trim();
  // error unions: take the payload side for `!T`, the set side is rarely a type card
  const bang = t.lastIndexOf("!");
  if (bang >= 0) t = t.slice(bang + 1);
  t = t.replace(/^(\?|\*|\[\*c\]|\[\*\]|\[\]|\[[^\]]*\]|const |volatile |allowzero |align\([^)]*\) )+/g, "");
  const m = /^([A-Za-z_][\w.]*)/.exec(t);
  if (m === null) return undefined;
  const parts = (m[1] ?? "").split(".");
  return parts[parts.length - 1];
}

/* ------------------------------ tree-sitter ------------------------------ */

type DeclNodeInfo = {
  node: Node;
  kind: "fn" | "var" | "field" | "param" | "payload" | "other";
};

function nodeAt(doc: Doc, line: number, col: number): Node | undefined {
  const tree = doc.tree;
  if (tree === undefined) return undefined;
  const idx = (doc.lineStarts[line] ?? 0) + col;
  const n = tree.rootNode.descendantForIndex(idx, idx);
  return n ?? undefined;
}

/** The declaration node owning the identifier at (line, col). */
function declAt(doc: Doc, line: number, col: number): DeclNodeInfo | undefined {
  let n = nodeAt(doc, line, col);
  if (n === undefined) return undefined;
  if (n.type !== "identifier" && n.type !== "builtin_identifier") {
    // zls may point at the `const`/`pub` keyword: take the identifier on the line
    const tree = doc.tree;
    if (tree === undefined) return undefined;
    const ls = doc.lineStarts[line] ?? 0;
    const text = doc.lines[line] ?? "";
    const m = /(?:const|var|fn)\s+([A-Za-z_]\w*)/.exec(text.slice(col));
    if (m === null || m.index === undefined) return undefined;
    const at = ls + col + m.index + m[0].length - (m[1] ?? "").length;
    n = tree.rootNode.descendantForIndex(at, at) ?? undefined;
    if (n === undefined) return undefined;
  }
  const p = n.parent;
  if (p === null) return undefined;
  switch (p.type) {
    case "function_declaration":
      return { node: p, kind: "fn" };
    case "variable_declaration":
      return { node: p, kind: "var" };
    case "container_field":
      return { node: p, kind: "field" };
    case "parameter":
      return { node: p, kind: "param" };
    case "payload":
    case "capture":
      return { node: p, kind: "payload" };
    default:
      return { node: p, kind: "other" };
  }
}

/** `///` comment lines immediately preceding `node` among its siblings. */
function docCommentsBefore(node: Node): string[] {
  const out: string[] = [];
  let s = node.previousSibling;
  while (s !== null && s.type === "comment" && s.text.startsWith("///")) {
    out.unshift(s.text.replace(/^\/\/\/ ?/, "").replace(/\s+$/, ""));
    s = s.previousSibling;
  }
  return out;
}

type ParsedParam = IntelParam & { comptime?: boolean; noalias?: boolean };

function parseParam(p: Node): ParsedParam {
  const out: ParsedParam = {};
  let sawColon = false;
  for (const c of p.children) {
    if (c === null) continue;
    if (c.type === "comptime") out.comptime = true;
    else if (c.type === "noalias") out.noalias = true;
    else if (c.type === "...") out.variadic = true;
    else if (c.type === ":") sawColon = true;
    else if (c.type === "identifier" && !sawColon && out.name === undefined) out.name = c.text;
    else if (c.type === "comment") continue;
    else if (sawColon && c.isNamed) out.type = { text: collapse(c.text) };
    else if (sawColon && !c.isNamed && c.type !== ":") out.type = { text: collapse(c.text) };
  }
  if (out.type === undefined && out.name === undefined && p.text.includes("anytype")) {
    out.type = { text: "anytype" };
  }
  const docs = docCommentsBefore(p);
  if (docs.length > 0) out.doc = docs.join(" ");
  return out;
}

type FnStructure = {
  sig: IntelSignature;
  doc: string[];
  /** param type texts → head identifier (for link resolution) */
  returnsText?: string;
};

function parseFn(node: Node, container: string | undefined): FnStructure {
  const modifiers: string[] = [];
  const params: ParsedParam[] = [];
  const typeParams: string[] = [];
  let returnsText: string | undefined;
  let afterParams = false;
  for (const c of node.children) {
    if (c === null) continue;
    if (c.type === "pub" || c.type === "inline" || c.type === "noinline" || c.type === "export" || c.type === "extern") {
      modifiers.push(c.type);
      continue;
    }
    if (c.type === "string" && modifiers.includes("extern")) {
      modifiers[modifiers.length - 1] = `extern ${c.text}`;
      continue;
    }
    if (c.type === "parameters") {
      for (const p of c.children) {
        if (p !== null && p.type === "parameter") params.push(parseParam(p));
      }
      afterParams = true;
      continue;
    }
    if (c.type === "calling_convention") {
      modifiers.push(collapse(c.text));
      continue;
    }
    if (afterParams && c.isNamed && c.type !== "block" && returnsText === undefined) {
      returnsText = collapse(c.text);
    }
  }
  for (const p of params) {
    if (p.comptime === true && p.name !== undefined) {
      typeParams.push(`comptime ${p.name}: ${p.type?.text ?? "anytype"}`);
    }
  }
  let receiver: IntelParam | undefined;
  const first = params[0];
  if (first !== undefined && first.type !== undefined) {
    const head = headIdent(first.type.text);
    const selfish =
      first.name === "self" ||
      head === "Self" ||
      first.type.text.includes("@This()") ||
      (container !== undefined && head === container);
    if (selfish) {
      receiver = stripParam(first);
      params.shift();
    }
  }
  const sig: IntelSignature = {
    keyword: "fn",
    ...(modifiers.length > 0 ? { modifiers } : {}),
    ...(receiver === undefined ? {} : { receiver }),
    ...(typeParams.length > 0 ? { typeParams } : {}),
    params: params.map(stripParam),
    returns: returnsText === undefined ? [] : [{ type: { text: returnsText } }],
  };
  return { sig, doc: docCommentsBefore(node), returnsText };
}

function stripParam(p: ParsedParam): IntelParam {
  const out: IntelParam = {};
  if (p.name !== undefined) out.name = p.name;
  if (p.type !== undefined) {
    const prefix = `${p.comptime === true ? "comptime " : ""}${p.noalias === true ? "noalias " : ""}`;
    out.type = { text: `${prefix}${p.type.text}` };
  }
  if (p.variadic === true) out.variadic = true;
  if (p.doc !== undefined) out.doc = p.doc;
  return out;
}

type FieldStructure = { type?: string; default?: string; doc: string[] };

function parseField(node: Node): FieldStructure {
  let type: string | undefined;
  let dflt: string | undefined;
  let mode: "name" | "type" | "default" = "name";
  for (const c of node.children) {
    if (c === null) continue;
    if (c.type === ":") {
      mode = "type";
      continue;
    }
    if (c.type === "=") {
      mode = "default";
      continue;
    }
    if (c.type === "comment" || c.type === ",") continue;
    if (mode === "type" && type === undefined) type = collapse(c.text);
    else if (mode === "default" && dflt === undefined) dflt = collapse(c.text);
  }
  return { type, default: dflt, doc: docCommentsBefore(node) };
}

type VarStructure = { type?: string; value?: Node; shape?: CodeIntelTypeShape; shapeText?: string; doc: string[]; isConst: boolean; pub: boolean };

function parseVar(node: Node): VarStructure {
  let type: string | undefined;
  let value: Node | undefined;
  let mode: "name" | "type" | "value" = "name";
  let isConst = false;
  let pub = false;
  for (const c of node.children) {
    if (c === null) continue;
    if (c.type === "pub") pub = true;
    else if (c.type === "const") isConst = true;
    else if (c.type === ":") mode = "type";
    else if (c.type === "=") mode = "value";
    else if (c.type === ";" || c.type === "comment") continue;
    else if (mode === "type" && type === undefined && c.isNamed) type = collapse(c.text);
    else if (mode === "value" && value === undefined && c.isNamed) value = c;
  }
  let shape: CodeIntelTypeShape | undefined;
  let shapeText: string | undefined;
  if (value !== undefined) {
    switch (value.type) {
      case "struct_declaration":
        shape = "struct";
        shapeText = /^(packed|extern)\s+struct/.exec(value.text)?.[0].replace(/\s+/g, " ") ?? "struct";
        break;
      case "enum_declaration":
        shape = "enum";
        shapeText = "enum";
        break;
      case "union_declaration":
        shape = "union";
        shapeText = "union";
        break;
      case "opaque_declaration":
        shape = "other";
        shapeText = "opaque";
        break;
      case "error_set_declaration":
        shape = "enum";
        shapeText = "error set";
        break;
      default:
        break;
    }
  }
  return { type, value, shape, shapeText, doc: docCommentsBefore(node), isConst, pub };
}

/* ------------------------------ the program ------------------------------ */

type DefKey = string; // `${abs}:${line}:${char}`

type Built = {
  id: string;
  sym: IntelSymbol;
  doc: Doc;
  line: number;
  char: number;
  /** pending type-ref targets: (abs, 1-based line) → set later */
  links: ParsedHover["links"];
  chain: DocumentSymbol[];
  containerShape?: CodeIntelTypeShape;
  isContainer: boolean;
  /** members built (depth ≤ 1) */
  membersDone: boolean;
  /** aliases: where zls' definition of the alias name lands (file start = a file-struct) */
  aliasTarget?: { abs: string; line: number; char: number };
};

/** `@import("builtin")` is a source file the RUNNING compiler GENERATES for the
 *  machine it is running on — `zig_backend`, `cpu`, `os`, `target`,
 *  `link_libc`, `single_threaded`… are properties of that process, not of the
 *  corpus, and neither is the line they land on. */
export function isGeneratedBuiltin(origin: Origin): boolean {
  return origin.where === "stdlib" && origin.module === "builtin";
}

/** Keep the declaration, never its host-specific value, doc or position. */
export function neutraliseGeneratedBuiltin(sym: IntelSymbol): void {
  sym.signature = sym.signature.replace(/\s*=\s*[\s\S]*$/, "");
  if (sym.declaredType !== undefined) {
    sym.declaredType = { ...sym.declaredType, text: sym.declaredType.text.replace(/\s*=\s*[\s\S]*$/, "") };
  }
  delete sym.doc;
  delete sym.def.line;
  delete sym.def.url;
}

/** Names this file binds to the compiler-generated `builtin` module —
 *  `const builtin = @import("builtin");` under any local name. `std.builtin` is
 *  NOT one of them: that is an ordinary std source file, the same on every host. */
export function generatedBuiltinBindings(text: string): Set<string> {
  const out = new Set<string>();
  for (const m of text.matchAll(/(?:^|\n)[ \t]*(?:pub[ \t]+)?const[ \t]+([A-Za-z_]\w*)[ \t]*=[ \t]*@import\s*\(\s*"builtin"\s*\)/g)) {
    out.add(m[1] as string);
  }
  // v3 (MEDIUM-8, rollout round): a binding re-bound under a second name is the
  // same module. `const builtin = @import("builtin"); const bi = builtin;` then
  // `pub const be = bi.zig_backend` measured `hostDependent = false` and leaked
  // the ingest host's backend, because only the direct `@import` spelling was
  // recognised. Transitive closure; each pass either adds a name or stops, so
  // it terminates in at most (number of plain `const a = b;` decls) passes.
  let grew = true;
  while (grew) {
    grew = false;
    for (const m of text.matchAll(/(?:^|\n)[ \t]*(?:pub[ \t]+)?const[ \t]+([A-Za-z_]\w*)[ \t]*=[ \t]*([A-Za-z_]\w*)[ \t]*;/g)) {
      const name = m[1] as string;
      const from = m[2] as string;
      if (out.has(from) && !out.has(name)) {
        out.add(name);
        grew = true;
      }
    }
  }
  return out;
}

/**
 * Does this declaration take its VALUE from the compiler-generated `builtin`?
 *
 *   const be = builtin.zig_backend;              (with `builtin` bound above)
 *   const os = @import("builtin").os.tag;
 *
 * v3 (trust finding N4): such a declaration is host-dependent even though it
 * lives in the corpus and even though zls resolves it through to an ordinary
 * std record. Its RESOLUTION is the ingest host's answer — `stage2_llvm` on
 * aarch64, `stage2_x86_64` on x86_64 — so its identity must not be adopted.
 */
export function initialisedFromGeneratedBuiltin(signature: string, bindings: ReadonlySet<string>): boolean {
  const eq = signature.indexOf("=");
  if (eq < 0) return false;
  const rhs = signature.slice(eq + 1);
  if (/@import\s*\(\s*"builtin"\s*\)/.test(rhs)) return true;
  for (const b of bindings) {
    if (new RegExp(`(^|[^\\w.])${b}\\s*\\.`).test(rhs)) return true;
  }
  return false;
}

/**
 * An alias declaration shows the ALIASED thing (zls hovers the target's
 * declaration there too): copy the structure and origin the alias lacks.
 * Returns false when nothing was adopted.
 *
 * `hostDependent` (v3 trust finding N4) says the RESOLUTION is a property of
 * the machine that ran the ingest, so the target's identity must not be
 * adopted even though the declaration itself is ordinary corpus code. The
 * previous rule keyed only on the DECLARING origin, so a generated-builtin
 * declaration was neutralised while `const be = builtin.zig_backend;` in a
 * corpus file adopted `std.builtin.CompilerBackend.stage2_llvm`, `def.line
 * 1176` and the LLVM doc — measured, and different on x86_64 (`stage2_x86_64`,
 * line 1190). No codebase in the pilot set writes that form, which is why the
 * acceptance round's whole-build comparison did not catch it.
 */
export function adoptTargetSymbol(a: IntelSymbol, t: IntelSymbol, origin: Origin, hostDependent = false): boolean {
  if (a.id === t.id || a.kind === "module") return false; // file-struct aliases keep their own def; members come from aliasTarget
  // zls resolves a generated-`builtin` declaration THROUGH to the std
  // declaration of the value it happens to hold, so adopting the target's
  // identity records the ingest host's CPU (`CompilerBackend.stage2_llvm` on
  // aarch64, `.stage2_x86_64` on x86_64). Take the declared TYPE from the
  // target; never its qualifiedName, its doc or its def.
  const generated = isGeneratedBuiltin(origin);
  if (a.sig === undefined && t.sig !== undefined) a.sig = t.sig;
  if ((a.type === undefined || a.type.members.length === 0) && t.type !== undefined) a.type = t.type;
  if (a.declaredType === undefined && t.declaredType !== undefined) a.declaredType = t.declaredType;
  if (!generated && !hostDependent) {
    if (a.doc === undefined && t.doc !== undefined) a.doc = t.doc;
    if (t.qualifiedName !== undefined) a.qualifiedName = t.qualifiedName;
    a.def = t.def;
  }
  if ((a.kind === "unknown" || a.kind === "constant" || a.kind === "type") && t.kind !== "module") a.kind = t.kind;
  // The generated file's own declaration also loses its value, doc and line;
  // a CORPUS declaration keeps its own def — that position is the corpus's,
  // and is the same on every host.
  if (generated) neutraliseGeneratedBuiltin(a);
  return true;
}

export async function runZigIntel(opts: ZigIntelOptions): Promise<ZigIntelOutput> {
  const t0 = performance.now();
  const stats: ZigIntelStats = {
    files: 0,
    tokens: 0,
    identifierTokens: 0,
    definitions: 0,
    unresolved: 0,
    symbols: 0,
    hovers: 0,
    members: 0,
    linksResolved: 0,
    linksUnresolved: 0,
    docsOpened: 0,
    ms: { tokens: 0, definition: 0, hover: 0, documentSymbol: 0, treesitter: 0, total: 0 },
  };
  const root = resolve(opts.root);
  const zigLib = resolve(opts.zigLib);
  // std's `pub const X = @import(…)[.M];` re-export table — the doc fqn of a
  // std file is not always its path (see readStdReexports). Read once from the
  // PINNED lib/std, so it is the same on every host.
  const stdReexports = readStdReexports(join(zigLib, "std"));
  const files = [...opts.files].filter((f) => f.endsWith(".zig")).sort();
  await initTokenizer("zig");
  const pkgByDir = new Map(opts.packages.map((p) => [p.dir, p]));

  const client = await LspClient.spawn({
    cmd: opts.zls,
    args: process.env["ZIGINTEL_DEBUG"] === "1" ? ["--log-level", "info"] : [],
    cwd: root,
    rootUri: fileUri(root),
    env: opts.env,
    initializationOptions: {
      zig_exe_path: opts.zig,
      zig_lib_path: zigLib,
      global_cache_path: opts.zlsCache,
      semantic_tokens: "full",
      enable_snippets: false,
      enable_argument_placeholders: false,
      warn_style: false,
      enable_build_on_save: false,
    },
    capabilities: {
      textDocument: {
        hover: { contentFormat: ["markdown", "plaintext"] },
        definition: { linkSupport: false },
        semanticTokens: {
          requests: { full: true },
          tokenTypes: [],
          tokenModifiers: [],
          formats: ["relative"],
        },
        documentSymbol: { hierarchicalDocumentSymbolSupport: true },
      },
      workspace: { configuration: true },
    },
    stderr: (l) => {
      if (/error|panic/i.test(l) || process.env["ZIGINTEL_DEBUG"] === "1") opts.log(`[zls] ${l.slice(0, 300)}`);
    },
    defaultTimeoutMs: 300_000,
  });
  const init = client.initializeResult as
    | { capabilities?: { semanticTokensProvider?: { legend?: { tokenTypes: string[]; tokenModifiers: string[] } } } }
    | undefined;
  const legend = init?.capabilities?.semanticTokensProvider?.legend;
  if (legend === undefined) {
    await client.close();
    throw new Error("zls did not advertise a semanticTokens legend");
  }
  const DECL_MOD = legend.tokenModifiers.indexOf("declaration");

  /* ---- documents ---- */
  const docs = new Map<string, Doc>();
  const originOf = (abs: string): Origin | undefined => {
    if (abs.startsWith(`${root}/`)) {
      const rel = abs.slice(root.length + 1);
      const pkgHit = /^zig-pkg\/([^/]+)\/(.*)$/.exec(rel);
      if (pkgHit !== null) {
        return externalOrigin(pkgHit[1] ?? "", pkgHit[2] ?? "");
      }
      return { where: "corpus", path: rel };
    }
    const cache = /\/p\/([^/]+)\/(.*)$/.exec(abs);
    if (cache !== null && PKG_DIR.test(cache[1] ?? "")) {
      return externalOrigin(cache[1] ?? "", cache[2] ?? "");
    }
    if (abs.startsWith(`${zigLib}/`)) {
      const rel = abs.slice(zigLib.length + 1);
      const module = rel.split("/")[0]?.replace(/\.zig$/, "") ?? "std";
      return { where: "stdlib", path: rel, module, version: opts.zigVersion, fqn: rel.startsWith("std/") ? stdFqnOf(rel) : rel.replace(/\.zig$/, "").split("/").join(".") };
    }
    if (basename(abs) === "builtin.zig") {
      return { where: "stdlib", path: "builtin.zig", module: "builtin", version: opts.zigVersion, fqn: "builtin" };
    }
    return undefined;
  };
  const externalOrigin = (dir: string, rest: string): Origin | undefined => {
    const m = PKG_DIR.exec(dir);
    const known = pkgByDir.get(dir);
    const name = known?.name ?? m?.[1];
    const version = known?.version ?? m?.[2];
    if (name === undefined || version === undefined) return undefined;
    const pkg: ZigPackage = known ?? { name, version, dir };
    return { where: "external", path: `${name}@${version}/${rest}`, module: name, version, pkg, rest };
  };
  const openDoc = async (abs: string): Promise<Doc | undefined> => {
    const known = docs.get(abs);
    if (known !== undefined) return known;
    const origin = originOf(abs);
    if (origin === undefined || !existsSync(abs)) return undefined;
    const text = readFileSync(abs, "utf8");
    const doc: Doc = { abs, origin, text, lines: text.split("\n"), lineStarts: lineStartsOf(text), flat: [], opened: true };
    openDocument(client, abs, "zig", text);
    stats.docsOpened++;
    const t = performance.now();
    const syms = (await client.request<DocumentSymbol[] | null>("textDocument/documentSymbol", { textDocument: { uri: fileUri(abs) } }).catch(() => null)) ?? [];
    stats.ms.documentSymbol += performance.now() - t;
    flatten(syms, [], doc.flat);
    docs.set(abs, doc);
    return doc;
  };
  const treeOf = (doc: Doc): Tree => {
    if (doc.tree === undefined) {
      const t = performance.now();
      doc.tree = parseFile("zig", doc.text);
      stats.ms.treesitter += performance.now() - t;
    }
    return doc.tree;
  };

  /* ---- symbols ---- */
  const built = new Map<DefKey, Built>();
  const byId = new Map<string, Built>();
  /** (abs, 0-based line) → built symbol declared on that line (for hover links) */
  const byLine = new Map<string, Built>();
  const idCounts = new Map<string, number>();
  const symId = (doc: Doc, chain: DocumentSymbol[] | undefined, name: string, line: number, char: number, local: boolean): string => {
    if (local || chain === undefined) return `local:${doc.origin.path}#${line + 1}:${char}.${name}`;
    const base = `zig:${doc.origin.path}#${chain.map((c) => c.name).join(".")}`;
    const n = idCounts.get(base) ?? 0;
    idCounts.set(base, n + 1);
    return n === 0 ? base : `${base}@L${line + 1}`;
  };
  const hoverAt = async (doc: Doc, line: number, char: number): Promise<ParsedHover> => {
    const t = performance.now();
    const h = await client
      .request<LspHover | null>("textDocument/hover", { textDocument: { uri: fileUri(doc.abs) }, position: { line, character: char } })
      .catch(() => null);
    stats.ms.hover += performance.now() - t;
    stats.hovers++;
    return parseHover(hoverText(h));
  };
  const flatAt = (doc: Doc, line: number, char: number, name: string): FlatSym | undefined => {
    const exact = doc.flat.find((f) => f.sym.selectionRange.start.line === line && f.sym.selectionRange.start.character === char);
    if (exact !== undefined) return exact;
    return doc.flat.find((f) => f.sym.selectionRange.start.line === line && f.sym.name === name);
  };
  const innermostContaining = (doc: Doc, line: number): FlatSym | undefined => {
    let best: FlatSym | undefined;
    for (const f of doc.flat) {
      const r = f.sym.range;
      if (line >= r.start.line && line <= r.end.line) {
        if (best === undefined || f.depth > best.depth) best = f;
      }
    }
    return best;
  };
  /** doc fqn of a std symbol (re-export aware), undefined = not addressable */
  const stdFqn = (o: Origin, fqnTail: string[]): string | undefined =>
    o.where === "stdlib" && o.module === "std"
      ? stdDocFqn(stdReexports, o.path, fqnTail)
      : undefined;
  const urlFor = (doc: Doc, fqnTail: string[], line: number): string | undefined => {
    const o = doc.origin;
    if (o.where === "stdlib") {
      if (o.module !== "std") return undefined;
      const fqn = stdFqn(o, fqnTail);
      if (fqn === undefined) return undefined;
      return `https://ziglang.org/documentation/${o.version}/std/#${fqn}`;
    }
    if (o.where === "external") {
      if (o.pkg.permalink !== undefined) return `${o.pkg.permalink}/${o.rest}#L${line + 1}`;
      return o.pkg.url;
    }
    return undefined;
  };
  const defOf = (doc: Doc, line: number, fqnTail: string[]): IntelSymbol["def"] => {
    const o = doc.origin;
    const def: IntelSymbol["def"] = { where: o.where, path: o.path, line: line + 1 };
    if (o.where === "stdlib") {
      def.pkg = o.module;
      def.module = o.module;
      def.version = o.version;
    } else if (o.where === "external") {
      def.pkg = o.module;
      def.module = o.module;
      def.version = o.version;
    }
    const url = urlFor(doc, fqnTail, line);
    if (url !== undefined) def.url = url;
    return def;
  };

  /** Build (once) the symbol declared at (doc, line, char); depth 0 follows
   *  hover links and builds members, depth 1 builds members only. */
  const build = async (doc: Doc, line: number, char: number, tokenText: string, depth: number): Promise<Built | undefined> => {
    const key: DefKey = `${doc.abs}:${line}:${char}`;
    const known = built.get(key);
    if (known !== undefined) {
      if (depth <= 1 && !known.membersDone) await buildMembers(known, depth);
      return known;
    }
    const lineText = doc.lines[line] ?? "";
    // zls answers a definition with the FILE START for a module/file-struct
    // (`const std = @import("std")` → std.zig:0:0) …
    // (the FIRST TOKEN of the file, i.e. column 0 of its first declaration, or 0:0 of a doc-comment-led file)
    if (char === 0 && !doc.flat.some((f) => f.sym.selectionRange.start.line === line && f.sym.selectionRange.start.character === 0) && (line === 0 || /^(pub|const|var|fn|test|comptime|extern|export|inline|usingnamespace|\/\/)/.test(lineText))) {
      return buildFileStruct(doc, basename(doc.abs).replace(/\.zig$/, ""), depth);
    }
    // … and with the container LITERAL (`struct {`) for a type: snap to the
    // declaration that starts on this line before it
    if (/^(packed |extern )?(struct|enum|union|opaque|error)\b|^@/.test(lineText.slice(char)) && !tokenText.startsWith("@")) {
      const snap = doc.flat
        .filter((f) => f.sym.selectionRange.start.line === line && f.sym.selectionRange.start.character < char)
        .pop();
      if (snap !== undefined) {
        return build(doc, line, snap.sym.selectionRange.start.character, snap.sym.name, depth);
      }
    }
    // a top-level `const X = @This()` names the file-struct itself
    if (/^(pub )?const \w+ = @This\(\)/.test(lineText) && doc.flat.some((f) => f.depth === 0 && f.sym.selectionRange.start.line === line) && basename(doc.abs).replace(/\.zig$/, "") === tokenText) {
      return buildFileStruct(doc, basename(doc.abs).replace(/\.zig$/, ""), depth);
    }
    // name at the definition position (zls' range starts at the identifier)
    let name = /^@?[A-Za-z_]\w*/.exec(lineText.slice(char))?.[0] ?? "";
    if (!IDENT.test(name)) name = tokenText;
    // a container LITERAL zls could not attribute to a declaration (a `const T = struct {…}`
    // inside a function body): the token names it
    const literalKw = /^(?:packed |extern )?(struct|enum|union|opaque|error)\b/.exec(lineText.slice(char))?.[1];
    if (literalKw !== undefined) name = tokenText;
    const flat = flatAt(doc, line, char, name);
    const chain = flat?.chain;
    const enclosingFn = chain === undefined ? innermostContaining(doc, line) : undefined;
    const hover = await hoverAt(doc, line, char);
    const decl = collapse(hover.decl);
    treeOf(doc);
    const declNode = declAt(doc, line, char);
    const local = chain === undefined;
    const id = symId(doc, chain, name, line, char, local);
    const container = chain !== undefined && chain.length >= 2 ? chain[chain.length - 2]?.name : undefined;
    const fqnTail = chain === undefined ? [name] : chain.map((c) => c.name);

    let kind: CodeIntelKind = "unknown";
    let sig: IntelSignature | undefined;
    let type: IntelTypeInfo | undefined;
    let declaredType: IntelTypeRef | undefined;
    let containerShape: CodeIntelTypeShape | undefined;
    let isContainer = false;
    let doclines: string[] = hover.doc;
    let exported = /^pub\b/.test(decl);
    let signature = decl;
    const dsKind = flat?.sym.kind;

    if (declNode?.kind === "fn" || /^(pub |inline |noinline |export |extern(?: "[^"]*")? )*fn\b/.test(decl)) {
      const fs = declNode?.kind === "fn" ? parseFn(declNode.node, container) : undefined;
      if (fs !== undefined) {
        sig = fs.sig;
        if (doclines.length === 0 && fs.doc.length > 0) doclines = trimDoc(fs.doc);
        exported = exported || (fs.sig.modifiers?.includes("pub") ?? false);
        kind = fs.sig.receiver !== undefined ? "method" : "function";
      } else {
        kind = /\b(self|this)\s*:/.test(decl.split(")")[0] ?? "") ? "method" : "function";
      }
    } else if (name.startsWith("@")) {
      kind = "function";
      sig = builtinSig(decl);
    } else if (dsKind === SK_FIELD || declNode?.kind === "field" || dsKind === SK_ENUM_MEMBER) {
      const parentShape = chain !== undefined && chain.length >= 2 ? shapeOfContainerText(doc, chain[chain.length - 2]) : undefined;
      kind = parentShape === "enum" || dsKind === SK_ENUM_MEMBER ? "constant" : "field";
      const fsd = declNode?.kind === "field" ? parseField(declNode.node) : undefined;
      const typeText = fsd?.type ?? hover.resolved ?? /^[A-Za-z_@"][\w"]*\s*:\s*(.+?)(?:\s*=\s*.*)?$/.exec(decl)?.[1];
      if (typeText !== undefined && typeText !== "") declaredType = { text: typeText };
      if (fsd !== undefined && fsd.doc.length > 0 && doclines.length === 0) doclines = trimDoc(fsd.doc);
      exported = true;
    } else if (declNode?.kind === "param" || (chain === undefined && /^[A-Za-z_]\w*\s*:/.test(decl))) {
      kind = "parameter";
      const typeText = hover.resolved ?? /^[A-Za-z_]\w*\s*:\s*(.+)$/.exec(decl)?.[1];
      if (typeText !== undefined && typeText !== "") declaredType = { text: typeText };
      exported = false;
    } else if (declNode?.kind === "var" || /^(pub )?(const|var)\b/.test(decl)) {
      const vs = declNode?.kind === "var" ? parseVar(declNode.node) : undefined;
      const isConst = vs?.isConst ?? /^(pub )?const\b/.test(decl);
      exported = exported || (vs?.pub ?? false);
      if (vs !== undefined && vs.doc.length > 0 && doclines.length === 0) doclines = trimDoc(vs.doc);
      const importM = /=\s*@import\("([^"]+)"\)\s*(\.[\w.]+)?\s*;?$/.exec(decl);
      if (vs?.shape !== undefined) {
        isContainer = true;
        containerShape = vs.shape;
        kind = vs.shape === "struct" ? "struct" : vs.shape === "enum" ? "enum" : "type";
        signature = `${exported ? "pub " : ""}const ${name} = ${vs.shapeText ?? vs.shape} {…}`;
      } else if (importM !== null && importM[2] === undefined) {
        kind = "module";
      } else if (hover.resolved === "type" || (isConst && /^[A-Z]/.test(name))) {
        kind = "type";
        const target = vs?.value !== undefined ? collapse(vs.value.text) : (/=\s*(.+?);?$/.exec(decl)?.[1] ?? "");
        type = { shape: "alias", underlying: { text: target }, members: [] };
      } else {
        kind = isConst ? "constant" : "variable";
        const typeText = vs?.type ?? hover.resolved;
        if (typeText !== undefined && typeText !== "" && typeText !== "type") declaredType = { text: typeText };
        if (vs?.value !== undefined) {
          signature = `${exported ? "pub " : ""}${isConst ? "const" : "var"} ${name}${vs.type !== undefined ? `: ${vs.type}` : ""} = ${collapse(vs.value.text).slice(0, 80)}`;
        }
      }
    } else if (declNode?.kind === "payload") {
      kind = "variable";
      if (hover.resolved !== undefined && hover.resolved !== "") declaredType = { text: hover.resolved };
    } else if (dsKind === SK_FUNCTION) {
      kind = "function";
    } else if (dsKind === SK_CONSTANT || dsKind === SK_VARIABLE) {
      kind = hover.resolved === "type" ? "type" : "constant";
    } else if (literalKw !== undefined) {
      kind = literalKw === "struct" ? "struct" : literalKw === "enum" ? "enum" : "type";
      signature = `${name} = ${literalKw} {…}`;
    }
    // a `const X = @import("f.zig")` / `= struct {…}` that zls resolves to a file-struct
    if (!isContainer && kind === "module" && hover.resolved === "type") {
      kind = "module";
    }

    const def = defOf(doc, line, doc.origin.where === "stdlib" ? fqnTail : fqnTail);
    const sym: IntelSymbol = {
      id,
      kind,
      name,
      ...(chain !== undefined && (chain.length > 1 || doc.origin.where === "stdlib")
        ? {
            qualifiedName:
              doc.origin.where === "stdlib" && doc.origin.module === "std"
                ? (stdFqn(doc.origin, fqnTail) ?? [doc.origin.fqn, ...fqnTail].join("."))
                : fqnTail.join("."),
          }
        : {}),
      signature,
      ...(doclines.length > 0 ? { doc: doclines } : {}),
      def,
      tier: "precise",
      exported,
      ...(sig === undefined ? {} : { sig }),
      ...(type === undefined ? {} : { type }),
      ...(declaredType === undefined ? {} : { declaredType }),
    };
    if (local && enclosingFn !== undefined) {
      // "parameter of <fn>" / "declared in <fn>": keep the enclosing name in qualifiedName
      sym.qualifiedName = `${enclosingFn.chain.map((c) => c.name).join(".")}.${name}`;
    }
    // `@import("builtin")` is GENERATED for the host target (os tag, link_libc, line
    // layout…): keep the declaration, never its host-specific value or position
    if (isGeneratedBuiltin(doc.origin)) neutraliseGeneratedBuiltin(sym);
    const b: Built = { id, sym, doc, line, char, links: hover.links, chain: chain ?? [], containerShape, isContainer, membersDone: false };
    built.set(key, b);
    byId.set(id, b);
    if (!local || !byLine.has(`${doc.abs}:${line}`)) byLine.set(`${doc.abs}:${line}`, b);
    stats.symbols++;
    // aliases (`const X = @import("f.zig")`, `= std.mem.Allocator`, `= @This()`):
    // where zls' definition of the alias name lands = the aliased container
    if (kind === "module" || (kind === "type" && type?.shape === "alias")) {
      if (/=\s*@This\(\)/.test(decl)) {
        b.aliasTarget = { abs: doc.abs, line: 0, char: 0 };
      } else {
        const td = performance.now();
        let def = await client
          .request<LspLocation | LspLocation[] | null>("textDocument/definition", { textDocument: { uri: fileUri(doc.abs) }, position: { line, character: char } })
          .catch(() => null);
        stats.ms.definition += performance.now() - td;
        if (Array.isArray(def)) def = def[0] ?? null;
        if (def !== null && def !== undefined && def.uri !== undefined) {
          const tAbs = uriToPath(def.uri);
          if (tAbs !== doc.abs || def.range.start.line !== line) {
            b.aliasTarget = { abs: tAbs, line: def.range.start.line, char: def.range.start.character };
          }
        }
      }
    }
    if (depth === 0) {
      for (const l of hover.links) {
        const ld = await openDoc(l.abs);
        if (ld === undefined) continue;
        const target = ld.flat.find((f) => f.sym.selectionRange.start.line === l.line - 1 && f.sym.name === l.name)
          ?? ld.flat.find((f) => f.sym.selectionRange.start.line === l.line - 1);
        if (target === undefined) {
          // file-struct link (`Allocator.zig#L1`): a whole-file container
          if (l.line === 1) await buildFileStruct(ld, l.name, depth + 1);
          continue;
        }
        await build(ld, target.sym.selectionRange.start.line, target.sym.selectionRange.start.character, target.sym.name, depth + 1);
      }
    }
    if (depth <= 1 && (isContainer || kind === "module" || (kind === "type" && type?.shape === "alias"))) {
      await buildMembers(b, depth);
    }
    return b;
  };

  /** A whole file used as a struct (`@import("mem/Allocator.zig")`): one
   *  symbol per file with its top-level decls as members. */
  const fileStructs = new Map<string, Built>();
  const buildFileStruct = async (doc: Doc, name: string, depth: number): Promise<Built> => {
    const known = fileStructs.get(doc.abs);
    if (known !== undefined) return known;
    const id = `zig:${doc.origin.path}#`;
    const moduleDoc = doc.lines.filter((l) => l.startsWith("//!")).map((l) => l.replace(/^\/\/! ?/, ""));
    const fields = doc.flat.filter((f) => f.depth === 0 && f.sym.kind === SK_FIELD);
    // a file with top-level fields is a struct (Allocator.zig); one without is a namespace,
    // which zls (and the truth oracle) call a module
    const shape: CodeIntelTypeShape = "struct";
    const fqnTail: string[] = [];
    const sym: IntelSymbol = {
      id,
      kind: fields.length > 0 ? "struct" : "module",
      name,
      ...(doc.origin.where === "stdlib" && doc.origin.module === "std"
        ? { qualifiedName: stdFqn(doc.origin, fqnTail) ?? doc.origin.fqn }
        : {}),
      signature: `${name} = struct {…} (${basename(doc.abs)})`,
      ...(moduleDoc.length > 0 ? { doc: trimDoc(moduleDoc) } : {}),
      def: defOf(doc, 0, fqnTail),
      tier: "precise",
      exported: true,
      type: { shape, members: [] },
    };
    const b: Built = { id, sym, doc, line: 0, char: 0, links: [], chain: [], containerShape: "struct", isContainer: true, membersDone: false };
    fileStructs.set(doc.abs, b);
    byId.set(id, b);
    byLine.set(`${doc.abs}:0`, b);
    stats.symbols++;
    if (depth <= 1) await buildMembersOf(b, doc.flat.filter((f) => f.depth === 0), depth);
    return b;
  };

  const shapeOfContainerText = (doc: Doc, s: DocumentSymbol | undefined): CodeIntelTypeShape | undefined => {
    if (s === undefined) return undefined;
    const b = byLine.get(`${doc.abs}:${s.selectionRange.start.line}`);
    if (b?.containerShape !== undefined) return b.containerShape;
    const text = doc.lines[s.selectionRange.start.line] ?? "";
    if (/=\s*(packed |extern )?struct\b/.test(text)) return "struct";
    if (/=\s*enum\b/.test(text)) return "enum";
    if (/=\s*union\b/.test(text)) return "union";
    if (/=\s*error\s*\{/.test(text)) return "enum";
    return undefined;
  };

  const buildMembers = async (b: Built, depth: number): Promise<void> => {
    if (b.membersDone) return;
    b.membersDone = true;
    let children: FlatSym[] = [];
    let host: Doc = b.doc;
    if (b.isContainer) {
      const self = b.doc.flat.find((f) => f.sym.selectionRange.start.line === b.line && f.sym.selectionRange.start.character === b.char);
      children = self === undefined ? [] : b.doc.flat.filter((f) => f.depth === self.depth + 1 && f.chain[self.depth] === self.sym);
    } else if (b.sym.kind === "module" || b.sym.type?.shape === "alias") {
      // `const X = @import("f.zig")` / `= std.mem.Allocator` / `= @This()`:
      // members of the aliased container (zls' definition of the alias, else
      // the hover link)
      const l0 = b.links[0];
      const at = b.aliasTarget ?? (l0 === undefined ? undefined : { abs: l0.abs, line: l0.line - 1, char: -1 });
      if (at === undefined) return;
      const ld = await openDoc(at.abs);
      if (ld === undefined) return;
      host = ld;
      const target =
        at.line === 0 && at.char === 0
          ? undefined
          : (ld.flat.find((f) => f.sym.selectionRange.start.line === at.line && (at.char < 0 || f.sym.selectionRange.start.character === at.char)) ??
            ld.flat.find((f) => f.sym.selectionRange.start.line === at.line));
      if (target === undefined) {
        // a whole file (file-struct): its top-level declarations
        children = ld.flat.filter((f) => f.depth === 0);
        const fsB = await buildFileStruct(ld, basename(ld.abs).replace(/\.zig$/, ""), depth + 1);
        if (b.sym.type?.underlying !== undefined) b.sym.type.underlying.symbol = fsB.id;
        if (b.sym.kind === "type") b.sym.type = { shape: "struct", underlying: b.sym.type?.underlying, members: [] };
      } else {
        const tb = await build(ld, target.sym.selectionRange.start.line, target.sym.selectionRange.start.character, target.sym.name, depth + 1);
        if (tb === undefined) return;
        if (b.sym.type?.underlying !== undefined) b.sym.type.underlying.symbol = tb.id;
        if (tb.isContainer) {
          children = ld.flat.filter((f) => f.depth === target.depth + 1 && f.chain[target.depth] === target.sym);
          if (b.sym.kind === "type") b.sym.type = { shape: tb.containerShape ?? "struct", underlying: b.sym.type?.underlying, members: [] };
        } else if (tb.sym.type !== undefined && tb.membersDone) {
          // alias of an alias (std.heap.ArenaAllocator → heap.zig alias → file): copy the resolved members
          b.sym.type = { ...tb.sym.type, ...(b.sym.type?.underlying === undefined ? {} : { underlying: b.sym.type.underlying }) };
          return;
        } else {
          return;
        }
      }
      if (b.sym.kind === "module") b.sym.type = { shape: "struct", members: [] };
    }
    await buildMembersOf(b, children, depth, host);
  };

  const buildMembersOf = async (b: Built, children: FlatSym[], depth: number, host?: Doc): Promise<void> => {
    const doc = host ?? b.doc;
    const parentShape = b.containerShape ?? b.sym.type?.shape;
    const members: IntelMember[] = [];
    const usable = children.filter((c) => c.sym.kind !== SK_METHOD && IDENT.test(c.sym.name));
    for (const c of usable) {
      const s = c.sym;
      const mb = await build(doc, s.selectionRange.start.line, s.selectionRange.start.character, s.name, depth + 1);
      if (mb === undefined) continue;
      const ms = mb.sym;
      let mkind: CodeIntelMemberKind = "field";
      if (s.kind === SK_FIELD) mkind = parentShape === "enum" || ms.kind === "constant" ? "variant" : "field";
      else if (s.kind === SK_ENUM_MEMBER) mkind = "variant";
      else if (s.kind === SK_FUNCTION || ms.kind === "function" || ms.kind === "method") mkind = "method";
      else if (ms.kind === "type" || ms.kind === "struct" || ms.kind === "enum" || ms.kind === "module") mkind = "type";
      else mkind = "constant";
      const member: IntelMember = {
        name: s.name,
        kind: mkind,
        ...(ms.declaredType === undefined ? {} : { type: ms.declaredType }),
        ...(ms.sig === undefined ? {} : { sig: ms.sig }),
        ...(mkind === "method" && ms.sig === undefined ? { sigText: ms.signature.slice(0, 200) } : {}),
        ...(ms.doc !== undefined && ms.doc[0] !== undefined ? { doc: ms.doc[0] } : {}),
        symbol: ms.id,
        exported: ms.exported === true,
        ...(mkind === "method" && ms.kind === "function" ? { static: true } : {}),
      };
      // non-pub decls of a stdlib/external container are not reachable from
      // the corpus: not "what the type offers" (fields always are)
      if (doc.origin.where !== "corpus" && s.kind !== SK_FIELD && s.kind !== SK_ENUM_MEMBER && ms.exported !== true) continue;
      // a type function with several `struct {…}` returns (comptime branches) lists each branch's
      // fields as children of the same declaration: keep the first of a name
      if (members.some((m) => m.name === s.name)) continue;
      members.push(member);
      stats.members++;
    }
    if (members.length === 0 && b.sym.type === undefined && !b.isContainer) return;
    const shape: CodeIntelTypeShape = b.sym.type?.shape ?? b.containerShape ?? "struct";
    b.sym.type = {
      shape,
      ...(b.sym.type?.underlying === undefined ? {} : { underlying: b.sym.type.underlying }),
      members,
      memberTotal: members.length,
    };
    if (b.sym.kind === "type" && shape !== "alias") {
      b.sym.kind = shape === "struct" ? "struct" : shape === "enum" ? "enum" : "type";
    }
  };

  /* ---- builtins ---- */
  const builtins = new Map<string, Built>();
  const builtinSym = async (doc: Doc, line: number, char: number, name: string): Promise<Built> => {
    const known = builtins.get(name);
    if (known !== undefined) return known;
    const hover = await hoverAt(doc, line, char);
    const decl = collapse(hover.decl);
    const id = `zig:builtin#${name}`;
    const sym: IntelSymbol = {
      id,
      kind: "function",
      name,
      signature: decl.length > 0 ? decl : name,
      ...(hover.doc.length > 0 ? { doc: hover.doc } : {}),
      def: {
        where: "stdlib",
        path: "builtin",
        pkg: "builtin",
        module: "builtin",
        version: opts.zigVersion,
        url: `https://ziglang.org/documentation/${opts.zigVersion}/#${name.slice(1)}`,
      },
      tier: "precise",
      exported: true,
      ...(decl.startsWith("@") ? { sig: builtinSig(decl) } : {}),
    };
    const b: Built = { id, sym, doc, line, char, links: [], chain: [], isContainer: false, membersDone: true };
    builtins.set(name, b);
    byId.set(id, b);
    stats.symbols++;
    return b;
  };

  /** generated-`builtin` bindings per file, scanned once (N4) */
  const builtinBindings = new Map<string, Set<string>>();
  const bindingsOf = (doc: Doc): Set<string> => {
    let s = builtinBindings.get(doc.abs);
    if (s === undefined) {
      s = generatedBuiltinBindings(doc.text);
      builtinBindings.set(doc.abs, s);
    }
    return s;
  };

  const adoptTarget = (alias: Built, target: Built): void => {
    // N4: the resolution is the ingest host's answer when this declaration's own
    // value comes from the compiler-generated `builtin`. (A target that IS in
    // that file needs no guard: `build()` neutralises every generated-builtin
    // symbol as it is created, so adopting one carries no host answer — and
    // guarding it anyway changed 30 of the 33 shipped zig sidecars and dropped
    // 67 shared records, measured, for nothing.)
    const hostDependent = initialisedFromGeneratedBuiltin(
      alias.sym.signature,
      bindingsOf(alias.doc),
    );
    if (!adoptTargetSymbol(alias.sym, target.sym, alias.doc.origin, hostDependent)) return;
    if (alias.links.length === 0) alias.links = target.links;
    alias.membersDone = true;
  };

  /** The declaration the reader typed (textDocument/declaration stops at an alias)
   *  when zls' definition resolved THROUGH it; the target otherwise. */
  const resolveAlias = async (abs: string, line: number, ch: number, text: string, defAbs: string, defStart: LspPos, target: Built): Promise<Built> => {
    const td2 = performance.now();
    let decl = await client
      .request<LspLocation | LspLocation[] | null>("textDocument/declaration", { textDocument: { uri: fileUri(abs) }, position: { line, character: ch } })
      .catch(() => null);
    stats.ms.definition += performance.now() - td2;
    if (Array.isArray(decl)) decl = decl[0] ?? null;
    if (decl === null || decl === undefined || decl.uri === undefined) return target;
    const dAbs = uriToPath(decl.uri);
    const same = dAbs === defAbs && decl.range.start.line === defStart.line && decl.range.start.character === defStart.character;
    if (same) return target;
    const dDoc = await openDoc(dAbs);
    const alias = dDoc === undefined ? undefined : await build(dDoc, decl.range.start.line, decl.range.start.character, text, 0);
    if (alias === undefined || alias.sym.name !== text) return target;
    adoptTarget(alias, target);
    return alias;
  };

  /* ---- per corpus file ---- */
  const rawFiles: ZigRawFile[] = [];
  // Readiness gate: zls resolves `@import("<pkg>")` only once its build runner has
  // configured build.zig (compiled on first use, asynchronously); a request that
  // arrives earlier resolves nothing — and which requests arrive earlier depends on
  // the host's cache state. Wait until the first package import resolves.
  if (opts.packages.length > 0) {
    const t = performance.now();
    let probe: { abs: string; line: number; ch: number; pkg: string } | undefined;
    for (const rel of files) {
      const text = readFileSync(join(root, rel), "utf8").split("\n");
      for (let i = 0; i < text.length && probe === undefined; i++) {
        for (const p of opts.packages) {
          const idx = (text[i] ?? "").indexOf(`@import("${p.name}")`);
          if (idx >= 0) {
            probe = { abs: join(root, rel), line: i, ch: idx + 9, pkg: p.name };
            break;
          }
        }
      }
      if (probe !== undefined) break;
    }
    let ready = false;
    if (probe !== undefined && (await openDoc(probe.abs)) !== undefined) {
      const deadline = t + 180_000;
      while (!ready && performance.now() < deadline) {
        let def = await client
          .request<LspLocation | LspLocation[] | null>("textDocument/definition", { textDocument: { uri: fileUri(probe.abs) }, position: { line: probe.line, character: probe.ch } })
          .catch(() => null);
        if (Array.isArray(def)) def = def[0] ?? null;
        ready = def !== null && def !== undefined && def.uri !== undefined && uriToPath(def.uri) !== probe.abs;
        if (!ready) await new Promise((r) => setTimeout(r, 500));
      }
    }
    opts.log(`[zigintel] build runner ${ready ? "ready" : "NOT ready (packages resolve as unknown)"} after ${Math.round(performance.now() - t)} ms${probe === undefined ? " (no @import of a package found)" : ` (probe @import("${probe.pkg}"))`}`);
  }
  for (const rel of files) {
    const abs = join(root, rel);
    const doc = await openDoc(abs);
    if (doc === undefined) {
      opts.log(`[zigintel] ${rel}: not readable — skipped`);
      continue;
    }
    stats.files++;
    treeOf(doc);
    const t = performance.now();
    const st = await client
      .request<{ data: number[] } | null>("textDocument/semanticTokens/full", { textDocument: { uri: fileUri(abs) } })
      .catch(() => null);
    stats.ms.tokens += performance.now() - t;
    const data = st?.data ?? [];
    const occurrences: IntelOccurrence[] = [];
    let line = 0;
    let ch = 0;
    for (let i = 0; i + 4 < data.length; i += 5) {
      const dl = data[i] ?? 0;
      const dc = data[i + 1] ?? 0;
      const len = data[i + 2] ?? 0;
      const tt = legend.tokenTypes[data[i + 3] ?? 0] ?? "";
      const mods = data[i + 4] ?? 0;
      if (dl > 0) {
        line += dl;
        ch = dc;
      } else {
        ch += dc;
      }
      stats.tokens++;
      if (!ID_TYPES.has(tt)) continue;
      const text = (doc.lines[line] ?? "").slice(ch, ch + len);
      if (!IDENT.test(text)) continue;
      stats.identifierTokens++;
      const isDecl = DECL_MOD >= 0 && (mods & (1 << DECL_MOD)) !== 0;
      const after = (doc.lines[line] ?? "").slice(ch + len).trimStart();
      let target: Built | undefined;
      if (tt === "builtin" || text.startsWith("@")) {
        target = await builtinSym(doc, line, ch, text);
      } else {
        const td = performance.now();
        let def = await client
          .request<LspLocation | LspLocation[] | null>("textDocument/definition", { textDocument: { uri: fileUri(abs) }, position: { line, character: ch } })
          .catch(() => null);
        stats.ms.definition += performance.now() - td;
        if (Array.isArray(def)) def = def[0] ?? null;
        const defUri = def?.uri;
        if (def === null || def === undefined || defUri === undefined) {
          stats.unresolved++;
          continue;
        }
        stats.definitions++;
        const defAbs = uriToPath(defUri);
        const defDoc = await openDoc(defAbs);
        if (defDoc === undefined) {
          stats.unresolved++;
          continue;
        }
        target = await build(defDoc, def.range.start.line, def.range.start.character, text, 0);
        // zls' definition resolves THROUGH aliases (`pub const expectString = std.testing.expectEqualStrings`,
        // `const ws = @import("websocket")`): when the resolved name is not what the reader typed, the
        // symbol is the alias declaration (textDocument/declaration stops there) carrying the target's
        // structure and origin
        if (target !== undefined && target.sym.name !== text) {
          target = await resolveAlias(abs, line, ch, text, defAbs, def.range.start, target);
        }
      }
      if (target === undefined) {
        stats.unresolved++;
        continue;
      }
      const k = target.sym.kind;
      let role: CodeIntelRole;
      if (isDecl) role = "def";
      else if (tt === "builtin") role = text === "@import" ? "import" : "call";
      else if (k === "function" || k === "method") role = after.startsWith("(") ? "call" : "ref";
      else if (k === "field") role = "field";
      else if (k === "module" || target.id.endsWith("#")) role = "ref"; // module / file-struct used as a namespace
      else if (TYPE_TOKENS.has(tt) || k === "struct" || k === "enum" || k === "type") role = "type";
      else if (target.id.startsWith("local:")) role = "local";
      else role = "ref";
      occurrences.push({ line, col: ch, length: len, symbolId: target.id, role });
    }
    // enclosing: functions + containers of this file (documentSymbol ranges)
    const enclosing: IntelEnclosing[] = [];
    for (const f of doc.flat) {
      const s = f.sym;
      const isFn = s.kind === SK_FUNCTION;
      const isCont = s.kind === SK_CONSTANT && (s.children?.length ?? 0) > 0;
      if (!isFn && !isCont) continue;
      if (s.range.end.line <= s.range.start.line) continue;
      const b = await build(doc, s.selectionRange.start.line, s.selectionRange.start.character, s.name, 1);
      if (b === undefined) continue;
      enclosing.push({ line: s.range.start.line, endLine: s.range.end.line, symbolId: b.id });
    }
    occurrences.sort((a, b) => a.line - b.line || a.col - b.col);
    rawFiles.push({ path: rel, occurrences, enclosing });
    opts.log(`[zigintel] ${rel}: ${occurrences.length} occurrence(s), ${enclosing.length} enclosing, ${stats.symbols} symbol(s) so far`);
  }

  /* ---- resolve type refs by (path, line) ---- */
  const resolveRef = (b: Built, ref: IntelTypeRef | undefined): void => {
    if (ref === undefined || ref.symbol !== undefined) return;
    const head = headIdent(ref.text);
    if (head === undefined) return;
    const l = b.links.find((x) => x.name === head);
    if (l === undefined) {
      // same-file container by name (no hover link): nested decl in the chain
      const own = b.doc.flat.find((f) => f.sym.name === head && (f.sym.kind === SK_CONSTANT));
      if (own !== undefined) {
        const t = byLine.get(`${b.doc.abs}:${own.sym.selectionRange.start.line}`);
        if (t !== undefined) {
          ref.symbol = t.id;
          stats.linksResolved++;
          return;
        }
      }
      return;
    }
    const t = byLine.get(`${l.abs}:${l.line - 1}`) ?? (l.line === 1 ? fileStructs.get(l.abs) : undefined);
    if (t === undefined) {
      stats.linksUnresolved++;
      return;
    }
    ref.symbol = t.id;
    stats.linksResolved++;
  };
  for (const b of byId.values()) {
    const s = b.sym;
    resolveRef(b, s.declaredType);
    if (s.sig !== undefined) {
      resolveRef(b, s.sig.receiver?.type);
      for (const p of s.sig.params) resolveRef(b, p.type);
      for (const p of s.sig.returns) resolveRef(b, p.type);
    }
    if (s.type !== undefined) {
      resolveRef(b, s.type.underlying);
      for (const m of s.type.members) {
        const mb = m.symbol === undefined ? undefined : byId.get(m.symbol);
        if (mb === undefined) continue;
        // members carry copies: resolve against the member's own links
        resolveRef(mb, m.type);
        if (m.sig !== undefined) {
          resolveRef(mb, m.sig.receiver?.type);
          for (const p of m.sig.params) resolveRef(mb, p.type);
          for (const p of m.sig.returns) resolveRef(mb, p.type);
        }
      }
    }
  }
  // drop `parts`/`symbol` that point nowhere; fix key order for determinism
  const symbols: Record<string, IntelSymbol> = {};
  for (const id of [...byId.keys()].sort()) {
    const b = byId.get(id);
    if (b === undefined) continue;
    symbols[id] = b.sym;
  }

  await client.close();
  stats.ms.total = performance.now() - t0;
  for (const k of Object.keys(stats.ms) as (keyof ZigIntelStats["ms"])[]) stats.ms[k] = Math.round(stats.ms[k]);
  return { tool: opts.tool, zig: opts.zigVersion, zls: opts.zlsVersion, files: rawFiles, symbols, stats };
}

/** `@import(comptime target: []const u8) anytype` → structured sig via the grammar */
function builtinSig(decl: string): IntelSignature | undefined {
  const m = /^@([A-Za-z_]\w*)\((.*)\)\s*(.*)$/.exec(decl);
  if (m === null) return undefined;
  const snippet = `fn ${m[1] ?? "b"}(${m[2] ?? ""}) ${m[3] === "" ? "void" : (m[3] ?? "void")} {}`;
  try {
    const tree = parseFile("zig", snippet);
    const fn = tree.rootNode.namedChildren.find((n) => n !== null && n.type === "function_declaration");
    if (fn === undefined || fn === null) return undefined;
    const fs = parseFn(fn, undefined);
    if (fs.sig.receiver !== undefined) {
      fs.sig.params.unshift(fs.sig.receiver);
      delete fs.sig.receiver;
    }
    return fs.sig;
  } catch {
    return undefined;
  }
}

/* --------------------------- build.zig.zon -------------------------------- */

/** Packages declared in a clone's build.zig.zon (regex reader; the manifest
 *  is the lock: url + content hash). Permalinks for GitHub archive / git+https URLs. */
export function readZonPackages(root: string): ZigPackage[] {
  const zon = join(root, "build.zig.zon");
  if (!existsSync(zon)) return [];
  // strip `// …` comments but not the `//` of `https://` urls
  const text = readFileSync(zon, "utf8").replace(/(^|\s)\/\/[^\n]*/g, "$1");
  const out: ZigPackage[] = [];
  const re = /\.(?:@"([^"]+)"|([A-Za-z_]\w*))\s*=\s*\.\{([^{}]*)\}/g;
  let m: RegExpExecArray | null;
  while ((m = re.exec(text)) !== null) {
    const name = m[1] ?? m[2] ?? "";
    const body = m[3] ?? "";
    const url = /\.url\s*=\s*"([^"]+)"/.exec(body)?.[1];
    const hash = /\.hash\s*=\s*"([^"]+)"/.exec(body)?.[1];
    if (hash === undefined) continue;
    const dm = PKG_DIR.exec(hash);
    const version = dm?.[2] ?? "";
    let permalink: string | undefined;
    if (url !== undefined) {
      const gh = /^(?:git\+)?https:\/\/github\.com\/([^/]+)\/([^/#]+?)(?:\.git)?(?:\/archive\/([0-9a-f]{7,40})(?:\.tar\.gz|\.zip)?|#([0-9a-f]{7,40}))?$/.exec(url);
      if (gh !== null) {
        const sha = gh[3] ?? gh[4];
        if (sha !== undefined) permalink = `https://github.com/${gh[1]}/${gh[2]}/blob/${sha}`;
      }
    }
    out.push({ name: dm?.[1] ?? name, version, dir: hash, ...(url === undefined ? {} : { url }), ...(permalink === undefined ? {} : { permalink }) });
  }
  return out.sort((a, b) => (a.dir < b.dir ? -1 : 1));
}

/* ---------------------------------- CLI ---------------------------------- */

const isMain = process.argv[1] !== undefined && resolve(process.argv[1]) === fileURLToPath(import.meta.url);
async function main(): Promise<void> {
  const argv = process.argv.slice(2);
  const arg = (n: string, d?: string): string | undefined => {
    const i = argv.indexOf(`--${n}`);
    return i >= 0 ? argv[i + 1] : d;
  };
  const root = resolve(arg("root") ?? ".");
  const filesList = arg("files");
  const corpusDir = arg("files-from-corpus");
  let files: string[] = [];
  if (filesList !== undefined) {
    files = readFileSync(filesList, "utf8").split("\n").map((l) => l.trim()).filter((l) => l.length > 0);
  } else if (corpusDir !== undefined) {
    for (const n of readdirSync(join(corpusDir, "files")).sort()) {
      if (!n.endsWith(".json") || n.endsWith(".intel.json")) continue;
      const j = JSON.parse(readFileSync(join(corpusDir, "files", n), "utf8")) as { original?: { path?: string } };
      if (j.original?.path !== undefined) files.push(j.original.path);
    }
  } else {
    throw new Error("--files <list> or --files-from-corpus <dir> required");
  }
  const zig = resolve(arg("zig") ?? "zig");
  const zigLib = arg("zig-lib") ?? join(dirname(zig), "lib");
  const zls = resolve(arg("zls") ?? "zls");
  const { execFileSync } = await import("node:child_process");
  const zigVersion = arg("zig-version") ?? execFileSync(zig, ["version"], { encoding: "utf8" }).trim();
  const zlsVersion = arg("zls-version") ?? execFileSync(zls, ["--version"], { encoding: "utf8" }).trim();
  const slug = arg("slug") ?? basename(root);
  const env: Record<string, string> = {};
  for (const [k, v] of Object.entries(process.env)) if (v !== undefined) env[k] = v;
  const out = await runZigIntel({
    root,
    slug,
    files,
    zig,
    zigLib,
    zigVersion,
    zls,
    zlsVersion,
    zlsCache: arg("zls-cache") ?? join(dirname(zls), "zls-cache"),
    env,
    packages: readZonPackages(root),
    log: (s) => process.stderr.write(`${s}\n`),
    tool: arg("tool") ?? `zls ${zlsVersion} / zig ${zigVersion} / tree-sitter-zig 1.1.2 (6479aa1)`,
  });
  const outPath = arg("out");
  const json = `${JSON.stringify(out, null, 0)}\n`;
  if (outPath === undefined) process.stdout.write(json);
  else writeFileSync(outPath, json);
  process.stderr.write(`${JSON.stringify(out.stats)}\n`);
}
if (isMain) {
  main().catch((e: unknown) => {
    process.stderr.write(`${String(e instanceof Error ? e.stack ?? e.message : e)}\n`);
    process.exit(1);
  });
}
