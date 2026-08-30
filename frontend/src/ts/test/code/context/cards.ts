// SPDX-License-Identifier: AGPL-3.0-only
/**
 * Panel v2 card model (intel-spec-v2 §4): pure builders from a Candidate (+
 * the provider's symbol table for drill targets) to the kind-specific focus
 * card the components render. Nothing here parses source or guesses — every
 * row is a field of the sidecar; an absent field is an absent row.
 *
 *  - originOf: the fixed origin vocabulary + colour key + link;
 *  - buildFocusCard: function / type / variable / package / generic card with
 *    an ordered list of `drillables` (what Alt+↑/↓ move over, Alt+Enter opens);
 *  - lineFacts: the deterministic one-liner from the line's roles;
 *  - alsoOnLine: the other resolved symbols of the line (deduped by id).
 */
import type {
  CodeIntelDef,
  CodeIntelMember,
  CodeIntelMemberKind,
  CodeIntelSignature,
  CodeIntelTypeRef,
  CodeIntelTypeShape,
} from "@monkeytype/schemas/codebases";
import type { Candidate, ElementContext, LineContext } from "./types";

export type OriginWhere = CodeIntelDef["where"];

export type Origin = {
  where: OriginWhere;
  /** fixed vocabulary: "this codebase · tty.go:41" / "standard library ·
   *  go1.27.0 · fmt" / "external · github.com/charmbracelet/x/term@v0.2.2" */
  label: string;
  /** one word for chips/facts: "this codebase" | "stdlib" | "external" */
  short: string;
  url?: string;
  module?: string;
  version?: string;
  path?: string;
  line?: number;
  /** corpus symbol defined in the file being typed */
  thisFile: boolean;
};

export const ORIGIN_SHORT: Record<OriginWhere, string> = {
  corpus: "this codebase",
  stdlib: "stdlib",
  external: "external",
};

export function originOf(def: CodeIntelDef, currentFileId?: string): Origin {
  const thisFile =
    def.where === "corpus" &&
    def.fileId !== undefined &&
    def.fileId === currentFileId;
  const o: Origin = {
    where: def.where,
    label: "",
    short: ORIGIN_SHORT[def.where],
    thisFile,
  };
  if (def.url !== undefined) o.url = def.url;
  if (def.version !== undefined) o.version = def.version;
  if (def.line !== undefined) o.line = def.line;
  if (def.path.length > 0) o.path = def.path;
  const module = def.module ?? def.pkg;
  if (module !== undefined) o.module = module;
  if (def.where === "corpus") {
    const where = thisFile ? "this file" : def.path;
    const line = def.line === undefined ? "" : `:${def.line}`;
    o.label = `this codebase · ${where}${line}`;
  } else if (def.where === "stdlib") {
    const pkg = def.pkg ?? def.module ?? def.path;
    const v = def.version === undefined ? "" : ` · ${def.version}`;
    o.label = `standard library${v} · ${pkg}`;
  } else {
    const mod = def.module ?? def.pkg ?? def.path;
    const v = def.version === undefined ? "" : `@${def.version}`;
    o.label = `external · ${mod}${v}`;
  }
  return o;
}

/** A type chip: text + drill target (head symbol) + nested resolvable parts. */
export type TypeChip = {
  text: string;
  symbol?: number;
  parts: { text: string; symbol?: number; at: [number, number] }[];
};

export function typeChipOf(ref: CodeIntelTypeRef): TypeChip {
  const chip: TypeChip = { text: ref.text, parts: [] };
  if (ref.symbol !== undefined) chip.symbol = ref.symbol;
  for (const p of ref.parts ?? []) {
    const part: TypeChip["parts"][number] = { text: p.text, at: p.at };
    if (p.symbol !== undefined) part.symbol = p.symbol;
    chip.parts.push(part);
  }
  return chip;
}

/** What Alt+↑/↓ move over and Alt+Enter opens. `key` is unique per card. */
export type Drillable = { key: string; symbol: number; label: string };

export type ParamRow = {
  name?: string;
  /** Python's bare `*` / `/` separators: keyword-only from here / positional-only up to here (not a parameter) */
  marker?: "*" | "/";
  type?: TypeChip;
  default?: string;
  variadic: boolean;
  optional: boolean;
  doc?: string;
  /** drillable key of the type chip, when it has a symbol */
  drillKey?: string;
};

