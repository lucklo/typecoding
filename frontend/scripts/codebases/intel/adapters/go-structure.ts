// SPDX-License-Identifier: AGPL-3.0-only
/**
 * Structured Go declarations from the DEFINITION SITE (intel spec v2 §3):
 * the SCIP definition occurrence tells us the file + position of a symbol's
 * name; this module opens that file (corpus clone, GOROOT/src or the module
 * cache alike), parses it with the tree-sitter-go grammar the build already
 * loaded, finds the declaration node that owns the name and reads
 *
 *   function_declaration / method_declaration / method_elem
 *       → receiver, type parameters, params (variadic), results (named)
 *   type_spec / type_alias
 *       → shape (struct / interface / alias / function / primitive / other),
 *         underlying type, embedded types (`extends`), struct fields,
 *         interface method sets, type parameters
 *   parameter / field / var / const / range / `:=` declarations
 *       → the declared type as written
 *
 * Every type written in one of those positions becomes a `TypeRef`: verbatim
 * text (whitespace-collapsed) + the symbol of the HEAD type + `parts` for the
 * types nested in composite text (`map[string]*Program` → Program). Symbols
 * are resolved from the SCIP occurrences at the exact positions in the
 * definition file (precise), or — for the predeclared names scip-go never
 * emits occurrences for (`int`, `error`, `byte` …) — to the toolchain's
 * `builtin` package. Nothing is guessed: an unresolvable type simply has no
 * `symbol`.
 *
 * Positions: web-tree-sitter indexes the JS string (UTF-16 units); SCIP
 * columns are converted by the caller before they reach `GoResolver.atIndex`.
 */
import type { Node, Tree } from "web-tree-sitter";
import type {
  IntelMember,
  IntelParam,
  IntelSignature,
  IntelTypeInfo,
  IntelTypeRef,
} from "../types";

/** Go predeclared TYPE names (the `builtin` package's types). */
export const GO_PREDECLARED_TYPES = new Set([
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
]);

/** Predeclared names whose builtin `type` is a primitive (no members). */
const PRIMITIVE_BUILTINS = new Set(
  [...GO_PREDECLARED_TYPES].filter(
    (n) => !["any", "byte", "comparable", "error", "rune"].includes(n),
  ),
);

export type GoResolver = {
  /** symbol id of the occurrence that starts exactly at absolute UTF-16
   *  index `at` of the parsed source (definition-site precision) */
  atIndex(at: number): string | undefined;
  /** predeclared type name → builtin symbol id (the caller records the need
   *  so the builtin gets documented) */
  builtin(name: string): string | undefined;
  /** name-based fallback (same package / import alias) — only for text that
   *  has no occurrences (hover text of `:=` locals); absent = never guess */
  byName?(pkg: string | undefined, name: string): string | undefined;
};

export type GoDecl =
  | { kind: "func"; sig: IntelSignature; name: string }
  | { kind: "type"; type: IntelTypeInfo; name: string }
  | {
      kind: "var";
      /** absent when the declaration has no written type (`:=`, `var x = …`) */
      declaredType?: IntelTypeRef;
      /** the declaration form, for callers that want the hover-text fallback */
      form: string;
      name?: string;
    };

const DECL_NODES = new Set([
  "function_declaration",
  "method_declaration",
  "method_elem",
  "type_spec",
  "type_alias",
  "field_declaration",
  "parameter_declaration",
  "variadic_parameter_declaration",
  "var_spec",
  "const_spec",
  "short_var_declaration",
  "range_clause",
  "type_parameter_declaration",
  "receive_statement",
  "select_statement",
  "type_switch_statement",
]);

/* ------------------------------ text helpers ---------------------------- */

/** Collapse runs of whitespace to one space; returns the mapping from input
 *  index to output index (length n+1) for offset translation. */
export function collapseWhitespace(text: string): {
  text: string;
  map: number[];
} {
  const map: number[] = new Array<number>(text.length + 1);
  let out = "";
  let pendingSpace = false;
  for (let i = 0; i < text.length; i++) {
    const ch = text[i] ?? "";
    if (/\s/.test(ch)) {
      map[i] = out.length;
      pendingSpace = out.length > 0;
      continue;
    }
    if (pendingSpace) {
      out += " ";
      pendingSpace = false;
    }
    map[i] = out.length;
    out += ch;
  }
  map[text.length] = out.length;
  return { text: out, map };
}

