// SPDX-License-Identifier: AGPL-3.0-only
/**
 * swiftintel — the Swift source-set driver (plan v3 §2, research report
 * `research/swift.md` §3–§4). Standalone program: it talks to the Swift
 * TOOLCHAIN (three binaries, no third-party indexer) and writes ONE
 * `IntelRecords` JSON document that the TypeScript adapter (`index.ts`) hands
 * to the shared join. Runnable on its own:
 *
 *   tsx swiftintel.ts --clone <dir> --out records.json [--files list.txt]
 *                     [--work <dir>] [--curation <dir>] [--jobs 4] [--quiet]
 *
 * Sources (all deterministic, all pinned by `tools.lock.json`):
 *  1. `swift package describe --type json` + `Package.resolved` +
 *     `.build/workspace-state.json` — module ↔ path ↔ package identity/version.
 *  2. `swift-symbolgraph-extract` (SymbolKit 0.6.0) per module: structured
 *     signatures (`functionSignature` + `declarationFragments`), generics,
 *     doc comments, access levels, `memberOf`/`conformsTo`/`inheritsFrom`
 *     relationships and definition locations — for the corpus modules
 *     (`-minimum-access-level private`), every dependency module and every
 *     referenced toolchain/SDK module (`public`, cached per toolchain under
 *     `$INTEL_TOOLS/swift/symbolgraphs/`).
 *  3. `sourcekit-lsp` `textDocument/symbolInfo` at every identifier segment of
 *     every served line (USR + LSP kind + `systemModule` + isSystem),
 *     `textDocument/hover` for the symbols no graph describes (locals,
 *     parameters, generic parameters) and `textDocument/documentSymbol` for
 *     `enclosing` ranges.
 *
 * The USR (`s:…`) is the canonical symbol id — all three sources agree on it,
 * so the join is by id and (line, col) is only used to place occurrences.
 *
 * Determinism rules honoured here: symbol-graph `relationships[]` come back in
 * a different order per run (sorted before use); every `file://` URI is
 * relativised to the clone / `<identity>@<version>` / `$TOOLCHAIN` / `$SDK`;
 * no timestamps, no absolute paths, no host names reach the output; every map
 * is serialised in sorted key order.
 */