export type MemberRow = {
  /** stable within a card: `${kind}:${name}` — the expansion set and
   *  `data-member-key` are keyed on it, so expansion survives a rebuild of
   *  the card (Alt+D) */
  key: string;
  name: string;
  kind: CodeIntelMemberKind;
  type?: TypeChip;
  sig?: CodeIntelSignature;
  /** one-line rendering of `sig` (or the sidecar's sigText) */
  sigText?: string;
  doc?: string;
  symbol?: number;
  exported: boolean;
  static: boolean;
  /** drillable key (member symbol, else its type's symbol) */
  drillKey?: string;
  /** the row has a detail block to expand: a doc or a structured `sig` */
  expandable: boolean;
  /** `sig` as rows (receiver / parameters / returns), built with a throwaway
   *  sink: their `drillKey`s (`${key}.recv` / `.p<i>` / `.r<i>`) are NOT in
   *  the card's keyboard `drillables` — their chips open by mouse through
   *  `onOpenSymbol`. Empty when there is no `sig`. */
  receiver?: ParamRow;
  params: ParamRow[];
  returns: ParamRow[];
};

export type MemberGroup = {
  kind: CodeIntelMemberKind;
  label: string;
  members: MemberRow[];
};

const GROUP_LABEL: Record<CodeIntelMemberKind, string> = {
  field: "fields",
  method: "methods",
  variant: "variants",
  constant: "constants",
  property: "properties",
  constructor: "constructors",
  type: "types",
  embedded: "embedded",
};
const GROUP_ORDER: CodeIntelMemberKind[] = [
  "constructor",
  "field",
  "property",
  "method",
  "variant",
  "constant",
  "embedded",
  "type",
];

/** Members shown before Alt+D expands the list. */
export const MEMBER_PREVIEW = 12;
/** Members in the variable card's compact preview of its declared type. */
export const DECLARED_TYPE_PREVIEW = 5;

type Base = {
  candidate: Candidate;
  origin: Origin;
  name: string;
  qualifiedName?: string;
  /** first paragraph of the doc */
  docFirst?: string;
  /** the whole doc */
  doc?: string;
  hasMoreDoc: boolean;
  /** the v1 one-line signature (always present; the fallback when no `sig`) */
  signature: string;
  /**
   * v3 (intel-spec-v2 §1.1): the name THIS FILE writes the symbol under when
   * it is not `name` — `import okio.Socket as OkioSocket` shows "Socket" with
   * "imported as OkioSocket". Taken from the sidecar's `aliases` table
   * (authoritative) and, for a package with no binding recorded, from the
   * element text as typed.
   */
  alias?: string;
  drillables: Drillable[];
};

export type FunctionCard = Base & {
  card: "function";
  keyword?: string;
  modifiers: string[];
  receiver?: ParamRow;
  typeParams: string[];
  params: ParamRow[];
  returns: ParamRow[];
  /** true when the sidecar carries a structured `sig` */
  structured: boolean;
};

export type TypeCard = Base & {
  card: "type";
  shape?: CodeIntelTypeShape;
  underlying?: TypeChip;
  extends: TypeChip[];
  implements: TypeChip[];
  typeParams: string[];
  groups: MemberGroup[];
  /** members carried by the sidecar (≤ CODE_INTEL_MEMBER_CAP) */
  carried: number;
  /** true count when the sidecar says so */
  total: number;
  /** members visible before Alt+D */
  shown: number;
  hasMoreMembers: boolean;
  structured: boolean;
  /** header chips (underlying/extends/implements) drill keys, in order */
  headerDrillKeys: string[];
};

export type VariableCard = Base & {
  card: "variable";
  /** "parameter" | "variable" | "field" | "constant" | "local" */
  kindLabel: string;
  declaredType?: TypeChip;
  declaredTypeDrillKey?: string;
  /** "declared at line 43" / "declared in tea.go:525" */
  declaredAt: string;
  /** enclosing function for parameters ("parameter of restoreInput") */
  parameterOf?: string;
  /** compact preview of the declared type's shape */
  preview?: {
    typeName: string;
    shape?: CodeIntelTypeShape;
    members: MemberRow[];
    total: number;
  };
};

export type PackageCard = Base & {
  card: "package";
  path: string;
  version?: string;
  /** counts from the shared table when it knows them */
  counts?: { functions: number; types: number };
};

export type GenericCard = Base & { card: "symbol" };

export type FocusCard =
  | FunctionCard
  | TypeCard
  | VariableCard
  | PackageCard
  | GenericCard;