export const isExportedName = (name: string): boolean =>
  /^[A-Z]/.test(name) || /^\p{Lu}/u.test(name);

/* ------------------------------- type refs ------------------------------ */

/** Strip pointer / parenthesised wrappers: `*T` → T, `(T)` → T. */
function coreType(node: Node): Node {
  let n: Node = node;
  for (;;) {
    if (n.type === "pointer_type" || n.type === "parenthesized_type") {
      const inner = n.namedChildren.find((c) => c !== null);
      if (inner === undefined || inner === null) {
        return n;
      }
      n = inner;
      continue;
    }
    return n;
  }
}

function resolveTypeIdentifier(
  node: Node,
  r: GoResolver,
  pkg: string | undefined,
): string | undefined {
  const name = node.text;
  const at = r.atIndex(node.startIndex);
  if (at !== undefined) {
    return at;
  }
  if (pkg === undefined && GO_PREDECLARED_TYPES.has(name)) {
    return r.builtin(name);
  }
  return r.byName?.(pkg, name);
}

/** The head identifier node of a type node + its symbol, when the type is a
 *  (possibly pointer-wrapped) named / qualified / generic type. */
function headOf(
  typeNode: Node,
  r: GoResolver,
): { node: Node; symbol: string | undefined } | undefined {
  const core = coreType(typeNode);
  if (core.type === "type_identifier") {
    return { node: core, symbol: resolveTypeIdentifier(core, r, undefined) };
  }
  if (core.type === "qualified_type") {
    const name = core.childForFieldName("name");
    const pkg = core.childForFieldName("package");
    if (name === null) {
      return undefined;
    }
    return {
      node: name,
      symbol: resolveTypeIdentifier(name, r, pkg?.text ?? undefined),
    };
  }
  if (core.type === "generic_type") {
    const t = core.childForFieldName("type");
    return t === null ? undefined : headOf(t, r);
  }
  return undefined;
}

function walk(node: Node, visit: (n: Node) => void): void {
  visit(node);
  for (const c of node.namedChildren) {
    if (c !== null) {
      walk(c, visit);
    }
  }
}

/** Build a TypeRef for a type node. `prefix` is prepended to the text
 *  (variadic params: `[]`). */
export function typeRefOf(
  typeNode: Node,
  r: GoResolver,
  prefix = "",
): IntelTypeRef {
  const collapsed = collapseWhitespace(typeNode.text);
  const base = typeNode.startIndex;
  const head = headOf(typeNode, r);
  const out: IntelTypeRef = { text: prefix + collapsed.text };
  if (head?.symbol !== undefined) {
    out.symbol = head.symbol;
  }
  const parts: NonNullable<IntelTypeRef["parts"]> = [];
  walk(typeNode, (n) => {
    if (n.type !== "type_identifier" && n.type !== "qualified_type") {
      return;
    }
    if (n.type === "type_identifier" && n.parent?.type === "qualified_type") {
      return; // handled through the qualified_type
    }
    if (head !== undefined && (n === head.node || n.id === head.node.id)) {
      return;
    }
    if (
      head !== undefined &&
      n.type === "qualified_type" &&
      n.childForFieldName("name")?.id === head.node.id
    ) {
      return;
    }
    let symbol: string | undefined;
    let ident: Node = n;
    if (n.type === "qualified_type") {
      const name = n.childForFieldName("name");
      const pkg = n.childForFieldName("package");
      if (name === null) {
        return;
      }
      ident = name;
      symbol = resolveTypeIdentifier(name, r, pkg?.text ?? undefined);
    } else {
      symbol = resolveTypeIdentifier(n, r, undefined);
    }
    if (symbol === undefined) {
      return;
    }
    const s = collapsed.map[ident.startIndex - base];
    const e = collapsed.map[ident.endIndex - base];
    if (s === undefined || e === undefined) {
      return;
    }
    parts.push({
      text: ident.text,
      symbol,
      at: [s + prefix.length, e + prefix.length],
    });
  });
  if (parts.length > 0) {
    parts.sort((a, b) => a.at[0] - b.at[0]);
    out.parts = parts;
  }
  return out;
}

