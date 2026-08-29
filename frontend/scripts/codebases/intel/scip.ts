// SPDX-License-Identifier: AGPL-3.0-only
/**
 * Generic SCIP importer (the "precise" tier for every language that has a
 * SCIP indexer: scip-go, scip-typescript, scip-python, scip-php, scip-java,
 * scip-dotnet, rust-analyzer scip, scip-clang).
 *
 * Pipeline: run the configured indexer in the clone (dependencies already
 * installed) → `scip print --json index.scip` → parse Occurrences +
 * SymbolInformation → IntelFileRecords. Everything language-specific lives in
 * a small {@link ScipAdapter} (indexer command, version probe, how a parsed
 * SCIP symbol maps to def.where/pkg/version/url). The symbol-grammar parser and
 * the JSON → records mapping are shared and unit-tested with a hand-written
 * `scip print --json` fixture.
 *
 * SCIP references: symbol grammar and the Occurrence/SymbolInformation
 * messages of scip.proto (sourcegraph/scip). Field names below are the
 * protobuf-JSON (lowerCamelCase) names `scip print --json` emits.
 */
import { execFile as execFileCb } from "node:child_process";
import { readFile } from "node:fs/promises";
import { existsSync, readFileSync } from "node:fs";
import { join, resolve } from "node:path";
import { promisify } from "node:util";
import type {
  CodeIntelKind,
  CodeIntelRole,
} from "@monkeytype/schemas/codebases";
import type {
  IntelEnclosing,
  IntelExtractInput,
  IntelExtractor,
  IntelFileRecords,
  IntelOccurrence,
  IntelSymbol,
} from "./types";

const execFile = promisify(execFileCb);
const ONE_HOUR_MS = 60 * 60 * 1000;

/* ------------------------------ scip JSON ------------------------------- */

export type ScipSymbolInformation = {
  symbol: string;
  documentation?: string[];
  /** enum name ("Function") or number, depending on the printer */
  kind?: string | number;
  displayName?: string;
  signatureDocumentation?: { text?: string; language?: string };
  enclosingSymbol?: string;
  /** `is_implementation` edges (scip-go: a type → the interfaces it satisfies) */
  relationships?: { symbol: string; isImplementation?: boolean }[];
};

export type ScipOccurrence = {
  /** [line, col, endCol] or [line, col, endLine, endCol] (0-based) */
  range: number[];
  symbol: string;
  /** bitmask: Definition=1 Import=2 WriteAccess=4 ReadAccess=8 Generated=16 Test=32 ForwardDefinition=64 */
  symbolRoles?: number;
  /** full extent of a definition (function body etc.) */
  enclosingRange?: number[];
};

export type ScipDocument = {
  relativePath: string;
  language?: string;
  occurrences?: ScipOccurrence[];
  symbols?: ScipSymbolInformation[];
  /** "UTF8CodeUnitOffsetFromLineStart" | "UTF16…" | "UTF32…" | number */
  positionEncoding?: string | number;
};

export type ScipPrintIndex = {
  metadata?: {
    toolInfo?: { name?: string; version?: string };
    projectRoot?: string;
  };
  documents?: ScipDocument[];
  externalSymbols?: ScipSymbolInformation[];
};

export const SCIP_ROLE_DEFINITION = 1;
export const SCIP_ROLE_IMPORT = 2;

/* --------------------------- symbol grammar ----------------------------- */

export type ScipDescriptorKind =
  | "namespace"
  | "type"
  | "term"
  | "method"
  | "typeParameter"
  | "parameter"
  | "meta"
  | "macro";

export type ScipDescriptor = {
  name: string;
  kind: ScipDescriptorKind;
  /** method disambiguator, e.g. "" or "+1" */
  disambiguator?: string;
};

export type ParsedScipSymbol =
  | { local: true; id: string; raw: string }
  | {
      local: false;
      raw: string;
      scheme: string;
      manager: string;
      packageName: string;
      version: string;
      descriptors: ScipDescriptor[];
    };

/** Split the space-delimited head (scheme, manager, package, version) — a
 *  literal space inside a field is escaped as two spaces. */