export function firstParagraph(doc: string | undefined): string | undefined {
  if (doc === undefined) return undefined;
  const idx = doc.indexOf("\n\n");
  return idx < 0 ? doc : doc.slice(0, idx);
}

function base(
  cand: Candidate,
  currentFileId: string | undefined,
  alias?: string,
): Base {
  const docFirst = firstParagraph(cand.doc);
  const b: Base = {
    candidate: cand,
    origin: originOf(cand.def, currentFileId),
    name: cand.name,
    hasMoreDoc: cand.doc !== undefined && docFirst !== cand.doc,
    signature: cand.signature,
    drillables: [],
  };
  if (cand.qualifiedName !== undefined) b.qualifiedName = cand.qualifiedName;
  if (cand.doc !== undefined) b.doc = cand.doc;
  if (docFirst !== undefined) b.docFirst = docFirst;
  if (alias !== undefined && alias !== cand.name) b.alias = alias;
  return b;
}

/** One-line rendering of a structured signature for member rows:
 *  `(params) → returns` (Go/TS style, language-neutral). */
export function sigLine(sig: CodeIntelSignature): string {
  const p = sig.params
    .map((x) => {
      const name = x.name ?? "";
      const type = x.type?.text ?? "";
      if (
        type.length === 0 &&
        x.default === undefined &&
        (name === "*" || name === "/")
      ) {
        return name;
      }
      const v = x.variadic === true ? "..." : "";
      const d = x.default === undefined ? "" : ` = ${x.default}`;
      const sep = name.length > 0 && type.length > 0 ? " " : "";
      return `${name}${x.optional === true ? "?" : ""}${sep}${v}${type}${d}`;
    })
    .join(", ");
  const r = sig.returns
    .map((x) => {
      const name = x.name ?? "";
      const type = x.type?.text ?? "";
      return name.length > 0 && type.length > 0
        ? `${name} ${type}`
        : `${name}${type}`;
    })
    .join(", ");
  const ret =
    sig.returns.length === 0
      ? ""
      : ` → ${sig.returns.length > 1 ? `(${r})` : r}`;
  return `(${p})${ret}`;
}

export type DrillSink = {
  drillables: Drillable[];
  used: Set<number>;
  /** names the frames (see `frameLabel`); absent = the chip text verbatim */
  resolve?: (index: number) => Candidate | undefined;
};

const UNION_TEXT = /\s\|\s/;

/** Breadcrumb label of a frame opened from a type chip: the chip text —
 *  except a union (`URL | str`, `AuthTypes | UseClientDefault | None`) opens
 *  its HEAD type only, so the frame is named like that card's header
 *  (`URL`) rather than as if a `URL | str` card existed. */
export function frameLabel(
  text: string,
  symbol: number,
  resolve: ((index: number) => Candidate | undefined) | undefined,
): string {
  if (resolve === undefined || !UNION_TEXT.test(text)) return text;
  const c = resolve(symbol);
  return c === undefined ? text : (c.qualifiedName ?? c.name);
}

function addDrill(
  sink: DrillSink,
  key: string,
  symbol: number | undefined,
  label: string,
): string | undefined {
  if (symbol === undefined) return undefined;
  sink.drillables.push({
    key,
    symbol,
    label: frameLabel(label, symbol, sink.resolve),
  });
  sink.used.add(symbol);
  return key;
}

function paramRow(
  p: CodeIntelSignature["params"][number],
  key: string,
  sink: DrillSink,
): ParamRow {
  const row: ParamRow = {
    variadic: p.variadic === true,
    optional: p.optional === true,
  };
  if (
    p.type === undefined &&
    p.default === undefined &&
    (p.name === "*" || p.name === "/")
  ) {
    row.marker = p.name;
    return row;
  }
  if (p.name !== undefined) row.name = p.name;
  if (p.default !== undefined) row.default = p.default;
  if (p.doc !== undefined) row.doc = p.doc;
  if (p.type !== undefined) {
    row.type = typeChipOf(p.type);
    const k = addDrill(sink, key, row.type.symbol, p.type.text);
    if (k !== undefined) row.drillKey = k;
  }
  return row;
}

/** One member of a type card (or of the variable card's declared-type
 *  preview). `drillKey` is the card-level key handed to `sink`; the nested
 *  signature rows use a throwaway sink so they never become drillables. */