/* ------------------------------ signatures ------------------------------ */

function paramsOf(list: Node | null, r: GoResolver): IntelParam[] {
  const out: IntelParam[] = [];
  if (list === null) {
    return out;
  }
  for (const decl of list.namedChildren) {
    if (decl === null) {
      continue;
    }
    if (
      decl.type !== "parameter_declaration" &&
      decl.type !== "variadic_parameter_declaration"
    ) {
      continue;
    }
    const variadic = decl.type === "variadic_parameter_declaration";
    const typeNode = decl.childForFieldName("type");
    const names = decl.childrenForFieldName("name").filter((n) => n !== null);
    const type = typeNode === null ? undefined : typeRefOf(typeNode, r);
    if (names.length === 0) {
      const p: IntelParam = {};
      if (type !== undefined) {
        p.type = type;
      }
      if (variadic) {
        p.variadic = true;
      }
      out.push(p);
      continue;
    }
    for (const n of names) {
      const p: IntelParam = { name: n.text };
      if (type !== undefined) {
        p.type = type;
      }
      if (variadic) {
        p.variadic = true;
      }
      out.push(p);
    }
  }
  return out;
}

function resultsOf(result: Node | null, r: GoResolver): IntelParam[] {
  if (result === null) {
    return [];
  }
  if (result.type === "parameter_list") {
    return paramsOf(result, r);
  }
  return [{ type: typeRefOf(result, r) }];
}

function typeParamsOf(list: Node | null): string[] | undefined {
  if (list === null) {
    return undefined;
  }
  const out = list.namedChildren
    .filter((n): n is Node => n !== null)
    .filter((n) => n.type === "type_parameter_declaration")
    .map((n) => collapseWhitespace(n.text).text);
  return out.length > 0 ? out : undefined;
}

function signatureOf(decl: Node, r: GoResolver): IntelSignature {
  const sig: IntelSignature = {
    keyword: "func",
    params: paramsOf(decl.childForFieldName("parameters"), r),
    returns: resultsOf(decl.childForFieldName("result"), r),
  };
  const recv = decl.childForFieldName("receiver");
  if (recv !== null) {
    const rp = paramsOf(recv, r)[0];
    if (rp !== undefined) {
      sig.receiver = rp;
    }
  }
  const tp = typeParamsOf(decl.childForFieldName("type_parameters"));
  if (tp !== undefined) {
    sig.typeParams = tp;
  }
  return sig;
}

/* -------------------------------- types --------------------------------- */

const BASIC_TYPE_RE = /^[a-z]\w*$/;

function structMembers(
  body: Node,
  r: GoResolver,
): { members: IntelMember[]; embedded: IntelTypeRef[] } {
  const members: IntelMember[] = [];
  const embedded: IntelTypeRef[] = [];
  for (const f of body.namedChildren) {
    if (f === null || f.type !== "field_declaration") {
      continue;
    }
    const typeNode = f.childForFieldName("type");
    if (typeNode === null) {
      continue;
    }
    const names = f.childrenForFieldName("name").filter((n) => n !== null);
    const type = typeRefOf(typeNode, r);
    if (names.length === 0) {
      const head = coreType(typeNode);
      const nameNode =
        head.type === "qualified_type"
          ? head.childForFieldName("name")
          : head.type === "generic_type"
            ? coreType(head.childForFieldName("type") ?? head)
            : head;
      const name = nameNode?.text ?? type.text;
      const m: IntelMember = { name, kind: "embedded", type };
      if (type.symbol !== undefined) {
        m.symbol = type.symbol;
      }
      m.exported = isExportedName(name);
      members.push(m);
      embedded.push(type);
      continue;
    }
    for (const n of names) {
      members.push({
        name: n.text,
        kind: "field",
        type,
        exported: isExportedName(n.text),
      });
    }
  }
  return { members, embedded };
}