function splitHead(raw: string): { fields: string[]; rest: string } {
  const fields: string[] = [];
  let cur = "";
  let i = 0;
  while (i < raw.length && fields.length < 4) {
    const ch = raw[i];
    if (ch === " ") {
      if (raw[i + 1] === " ") {
        cur += " ";
        i += 2;
        continue;
      }
      fields.push(cur);
      cur = "";
      i++;
      continue;
    }
    cur += ch;
    i++;
  }
  if (fields.length < 4) {
    fields.push(cur);
    return { fields, rest: "" };
  }
  return { fields, rest: raw.slice(i) };
}

const SUFFIX_KIND: Record<string, ScipDescriptorKind> = {
  "/": "namespace",
  "#": "type",
  ".": "term",
  ":": "meta",
  "!": "macro",
};

/** Parse the descriptor tail: `pkg/Type#method().` etc. */
export function parseScipDescriptors(tail: string): ScipDescriptor[] {
  const out: ScipDescriptor[] = [];
  let i = 0;
  const readName = (): string => {
    if (tail[i] === "`") {
      i++;
      let name = "";
      while (i < tail.length) {
        if (tail[i] === "`") {
          if (tail[i + 1] === "`") {
            name += "`";
            i += 2;
            continue;
          }
          i++;
          return name;
        }
        name += tail[i];
        i++;
      }
      return name;
    }
    let name = "";
    while (i < tail.length && !/[/#.:!()[\]`]/.test(tail[i] ?? "")) {
      name += tail[i];
      i++;
    }
    return name;
  };
  while (i < tail.length) {
    const ch = tail[i];
    if (ch === "(") {
      i++;
      const name = readName();
      if (tail[i] === ")") i++;
      out.push({ name, kind: "parameter" });
      continue;
    }
    if (ch === "[") {
      i++;
      const name = readName();
      if (tail[i] === "]") {
        i++;
      }
      out.push({ name, kind: "typeParameter" });
      continue;
    }
    const name = readName();
    const suffix = tail[i];
    if (suffix === undefined) {
      if (name.length > 0) {
        out.push({ name, kind: "term" });
      }
      break;
    }
    if (suffix === "(") {
      // method: name(disambiguator).
      i++;
      let dis = "";
      while (i < tail.length && tail[i] !== ")") {
        dis += tail[i];
        i++;
      }
      i++; // ')'
      if (tail[i] === ".") {
        i++;
      }
      out.push({ name, kind: "method", disambiguator: dis });
      continue;
    }
    const kind = SUFFIX_KIND[suffix];
    i++;
    if (kind === undefined) {
      // unknown suffix: keep going, treat as term to stay total
      out.push({ name, kind: "term" });
      continue;
    }
    out.push({ name, kind });
  }
  return out;
}

export function parseScipSymbol(raw: string): ParsedScipSymbol {
  if (raw.startsWith("local ")) {
    return { local: true, id: raw.slice("local ".length), raw };
  }
  const { fields, rest } = splitHead(raw);
  return {
    local: false,
    raw,
    scheme: fields[0] ?? "",
    manager: fields[1] ?? "",
    packageName: fields[2] ?? "",
    version: fields[3] ?? "",
    descriptors: parseScipDescriptors(rest),
  };
}

/** The last descriptor's name — the symbol's own name. */
export function scipSymbolName(sym: ParsedScipSymbol): string {
  if (sym.local) {
    return "";
  }
  return sym.descriptors[sym.descriptors.length - 1]?.name ?? "";
}

/** "container.name" for members: the descriptors after the last namespace. */
export function scipQualifiedName(sym: ParsedScipSymbol): string | undefined {
  if (sym.local) {
    return undefined;
  }
  const parts: string[] = [];
  for (const d of sym.descriptors) {
    if (d.kind === "namespace" || d.kind === "meta") {
      continue;
    }
    if (d.kind === "parameter" || d.kind === "typeParameter") {
      continue;
    }
    parts.push(d.name);
  }
  return parts.length > 1 ? parts.join(".") : undefined;
}

/** The namespace chain joined with "/" (e.g. a Go import path, a Python module). */
export function scipNamespace(sym: ParsedScipSymbol): string {
  if (sym.local) {
    return "";
  }
  return sym.descriptors
    .filter((d) => d.kind === "namespace")
    .map((d) => d.name)
    .join("/");
}

/* ------------------------------- kinds ---------------------------------- */

/** scip.proto SymbolInformation.Kind — the members we map (name and number). */
const SCIP_KIND_BY_NUMBER: Record<number, string> = {
  // numbers from scip.proto (sourcegraph/scip v0.9.0, SymbolInformation.Kind)
  7: "Class",
  8: "Constant",
  9: "Constructor",
  11: "Enum",
  12: "EnumMember",
  15: "Field",
  17: "Function",
  21: "Interface",
  25: "Macro",
  26: "Method",
  27: "MethodReceiver",
  29: "Module",
  30: "Namespace",
  35: "Package",
  37: "Parameter",
  41: "Property",
  44: "SelfParameter",
  49: "Struct",
  52: "ThisParameter",
  53: "Trait",
  54: "Type",
  55: "TypeAlias",
  58: "TypeParameter",
  59: "Union",
  61: "Variable",
  66: "AbstractMethod",
  67: "MethodSpecification",
  70: "TraitMethod",
  76: "SingletonMethod",
  77: "StaticDataMember",
  79: "StaticField",
  80: "StaticMethod",
  81: "StaticProperty",
  82: "StaticVariable",
};

const KIND_MAP: Record<string, CodeIntelKind> = {
  Function: "function",
  Macro: "function",
  Method: "method",
  AbstractMethod: "method",
  MethodSpecification: "method",
  TraitMethod: "method",
  SingletonMethod: "method",
  StaticMethod: "method",
  Constructor: "method",
  MethodReceiver: "parameter",
  Class: "class",
  Struct: "struct",
  Interface: "interface",
  Trait: "interface",
  Enum: "enum",
  EnumMember: "constant",
  Union: "type",
  Type: "type",
  TypeAlias: "type",
  TypeParameter: "type",
  Field: "field",
  Property: "field",
  StaticField: "field",
  StaticProperty: "field",
  StaticDataMember: "field",
  Constant: "constant",
  Variable: "variable",
  StaticVariable: "variable",
  Parameter: "parameter",
  SelfParameter: "parameter",
  ThisParameter: "parameter",
  Package: "package",
  Namespace: "package",
  Module: "module",
};

/** Our kind from SymbolInformation.kind, else from the descriptor grammar. */
export function scipKind(
  info: ScipSymbolInformation | undefined,
  sym: ParsedScipSymbol,
): CodeIntelKind {
  const k = info?.kind;
  const name =
    typeof k === "number"
      ? SCIP_KIND_BY_NUMBER[k]
      : typeof k === "string"
        ? k
        : undefined;
  if (name !== undefined) {
    const mapped = KIND_MAP[name];
    if (mapped !== undefined) {
      return mapped;
    }
  }
  if (sym.local) {
    return "variable";
  }
  const last = sym.descriptors[sym.descriptors.length - 1];
  const prev = sym.descriptors[sym.descriptors.length - 2];
  switch (last?.kind) {
    case "namespace":
      return "package";
    case "type":
      return "type";
    case "method":
      return prev?.kind === "type" ? "method" : "function";
    case "term":
      return prev?.kind === "type" ? "field" : "variable";
    case "parameter":
      return "parameter";
    case "typeParameter":
      return "type";
    case "macro":
      return "function";
    default:
      return "unknown";
  }
}

/** Role of an occurrence: definition/import from the role bits, otherwise
 *  derived from the symbol's kind (a real "call vs value" split needs the AST;
 *  the join keeps whatever the extractor says). */
export function scipRole(
  roles: number,
  kind: CodeIntelKind,
  sym: ParsedScipSymbol,
): CodeIntelRole {
  if ((roles & SCIP_ROLE_DEFINITION) !== 0) {
    return "def";
  }
  if ((roles & SCIP_ROLE_IMPORT) !== 0) {
    return "import";
  }
  if (sym.local || kind === "parameter") {
    return "local";
  }
  switch (kind) {
    case "function":
    case "method":
      return "call";
    case "field":
      return "field";
    case "type":
    case "struct":
    case "interface":
    case "class":
    case "enum":
      return "type";
    default:
      return "ref";
  }
}

/* ------------------------------ documentation --------------------------- */

const FENCE_RE = /^```[\w+-]*\s*\n([\s\S]*?)\n```\s*$/;

/** Signature: `signature_documentation.text`, else the first fenced code
 *  block of `documentation` (scip-go puts the hover signature there), else the
 *  display name. Whitespace-collapsed to one line. */
export function scipSignature(
  info: ScipSymbolInformation | undefined,
  fallbackName: string,
): string {
  const sig = info?.signatureDocumentation?.text?.trim();
  if (sig !== undefined && sig.length > 0) {
    return sig.replace(/\s+/g, " ");
  }
  for (const d of info?.documentation ?? []) {
    const m = FENCE_RE.exec(d.trim());
    if (m?.[1] !== undefined) {
      return m[1].replace(/\s+/g, " ").trim();
    }
  }
  const dn = info?.displayName?.trim();
  return dn !== undefined && dn.length > 0 ? dn : fallbackName;
}

/** Doc lines: every `documentation` entry that is NOT a fenced code block,
 *  markdown fences stripped, split into lines. */
export function scipDoc(
  info: ScipSymbolInformation | undefined,
): string[] | undefined {
  const out: string[] = [];
  for (const d of info?.documentation ?? []) {
    const t = d.trim();
    if (FENCE_RE.test(t)) {
      continue;
    }
    const stripped = t.replace(/```[\w+-]*\n[\s\S]*?\n```/g, "").trim();
    if (stripped.length === 0) {
      continue;
    }
    for (const line of stripped.split("\n")) {
      out.push(line.replace(/\s+$/, ""));
    }
  }
  return out.length > 0 ? out : undefined;
}

/* ----------------------------- positions -------------------------------- */

export type PositionEncoding = "utf8" | "utf16" | "utf32";

export function positionEncodingOf(
  doc: ScipDocument,
  fallback: PositionEncoding,
): PositionEncoding {
  const p = doc.positionEncoding;
  if (p === 1 || p === "UTF8CodeUnitOffsetFromLineStart") {
    return "utf8";
  }
  if (p === 2 || p === "UTF16CodeUnitOffsetFromLineStart") {
    return "utf16";
  }
  if (p === 3 || p === "UTF32CodeUnitOffsetFromLineStart") {
    return "utf32";
  }
  return fallback;
}

/** Convert a column in `enc` units to UTF-16 units on `lineText`. */
export function toUtf16Column(
  lineText: string,
  col: number,
  enc: PositionEncoding,
): number {
  if (enc === "utf16") {
    return col;
  }
  let units = 0; // in `enc`
  let u16 = 0;
  for (const ch of lineText) {
    if (units >= col) {
      break;
    }
    const cp = ch.codePointAt(0) ?? 0;
    units +=
      enc === "utf32"
        ? 1
        : cp < 0x80
          ? 1
          : cp < 0x800
            ? 2
            : cp < 0x10000
              ? 3
              : 4;
    u16 += ch.length;
  }
  return u16;
}

/* ------------------------------- adapter -------------------------------- */

export type ScipDefClass = {
  where: "corpus" | "stdlib" | "external";
  /** corpus: repo-relative path; stdlib: "<pkg>/<file>"; external: "<module>@<version>/<path>" */
  path?: string;
  pkg?: string;
  version?: string;
  url?: string;
  /** v2: module/package root ("std", "github.com/charmbracelet/x/term") */
  module?: string;
};

export type ScipIndexerCommand = {
  cmd: string;
  args: string[];
  /** default: the clone */
  cwd?: string;
  env?: Record<string, string>;
  timeoutMs?: number;
  /** where the indexer writes its output, relative to cwd (default index.scip) */
  output?: string;
};

export type ScipAdapter = {
  /** "scip-go" | "scip-typescript" | … (also the extractor id) */
  id: string;
  /** exact pinned versions for the sidecar's `tool` field; throw if missing */
  probe(): Promise<string>;
  indexer(input: IntelExtractInput): ScipIndexerCommand;
  /**
   * Classify a NON-local symbol that is not defined inside the index (or refine
   * one that is): stdlib vs external, pkg/version/url. `definedIn` is the
   * repo-relative path of the defining document when the index contains it.
   */
  classify(
    sym: Exclude<ParsedScipSymbol, { local: true }>,
    ctx: {
      name: string;
      kind: CodeIntelKind;
      definedIn?: string;
      definedLine?: number;
    },
  ): ScipDefClass;
  /** override kind inference */
  kindOf?(
    info: ScipSymbolInformation | undefined,
    sym: ParsedScipSymbol,
  ): CodeIntelKind | undefined;
  /** override signature extraction */
  signatureOf?(
    info: ScipSymbolInformation | undefined,
    sym: ParsedScipSymbol,
    name: string,
  ): string | undefined;
  /** column unit when the document leaves positionEncoding unspecified (default utf8) */
  defaultPositionEncoding?: PositionEncoding;
  /** scip CLI binary (default "scip") */
  scipCli?: string;
  /** extra args for `scip print` (default ["print", "--json", <index>]) */
  printArgs?(indexPath: string): string[];
};

/* ------------------------------- import --------------------------------- */

export type ScipImportOptions = {
  adapter: ScipAdapter;
  /** repo-relative paths that will be served (only these get records) */
  files: Set<string>;
  /** source of a served file (UTF-16 slicing) — undefined = skip the document */
  readSource: (rel: string) => string | undefined;
  log?: (s: string) => void;
};

export type ScipImportStats = {
  documents: number;
  occurrences: number;
  droppedMultiline: number;
  droppedNoSource: number;
  symbols: number;
};

/** Turn a parsed `scip print --json` index into per-file records. Pure. */
export function importScipIndex(
  rawIndex: ScipPrintIndex,
  opts: ScipImportOptions,
): { records: Map<string, IntelFileRecords>; stats: ScipImportStats } {
  // Accept the raw `scip print --json` shape (snake_case) as well as an
  // already-normalised index: normalisation is idempotent.
  const index = normalizeScipJson(rawIndex);
  const stats: ScipImportStats = {
    documents: 0,
    occurrences: 0,
    droppedMultiline: 0,
    droppedNoSource: 0,
    symbols: 0,
  };
  const docs = [...(index.documents ?? [])].sort((a, b) =>
    a.relativePath < b.relativePath
      ? -1
      : a.relativePath > b.relativePath
        ? 1
        : 0,
  );
  // symbol → SymbolInformation (document-level first, then external)
  const infos = new Map<string, ScipSymbolInformation>();
  // `local N` symbols are scoped to their document (the same string recurs
  // in every file), so their info/definition are looked up per document.
  const isLocal = (raw: string): boolean => raw.startsWith("local ");
  for (const d of docs) {
    for (const s of d.symbols ?? []) {
      if (!isLocal(s.symbol) && !infos.has(s.symbol)) {
        infos.set(s.symbol, s);
      }
    }
  }
  // scip-python lists stray `local N` entries under external_symbols; they
  // are document-scoped by the spec and must never enter the global map.
  for (const s of index.externalSymbols ?? []) {
    if (!isLocal(s.symbol) && !infos.has(s.symbol)) {
      infos.set(s.symbol, s);
    }
  }
  // symbol → definition site (first definition occurrence in path order)
  const defs = new Map<string, { path: string; line: number }>();
  for (const d of docs) {
    for (const o of d.occurrences ?? []) {
      if (isLocal(o.symbol)) {
        continue;
      }
      if (((o.symbolRoles ?? 0) & SCIP_ROLE_DEFINITION) === 0) {
        continue;
      }
      if (!defs.has(o.symbol) && o.range[0] !== undefined) {
        defs.set(o.symbol, { path: d.relativePath, line: o.range[0] + 1 });
      }
    }
  }
  const parsedCache = new Map<string, ParsedScipSymbol>();
  const parsed = (raw: string): ParsedScipSymbol => {
    let p = parsedCache.get(raw);
    if (p === undefined) {
      p = parseScipSymbol(raw);
      parsedCache.set(raw, p);
    }
    return p;
  };
  const fallbackEnc = opts.adapter.defaultPositionEncoding ?? "utf8";
  const records = new Map<string, IntelFileRecords>();
  for (const d of docs) {
    if (!opts.files.has(d.relativePath)) {
      continue;
    }
    const source = opts.readSource(d.relativePath);
    if (source === undefined) {
      stats.droppedNoSource++;
      continue;
    }
    stats.documents++;
    const enc = positionEncodingOf(d, fallbackEnc);
    const lines = source.split("\n");
    const symbols = new Map<string, IntelSymbol>();
    const occurrences: IntelOccurrence[] = [];
    const enclosing: IntelEnclosing[] = [];
    const symbolIdOf = (raw: string, sym: ParsedScipSymbol): string =>
      sym.local ? `local:${d.relativePath}:${sym.id}` : raw;
    const localInfos = new Map<string, ScipSymbolInformation>();
    for (const s of d.symbols ?? []) {
      if (isLocal(s.symbol) && !localInfos.has(s.symbol)) {
        localInfos.set(s.symbol, s);
      }
    }
    const localDefs = new Map<string, { path: string; line: number }>();
    for (const o of d.occurrences ?? []) {
      if (
        !isLocal(o.symbol) ||
        ((o.symbolRoles ?? 0) & SCIP_ROLE_DEFINITION) === 0
      ) {
        continue;
      }
      if (!localDefs.has(o.symbol) && o.range[0] !== undefined) {
        localDefs.set(o.symbol, { path: d.relativePath, line: o.range[0] + 1 });
      }
    }
    for (const o of d.occurrences ?? []) {
      const r = o.range;
      const line = r[0];
      const col = r[1];
      if (line === undefined || col === undefined) {
        continue;
      }
      const endLine = r.length === 4 ? r[2] : line;
      const endCol = r.length === 4 ? r[3] : r[2];
      if (endLine !== line || endCol === undefined) {
        stats.droppedMultiline++;
        continue;
      }
      const text = lines[line];
      if (text === undefined) {
        continue;
      }
      const c0 = toUtf16Column(text, col, enc);
      const c1 = toUtf16Column(text, endCol, enc);
      if (c1 <= c0) {
        continue;
      }
      stats.occurrences++;
      const sym = parsed(o.symbol);
      const id = symbolIdOf(o.symbol, sym);
      const info = sym.local ? localInfos.get(o.symbol) : infos.get(o.symbol);
      const name = text.slice(c0, c1);
      const roles = o.symbolRoles ?? 0;
      if (!symbols.has(id)) {
        const definedAt = sym.local
          ? localDefs.get(o.symbol)
          : defs.get(o.symbol);
        symbols.set(
          id,
          buildScipSymbol(id, sym, info, name, opts.adapter, definedAt),
        );
        stats.symbols++;
      }
      const s = symbols.get(id);
      const kind = s?.kind ?? "unknown";
      occurrences.push({
        line,
        col: c0,
        length: c1 - c0,
        symbolId: id,
        role: scipRole(roles, kind, sym),
      });
      const er = o.enclosingRange;
      if (
        (roles & SCIP_ROLE_DEFINITION) !== 0 &&
        er !== undefined &&
        er[0] !== undefined
      ) {
        const eEndRaw = er.length === 4 ? er[2] : er[0];
        const eEnd = eEndRaw ?? er[0];
        enclosing.push({ line: er[0], endLine: eEnd, symbolId: id });
      }
    }
    records.set(d.relativePath, {
      path: d.relativePath,
      symbols,
      occurrences,
      ...(enclosing.length > 0 ? { enclosing } : {}),
    });
  }
  return { records, stats };
}

/** One IntelSymbol from a SCIP symbol + its SymbolInformation (exported for
 *  adapters that materialise symbols the served files never reference
 *  directly, e.g. the members of a referenced type). */
export function buildScipSymbol(
  id: string,
  sym: ParsedScipSymbol,
  info: ScipSymbolInformation | undefined,
  nameFromSource: string,
  adapter: ScipAdapter,
  definedAt: { path: string; line: number } | undefined,
): IntelSymbol {
  const descriptorName = scipSymbolName(sym);
  const name = descriptorName.length > 0 ? descriptorName : nameFromSource;
  const kind = adapter.kindOf?.(info, sym) ?? scipKind(info, sym);
  const signature =
    adapter.signatureOf?.(info, sym, name) ?? scipSignature(info, name);
  const doc = scipDoc(info);
  let def: IntelSymbol["def"];
  if (sym.local) {
    def =
      definedAt === undefined
        ? { where: "corpus", path: "" }
        : { where: "corpus", path: definedAt.path, line: definedAt.line };
  } else {
    const cls = adapter.classify(sym, {
      name,
      kind,
      definedIn: definedAt?.path,
      definedLine: definedAt?.line,
    });
    def = { where: cls.where, path: cls.path ?? definedAt?.path ?? "" };
    if (cls.where === "corpus" && definedAt !== undefined) {
      def.path = cls.path ?? definedAt.path;
      def.line = definedAt.line;
    }
    if (cls.pkg !== undefined) {
      def.pkg = cls.pkg;
    }
    if (cls.version !== undefined) {
      def.version = cls.version;
    }
    if (cls.url !== undefined) {
      def.url = cls.url;
    }
    if (cls.module !== undefined) {
      def.module = cls.module;
    }
  }
  const out: IntelSymbol = { id, kind, name, signature, def, tier: "precise" };
  const q = scipQualifiedName(sym);
  if (q !== undefined) {
    out.qualifiedName = q;
  }
  if (doc !== undefined) {
    out.doc = doc;
  }
  return out;
}

/* ------------------------------ printer JSON ---------------------------- */

/**
 * `scip print --json` (scip CLI v0.9.0) emits the protobuf field names in
 * snake_case (`relative_path`, `symbol_roles`, `enclosing_range`,
 * `signature_documentation`, `display_name`, `external_symbols`); older
 * printers and protobuf-JSON use lowerCamelCase. Accept both — the importer
 * reads the camelCase names. Only the fields the importer uses are mapped.
 */
export function normalizeScipJson(raw: unknown): ScipPrintIndex {
  const r = (raw ?? {}) as Record<string, unknown>;
  const pick = <T>(
    o: Record<string, unknown>,
    camel: string,
    snake: string,
  ): T | undefined => (o[camel] ?? o[snake]) as T | undefined;
  const symbolInfo = (s: Record<string, unknown>): ScipSymbolInformation => {
    const out: ScipSymbolInformation = {
      symbol: typeof s["symbol"] === "string" ? s["symbol"] : "",
    };
    const doc = s["documentation"];
    if (Array.isArray(doc)) {
      out.documentation = doc.map(String);
    }
    const kind = s["kind"];
    if (typeof kind === "string" || typeof kind === "number") {
      out.kind = kind;
    }
    const dn = pick<string>(s, "displayName", "display_name");
    if (dn !== undefined) {
      out.displayName = dn;
    }
    const sig = pick<{ text?: string; language?: string }>(
      s,
      "signatureDocumentation",
      "signature_documentation",
    );
    if (sig !== undefined) {
      out.signatureDocumentation = sig;
    }
    const enc = pick<string>(s, "enclosingSymbol", "enclosing_symbol");
    if (enc !== undefined) {
      out.enclosingSymbol = enc;
    }
    const rels = s["relationships"];
    if (Array.isArray(rels)) {
      const mapped = rels
        .map((rel) => {
          const o = (rel ?? {}) as Record<string, unknown>;
          const symbol = typeof o["symbol"] === "string" ? o["symbol"] : "";
          const impl = pick<boolean>(
            o,
            "isImplementation",
            "is_implementation",
          );
          return {
            symbol,
            ...(impl === undefined ? {} : { isImplementation: impl }),
          };
        })
        .filter((rel) => rel.symbol !== "");
      if (mapped.length > 0) {
        out.relationships = mapped;
      }
    }
    return out;
  };
  const occurrence = (o: Record<string, unknown>): ScipOccurrence => {
    const out: ScipOccurrence = {
      range: (o["range"] as number[] | undefined) ?? [],
      symbol: typeof o["symbol"] === "string" ? o["symbol"] : "",
    };
    const roles = pick<number>(o, "symbolRoles", "symbol_roles");
    if (roles !== undefined) {
      out.symbolRoles = roles;
    }
    const er = pick<number[]>(o, "enclosingRange", "enclosing_range");
    if (er !== undefined) {
      out.enclosingRange = er;
    }
    return out;
  };
  const document = (d: Record<string, unknown>): ScipDocument => {
    const out: ScipDocument = {
      relativePath: pick<string>(d, "relativePath", "relative_path") ?? "",
    };
    if (typeof d["language"] === "string") {
      out.language = d["language"];
    }
    const occ = d["occurrences"];
    if (Array.isArray(occ)) {
      out.occurrences = occ.map((o) =>
        occurrence(o as Record<string, unknown>),
      );
    }
    const syms = d["symbols"];
    if (Array.isArray(syms)) {
      out.symbols = syms.map((s) => symbolInfo(s as Record<string, unknown>));
    }
    const pe = pick<string | number>(
      d,
      "positionEncoding",
      "position_encoding",
    );
    if (pe !== undefined) {
      out.positionEncoding = pe;
    }
    return out;
  };
  const out: ScipPrintIndex = {};
  const meta = r["metadata"] as Record<string, unknown> | undefined;
  if (meta !== undefined) {
    const ti = pick<{ name?: string; version?: string }>(
      meta,
      "toolInfo",
      "tool_info",
    );
    const pr = pick<string>(meta, "projectRoot", "project_root");
    out.metadata = {
      ...(ti === undefined ? {} : { toolInfo: ti }),
      ...(pr === undefined ? {} : { projectRoot: pr }),
    };
  }
  const docs = r["documents"];
  if (Array.isArray(docs)) {
    out.documents = docs.map((d) => document(d as Record<string, unknown>));
  }
  const ext = pick<unknown[]>(r, "externalSymbols", "external_symbols");
  if (Array.isArray(ext)) {
    out.externalSymbols = ext.map((s) =>
      symbolInfo(s as Record<string, unknown>),
    );
  }
  return out;
}

/** Alias kept for the scip-python adapter/spec (P-py named it this way). */
export const normalizeScipPrintJson = normalizeScipJson;

/* ------------------------------ extractor ------------------------------- */

/** Run the adapter's indexer + `scip print --json`, then import. */
export function createScipExtractor(adapter: ScipAdapter): IntelExtractor {
  return {
    id: adapter.id,
    tier: "precise",
    probe: async () => adapter.probe(),
    async extract(input) {
      const cmd = adapter.indexer(input);
      const cwd = cmd.cwd ?? input.inputDir;
      input.log(
        `[${adapter.id}] ${cmd.cmd} ${cmd.args.join(" ")} (cwd ${cwd})`,
      );
      const t0 = Date.now();
      await execFile(cmd.cmd, cmd.args, {
        cwd,
        env: { ...process.env, ...cmd.env },
        timeout: cmd.timeoutMs ?? ONE_HOUR_MS,
        maxBuffer: 256 * 1024 * 1024,
      });
      input.log(
        `[${adapter.id}] indexer finished in ${((Date.now() - t0) / 1000).toFixed(1)}s`,
      );
      const indexPath = resolve(cwd, cmd.output ?? "index.scip");
      if (!existsSync(indexPath)) {
        throw new Error(`[${adapter.id}] indexer produced no ${indexPath}`);
      }
      const customPrint = adapter.printArgs?.(indexPath);
      const printArgs = customPrint ?? ["print", "--json", indexPath];
      const { stdout } = await execFile(adapter.scipCli ?? "scip", printArgs, {
        cwd,
        maxBuffer: 4 * 1024 * 1024 * 1024 - 1,
        timeout: 30 * 60 * 1000,
      });
      const index = normalizeScipJson(JSON.parse(stdout));
      const files = new Set(input.files);
      const sources = new Map<string, string | undefined>();
      const readSource = (rel: string): string | undefined => {
        if (!sources.has(rel)) {
          const p = join(input.inputDir, rel);
          sources.set(rel, existsSync(p) ? readFileSyncUtf8(p) : undefined);
        }
        return sources.get(rel);
      };
      const { records, stats } = importScipIndex(index, {
        adapter,
        files,
        readSource,
        log: input.log,
      });
      input.log(
        `[${adapter.id}] imported ${stats.documents} document(s), ${stats.occurrences} occurrence(s), ${stats.symbols} symbol(s)${
          stats.droppedMultiline > 0
            ? `, ${stats.droppedMultiline} multi-line dropped`
            : ""
        }`,
      );
      return records;
    },
  };
}

// The import loop wants a sync read to keep the per-document closure simple;
// Node's sync API is fine at this scale.
function readFileSyncUtf8(p: string): string {
  return readFileSync(p, "utf8");
}

/** Convenience for adapters' probe(): `cmd --version` → first line. */
export async function versionOf(
  cmd: string,
  args: string[] = ["--version"],
): Promise<string> {
  const { stdout, stderr } = await execFile(cmd, args, { timeout: 30_000 });
  const line = `${stdout}\n${stderr}`
    .split("\n")
    .map((l) => l.trim())
    .find((l) => l.length > 0);
  return line ?? "";
}

// `readFile` is re-exported for adapters that read go.mod / package.json.
export { readFile };