export function memberRow(
  m: CodeIntelMember,
  drillKey: string,
  sink: DrillSink | undefined,
): MemberRow {
  const key = `${m.kind}:${m.name}`;
  const row: MemberRow = {
    key,
    name: m.name,
    kind: m.kind,
    exported: m.exported === true,
    static: m.static === true,
    expandable: m.doc !== undefined || m.sig !== undefined,
    params: [],
    returns: [],
  };
  if (m.type !== undefined) row.type = typeChipOf(m.type);
  if (m.sig !== undefined) {
    row.sig = m.sig;
    row.sigText = sigLine(m.sig);
    const nested: DrillSink = { drillables: [], used: new Set() };
    if (m.sig.receiver !== undefined) {
      row.receiver = paramRow(m.sig.receiver, `${key}.recv`, nested);
    }
    row.params = m.sig.params.map((p, i) => paramRow(p, `${key}.p${i}`, nested));
    row.returns = m.sig.returns.map((p, i) => paramRow(p, `${key}.r${i}`, nested));
  } else if (m.sigText !== undefined) {
    row.sigText = m.sigText;
  }
  if (m.doc !== undefined) row.doc = m.doc;
  if (m.symbol !== undefined) row.symbol = m.symbol;
  if (sink !== undefined) {
    const target = m.symbol ?? row.type?.symbol;
    const k = addDrill(sink, drillKey, target, m.name);
    if (k !== undefined) row.drillKey = k;
  }
  return row;
}

/** Every member row of a card, groups top to bottom (the type card's groups,
 *  or the variable card's declared-type preview). */
export function memberRowsOf(card: FocusCard | undefined): MemberRow[] {
  if (card?.card === "type") return card.groups.flatMap((g) => g.members);
  if (card?.card === "variable") return card.preview?.members ?? [];
  return [];
}

export function groupMembers(members: MemberRow[]): MemberGroup[] {
  const by = new Map<CodeIntelMemberKind, MemberRow[]>();
  for (const m of members) {
    const list = by.get(m.kind);
    if (list === undefined) by.set(m.kind, [m]);
    else list.push(m);
  }
  const out: MemberGroup[] = [];
  for (const kind of GROUP_ORDER) {
    const list = by.get(kind);
    if (list !== undefined) {
      out.push({ kind, label: GROUP_LABEL[kind], members: list });
    }
  }
  return out;
}

const TYPE_KINDS = new Set(["type", "struct", "interface", "class", "enum"]);
const FUNC_KINDS = new Set(["function", "method"]);
const VAR_KINDS = new Set(["variable", "constant", "parameter", "field"]);
const PKG_KINDS = new Set(["package", "module"]);

export type BuildOptions = {
  currentFileId?: string;
  /** enclosing symbol's name (for "parameter of X") */
  enclosingName?: string;
  /** the element text as typed (package alias) */
  elementText?: string;
  /** v3 §1.1: the name this file binds the symbol to, from the sidecar's
   *  `aliases` table (`provider.aliasOf`) — authoritative, unlike the text */
  alias?: string;
  /** Alt+D state: expands the member list */
  expanded?: boolean;
  /** symbol table lookup (provider.symbol) for the declared-type preview */
  resolve: (index: number) => Candidate | undefined;
  /** exported function/type counts of a package path, when the (shared)
   *  symbol table knows any symbol of that package */
  packageCounts?: (
    pkg: string,
  ) => { functions: number; types: number } | undefined;
};

export function buildFunctionCard(
  cand: Candidate,
  opts: BuildOptions,
): FunctionCard {
  const sink: DrillSink = { drillables: [], used: new Set(), resolve: opts.resolve };
  const sig = cand.sig;
  const card: FunctionCard = {
    ...base(cand, opts.currentFileId, opts.alias),
    card: "function",
    modifiers: sig?.modifiers ?? [],
    typeParams: sig?.typeParams ?? [],
    params: [],
    returns: [],
    structured: sig !== undefined,
  };
  if (sig === undefined) return card;
  if (sig.keyword !== undefined) card.keyword = sig.keyword;
  if (sig.receiver !== undefined) {
    card.receiver = paramRow(sig.receiver, "recv", sink);
  }
  card.params = sig.params.map((p, i) => paramRow(p, `p${i}`, sink));
  card.returns = sig.returns.map((p, i) => paramRow(p, `r${i}`, sink));
  card.drillables = sink.drillables;
  return card;
}