function interfaceMembers(
  body: Node,
  r: GoResolver,
): { members: IntelMember[]; embedded: IntelTypeRef[] } {
  const members: IntelMember[] = [];
  const embedded: IntelTypeRef[] = [];
  for (const el of body.namedChildren) {
    if (el === null) {
      continue;
    }
    if (el.type === "method_elem") {
      const name = el.childForFieldName("name")?.text ?? "";
      if (name === "") {
        continue;
      }
      members.push({
        name,
        kind: "method",
        sig: signatureOf(el, r),
        exported: isExportedName(name),
      });
      continue;
    }
    if (el.type === "type_elem") {
      // `Reader` / `~int | ~string` (constraint unions keep their text)
      const single = el.namedChildren.filter((c) => c !== null);
      if (single.length === 1 && single[0] !== undefined) {
        const t = single[0];
        const ref = typeRefOf(t, r);
        embedded.push(ref);
        const head = coreType(t);
        const nameNode =
          head.type === "qualified_type"
            ? head.childForFieldName("name")
            : head.type === "generic_type"
              ? coreType(head.childForFieldName("type") ?? head)
              : head;
        const m: IntelMember = {
          name: nameNode?.text ?? ref.text,
          kind: "embedded",
          type: ref,
        };
        if (ref.symbol !== undefined) {
          m.symbol = ref.symbol;
        }
        m.exported = isExportedName(m.name);
        members.push(m);
      } else {
        embedded.push(typeRefOf(el, r));
      }
    }
  }
  return { members, embedded };
}

function typeInfoOf(spec: Node, r: GoResolver): IntelTypeInfo {
  const typeNode = spec.childForFieldName("type");
  const tp = typeParamsOf(spec.childForFieldName("type_parameters"));
  const withTp = (t: IntelTypeInfo): IntelTypeInfo => {
    if (tp !== undefined) {
      t.typeParams = tp;
    }
    return t;
  };
  if (typeNode === null) {
    return withTp({ shape: "other", members: [] });
  }
  if (spec.type === "type_alias") {
    return withTp({
      shape: "alias",
      underlying: typeRefOf(typeNode, r),
      members: [],
    });
  }
  const core = coreType(typeNode);
  if (core.type === "struct_type") {
    const body = core.namedChildren.find(
      (c) => c !== null && c.type === "field_declaration_list",
    );
    const { members, embedded } =
      body === undefined || body === null
        ? { members: [], embedded: [] }
        : structMembers(body, r);
    const t: IntelTypeInfo = { shape: "struct", members };
    if (embedded.length > 0) {
      t.extends = embedded;
    }
    return withTp(t);
  }
  if (core.type === "interface_type") {
    const { members, embedded } = interfaceMembers(core, r);
    const t: IntelTypeInfo = { shape: "interface", members };
    if (embedded.length > 0) {
      t.extends = embedded;
    }
    return withTp(t);
  }
  const underlying = typeRefOf(typeNode, r);
  if (core.type === "function_type") {
    return withTp({ shape: "function", underlying, members: [] });
  }
  if (
    core.type === "type_identifier" &&
    GO_PREDECLARED_TYPES.has(core.text) &&
    BASIC_TYPE_RE.test(core.text)
  ) {
    return withTp({ shape: "primitive", underlying, members: [] });
  }
  return withTp({ shape: "other", underlying, members: [] });
}

/* ------------------------------ entry points ---------------------------- */

/** The declaration node owning the name at absolute index `at`, if any. */
export function declarationAt(tree: Tree, at: number): Node | undefined {
  let n: Node | null = tree.rootNode.descendantForIndex(at);
  while (n !== null) {
    if (DECL_NODES.has(n.type)) {
      return n;
    }
    // stop at statement/declaration boundaries that are not declarations
    if (n.type === "block" || n.type === "source_file") {
      return undefined;
    }
    n = n.parent;
  }
  return undefined;
}

/** Structured declaration for the name at absolute index `at` (the start of
 *  the SCIP definition occurrence). */
export function goDeclarationAt(
  tree: Tree,
  at: number,
  r: GoResolver,
): GoDecl | undefined {
  const decl = declarationAt(tree, at);
  if (decl === undefined) {
    return undefined;
  }
  const ident = tree.rootNode.descendantForIndex(at);
  switch (decl.type) {
    case "function_declaration":
    case "method_declaration":
    case "method_elem": {
      const name = decl.childForFieldName("name");
      if (name === null || name.startIndex !== at) {
        // the position names a parameter/receiver, not the function
        return varDecl(decl, at, r, ident);
      }
      return { kind: "func", sig: signatureOf(decl, r), name: name.text };
    }
    case "type_spec":
    case "type_alias": {
      const name = decl.childForFieldName("name");
      if (name === null || name.startIndex !== at) {
        return varDecl(decl, at, r, ident);
      }
      return { kind: "type", type: typeInfoOf(decl, r), name: name.text };
    }
    default:
      return varDecl(decl, at, r, ident);
  }
}