import { execFile as execFileCb, execFileSync } from "node:child_process";
import { existsSync, mkdirSync, readdirSync, readFileSync } from "node:fs";
import { writeFile } from "node:fs/promises";
import { dirname, join, relative, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { promisify } from "node:util";
import type {
  CodeIntelKind,
  CodeIntelMemberKind,
  CodeIntelRole,
  CodeIntelTypeShape,
} from "@monkeytype/schemas/codebases";
import { initTokenizer, tokenize } from "../../../tokenize";
import { segmentNamesSymbol } from "../../check";
import { MAX_SIGNATURE_CHARS } from "../../join";
import {
  closeDocument,
  fileUri,
  hoverText,
  LspClient,
  openDocument,
  type LspHover,
} from "../../lsp";
import type {
  IntelMember,
  IntelParam,
  IntelSignature,
  IntelSymbol,
  IntelTypeInfo,
  IntelTypeRef,
} from "../../types";
import { readToolsLock, type ToolLockRow } from "../tools";

const execFile = promisify(execFileCb);
const HERE = dirname(fileURLToPath(import.meta.url));
const LOCK = join(HERE, "tools.lock.json");

/* --------------------------------- output -------------------------------- */

export type SwiftIntelOccurrence = {
  line: number;
  col: number;
  length: number;
  symbolId: string;
  role: CodeIntelRole;
};
export type SwiftIntelEnclosing = {
  line: number;
  endLine: number;
  symbolId: string;
};
export type SwiftIntelFile = {
  occurrences: SwiftIntelOccurrence[];
  enclosing: SwiftIntelEnclosing[];
};
/** What the adapter reads (and what a human can diff). */
export type SwiftIntelDoc = {
  version: 1;
  tool: string;
  toolchain: {
    swift: string;
    triple: string;
    sdk?: string;
    sdkVersion?: string;
  };
  /** repo-relative path → records */
  files: Record<string, SwiftIntelFile>;
  /** USR → symbol (every id any file references, plus one level of types) */
  symbols: Record<string, IntelSymbol>;
  stats: Record<string, number>;
};

/* ------------------------------ symbol graph ----------------------------- */

type SgFragment = {
  kind: string;
  spelling: string;
  preciseIdentifier?: string;
};
type SgParameter = {
  name?: string;
  internalName?: string;
  declarationFragments?: SgFragment[];
};
type SgSymbol = {
  kind: { identifier: string; displayName?: string };
  identifier: { precise: string; interfaceLanguage?: string };
  pathComponents: string[];
  names: { title: string; subHeading?: SgFragment[] };
  declarationFragments?: SgFragment[];
  functionSignature?: { parameters?: SgParameter[]; returns?: SgFragment[] };
  docComment?: { module?: string; uri?: string; lines: { text: string }[] };
  accessLevel?: string;
  location?: { uri: string; position: { line: number; character: number } };
  swiftGenerics?: {
    parameters?: { name: string; index: number; depth: number }[];
    constraints?: {
      kind: string;
      lhs: string;
      rhs: string;
      rhsPrecise?: string;
    }[];
  };
  swiftExtension?: {
    extendedModule?: string;
    typeKind?: string;
    constraints?: { kind: string; lhs: string; rhs: string; rhsPrecise?: string }[];
  };
};
type SgRelationship = {
  kind: string;
  source: string;
  target: string;
  targetFallback?: string;
};
type SymbolGraph = {
  metadata: { formatVersion: { major: number; minor: number; patch: number } };
  module: { name: string };
  symbols: SgSymbol[];
  relationships: SgRelationship[];
};

/** A symbol-graph record plus the module whose graph carried it. */
type GraphEntry = { sym: SgSymbol; module: string };

/** How much a record tells us — the richer record of a duplicated USR wins. */
function richness(s: SgSymbol): number {
  return (
    (s.location === undefined ? 0 : 4) +
    (s.docComment === undefined ? 0 : 2) +
    (s.functionSignature === undefined ? 0 : 1) +
    Math.min((s.declarationFragments ?? []).length, 8) / 16
  );
}

/* --------------------------------- kinds --------------------------------- */

const KIND_BY_SG: Record<string, CodeIntelKind> = {
  "swift.struct": "struct",
  "swift.class": "class",
  "swift.actor": "class",
  "swift.enum": "enum",
  "swift.protocol": "interface",
  "swift.typealias": "type",
  "swift.associatedtype": "type",
  "swift.generic.parameter": "type",
  "swift.enum.case": "constant",
  "swift.func": "function",
  "swift.func.op": "function",
  "swift.method": "method",
  "swift.type.method": "method",
  "swift.init": "method",
  "swift.deinit": "method",
  "swift.subscript": "method",
  "swift.macro": "function",
  "swift.property": "field",
  "swift.type.property": "field",
  "swift.var": "variable",
  "swift.extension": "type",
  "swift.module": "module",
};

const SHAPE_BY_SG: Record<string, CodeIntelTypeShape> = {
  "swift.struct": "struct",
  "swift.class": "class",
  "swift.actor": "class",
  "swift.enum": "enum",
  "swift.protocol": "protocol",
  "swift.typealias": "alias",
  "swift.associatedtype": "alias",
  "swift.extension": "other",
};

const MEMBER_KIND_BY_SG: Record<string, CodeIntelMemberKind> = {
  "swift.property": "property",
  "swift.type.property": "property",
  "swift.var": "field",
  "swift.enum.case": "variant",
  "swift.method": "method",
  "swift.type.method": "method",
  "swift.func": "method",
  "swift.func.op": "method",
  "swift.init": "constructor",
  "swift.deinit": "method",
  "swift.subscript": "method",
  "swift.struct": "type",
  "swift.class": "type",
  "swift.actor": "type",
  "swift.enum": "type",
  "swift.protocol": "type",
  "swift.typealias": "type",
  "swift.associatedtype": "type",
  "swift.macro": "method",
};

const TYPE_KINDS = new Set([
  "swift.struct",
  "swift.class",
  "swift.actor",
  "swift.enum",
  "swift.protocol",
  "swift.typealias",
  "swift.associatedtype",
  "swift.extension",
]);

/** Modules that ship with the compiler (versioned by the toolchain, not the SDK). */
const TOOLCHAIN_MODULES = new Set([
  "Swift",
  "_Concurrency",
  "_StringProcessing",
  "_Differentiation",
  "Builtin",
  "Distributed",
  "Observation",
  "Synchronization",
  "SwiftOnoneSupport",
  "RegexBuilder",
  "Cxx",
]);

/** LSP SymbolKind → the contract's kinds (sourcekit-lsp answers `symbolInfo`
 *  for symbols no symbol graph describes: implicit member expressions,
 *  modules, macro-expanded declarations). */
const KIND_BY_LSP: Record<number, CodeIntelKind> = {
  2: "module",
  3: "module",
  4: "package",
  5: "class",
  6: "method",
  7: "field",
  8: "field",
  9: "method",
  10: "enum",
  11: "interface",
  12: "function",
  13: "variable",
  14: "constant",
  22: "constant",
  23: "struct",
  26: "type",
};

/* -------------------------------- helpers -------------------------------- */

/** id of a Swift MODULE (modules have no USR). */
export const MODULE_ID_PREFIX = "swift-module:";

const isIdentifier = (s: string): boolean => /^[A-Za-z_][A-Za-z0-9_]*$/.test(s);

const SEGMENT_TOKEN_TYPES = new Set(["variable", "type", "function", "constant"]);

/** A local/parameter/generic USR (`…F1iL_AHvp`, `…10upperBoundL_AFQzvp`). */
export function isLocalUsr(usr: string): boolean {
  return /L_[A-Za-z0-9_]*$/.test(usr);
}

/**
 * An LSP call fails for two very different reasons: the server ANSWERED with
 * an error (deterministic — the same build always answers the same way), or
 * the transport died (a crash, a wedged server, a timeout — a property of the
 * machine, not of the code). Only the first may be swallowed; the second must
 * abort the file so `runLsp` retries it on a fresh server, otherwise the
 * artefact silently depends on how loaded the host was.
 */
function rethrowIfServerGone(e: unknown): void {
  const msg = String(e);
  if (/exited|client closed|timed out|EPIPE|ECONNRESET|write after end/i.test(msg)) {
    throw e instanceof Error ? e : new Error(msg);
  }
}

function sortedKeys<T>(o: Map<string, T>): string[] {
  return [...o.keys()].sort();
}

function fragmentsText(frags: readonly SgFragment[] | undefined): string {
  return (frags ?? []).map((f) => f.spelling).join("");
}

/** Whitespace-collapsed one-liner. */
function oneLine(s: string): string {
  return s.replace(/\s+/g, " ").trim();
}

/* ------------------------- doc-comment parsing --------------------------- */

export type ParsedDoc = {
  lines: string[];
  params: Map<string, string>;
  returns?: string;
  throws?: string;
};

/**
 * Split a Swift doc comment into prose + the `- Parameter x:` /
 * `- Parameters:` / `- Returns:` / `- Throws:` sections (swift-markdown's
 * rules: a top-level list item whose first word is the keyword).
 */
export function parseDocComment(lines: readonly string[]): ParsedDoc {
  const prose: string[] = [];
  const params = new Map<string, string>();
  let returns: string | undefined;
  let thrown: string | undefined;
  let mode: "prose" | "parameters" = "prose";
  let sink: string[] | undefined;
  let sinkKey: string | undefined;
  const flush = (): void => {
    if (sink !== undefined && sinkKey !== undefined) {
      const text = oneLine(sink.join(" "));
      if (text !== "") {
        if (sinkKey === "@returns") {
          returns = text;
        } else if (sinkKey === "@throws") {
          thrown = text;
        } else {
          params.set(sinkKey, text);
        }
      }
    }
    sink = undefined;
    sinkKey = undefined;
  };
  for (const raw of lines) {
    const line = raw.replace(/\s+$/, "");
    const trimmed = line.trim();
    const item = /^[-*+]\s+(.*)$/.exec(trimmed);
    if (item !== null) {
      const body = item[1] ?? "";
      const pluralHead = /^Parameters\s*:\s*(.*)$/.exec(body);
      if (pluralHead !== null) {
        flush();
        mode = "parameters";
        continue;
      }
      const single = /^Parameter\s+([A-Za-z_][A-Za-z0-9_]*)\s*:\s*(.*)$/.exec(body);
      if (single !== null) {
        flush();
        mode = "prose";
        sinkKey = single[1] ?? "";
        sink = [single[2] ?? ""];
        continue;
      }
      const ret = /^Returns\s*:\s*(.*)$/.exec(body);
      if (ret !== null) {
        flush();
        mode = "prose";
        sinkKey = "@returns";
        sink = [ret[1] ?? ""];
        continue;
      }
      const thr = /^Throws\s*:\s*(.*)$/.exec(body);
      if (thr !== null) {
        flush();
        mode = "prose";
        sinkKey = "@throws";
        sink = [thr[1] ?? ""];
        continue;
      }
      if (mode === "parameters") {
        const entry = /^([A-Za-z_][A-Za-z0-9_]*)\s*:\s*(.*)$/.exec(body);
        if (entry !== null) {
          flush();
          sinkKey = entry[1] ?? "";
          sink = [entry[2] ?? ""];
          continue;
        }
      }
      // an unrelated bullet ends any section
      flush();
      mode = "prose";
      prose.push(line);
      continue;
    }
    if (sink !== undefined && trimmed !== "") {
      sink.push(trimmed);
      continue;
    }
    if (trimmed === "") {
      flush();
      if (mode === "parameters") {
        mode = "prose";
      }
      prose.push("");
      continue;
    }
    if (mode === "parameters") {
      // a non-list line inside a `- Parameters:` block ends it
      mode = "prose";
    }
    prose.push(line);
  }
  flush();
  const out: ParsedDoc = { lines: prose, params };
  if (returns !== undefined) {
    out.returns = returns;
  }
  if (thrown !== undefined) {
    out.throws = thrown;
  }
  return out;
}

/* ----------------------------- signature build --------------------------- */

/** `Range<Base.Index>` with the nested USRs the fragments carry. */
export function typeRefFromFragments(
  frags: readonly SgFragment[] | undefined,
): IntelTypeRef | undefined {
  if (frags === undefined || frags.length === 0) {
    return undefined;
  }
  const raw = fragmentsText(frags);
  if (raw.trim() === "") {
    return undefined;
  }
  // `text` is whitespace-collapsed, so every `parts[].at` offset has to be
  // mapped from the raw fragment stream into the collapsed string
  const { text, map } = collapseWithMap(raw);
  const parts: NonNullable<IntelTypeRef["parts"]> = [];
  let at = 0;
  let head: string | undefined;
  for (const f of frags) {
    const len = f.spelling.length;
    if (f.kind === "typeIdentifier" && f.preciseIdentifier !== undefined) {
      head ??= f.preciseIdentifier;
      const from = map[at] ?? 0;
      const to = map[at + len] ?? from;
      if (text.slice(from, to) === f.spelling) {
        parts.push({ text: f.spelling, symbol: f.preciseIdentifier, at: [from, to] });
      }
    }
    at += len;
  }
  const ref: IntelTypeRef = { text };
  if (head !== undefined) {
    ref.symbol = head;
  }
  if (parts.length > 0) {
    ref.parts = parts;
  }
  return ref;
}

/** Re-render a type ref behind a prefix, keeping `parts[].at` in sync. */
export function prefixTypeRef(ref: IntelTypeRef, prefix: string): IntelTypeRef {
  const out: IntelTypeRef = { text: `${prefix}${ref.text}` };
  if (ref.symbol !== undefined) {
    out.symbol = ref.symbol;
  }
  if (ref.parts !== undefined) {
    out.parts = ref.parts.map((p) => ({
      ...p,
      at: [p.at[0] + prefix.length, p.at[1] + prefix.length] as [number, number],
    }));
  }
  return out;
}

/** Collapse whitespace runs to one space and trim, keeping a raw→collapsed
 *  offset map (`map[i]` = where raw character `i` landed). */
export function collapseWithMap(raw: string): { text: string; map: number[] } {
  const map = new Array<number>(raw.length + 1).fill(0);
  let out = "";
  let pendingSpace = false;
  for (let i = 0; i < raw.length; i++) {
    const ch = raw[i] ?? "";
    if (/\s/.test(ch)) {
      pendingSpace = out.length > 0;
      map[i] = out.length;
      continue;
    }
    if (pendingSpace) {
      out += " ";
      pendingSpace = false;
    }
    map[i] = out.length;
    out += ch;
  }
  map[raw.length] = out.length;
  return { text: out, map };
}

/** Fragments after the first `:` in a text fragment (the type of `x: T`). */
export function fragmentsAfterColon(
  frags: readonly SgFragment[] | undefined,
  marker = ":",
): SgFragment[] {
  const list = [...(frags ?? [])];
  const i = list.findIndex(
    (f) => f.kind === "text" && f.spelling.includes(marker),
  );
  if (i < 0) {
    return list;
  }
  const head = list[i];
  const tail =
    head === undefined
      ? []
      : [
          {
            kind: "text",
            spelling: head.spelling.slice(head.spelling.indexOf(marker) + 1),
          },
        ];
  return [...tail, ...list.slice(i + 1)];
}

/**
 * The declaration as written, per parameter: `functionSignature` drops
 * defaults / `@autoclosure` / `inout` / `...`, so they are recovered from the
 * top-level `declarationFragments` text between this parameter's internal name
 * and the next parameter's external label (research §2.1).
 */
function paramExtras(
  decl: string,
  label: string | undefined,
  internal: string | undefined,
): { default?: string; variadic?: boolean; inout?: boolean } {
  const name = internal ?? label;
  if (name === undefined || name === "") {
    return {};
  }
  const open = decl.indexOf("(");
  if (open < 0) {
    return {};
  }
  // find `<label> <internal>:` or `<name>:` and read to the next top-level comma
  const patterns = [
    label !== undefined && internal !== undefined && label !== internal
      ? `${label} ${internal}:`
      : undefined,
    `${name}:`,
  ].filter((p): p is string => p !== undefined);
  let start = -1;
  for (const p of patterns) {
    start = decl.indexOf(p, open);
    if (start >= 0) {
      start += p.length;
      break;
    }
  }
  if (start < 0) {
    return {};
  }
  let paren = 0;
  let angle = 0;
  let end = decl.length;
  for (let i = start; i < decl.length; i++) {
    const ch = decl[i];
    if (ch === "-" && decl[i + 1] === ">") {
      i++;
      continue;
    }
    if (ch === "(" || ch === "[" || ch === "{") {
      paren++;
    } else if (ch === ")" || ch === "]" || ch === "}") {
      if (paren === 0 && angle === 0 && ch === ")") {
        end = i;
        break;
      }
      paren = Math.max(0, paren - 1);
    } else if (ch === "<") {
      angle++;
    } else if (ch === ">") {
      angle = Math.max(0, angle - 1);
    } else if (ch === "," && paren === 0 && angle === 0) {
      end = i;
      break;
    }
  }
  const body = decl.slice(start, end);
  const out: { default?: string; variadic?: boolean; inout?: boolean } = {};
  const eq = body.indexOf("=");
  if (eq >= 0) {
    const value = body.slice(eq + 1).trim();
    if (value !== "") {
      out.default = value;
    }
  }
  const beforeDefault = eq >= 0 ? body.slice(0, eq) : body;
  if (beforeDefault.includes("...")) {
    out.variadic = true;
  }
  if (/\binout\b/.test(beforeDefault)) {
    out.inout = true;
  }
  return out;
}

const MODIFIER_KEYWORDS = new Set([
  "public",
  "internal",
  "private",
  "fileprivate",
  "open",
  "package",
  "static",
  "class",
  "final",
  "mutating",
  "nonmutating",
  "override",
  "required",
  "convenience",
  "lazy",
  "weak",
  "unowned",
  "indirect",
  "async",
  "throws",
  "rethrows",
  "optional",
  "dynamic",
  "prefix",
  "postfix",
  "infix",
  "borrowing",
  "consuming",
]);

const DECL_KEYWORDS = new Set([
  "func",
  "var",
  "let",
  "init",
  "deinit",
  "subscript",
  "struct",
  "class",
  "enum",
  "protocol",
  "actor",
  "typealias",
  "associatedtype",
  "case",
  "macro",
  "extension",
  "operator",
]);

function keywordAndModifiers(frags: readonly SgFragment[] | undefined): {
  keyword?: string;
  modifiers: string[];
} {
  const modifiers: string[] = [];
  let keyword: string | undefined;
  for (const f of frags ?? []) {
    if (f.kind === "attribute") {
      const a = f.spelling.trim();
      if (a.startsWith("@") && !modifiers.includes(a)) {
        modifiers.push(a);
      }
      continue;
    }
    if (f.kind !== "keyword") {
      continue;
    }
    const w = f.spelling.trim();
    if (keyword === undefined && DECL_KEYWORDS.has(w)) {
      keyword = w;
      continue;
    }
    if (MODIFIER_KEYWORDS.has(w) && !modifiers.includes(w)) {
      modifiers.push(w);
    }
  }
  return keyword === undefined ? { modifiers } : { keyword, modifiers };
}

function typeParamsOf(sym: SgSymbol): string[] {
  const g = sym.swiftGenerics;
  if (g === undefined) {
    return [];
  }
  const byName = new Map<string, string[]>();
  for (const p of g.parameters ?? []) {
    byName.set(p.name, []);
  }
  for (const c of g.constraints ?? []) {
    const list = byName.get(c.lhs);
    const text =
      c.kind === "conformance"
        ? `: ${c.rhs}`
        : c.kind === "superclass"
          ? `: ${c.rhs}`
          : ` == ${c.rhs}`;
    if (list !== undefined) {
      list.push(text);
    }
  }
  const out: string[] = [];
  for (const p of g.parameters ?? []) {
    const cs = byName.get(p.name) ?? [];
    out.push(`${p.name}${cs.length > 0 ? cs[0] : ""}`);
  }
  // `where` constraints on nested types (lhs not a own parameter)
  for (const c of g.constraints ?? []) {
    if (byName.has(c.lhs)) {
      continue;
    }
    const text =
      c.kind === "sameType" ? `${c.lhs} == ${c.rhs}` : `${c.lhs}: ${c.rhs}`;
    if (!out.includes(text)) {
      out.push(text);
    }
  }
  return out;
}

/* ------------------------------ the driver ------------------------------- */

export type SwiftIntelOptions = {
  clone: string;
  /** where the JSON document is written when run as a CLI */
  out: string;
  /** newline-separated list of repo-relative paths (CLI) */
  files?: string;
  /** repo-relative paths passed in-process by the adapter */
  fileList?: string[];
  work: string;
  /** `curation/swift/<slug>/`, where deps.sh archives Package.resolved */
  curation?: string;
  jobs: number;
  quiet: boolean;
};
type Options = SwiftIntelOptions;

type PackageTarget = {
  name: string;
  module_type: string;
  path: string;
  sources: string[];
  type?: string;
};
type PackageDescribe = { name: string; targets: PackageTarget[] };

type DepPin = {
  identity: string;
  location?: string;
  revision?: string;
  version?: string;
  /** `.build/checkouts/<subpath>` */
  subpath?: string;
};

export class SwiftIntel {
  private readonly opts: Options;
  private readonly log: (s: string) => void;
  private bin = "";
  private swiftVersion = "";
  private triple = "";
  private sdk?: string;
  private sdkVersion?: string;
  private platformDev?: string;
  private binPath = "";
  private modulesDir = "";
  private describe: PackageDescribe = { name: "", targets: [] };
  private moduleOfPath = new Map<string, string>();
  private corpusModules: string[] = [];
  /** corpus module → its repo-relative source directory (`Sources/Algorithms`) */
  private readonly corpusModuleDir = new Map<string, string>();
  /** dependency module → its `.build/checkouts/<subpath>` (the `deps` key) */
  private readonly depSubOfModule = new Map<string, string>();
  private readonly buildFlags = new Map<string, { target?: string; xcc: string[] }>();
  private defaultTarget = "";
  private readonly allCcFlags: string[] = [];
  private readonly graph = new Map<string, GraphEntry>();
  private readonly members = new Map<string, string[]>();
  private readonly conformsTo = new Map<string, SgRelationship[]>();
  private readonly inheritsFrom = new Map<string, SgRelationship[]>();
  private readonly deps = new Map<string, DepPin>();
  private readonly hovers = new Map<string, string>();
  private readonly systemModuleOf = new Map<string, string>();
  private readonly nameOf = new Map<string, string>();
  private readonly lspKindOf = new Map<string, number>();
  private readonly moduleUsrs = new Set<string>();
  private memberOwner?: Map<string, string>;
  private readonly isSystemUsr = new Map<string, boolean>();
  private readonly extractedSystem = new Set<string>();
  private readonly files = new Map<string, SwiftIntelFile>();
  private readonly sourceOf = new Map<string, string>();
  private lock: ToolLockRow[] = [];
  readonly stats: Record<string, number> = {};

  constructor(opts: Options, log: (s: string) => void) {
    this.opts = opts;
    this.log = log;
  }

  /** every `.swift` file SwiftPM compiles (CLI default file set). */
  packageFiles(): string[] {
    return [...this.moduleOfPath.keys()];
  }

  private bump(k: string, by = 1): void {
    this.stats[k] = (this.stats[k] ?? 0) + by;
  }

  /* ------------------------------ toolchain ----------------------------- */

  async setup(): Promise<void> {
    this.lock = await readToolsLock(LOCK);
    const envFile = join(intelToolsSwiftDir(), "toolchain.env");
    let bin = process.env["SWIFT_TOOLCHAIN_BIN"];
    if ((bin === undefined || bin === "") && existsSync(envFile)) {
      for (const line of readFileSync(envFile, "utf8").split("\n")) {
        const m = /^SWIFT_TOOLCHAIN_BIN=(.*)$/.exec(line.trim());
        if (m?.[1] !== undefined) {
          bin = m[1];
        }
        const s = /^SWIFT_SDK=(.*)$/.exec(line.trim());
        if (s?.[1] !== undefined) {
          this.sdk = s[1];
        }
        const p = /^SWIFT_PLATFORM_DEV=(.*)$/.exec(line.trim());
        if (p?.[1] !== undefined) {
          this.platformDev = p[1];
        }
      }
    }
    if (bin === undefined || bin === "") {
      bin = dirname(
        execFileSync("xcrun", ["--find", "swift"], { encoding: "utf8" }).trim(),
      );
    }
    this.bin = bin;
    const ver = execFileSync(join(bin, "swift"), ["--version"], {
      encoding: "utf8",
    });
    this.swiftVersion = /Swift version ([0-9.]+)/.exec(ver)?.[1] ?? "unknown";
    const info = JSON.parse(
      execFileSync(join(bin, "swift"), ["-print-target-info"], {
        encoding: "utf8",
      }),
    ) as { target: { unversionedTriple: string } };
    // the UNVERSIONED triple keeps the extraction a pure function of the
    // pinned toolchain (a versioned host triple would leak the macOS version)
    this.triple = info.target.unversionedTriple;
    if (process.platform === "darwin") {
      this.sdk ??= execFileSync("xcrun", ["--show-sdk-path"], {
        encoding: "utf8",
      }).trim();
      this.sdkVersion = execFileSync("xcrun", ["--show-sdk-version"], {
        encoding: "utf8",
      }).trim();
      this.platformDev ??= `${execFileSync("xcrun", ["--show-sdk-platform-path"], { encoding: "utf8" }).trim()}/Developer`;
      // the SDK version is EMITTED (def.version of every SDK-module symbol),
      // so it is a pin like the compiler, not a host reading (audit fix F2)
      const pinned = this.lockVersion("macos-sdk");
      if (pinned !== undefined && pinned !== this.sdkVersion) {
        throw new Error(
          `swiftintel: the selected SDK is macOS ${this.sdkVersion}, tools.lock.json pins ${pinned} — a different SDK is a different ingest (def.version, USRs and availability all move with it)`,
        );
      }
    }
    mkdirSync(this.opts.work, { recursive: true });
  }

  private lockVersion(tool: string): string | undefined {
    return this.lock.find((r) => r.tool === tool)?.version;
  }

  /** `def.version` of a non-toolchain binary module: the PINNED platform SDK
   *  on macOS, the toolchain itself where there is no separate SDK (Linux). */
  private sdkLabel(): string {
    if (this.sdk === undefined) {
      return `Swift ${this.swiftVersion}`;
    }
    return `macOS ${this.lockVersion("macos-sdk") ?? this.sdkVersion ?? "?"} SDK`;
  }

  /* ------------------------------- package ------------------------------ */

  async readPackage(): Promise<void> {
    const { stdout } = await execFile(
      join(this.bin, "swift"),
      ["package", "describe", "--type", "json"],
      { cwd: this.opts.clone, maxBuffer: 64 * 1024 * 1024 },
    );
    this.describe = JSON.parse(stdout) as PackageDescribe;
    for (const t of this.describe.targets) {
      if (t.module_type !== "SwiftTarget") {
        continue;
      }
      this.corpusModules.push(t.name);
      const dir = relativeTo(this.opts.clone, resolve(this.opts.clone, t.path));
      if (dir !== undefined) {
        this.corpusModuleDir.set(t.name, dir);
      }
      for (const s of t.sources) {
        this.moduleOfPath.set(`${t.path}/${s}`.replace(/\\/g, "/"), t.name);
      }
    }
    this.corpusModules.sort();
    const { stdout: binOut } = await execFile(
      join(this.bin, "swift"),
      ["build", "--show-bin-path"],
      { cwd: this.opts.clone },
    );
    this.binPath = binOut.trim();
    this.modulesDir = join(this.binPath, "Modules");
    // dependency pins: workspace-state.json is authoritative (it maps the
    // checkout DIRECTORY, which is what symbol-graph locations point at)
    const ws = join(this.opts.clone, ".build", "workspace-state.json");
    if (existsSync(ws)) {
      const state = JSON.parse(readFileSync(ws, "utf8")) as {
        object?: {
          dependencies?: {
            packageRef?: { identity?: string; location?: string };
            state?: { checkoutState?: { revision?: string; version?: string } };
            subpath?: string;
          }[];
        };
      };
      for (const d of state.object?.dependencies ?? []) {
        const identity = d.packageRef?.identity;
        if (identity === undefined) {
          continue;
        }
        const pin: DepPin = { identity };
        if (d.packageRef?.location !== undefined) {
          pin.location = d.packageRef.location;
        }
        if (d.state?.checkoutState?.revision !== undefined) {
          pin.revision = d.state.checkoutState.revision;
        }
        if (d.state?.checkoutState?.version !== undefined) {
          pin.version = d.state.checkoutState.version;
        }
        if (d.subpath !== undefined) {
          pin.subpath = d.subpath;
        }
        this.deps.set(pin.subpath ?? identity, pin);
      }
    }
    this.parseBuildManifest();
    const resolved = join(this.opts.clone, "Package.resolved");
    if (existsSync(resolved)) {
      const doc = JSON.parse(readFileSync(resolved, "utf8")) as {
        pins?: {
          identity?: string;
          location?: string;
          state?: { revision?: string; version?: string };
        }[];
        object?: { pins?: unknown[] };
      };
      for (const p of doc.pins ?? []) {
        if (p.identity === undefined) {
          continue;
        }
        const key = [...this.deps.keys()].find(
          (k) => this.deps.get(k)?.identity === p.identity,
        );
        const pin = key === undefined ? { identity: p.identity } : this.deps.get(key);
        if (pin === undefined) {
          continue;
        }
        if (pin.location === undefined && p.location !== undefined) {
          pin.location = p.location;
        }
        if (pin.revision === undefined && p.state?.revision !== undefined) {
          pin.revision = p.state.revision;
        }
        if (pin.version === undefined && p.state?.version !== undefined) {
          pin.version = p.state.version;
        }
        this.deps.set(key ?? p.identity, pin);
      }
    }
  }

  /* ---------------------------- symbol graphs --------------------------- */

  /**
   * The build's own flags, straight from SwiftPM's llbuild manifest
   * (`.build/debug.yaml`): the exact `-target` (deployment version included —
   * an unversioned triple makes the extractor compile for macOS 10.4 and every
   * module fails to load) and the `-Xcc -I` / `-fmodule-map-file` flags of the
   * C shims. Deterministic: it is the file the build itself was driven from.
   */
  private parseBuildManifest(): void {
    const yaml = join(this.opts.clone, ".build", "debug.yaml");
    if (!existsSync(yaml)) {
      this.log(`swiftintel: no ${yaml} — run deps.sh clone <dir> first`);
      return;
    }
    const text = readFileSync(yaml, "utf8");
    for (const m of text.matchAll(/args: (\[[^\n]*\])/g)) {
      let args: string[];
      try {
        args = JSON.parse(m[1] ?? "[]") as string[];
      } catch {
        continue;
      }
      const tool = args[0] ?? "";
      if (!tool.endsWith("swiftc")) {
        continue;
      }
      const nameAt = args.indexOf("-module-name");
      const module = nameAt >= 0 ? args[nameAt + 1] : undefined;
      if (module === undefined) {
        continue;
      }
      const targetAt = args.indexOf("-target");
      const target = targetAt >= 0 ? args[targetAt + 1] : undefined;
      const xcc: string[] = [];
      for (let i = 0; i < args.length; i++) {
        if (args[i] !== "-Xcc") {
          continue;
        }
        const flag = args[i + 1];
        if (flag === "-I" && args[i + 2] === "-Xcc" && args[i + 3] !== undefined) {
          xcc.push("-Xcc", "-I", "-Xcc", args[i + 3] ?? "");
          i += 3;
        } else if (flag !== undefined && flag.startsWith("-fmodule-map-file=")) {
          xcc.push("-Xcc", flag);
          i += 1;
        }
      }
      const prev = this.buildFlags.get(module);
      if (prev === undefined || xcc.length > prev.xcc.length) {
        this.buildFlags.set(module, {
          ...(target === undefined ? {} : { target }),
          xcc,
        });
      }
      if (target !== undefined && this.defaultTarget === "") {
        this.defaultTarget = target;
      }
    }
    // the corpus module's own target is the reference for dependency and
    // toolchain graphs (they must load into the same compilation)
    for (const m of this.corpusModules) {
      const t = this.buildFlags.get(m)?.target;
      if (t !== undefined) {
        this.defaultTarget = t;
        break;
      }
    }
    const allXcc = new Set<string>();
    for (const f of this.buildFlags.values()) {
      for (let i = 0; i < f.xcc.length; i++) {
        if (f.xcc[i] === "-Xcc" && f.xcc[i + 1] === "-I" && f.xcc[i + 3] !== undefined) {
          allXcc.add(`-I\u0000${f.xcc[i + 3] ?? ""}`);
          i += 3;
        } else if (f.xcc[i] === "-Xcc" && (f.xcc[i + 1] ?? "").startsWith("-fmodule-map-file=")) {
          allXcc.add(f.xcc[i + 1] ?? "");
          i += 1;
        }
      }
    }
    for (const entry of [...allXcc].sort()) {
      if (entry.startsWith("-I\u0000")) {
        this.allCcFlags.push("-Xcc", "-I", "-Xcc", entry.slice(3));
      } else {
        this.allCcFlags.push("-Xcc", entry);
      }
    }
  }

  private extractFlags(access: "private" | "public", module: string): string[] {
    const target = this.buildFlags.get(module)?.target ?? this.defaultTarget ?? this.triple;
    const flags = [
      "-target",
      target === "" ? this.triple : target,
      "-I",
      this.modulesDir,
      "-minimum-access-level",
      access,
      "-skip-synthesized-members",
    ];
    if (this.sdk !== undefined) {
      flags.push("-sdk", this.sdk);
    }
    if (this.platformDev !== undefined) {
      flags.push(
        "-F",
        join(this.platformDev, "Library", "Frameworks"),
        "-I",
        join(this.platformDev, "usr", "lib"),
      );
    }
    return [...flags, ...this.allCcFlags];
  }

  private async extractGraph(
    module: string,
    access: "private" | "public",
    outDir: string,
  ): Promise<boolean> {
    mkdirSync(outDir, { recursive: true });
    if (readdirSync(outDir).some((f) => f.endsWith(".symbols.json"))) {
      return true;
    }
    try {
      await execFile(
        join(this.bin, "swift-symbolgraph-extract"),
        [
          "-module-name",
          module,
          ...this.extractFlags(access, module),
          "-output-dir",
          outDir,
        ],
        { cwd: this.opts.clone, maxBuffer: 64 * 1024 * 1024 },
      );
      return readdirSync(outDir).some((f) => f.endsWith(".symbols.json"));
    } catch (e) {
      this.log(
        `swiftintel: symbol graph for ${module} failed (${String(e).slice(0, 200)})`,
      );
      this.bump("graphFailures");
      return false;
    }
  }

  private loadGraphDir(dir: string): void {
    if (!existsSync(dir)) {
      return;
    }
    for (const f of readdirSync(dir).sort()) {
      if (!f.endsWith(".symbols.json")) {
        continue;
      }
      const doc = JSON.parse(readFileSync(join(dir, f), "utf8")) as SymbolGraph;
      const module = doc.module.name;
      for (const s of doc.symbols) {
        const id = s.identifier.precise;
        const prev = this.graph.get(id);
        if (prev === undefined || richness(s) > richness(prev.sym)) {
          this.graph.set(id, { sym: s, module });
        }
        // module → SwiftPM checkout, so that a symbol of that module with no
        // location of its own (a MODULE symbol, a macro-expanded decl) is
        // still labelled `external · <identity>@<version>` and not stdlib
        if (!this.depSubOfModule.has(module) && s.location?.uri !== undefined) {
          const p = uriToLocalPath(s.location.uri);
          const sub =
            p === undefined
              ? null
              : /(?:^|\/)\.build\/checkouts\/([^/]+)\//.exec(p);
          if (sub?.[1] !== undefined) {
            this.depSubOfModule.set(module, sub[1]);
          }
        }
      }
      // relationships come back in a run-dependent order (research §2.1)
      const rels = [...doc.relationships].sort(
        (a, b) =>
          (a.kind < b.kind ? -1 : a.kind > b.kind ? 1 : 0) ||
          (a.source < b.source ? -1 : a.source > b.source ? 1 : 0) ||
          (a.target < b.target ? -1 : a.target > b.target ? 1 : 0),
      );
      for (const r of rels) {
        if (r.kind === "memberOf") {
          const list = this.members.get(r.target) ?? [];
          if (!list.includes(r.source)) {
            list.push(r.source);
          }
          this.members.set(r.target, list);
        } else if (r.kind === "conformsTo") {
          const list = this.conformsTo.get(r.source) ?? [];
          if (!list.some((x) => x.target === r.target)) {
            list.push(r);
          }
          this.conformsTo.set(r.source, list);
        } else if (r.kind === "inheritsFrom") {
          const list = this.inheritsFrom.get(r.source) ?? [];
          if (!list.some((x) => x.target === r.target)) {
            list.push(r);
          }
          this.inheritsFrom.set(r.source, list);
        }
      }
      this.bump("graphs");
      this.bump("graphSymbols", doc.symbols.length);
    }
  }

  async loadCorpusAndDepGraphs(): Promise<void> {
    const sgRoot = join(this.opts.work, "sg");
    for (const m of this.corpusModules) {
      const dir = join(sgRoot, "corpus", m);
      if (await this.extractGraph(m, "private", dir)) {
        this.loadGraphDir(dir);
      }
    }
    // every OTHER .swiftmodule in the build's Modules dir is a dependency
    const depModules: string[] = [];
    if (existsSync(this.modulesDir)) {
      for (const f of readdirSync(this.modulesDir).sort()) {
        const m = /^(.*)\.swiftmodule$/.exec(f);
        const name = m?.[1];
        if (name === undefined || this.corpusModules.includes(name)) {
          continue;
        }
        depModules.push(name);
      }
    }
    for (const m of depModules) {
      const dir = join(sgRoot, "deps", m);
      if (await this.extractGraph(m, "public", dir)) {
        this.loadGraphDir(dir);
      }
    }
    this.log(
      `swiftintel: symbol graphs — ${this.corpusModules.length} corpus module(s), ${depModules.length} dependency module(s), ${this.graph.size} symbol(s)`,
    );
  }

  /**
   * Toolchain/SDK graphs, cached per (toolchain, sdk, TARGET) across
   * codebases. The target must be in the key: `-target` carries the
   * deployment version, availability-gated stdlib/SDK declarations differ
   * between deployment targets, and the cache is shared by every Swift
   * codebase — without it the sidecars of codebase B would depend on which
   * codebase was ingested first (audit fix F3).
   */
  async loadSystemGraph(module: string): Promise<void> {
    if (this.extractedSystem.has(module)) {
      return;
    }
    this.extractedSystem.add(module);
    const target = this.buildFlags.get(module)?.target ?? this.defaultTarget;
    const cache = join(
      intelToolsSwiftDir(),
      "symbolgraphs",
      `swift-${this.swiftVersion}`,
      this.sdkVersion === undefined ? "nosdk" : `sdk-${this.sdkVersion}`,
      target === "" ? this.triple : target,
      module,
    );
    if (await this.extractGraph(module, "public", cache)) {
      this.loadGraphDir(cache);
      this.bump("systemGraphs");
    }
  }

  /* --------------------------------- LSP -------------------------------- */

  /**
   * sourcekit-lsp holds one AST per open document and its memory grows with
   * the session; a long run wedges or dies (EPIPE) on a loaded machine. The
   * server is therefore restarted every `INTEL_SWIFT_FILES_PER_SERVER` files
   * (default 8) and a file that fails is retried once on a fresh server.
   *
   * A restart never changes an ANSWER — a reply is a pure function of the
   * build state — but a *missing* answer used to: a hover/documentSymbol
   * whose transport died was swallowed, and the empty result was cached for
   * the whole run, so the artefact depended on how loaded the machine was
   * (measured on grdb: two crash-free runs differed by 9 symbols / 6,288
   * sidecar bytes / two shared-doc hashes). Every LSP call therefore now
   * distinguishes "the server answered with an error" (deterministic, may be
   * swallowed) from "the transport died" (`rethrowIfServerGone` → the file is
   * retried on a fresh server, and a second failure aborts the ingest unless
   * `INTEL_SWIFT_ALLOW_FILE_FAILURES=1`). With that, the output is
   * byte-identical across runs.
   */
  async runLsp(files: string[]): Promise<void> {
    await initTokenizer("swift");
    const perServer = Math.max(
      1,
      Number(process.env["INTEL_SWIFT_FILES_PER_SERVER"] ?? "8"),
    );
    let client = await this.spawnLsp();
    let sinceSpawn = 0;
    let done = 0;
    const t0 = Date.now();
    for (const rel of files) {
      if (sinceSpawn >= perServer) {
        await client.close().catch(() => undefined);
        client = await this.spawnLsp();
        sinceSpawn = 0;
        this.bump("lspRestarts");
      }
      sinceSpawn++;
      try {
        await this.runLspFile(client, rel);
      } catch (e) {
        this.log(`swiftintel: ${rel} failed (${String(e).slice(0, 120)}) — retrying on a fresh server`);
        this.bump("lspRetries");
        await client.close().catch(() => undefined);
        client = await this.spawnLsp();
        sinceSpawn = 1;
        try {
          await this.runLspFile(client, rel);
        } catch (e2) {
          this.log(`swiftintel: ${rel} failed again (${String(e2).slice(0, 120)})`);
          this.bump("lspFileFailures");
          // An empty record for a file the server could not answer for is a
          // WRONG sidecar that depends on how loaded the host was. Abort the
          // ingest by default; the operator can opt into the lossy behaviour.
          if (process.env["INTEL_SWIFT_ALLOW_FILE_FAILURES"] !== "1") {
            await client.close().catch(() => undefined);
            throw new Error(
              `swiftintel: ${rel} could not be indexed on two servers (${String(e2).slice(0, 160)}). ` +
                `The sidecar would be empty for this file, which is not reproducible — rerun on a less loaded machine, ` +
                `lower INTEL_SWIFT_FILES_PER_SERVER, or set INTEL_SWIFT_ALLOW_FILE_FAILURES=1 to accept the gap.`,
            );
          }
          this.files.set(rel, { occurrences: [], enclosing: [] });
        }
      }
      done++;
      if (done % 25 === 0 || done === files.length) {
        const s = (Date.now() - t0) / 1000;
        this.log(
          `swiftintel: ${done}/${files.length} file(s), ${this.stats["occurrences"] ?? 0} occurrence(s), ${s.toFixed(0)}s (${(s / done).toFixed(2)}s/file)`,
        );
      }
    }
    await client.close().catch(() => undefined);
  }

  private async spawnLsp(): Promise<LspClient> {
    const clone = this.opts.clone;
    return LspClient.spawn({
      cmd: join(this.bin, "sourcekit-lsp"),
      cwd: clone,
      rootUri: fileUri(clone),
      defaultTimeoutMs: 180_000,
      // read the clone's own `swift build` products; never start a background
      // index build (it doubles .build and is not needed: definition
      // locations come from the symbol graphs)
      initializationOptions: { backgroundIndexing: false },
      capabilities: {
        textDocument: {
          hover: { contentFormat: ["markdown"] },
          documentSymbol: { hierarchicalDocumentSymbolSupport: true },
        },
      },
      stderr: (l) => {
        if (process.env["INTEL_SWIFT_LSP_LOG"] === "1") {
          this.log(`sourcekit-lsp: ${l}`);
        }
      },
    });
  }

  private async runLspFile(client: LspClient, rel: string): Promise<void> {
    const abs = join(this.opts.clone, rel);
    if (!existsSync(abs)) {
      this.bump("missingFiles");
      return;
    }
    const source = readFileSync(abs, "utf8");
    this.sourceOf.set(rel, source);
    const lines = tokenize("swift", source);
    const srcLines = source.split("\n");
    const uri = fileUri(abs);
    openDocument(client, abs, "swift", source);
    const occurrences: SwiftIntelOccurrence[] = [];
    const usrAt = new Map<string, string>();
    type Query = { line: number; col: number; text: string };
    const queries: Query[] = [];
    for (let i = 0; i < lines.length; i++) {
      const line = lines[i];
      if (line === undefined || !line.typeable) {
        continue;
      }
      let col = 0;
      for (const seg of line.segments) {
        const text = seg.text;
        if (
          SEGMENT_TOKEN_TYPES.has(seg.tokenType) &&
          seg.typeable &&
          isIdentifier(text)
        ) {
          queries.push({ line: i, col, text });
        }
        col += text.length;
      }
    }
    const jobs = Math.max(1, this.opts.jobs);
    for (let i = 0; i < queries.length; i += jobs) {
      const batch = queries.slice(i, i + jobs);
      const results = await Promise.all(
        batch.map(async (q) => {
          try {
            return (await client.request<SymbolInfoResult[] | null>(
              "textDocument/symbolInfo",
              {
                textDocument: { uri },
                position: { line: q.line, character: q.col },
              },
            ));
          } catch (e) {
            // a dead/wedged server must abort the file (runLsp respawns and
            // retries it) instead of silently emitting an empty sidecar
            rethrowIfServerGone(e);
            this.bump("symbolInfoErrors");
            return null;
          }
        }),
      );
      for (let k = 0; k < batch.length; k++) {
        const q = batch[k];
        const infos = results[k];
        if (q === undefined) {
          continue;
        }
        this.bump("segmentsQueried");
        let info = (infos ?? []).find((x) => x.usr !== undefined);
        // a MODULE has no USR: sourcekit-lsp answers with its name and a
        // location inside it (`import RealModule`) — a stable synthetic id
        // keeps the import line resolvable
        if (info === undefined) {
          const mod = (infos ?? []).find(
            (x) => x.name !== undefined && x.bestLocalDeclaration !== undefined,
          );
          if (mod?.name !== undefined) {
            info = { ...mod, usr: `${MODULE_ID_PREFIX}${mod.name}` };
            this.moduleUsrs.add(info.usr ?? "");
          }
        }
        if (info?.usr === undefined) {
          // `import <Module>`: sourcekit-lsp has no symbolInfo for a module,
          // but `definition` points into it — enough for a module card
          if (/^\s*(?:@\w+\s+)?(?:\w+\s+)?import\b/.test(srcLines[q.line] ?? "")) {
            const loc = await client
              .request<{ uri: string; range: { start: { line: number } } }[] | null>(
                "textDocument/definition",
                { textDocument: { uri }, position: { line: q.line, character: q.col } },
              )
              .catch((e: unknown) => {
                rethrowIfServerGone(e);
                return null;
              });
            const first = Array.isArray(loc) ? loc[0] : undefined;
            if (first?.uri !== undefined) {
              const id = `${MODULE_ID_PREFIX}${q.text}`;
              this.moduleUsrs.add(id);
              this.nameOf.set(id, q.text);
              this.bestLocal.set(id, { uri: first.uri, line: first.range.start.line });
              usrAt.set(`${q.line}:${q.col}`, id);
              occurrences.push({
                line: q.line,
                col: q.col,
                length: q.text.length,
                symbolId: id,
                role: "import",
              });
              this.bump("moduleImports");
              continue;
            }
          }
          this.bump("segmentsUnresolved");
          continue;
        }
        const usr = info.usr;
        usrAt.set(`${q.line}:${q.col}`, usr);
        if (info.name !== undefined && !this.nameOf.has(usr)) {
          this.nameOf.set(usr, info.name);
        }
        if (info.kind !== undefined && !this.lspKindOf.has(usr)) {
          this.lspKindOf.set(usr, info.kind);
        }
        if (info.systemModule?.moduleName !== undefined) {
          this.systemModuleOf.set(usr, info.systemModule.moduleName);
        }
        if (info.isSystem !== undefined) {
          this.isSystemUsr.set(usr, info.isSystem);
        }
        if (info.bestLocalDeclaration !== undefined && !this.graph.has(usr)) {
          this.bestLocal.set(usr, {
            uri: info.bestLocalDeclaration.uri,
            line: info.bestLocalDeclaration.range.start.line,
          });
        }
        const role = this.roleOf(usr, info, q.line, q.col, q.text, srcLines);
        occurrences.push({
          line: q.line,
          col: q.col,
          length: q.text.length,
          symbolId: usr,
          role,
        });
      }
    }
    // hover for everything no symbol graph describes (locals, params, generic
    // parameters, macro-generated declarations) — once per USR
    for (const occ of occurrences) {
      if (this.graph.has(occ.symbolId) || this.hovers.has(occ.symbolId)) {
        continue;
      }
      try {
        const h = await client.request<LspHover | null>("textDocument/hover", {
          textDocument: { uri },
          position: { line: occ.line, character: occ.col },
        });
        this.hovers.set(occ.symbolId, hoverText(h));
        this.bump("hovers");
      } catch (e) {
        // A dead/wedged server must abort the FILE (runLsp respawns and
        // retries it). Caching "" here instead poisoned the hover cache for
        // the whole RUN — the symbol then lost its declared type in every
        // later file too, and the artefact stopped being reproducible.
        rethrowIfServerGone(e);
        this.hovers.set(occ.symbolId, "");
        this.bump("hoverErrors");
      }
    }
    // enclosing ranges: documentSymbol gives the nesting, the USR comes from
    // the occurrence already recorded at the declaration's name position
    const enclosing: SwiftIntelEnclosing[] = [];
    try {
      const doc = await client.request<DocumentSymbol[] | null>(
        "textDocument/documentSymbol",
        { textDocument: { uri } },
      );
      const walk = (nodes: DocumentSymbol[]): void => {
        for (const n of nodes) {
          const usr = usrAt.get(
            `${n.selectionRange.start.line}:${n.selectionRange.start.character}`,
          );
          if (usr !== undefined && !isLocalUsr(usr)) {
            enclosing.push({
              line: n.range.start.line,
              endLine: n.range.end.line,
              symbolId: usr,
            });
          }
          walk(n.children ?? []);
        }
      };
      walk(doc ?? []);
    } catch (e) {
      // Same rule as hover/symbolInfo: a transport failure is NOT an answer.
      // Swallowing it silently dropped every `enclosing` range of the file
      // (observed on Sources/Algorithms/EitherSequence.swift: 58 of the
      // pilot's line records disappeared and the build stopped reproducing).
      rethrowIfServerGone(e);
      this.bump("documentSymbolErrors");
    }
    closeDocument(client, abs);
    occurrences.sort((a, b) => a.line - b.line || a.col - b.col);
    enclosing.sort(
      (a, b) => a.line - b.line || a.endLine - b.endLine ||
        (a.symbolId < b.symbolId ? -1 : 1),
    );
    // count only what is COMMITTED: counting every occurrence pushed made the
    // progress log grow with every retry (grdb run 3 reported +10,042
    // phantom occurrences), so the counters could not be used as a
    // reproducibility signal at all
    this.bump("occurrences", occurrences.length);
    this.files.set(rel, { occurrences, enclosing });
  }

  private readonly bestLocal = new Map<string, { uri: string; line: number }>();

  /** Role from (LSP kind, USR shape, the source line) — no heuristics beyond
   *  the syntax that is literally on the line. */
  private roleOf(
    usr: string,
    info: SymbolInfoResult,
    line: number,
    col: number,
    text: string,
    srcLines: readonly string[],
  ): CodeIntelRole {
    const src = srcLines[line] ?? "";
    if (/^\s*(@testable\s+)?import\b/.test(src)) {
      return "import";
    }
    const after = src.slice(col + text.length);
    const before = src.slice(0, col);
    const entry = this.graph.get(usr);
    const kind = entry?.sym.kind.identifier;
    const defLoc = entry?.sym.location;
    if (
      defLoc !== undefined &&
      defLoc.position.line === line &&
      defLoc.position.character === col
    ) {
      return "def";
    }
    const best = info.bestLocalDeclaration;
    if (
      best !== undefined &&
      best.range.start.line === line &&
      best.range.start.character === col
    ) {
      return isLocalUsr(usr) ? "local" : "def";
    }
    if (usr.endsWith("mfp")) {
      return "type";
    }
    if (isLocalUsr(usr)) {
      return "local";
    }
    if (kind !== undefined && TYPE_KINDS.has(kind)) {
      return "type";
    }
    if (kind === undefined && (info.kind === 23 || info.kind === 5 || info.kind === 10 || info.kind === 11)) {
      return "type";
    }
    const isCallable =
      (kind !== undefined &&
        [
          "swift.func",
          "swift.func.op",
          "swift.method",
          "swift.type.method",
          "swift.init",
          "swift.subscript",
          "swift.macro",
        ].includes(kind)) ||
      (kind === undefined && (info.kind === 6 || info.kind === 12 || info.kind === 9));
    if (isCallable) {
      return /^\s*\(/.test(after) ? "call" : "ref";
    }
    if (/\.\s*$/.test(before)) {
      return "field";
    }
    const isValue =
      (kind !== undefined &&
        ["swift.property", "swift.type.property", "swift.var", "swift.enum.case"].includes(kind)) ||
      (kind === undefined && (info.kind === 7 || info.kind === 8 || info.kind === 13));
    return isValue ? "field" : "ref";
  }

  /* ------------------------------- symbols ------------------------------ */

  /** file:// URI → { where, path, line, … } with everything host-specific
   *  stripped (portability gate). */
  private defOf(sym: SgSymbol | undefined, usr: string): IntelSymbol["def"] {
    const module = this.moduleOf(usr);
    const loc = sym?.location;
    const uri = loc?.uri ?? this.bestLocal.get(usr)?.uri;
    const line =
      loc !== undefined
        ? loc.position.line + 1
        : this.bestLocal.get(usr) !== undefined
          ? (this.bestLocal.get(usr)?.line ?? 0) + 1
          : undefined;
    const path = uri === undefined ? undefined : uriToLocalPath(uri);
    if (path !== undefined) {
      const rel = relativeTo(this.opts.clone, path);
      if (rel !== undefined && !rel.startsWith(".build/")) {
        return {
          where: "corpus",
          path: rel,
          ...(line === undefined ? {} : { line }),
          ...(module === undefined ? {} : { pkg: module, module }),
        };
      }
      const checkout = /(?:^|\/)\.build\/checkouts\/([^/]+)\/(.*)$/.exec(path);
      if (checkout !== null) {
        const sub = checkout[1] ?? "";
        const rest = checkout[2] ?? "";
        const pin = this.deps.get(sub);
        const version = pin?.version ?? pin?.revision?.slice(0, 12) ?? "unpinned";
        const identity = pin?.identity ?? sub;
        const def: IntelSymbol["def"] = {
          where: "external",
          path: `${identity}@${version}/${rest}`,
          ...(line === undefined ? {} : { line }),
          pkg: module ?? identity,
          module: identity,
          version,
        };
        const url = permalink(pin, rest, line);
        if (url !== undefined) {
          def.url = url;
        }
        return def;
      }
    }
    // No usable location. The MODULE decides the origin — a module symbol
    // (`import Algorithms`) and a macro-expanded/unlocated decl never carry
    // one, and calling them all "stdlib" invents both the origin and the
    // developer.apple.com URL (audit fix F1).
    if (module !== undefined) {
      const corpusDir = this.corpusModuleDir.get(module);
      if (corpusDir !== undefined) {
        return { where: "corpus", path: corpusDir, pkg: module, module };
      }
      const pin = this.deps.get(this.depSubOfModule.get(module) ?? " ");
      if (pin !== undefined) {
        const version = pin.version ?? pin.revision?.slice(0, 12) ?? "unpinned";
        const def: IntelSymbol["def"] = {
          where: "external",
          path: `${pin.identity}@${version}`,
          pkg: module,
          module: pin.identity,
          version,
        };
        const base = pin.location?.replace(/\.git$/, "");
        if (base !== undefined && /^https?:\/\//.test(base) && pin.revision !== undefined) {
          def.url = `${base}/tree/${pin.revision}`;
        }
        return def;
      }
      // a binary module of the toolchain or the SDK
      const def: IntelSymbol["def"] = {
        where: "stdlib",
        path: module,
        pkg: module,
        module,
        version: TOOLCHAIN_MODULES.has(module)
          ? `Swift ${this.swiftVersion}`
          : this.sdkLabel(),
      };
      const url = appleDocUrl(module, sym?.pathComponents);
      if (url !== undefined) {
        def.url = url;
      }
      return def;
    }
    return { where: "stdlib", path: "unknown" };
  }

  /** sourcekit-lsp reports `systemModule.moduleName` for NON-system symbols
   *  too, where it is the doc GROUP (`Chunked`), not a module — only trust it
   *  when `isSystem` says so; otherwise the graph that carried the symbol is
   *  the module. */
  private moduleOf(usr: string): string | undefined {
    if (usr.startsWith(MODULE_ID_PREFIX)) {
      return usr.slice(MODULE_ID_PREFIX.length);
    }
    const graphModule = this.graph.get(usr)?.module;
    if (graphModule !== undefined) {
      return graphModule;
    }
    return this.isSystemUsr.get(usr) === true
      ? this.systemModuleOf.get(usr)
      : undefined;
  }

  private signatureOf(sym: SgSymbol): string {
    const decl = fragmentsText(sym.declarationFragments);
    const base =
      decl.trim() !== ""
        ? oneLine(decl)
        : oneLine(
            fragmentsText(sym.names.subHeading) === ""
              ? sym.names.title
              : fragmentsText(sym.names.subHeading),
          );
    // a constrained extension is what distinguishes two same-named members
    // (`trim(while:)` on RangeReplaceableCollection vs MutableCollection)
    const cs = sym.swiftExtension?.constraints ?? [];
    if (cs.length === 0 || base.includes(" where ")) {
      return base;
    }
    const text = cs
      .map((c) => (c.kind === "sameType" ? `${c.lhs} == ${c.rhs}` : `${c.lhs} : ${c.rhs}`))
      .join(", ");
    return `${base} where ${text}`;
  }

  private sigOf(sym: SgSymbol, doc: ParsedDoc): IntelSignature | undefined {
    const fs = sym.functionSignature;
    if (fs === undefined) {
      return undefined;
    }
    const decl = fragmentsText(sym.declarationFragments);
    const { keyword, modifiers } = keywordAndModifiers(sym.declarationFragments);
    const params: IntelParam[] = [];
    for (const p of fs.parameters ?? []) {
      const label = p.name;
      const internal = p.internalName;
      const name =
        label === undefined || label === "_"
          ? internal
          : internal === undefined || internal === label
            ? label
            : `${label} ${internal}`;
      const extras = paramExtras(decl, label, internal);
      // the per-parameter fragments repeat `<label> <name>: ` — everything up
      // to and including the first `:` in a text fragment is the name part
      const type = typeRefFromFragments(fragmentsAfterColon(p.declarationFragments));
      const param: IntelParam = {};
      if (name !== undefined) {
        param.name = name;
      }
      if (type !== undefined) {
        param.type = extras.inout === true ? prefixTypeRef(type, "inout ") : type;
      }
      if (extras.default !== undefined) {
        param.default = extras.default;
        param.optional = true;
      }
      if (extras.variadic === true) {
        param.variadic = true;
      }
      const key = internal ?? label;
      const pdoc =
        (key === undefined ? undefined : doc.params.get(key)) ??
        (label === undefined ? undefined : doc.params.get(label));
      if (pdoc !== undefined) {
        param.doc = pdoc;
      }
      params.push(param);
    }
    const returns: IntelParam[] = [];
    const ret = typeRefFromFragments(fs.returns);
    if (ret !== undefined && ret.text !== "()" && ret.text !== "Void") {
      const r: IntelParam = { type: ret };
      if (doc.returns !== undefined) {
        r.doc = doc.returns;
      }
      returns.push(r);
    }
    const sig: IntelSignature = { params, returns };
    if (keyword !== undefined) {
      sig.keyword = keyword;
    }
    if (modifiers.length > 0) {
      sig.modifiers = modifiers;
    }
    const tp = typeParamsOf(sym);
    if (tp.length > 0) {
      sig.typeParams = tp;
    }
    const receiverUsr = this.receiverOf(sym.identifier.precise);
    if (receiverUsr !== undefined) {
      const owner = this.graph.get(receiverUsr);
      sig.receiver = {
        name: sym.kind.identifier === "swift.type.method" ? "Self" : "self",
        type: {
          text: owner?.sym.names.title ?? (sym.pathComponents[0] ?? ""),
          symbol: receiverUsr,
        },
      };
    }
    return sig;
  }

  private receiverOf(usr: string): string | undefined {
    if (this.memberOwner === undefined) {
      const owner = new Map<string, string>();
      for (const [target, list] of this.members) {
        for (const m of list) {
          if (!owner.has(m)) {
            owner.set(m, target);
          }
        }
      }
      this.memberOwner = owner;
    }
    return this.memberOwner.get(usr);
  }

  private memberOf(usr: string, depth: number): IntelMember | undefined {
    const entry = this.graph.get(usr);
    if (entry === undefined) {
      return undefined;
    }
    const sym = entry.sym;
    const kind = MEMBER_KIND_BY_SG[sym.kind.identifier] ?? "field";
    const doc = parseDocComment(sym.docComment?.lines.map((l) => l.text) ?? []);
    const m: IntelMember = {
      name: sym.pathComponents[sym.pathComponents.length - 1] ?? sym.names.title,
      kind,
      symbol: usr,
    };
    const isMethod =
      kind === "method" || kind === "constructor" || sym.functionSignature !== undefined;
    if (isMethod && depth > 0) {
      const sig = this.sigOf(sym, doc);
      if (sig !== undefined) {
        m.sig = sig;
      }
    }
    m.sigText = this.signatureOf(sym);
    if (!isMethod) {
      const type = this.declaredTypeFromFragments(sym);
      if (type !== undefined) {
        m.type = type;
      }
    }
    const first = doc.lines.find((l) => l.trim() !== "");
    if (first !== undefined) {
      m.doc = oneLine(first);
    }
    if (sym.accessLevel !== undefined) {
      m.exported = sym.accessLevel === "public" || sym.accessLevel === "open";
    }
    if (
      sym.kind.identifier === "swift.type.method" ||
      sym.kind.identifier === "swift.type.property"
    ) {
      m.static = true;
    }
    return m;
  }

  /** `var baseRange: Range<Base.Index>` → the type after the first `:`. */
  private declaredTypeFromFragments(sym: SgSymbol): IntelTypeRef | undefined {
    const frags = sym.declarationFragments ?? [];
    if (!frags.some((f) => f.kind === "text" && f.spelling.includes(":"))) {
      return undefined;
    }
    return typeRefFromFragments(fragmentsAfterColon(frags));
  }

  private typeOf(sym: SgSymbol, depth: number): IntelTypeInfo | undefined {
    const k = sym.kind.identifier;
    if (!TYPE_KINDS.has(k)) {
      return undefined;
    }
    const shape = SHAPE_BY_SG[k] ?? "other";
    const info: IntelTypeInfo = { shape, members: [] };
    const tp = typeParamsOf(sym);
    if (tp.length > 0) {
      info.typeParams = tp;
    }
    if (k === "swift.typealias" || k === "swift.associatedtype") {
      const frags = sym.declarationFragments ?? [];
      if (frags.some((f) => f.kind === "text" && f.spelling.includes("="))) {
        const u = typeRefFromFragments(fragmentsAfterColon(frags, "="));
        if (u !== undefined) {
          info.underlying = u;
        }
      }
    }
    const usr = sym.identifier.precise;
    const bases = this.inheritsFrom.get(usr) ?? [];
    if (bases.length > 0) {
      info.extends = bases.map((r) => this.relRef(r));
    }
    const conf = this.conformsTo.get(usr) ?? [];
    if (conf.length > 0) {
      info.implements = conf.map((r) => this.relRef(r));
    }
    const ids = [...(this.members.get(usr) ?? [])].sort();
    const members: IntelMember[] = [];
    const seen = new Set<string>();
    for (const id of ids) {
      const m = this.memberOf(id, depth);
      if (m === undefined) {
        continue;
      }
      // two members that render identically (same kind, name and one-line
      // signature) would be one row twice in the panel — keep the first in
      // USR order so the list stays deterministic. The key uses the TRUNCATED
      // signature the sidecar actually carries: two 300-char generic
      // signatures can differ only past the schema's 200-char cap.
      const key = `${m.kind}:${m.name}:${(m.sigText ?? "").slice(0, MAX_SIGNATURE_CHARS - 1)}`;
      if (seen.has(key)) {
        this.bump("membersDeduped");
        continue;
      }
      seen.add(key);
      members.push(m);
    }
    info.members = members;
    info.memberTotal = ids.length;
    return info;
  }

  private relRef(r: SgRelationship): IntelTypeRef {
    const target = this.graph.get(r.target);
    const text =
      target?.sym.names.title ??
      (r.targetFallback === undefined
        ? r.target
        : (r.targetFallback.split(".").pop() ?? r.targetFallback));
    return { text, symbol: r.target };
  }

  /** Locals / parameters / anything only sourcekit-lsp knows. */
  private fromHover(usr: string, hover: string, name: string): IntelSymbol {
    const fence = /```swift\n([\s\S]*?)\n?```/.exec(hover);
    const decl = fence?.[1] === undefined ? "" : oneLine(fence[1]);
    const rest = hover
      .replace(/```swift\n[\s\S]*?```/g, "")
      .split("\n")
      .map((l) => l.replace(/\s+$/, ""));
    const parsed = parseDocComment(rest);
    if (usr.endsWith("mfp")) {
      const sym: IntelSymbol = {
        id: usr,
        kind: "type",
        name,
        signature: decl === "" ? name : decl,
        def: this.defOf(undefined, usr),
        tier: "precise",
      };
      return sym;
    }
    const fromText: CodeIntelKind = /^\s*(let|var)\b/.test(decl)
      ? "variable"
      : /^\s*func\b/.test(decl)
        ? "function"
        : "unknown";
    const lsp = this.lspKindOf.get(usr);
    // `classifyLocals()` turns the locals declared in a signature into
    // parameters afterwards (the declaration line is the only evidence)
    const kind: CodeIntelKind =
      fromText !== "unknown"
        ? fromText
        : lsp !== undefined
          ? (KIND_BY_LSP[lsp] ?? "unknown")
          : "unknown";
    const sym: IntelSymbol = {
      id: usr,
      kind,
      name,
      signature: decl === "" ? name : decl,
      def: this.defOf(undefined, usr),
      tier: "precise",
    };
    const colon = decl.indexOf(":");
    if (colon > 0 && /^\s*(let|var)\b/.test(decl)) {
      const text = decl.slice(colon + 1).trim();
      if (text !== "") {
        sym.declaredType = { text };
      }
    }
    const doc = parsed.lines.filter((l) => l.trim() !== "");
    if (doc.length > 0) {
      sym.doc = doc;
    }
    return sym;
  }

  private build(usr: string, depth: number): IntelSymbol | undefined {
    const entry = this.graph.get(usr);
    if (entry === undefined) {
      const name = this.nameOf.get(usr) ?? nameFromUsr(usr);
      const hover = this.hovers.get(usr);
      if (hover !== undefined && hover !== "") {
        return this.fromHover(usr, hover, name);
      }
      // sourcekit-lsp resolved it but neither a graph nor hover describes it
      // (module names in `import`, implicit member expressions): the LSP kind
      // and the module are still real facts
      const lsp = this.lspKindOf.get(usr);
      if (
        lsp === undefined &&
        this.moduleOf(usr) === undefined &&
        !this.moduleUsrs.has(usr)
      ) {
        return undefined;
      }
      const isModule = this.moduleUsrs.has(usr);
      return {
        id: usr,
        kind: isModule
          ? "module"
          : lsp === undefined
            ? "unknown"
            : (KIND_BY_LSP[lsp] ?? "unknown"),
        name,
        signature: isModule ? `import ${name}` : name,
        def: this.defOf(undefined, usr),
        tier: "precise",
      };
    }
    const sym = entry.sym;
    const doc = parseDocComment(sym.docComment?.lines.map((l) => l.text) ?? []);
    const out: IntelSymbol = {
      id: usr,
      kind: KIND_BY_SG[sym.kind.identifier] ?? "unknown",
      // `names.title` of a nested symbol is dotted (`EitherSequence.Iterator`,
      // `Either.left(_:)`); the contract wants the plain name here and the
      // dotted form in `qualifiedName`
      name: sym.pathComponents[sym.pathComponents.length - 1] ?? sym.names.title,
      qualifiedName: [entry.module, ...sym.pathComponents].join("."),
      signature: this.signatureOf(sym),
      def: this.defOf(sym, usr),
      tier: "precise",
    };
    if (doc.lines.some((l) => l.trim() !== "")) {
      out.doc = doc.lines;
    }
    if (sym.accessLevel !== undefined) {
      out.exported = sym.accessLevel === "public" || sym.accessLevel === "open";
    }
    const sig = this.sigOf(sym, doc);
    if (sig !== undefined) {
      out.sig = sig;
    }
    const type = this.typeOf(sym, depth);
    if (type !== undefined) {
      out.type = type;
    }
    if (sig === undefined && type === undefined) {
      const dt = this.declaredTypeFromFragments(sym);
      if (dt !== undefined) {
        out.declaredType = dt;
      }
    }
    return out;
  }

  /* -------------------------------- output ------------------------------ */

  async emit(): Promise<SwiftIntelDoc> {
    // 0. an occurrence may only point at a segment that NAMES its symbol
    //    (`--check-intel`'s invariant): sourcekit-lsp also resolves the
    //    wildcard label `_`, `Self`, `nil` and compiler-synthesised `$defer()`
    //    to the enclosing declaration — those segments are not that symbol's
    //    name, so the panel must not claim they are.
    this.dropUnnamedOccurrences();
    // 1. every USR any file references (level 0)
    const level0 = new Set<string>();
    for (const rec of this.files.values()) {
      for (const o of rec.occurrences) {
        level0.add(o.symbolId);
      }
      for (const e of rec.enclosing) {
        level0.add(e.symbolId);
      }
    }
    // 2. system modules referenced → extract their graphs (cached) and retry
    const systemModules = new Set<string>();
    for (const usr of level0) {
      if (this.graph.has(usr)) {
        continue;
      }
      if (this.isSystemUsr.get(usr) !== true) {
        continue;
      }
      const m = this.systemModuleOf.get(usr);
      if (m !== undefined && !this.corpusModules.includes(m)) {
        systemModules.add(m);
      }
    }
    for (const m of [...systemModules].sort()) {
      await this.loadSystemGraph(m);
    }
    // 3. build level 0, then the types their structure names (level 1)
    const symbols = new Map<string, IntelSymbol>();
    for (const usr of [...level0].sort()) {
      const s = this.build(usr, 1);
      if (s !== undefined) {
        symbols.set(usr, s);
      } else {
        this.bump("symbolsUnbuilt");
      }
    }
    const level1 = new Set<string>();
    const collect = (ref: IntelTypeRef | undefined): void => {
      if (ref === undefined) {
        return;
      }
      if (ref.symbol !== undefined && !symbols.has(ref.symbol)) {
        level1.add(ref.symbol);
      }
      for (const p of ref.parts ?? []) {
        if (!symbols.has(p.symbol)) {
          level1.add(p.symbol);
        }
      }
    };
    for (const s of symbols.values()) {
      collect(s.declaredType);
      for (const p of s.sig?.params ?? []) collect(p.type);
      for (const p of s.sig?.returns ?? []) collect(p.type);
      collect(s.sig?.receiver?.type);
      collect(s.type?.underlying);
      for (const e of s.type?.extends ?? []) collect(e);
      for (const e of s.type?.implements ?? []) collect(e);
      for (const m of s.type?.members ?? []) {
        collect(m.type);
        if (m.symbol !== undefined && !symbols.has(m.symbol)) {
          level1.add(m.symbol);
        }
      }
    }
    for (const usr of [...level1].sort()) {
      // level-1 types keep their members (that is what makes a type chip
      // drillable) but their members' methods keep only sigText
      const s = this.build(usr, 0);
      if (s !== undefined) {
        symbols.set(usr, s);
      }
    }
    this.classifyLocals(symbols);
    // 4. resolve the declared type of locals/params against the occurrences of
    //    their own declaration line (`let i: Index` → the `Index` occurrence)
    this.resolveLocalTypes(symbols);
    const files: Record<string, SwiftIntelFile> = {};
    for (const rel of [...this.files.keys()].sort()) {
      const rec = this.files.get(rel);
      if (rec === undefined) {
        continue;
      }
      files[rel] = {
        occurrences: rec.occurrences.filter((o) => symbols.has(o.symbolId)),
        enclosing: rec.enclosing.filter((e) => symbols.has(e.symbolId)),
      };
    }
    const out: Record<string, IntelSymbol> = {};
    for (const id of sortedKeys(symbols)) {
      const s = symbols.get(id);
      if (s !== undefined) {
        out[id] = s;
      }
    }
    this.stats["symbols"] = symbols.size;
    this.stats["level1"] = level1.size;
    return {
      version: 1,
      tool: this.toolString(),
      toolchain: {
        swift: this.swiftVersion,
        triple: this.triple,
        ...(this.sdk === undefined ? {} : { sdk: "$SDK" }),
        ...(this.sdkVersion === undefined ? {} : { sdkVersion: this.sdkVersion }),
      },
      files,
      symbols: out,
      stats: this.stats,
    };
  }

  private dropUnnamedOccurrences(): void {
    for (const [rel, rec] of this.files) {
      const source = this.sourceOf.get(rel);
      if (source === undefined) {
        continue;
      }
      const srcLines = source.split("\n");
      const kept: SwiftIntelOccurrence[] = [];
      for (const o of rec.occurrences) {
        const text = (srcLines[o.line] ?? "").slice(o.col, o.col + o.length);
        const name =
          this.graph.get(o.symbolId)?.sym.pathComponents.at(-1) ??
          this.nameOf.get(o.symbolId) ??
          "";
        if (name !== "" && segmentNamesSymbol(text, name)) {
          kept.push(o);
        } else {
          this.bump("occurrencesUnnamed");
        }
      }
      rec.occurrences = kept;
    }
  }

  /** A local declared ON a `func`/`init`/`subscript` line is a parameter; the
   *  declaration line is the only place that says so (hover renders both as
   *  `let x: T`). */
  private classifyLocals(symbols: Map<string, IntelSymbol>): void {
    for (const sym of symbols.values()) {
      if (sym.kind !== "variable" || !isLocalUsr(sym.id)) {
        continue;
      }
      const { path, line } = sym.def;
      if (line === undefined || sym.def.where !== "corpus") {
        continue;
      }
      const source = this.sourceOf.get(path);
      if (source === undefined) {
        continue;
      }
      const decl = source.split("\n")[line - 1] ?? "";
      if (!/\b(func|init|subscript|macro)\b/.test(decl)) {
        continue;
      }
      const re = new RegExp(`[(,]\\s*(?:[A-Za-z_]\\w*\\s+)?${sym.name}\\s*:`);
      if (re.test(decl)) {
        sym.kind = "parameter";
        this.bump("parametersClassified");
      }
    }
  }

  private resolveLocalTypes(symbols: Map<string, IntelSymbol>): void {
    for (const [rel, rec] of this.files) {
      const source = this.sourceOf.get(rel);
      if (source === undefined) {
        continue;
      }
      const byLine = new Map<number, SwiftIntelOccurrence[]>();
      for (const o of rec.occurrences) {
        const list = byLine.get(o.line) ?? [];
        list.push(o);
        byLine.set(o.line, list);
      }
      const srcLines = source.split("\n");
      for (const o of rec.occurrences) {
        if (o.role !== "local" && o.role !== "def") {
          continue;
        }
        const sym = symbols.get(o.symbolId);
        if (sym?.declaredType === undefined || sym.declaredType.symbol !== undefined) {
          continue;
        }
        const head = /^[A-Za-z_][A-Za-z0-9_]*/.exec(sym.declaredType.text)?.[0];
        if (head === undefined) {
          continue;
        }
        const line = srcLines[o.line] ?? "";
        for (const cand of byLine.get(o.line) ?? []) {
          if (
            cand.col > o.col &&
            line.slice(cand.col, cand.col + cand.length) === head &&
            symbols.has(cand.symbolId)
          ) {
            sym.declaredType = { ...sym.declaredType, symbol: cand.symbolId };
            this.bump("localTypesResolved");
            break;
          }
        }
      }
    }
  }

  /** Every component comes from tools.lock.json — the emitted `tool` string
   *  must be a function of the PINS, not of the host (audit fix F4): the
   *  toolchain is Apple's on macOS and swift.org's on Linux, so it is named
   *  "Swift <version>", and the tokenizer's pin now has a lock row. */
  toolString(): string {
    const v = (t: string): string => this.lockVersion(t) ?? "?";
    return [
      `swift-symbolgraph-extract ${v("swift-symbolgraph-extract")}`,
      `sourcekit-lsp ${v("sourcekit-lsp")}`,
      `swiftintel ${v("swiftintel")}`,
      `Swift ${v("swift")}`,
      `tree-sitter-swift ${v("tree-sitter-swift")}`,
    ].join(" / ");
  }
}

/* ------------------------------ small helpers ---------------------------- */

type SymbolInfoResult = {
  name?: string;
  usr?: string;
  kind?: number;
  isSystem?: boolean;
  systemModule?: { moduleName?: string; groupName?: string };
  bestLocalDeclaration?: {
    uri: string;
    range: { start: { line: number; character: number } };
  };
  receiverUsrs?: string[];
};
type DocumentSymbol = {
  name: string;
  kind: number;
  range: { start: { line: number }; end: { line: number } };
  selectionRange: { start: { line: number; character: number } };
  children?: DocumentSymbol[];
};

export function intelToolsSwiftDir(): string {
  const env = process.env["INTEL_TOOLS"];
  if (env !== undefined && env !== "") {
    return join(resolve(env), "swift");
  }
  const repo = resolve(HERE, "..", "..", "..", "..", "..", "..");
  const sibling = resolve(repo, "..", "typecoding-ctx-corpus", "tools");
  return join(existsSync(sibling) ? sibling : join(repo, ".intel-tools"), "swift");
}

function uriToLocalPath(uri: string): string | undefined {
  if (!uri.startsWith("file://")) {
    return undefined;
  }
  try {
    return decodeURIComponent(new URL(uri).pathname);
  } catch {
    return undefined;
  }
}

function relativeTo(root: string, path: string): string | undefined {
  const r = relative(root, path);
  if (r.startsWith("..") || r === "") {
    return undefined;
  }
  return r.replace(/\\/g, "/");
}

function permalink(
  pin: DepPin | undefined,
  rest: string,
  line: number | undefined,
): string | undefined {
  if (pin?.location === undefined || pin.revision === undefined) {
    return undefined;
  }
  const base = pin.location.replace(/\.git$/, "");
  if (!/^https?:\/\//.test(base)) {
    return undefined;
  }
  return `${base}/blob/${pin.revision}/${rest}${line === undefined ? "" : `#L${line}`}`;
}

/** Apple's DocC path scheme (deterministic from module + pathComponents). */
function appleDocUrl(
  module: string,
  pathComponents: readonly string[] | undefined,
): string | undefined {
  if (module.startsWith("_")) {
    return undefined;
  }
  const parts = (pathComponents ?? []).map((p) =>
    p.toLowerCase().replace(/[^a-z0-9():_-]/g, ""),
  );
  return `https://developer.apple.com/documentation/${module.toLowerCase()}${parts.length > 0 ? `/${parts.join("/")}` : ""}`;
}

/** Last human-readable name inside a USR (fallback when no graph knows it). */
export function nameFromUsr(usr: string): string {
  const m = /([A-Za-z_][A-Za-z0-9_]*)L_[A-Za-z0-9_]*$/.exec(usr);
  if (m?.[1] !== undefined) {
    return m[1];
  }
  const words = usr.match(/[A-Za-z_][A-Za-z0-9_]{2,}/g);
  return words === null ? usr : (words[words.length - 1] ?? usr);
}

/* ---------------------------------- CLI ---------------------------------- */

function parseArgs(argv: string[]): Options {
  const get = (flag: string): string | undefined => {
    const i = argv.indexOf(flag);
    return i >= 0 ? argv[i + 1] : undefined;
  };
  const clone = get("--clone");
  const out = get("--out");
  if (clone === undefined || out === undefined) {
    throw new Error(
      "usage: swiftintel.ts --clone <dir> --out <records.json> [--files list.txt] [--work dir] [--jobs 4] [--quiet]",
    );
  }
  const files = get("--files");
  const curation = get("--curation");
  return {
    clone: resolve(clone),
    out: resolve(out),
    ...(files === undefined ? {} : { files: resolve(files) }),
    ...(curation === undefined ? {} : { curation: resolve(curation) }),
    work: resolve(get("--work") ?? join(resolve(clone), ".build", "swiftintel")),
    jobs: Number(get("--jobs") ?? "4"),
    quiet: argv.includes("--quiet"),
  };
}

export async function runSwiftIntel(
  opts: Options,
  log: (s: string) => void,
): Promise<SwiftIntelDoc> {
  const si = new SwiftIntel(opts, log);
  const t0 = Date.now();
  await si.setup();
  await si.readPackage();
  await si.loadCorpusAndDepGraphs();
  const t1 = Date.now();
  let files: string[];
  if (opts.fileList !== undefined) {
    files = opts.fileList.filter((f) => f.endsWith(".swift"));
  } else if (opts.files !== undefined) {
    files = readFileSync(opts.files, "utf8")
      .split("\n")
      .map((l) => l.trim())
      .filter((l) => l !== "" && l.endsWith(".swift"));
  } else {
    files = si.packageFiles();
  }
  files = [...new Set(files)].sort();
  log(`swiftintel: sourcekit-lsp over ${files.length} file(s)`);
  await si.runLsp(files);
  const t2 = Date.now();
  const doc = await si.emit();
  doc.stats["msGraphs"] = t1 - t0;
  doc.stats["msLsp"] = t2 - t1;
  doc.stats["msEmit"] = Date.now() - t2;
  return doc;
}

const invokedDirectly =
  process.argv[1] !== undefined &&
  resolve(process.argv[1]) === fileURLToPath(import.meta.url);
if (invokedDirectly) {
  const opts = parseArgs(process.argv.slice(2));
  const log = opts.quiet
    ? (): void => undefined
    : (s: string): void => console.log(s);
  runSwiftIntel(opts, log)
    .then(async (doc) => {
      await writeFile(opts.out, `${JSON.stringify(doc, null, 0)}\n`);
      log(
        `swiftintel: wrote ${opts.out} — ${Object.keys(doc.files).length} file(s), ${Object.keys(doc.symbols).length} symbol(s)`,
      );
    })
    .catch((e: unknown) => {
      console.error(`swiftintel: ${String(e)}`);
      process.exitCode = 1;
    });
}