export function buildTypeCard(cand: Candidate, opts: BuildOptions): TypeCard {
  const sink: DrillSink = { drillables: [], used: new Set(), resolve: opts.resolve };
  const t = cand.type;
  const card: TypeCard = {
    ...base(cand, opts.currentFileId, opts.alias),
    card: "type",
    extends: [],
    implements: [],
    typeParams: t?.typeParams ?? [],
    groups: [],
    carried: 0,
    total: 0,
    shown: 0,
    hasMoreMembers: false,
    structured: t !== undefined,
    headerDrillKeys: [],
  };
  if (t === undefined) return card;
  card.shape = t.shape;
  if (t.underlying !== undefined) {
    card.underlying = typeChipOf(t.underlying);
    const k = addDrill(
      sink,
      "underlying",
      card.underlying.symbol,
      t.underlying.text,
    );
    if (k !== undefined) card.headerDrillKeys.push(k);
  }
  (t.extends ?? []).forEach((e, i) => {
    const chip = typeChipOf(e);
    card.extends.push(chip);
    const k = addDrill(sink, `ext${i}`, chip.symbol, e.text);
    if (k !== undefined) card.headerDrillKeys.push(k);
  });
  (t.implements ?? []).forEach((e, i) => {
    const chip = typeChipOf(e);
    card.implements.push(chip);
    const k = addDrill(sink, `impl${i}`, chip.symbol, e.text);
    if (k !== undefined) card.headerDrillKeys.push(k);
  });
  card.carried = t.members.length;
  card.total = t.memberTotal ?? t.members.length;
  const limit =
    opts.expanded === true
      ? t.members.length
      : Math.min(MEMBER_PREVIEW, t.members.length);
  card.shown = limit;
  card.hasMoreMembers = card.total > limit;
  const rows = t.members
    .slice(0, limit)
    .map((m, i) => memberRow(m, `m${i}`, sink));
  card.groups = groupMembers(rows);
  card.drillables = sink.drillables;
  return card;
}

const KIND_LABEL: Record<string, string> = {
  variable: "variable",
  constant: "constant",
  parameter: "parameter",
  field: "field",
};

export function buildVariableCard(
  cand: Candidate,
  opts: BuildOptions,
): VariableCard {
  const sink: DrillSink = { drillables: [], used: new Set(), resolve: opts.resolve };
  const def = cand.def;
  let declaredAt: string;
  if (
    def.where === "corpus" &&
    def.fileId !== undefined &&
    def.fileId === opts.currentFileId
  ) {
    declaredAt =
      def.line === undefined
        ? "declared in this file"
        : `declared at line ${def.line}`;
  } else if (def.where === "corpus") {
    declaredAt = `declared in ${def.path}${def.line === undefined ? "" : `:${def.line}`}`;
  } else {
    declaredAt = originOf(def, opts.currentFileId).label;
  }
  const card: VariableCard = {
    ...base(cand, opts.currentFileId, opts.alias),
    card: "variable",
    kindLabel: KIND_LABEL[cand.kind] ?? cand.kind,
    declaredAt,
  };
  if (cand.kind === "parameter" && opts.enclosingName !== undefined) {
    card.parameterOf = opts.enclosingName;
  }
  if (cand.declaredType !== undefined) {
    card.declaredType = typeChipOf(cand.declaredType);
    const k = addDrill(
      sink,
      "type",
      card.declaredType.symbol,
      cand.declaredType.text,
    );
    if (k !== undefined) card.declaredTypeDrillKey = k;
    for (const [i, p] of card.declaredType.parts.entries()) {
      addDrill(sink, `part${i}`, p.symbol, p.text);
    }
    const target =
      card.declaredType.symbol === undefined
        ? undefined
        : opts.resolve(card.declaredType.symbol);
    if (target?.type !== undefined) {
      const members = target.type.members
        .slice(0, DECLARED_TYPE_PREVIEW)
        .map((m, i) => memberRow(m, `pm${i}`, sink));
      card.preview = {
        typeName: target.qualifiedName ?? target.name,
        shape: target.type.shape,
        members,
        total: target.type.memberTotal ?? target.type.members.length,
      };
    }
  }
  card.drillables = sink.drillables;
  return card;
}