function varDecl(
  decl: Node,
  at: number,
  r: GoResolver,
  ident: Node | null,
): GoDecl | undefined {
  const name = ident?.text;
  switch (decl.type) {
    case "parameter_declaration":
    case "variadic_parameter_declaration":
    case "field_declaration":
    case "var_spec":
    case "const_spec": {
      // the position must name one of the declared names (not a type inside)
      const names = decl.childrenForFieldName("name").filter((n) => n !== null);
      const isName = names.some((n) => n.startIndex === at);
      if (!isName && names.length > 0) {
        return undefined;
      }
      const typeNode = decl.childForFieldName("type");
      if (typeNode === null) {
        return {
          kind: "var",
          form: decl.type,
          ...(name === undefined ? {} : { name }),
        };
      }
      if (!isName && decl.type === "field_declaration") {
        // embedded field: the "name" IS the type
        return {
          kind: "var",
          form: "embedded_field",
          declaredType: typeRefOf(typeNode, r),
          ...(name === undefined ? {} : { name }),
        };
      }
      const variadic = decl.type === "variadic_parameter_declaration";
      return {
        kind: "var",
        form: decl.type,
        declaredType: typeRefOf(typeNode, r, variadic ? "[]" : ""),
        ...(name === undefined ? {} : { name }),
      };
    }
    case "type_parameter_declaration": {
      const c = decl.childForFieldName("type");
      return {
        kind: "var",
        form: decl.type,
        ...(c === null ? {} : { declaredType: typeRefOf(c, r) }),
        ...(name === undefined ? {} : { name }),
      };
    }
    case "method_elem":
    case "function_declaration":
    case "method_declaration": {
      // a parameter name inside a signature whose parameter_declaration was
      // not the nearest declaration node (should not happen; be total)
      return {
        kind: "var",
        form: decl.type,
        ...(name === undefined ? {} : { name }),
      };
    }
    default:
      return {
        kind: "var",
        form: decl.type,
        ...(name === undefined ? {} : { name }),
      };
  }
}

/** Parse a bare type text (from hover text such as `var p *Program`) into a
 *  TypeRef using a name-based resolver. `parse` is the caller's tree-sitter
 *  parse function; the tree is deleted here. */
export function typeRefFromText(
  text: string,
  parse: (source: string) => Tree,
  r: GoResolver,
): IntelTypeRef | undefined {
  const prefix = "package p\nvar _ ";
  const tree = parse(`${prefix}${text}\n`);
  try {
    const decl = tree.rootNode.namedChildren.find(
      (n) => n !== null && n.type === "var_declaration",
    );
    const spec = decl?.namedChildren.find(
      (n) => n !== null && n.type === "var_spec",
    );
    const typeNode = spec?.childForFieldName("type");
    if (typeNode === null || typeNode === undefined) {
      return undefined;
    }
    if (tree.rootNode.hasError) {
      return undefined;
    }
    return typeRefOf(typeNode, r);
  } finally {
    tree.delete();
  }
}

/** Builtin type shapes for the predeclared names (from the toolchain's
 *  `builtin/builtin.go` parsed with the same grammar). */
export function builtinTypeInfo(
  name: string,
  builtinTree: Tree,
  r: GoResolver,
): IntelTypeInfo | undefined {
  if (PRIMITIVE_BUILTINS.has(name)) {
    return { shape: "primitive", members: [] };
  }
  let found: Node | undefined;
  walk(builtinTree.rootNode, (n) => {
    if (
      found === undefined &&
      (n.type === "type_spec" || n.type === "type_alias") &&
      n.childForFieldName("name")?.text === name
    ) {
      found = n;
    }
  });
  if (found === undefined) {
    return undefined;
  }
  return typeInfoOf(found, r);
}

/** First non-empty doc line (for member doc). */
export function firstDocLine(doc: string[] | undefined): string | undefined {
  const l = doc?.find((d) => d.trim().length > 0);
  return l?.trim();
}