export function buildPackageCard(
  cand: Candidate,
  opts: BuildOptions,
): PackageCard {
  const path = cand.qualifiedName ?? cand.def.pkg ?? cand.name;
  const card: PackageCard = {
    ...base(cand, opts.currentFileId, opts.alias),
    card: "package",
    path,
  };
  if (card.alias !== undefined) {
    // the sidecar declared the binding — nothing to infer
  } else if (
    opts.elementText !== undefined &&
    opts.elementText !== path &&
    opts.elementText !== cand.name
  ) {
    card.alias = opts.elementText;
  } else if (
    cand.name !== path &&
    !path.endsWith(`/${cand.name}`) &&
    !path.endsWith(`.${cand.name}`)
  ) {
    card.alias = cand.name;
  }
  if (cand.def.version !== undefined) card.version = cand.def.version;
  const counts = opts.packageCounts?.(cand.def.pkg ?? path);
  if (counts !== undefined) card.counts = counts;
  return card;
}

/** Dispatch on the symbol kind (the sidecar's, never the token colour). */
export function buildFocusCard(cand: Candidate, opts: BuildOptions): FocusCard {
  if (FUNC_KINDS.has(cand.kind)) return buildFunctionCard(cand, opts);
  if (TYPE_KINDS.has(cand.kind)) return buildTypeCard(cand, opts);
  if (VAR_KINDS.has(cand.kind)) return buildVariableCard(cand, opts);
  if (PKG_KINDS.has(cand.kind)) return buildPackageCard(cand, opts);
  // unknown kind: whichever structure it carries decides
  if (cand.sig !== undefined) return buildFunctionCard(cand, opts);
  if (cand.type !== undefined) return buildTypeCard(cand, opts);
  return {
    ...base(cand, opts.currentFileId, opts.alias),
    card: "symbol",
  };
}

/** Chip in the "also on this line" strip. */
export type AlsoChip = {
  elementIndex: number;
  text: string;
  role: ElementContext["element"]["role"];
  origin: Origin;
  kind: Candidate["kind"];
};

/** The other resolved symbols of the line, deduped by symbol id, excluding the
 *  selected element's symbol. */
export function alsoOnLine(
  ctx: LineContext,
  selected: number,
  currentFileId?: string,
): AlsoChip[] {
  const selectedId = ctx.elements[selected]?.candidates[0]?.id;
  const seen = new Set<string>();
  if (selectedId !== undefined) seen.add(selectedId);
  const out: AlsoChip[] = [];
  for (const ec of ctx.elements) {
    const c = ec.candidates[0];
    if (c === undefined || seen.has(c.id)) continue;
    seen.add(c.id);
    out.push({
      elementIndex: ec.element.index,
      text: ec.element.text,
      role: ec.element.role,
      origin: originOf(c.def, currentFileId),
      kind: c.kind,
    });
  }
  return out;
}

function listNames(names: string[], max: number): string {
  if (names.length <= max) return names.join(", ");
  return `${names.slice(0, max).join(", ")} +${names.length - max}`;
}

/**
 * Deterministic one-liner from the line's roles, e.g.
 * "calls term.Restore (external), fmt.Errorf (stdlib) · reads 2 fields ·
 * declares err". Empty string when the line has no resolved symbol.
 */
export function lineFacts(ctx: LineContext): string {
  const calls: string[] = [];
  const fields: string[] = [];
  const declares: string[] = [];
  const types: string[] = [];
  const seen = new Set<string>();
  for (const ec of ctx.elements) {
    const c = ec.candidates[0];
    if (c === undefined) continue;
    const role = ec.element.role;
    const key = `${role}:${c.id}`;
    if (seen.has(key)) continue;
    seen.add(key);
    const label = c.qualifiedName ?? c.name;
    if (role === "call") {
      calls.push(`${label} (${ORIGIN_SHORT[c.def.where]})`);
    } else if (role === "field") {
      fields.push(c.name);
    } else if (role === "definition") {
      declares.push(c.name);
    } else if (role === "type") {
      types.push(`${label} (${ORIGIN_SHORT[c.def.where]})`);
    }
  }
  const parts: string[] = [];
  if (calls.length > 0) parts.push(`calls ${listNames(calls, 2)}`);
  if (fields.length > 0) {
    parts.push(
      fields.length === 1
        ? `reads field ${fields[0] ?? ""}`
        : `reads ${fields.length} fields`,
    );
  }
  if (types.length > 0) parts.push(`uses type ${listNames(types, 2)}`);
  if (declares.length > 0) parts.push(`declares ${listNames(declares, 3)}`);
  return parts.join(" · ");
}
