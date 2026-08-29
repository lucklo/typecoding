// SPDX-License-Identifier: AGPL-3.0-only
/**
 * The PROFILE-driven half of the tree-sitter fallback tier (v3 fallback rows).
 *
 * `treesitter.ts` keeps the hand-tuned Go / Python / Zig branches it was built
 * with; every other grammar (c, cpp, csharp, java, javascript, typescript,
 * tsx, php, rust, swift, kotlin) is driven by the data in
 * `treesitter-profiles.ts`. This module holds the parts that need only a
 * `Node` + a profile — the v2 structure builder (`sig`, `type`, `declaredType`,
 * per-parameter docs), the reference-shape matcher and the doc post-strip —
 * so `treesitter.ts` only has to route to them.
 *
 * Everything here is deterministic source text: no inference, no toolchain.
 * A written type is kept VERBATIM (`Map<String, List<Foo>>`); only the head
 * identifier is extracted for name-based resolution.
 */
import type {
  CodeIntelKind,
  CodeIntelMemberKind,
} from "@monkeytype/schemas/codebases";
import type { Node } from "web-tree-sitter";
import {
  fieldOf,
  headTypeOf,
  splitTypeParams,
  stripDocLine,
  unwrapDeclarator,
  type GenericProfile,
  type MemberRule,
  type ParamRule,
  type StructureRule,
} from "./treesitter-profiles";
import type {
  IntelMember,
  IntelParam,
  IntelSignature,
  IntelTypeInfo,
  IntelTypeRef,
} from "./types";

const nonNull = (c: Node | null): c is Node => c !== null;
const collapse = (s: string): string => s.replace(/\s+/g, " ").trim();

/* ------------------------------ small helpers ---------------------------- */

export function ancestorOfTypes(node: Node, types: string[]): Node | undefined {
  let n = node.parent;
  while (n !== null) {
    if (types.includes(n.type)) return n;
    n = n.parent;
  }
  return undefined;
}

/** Is `node` the node held by `parent`'s field `name`? */
function isFieldNode(parent: Node, name: string, node: Node): boolean {
  const f = parent.childForFieldName(name);
  return (
    f !== null && f.startIndex === node.startIndex && f.endIndex === node.endIndex
  );
}

/** A node that is (or wraps) a bare identifier — the end of a member chain.
 *  PHP spells a variable `$foo` as a `variable_name` wrapping a `name`, so a
 *  single-named-child node whose whole text is one identifier counts too. */
function identifierText(node: Node): string | undefined {
  if (node.namedChildCount <= 1 && /^\$?[A-Za-z_$][\w$]*$/.test(node.text)) {
    return node.text;
  }
  return undefined;
}

/* ----------------------------- reference shapes --------------------------- */

/** The receiver expression of a member access under `rule`. */
export function objectNodeOf(parent: Node, rule: MemberRule): Node | null {
  if (rule.object === "") {
    return parent.namedChildren.find(nonNull) ?? null;
  }
  return fieldOf(parent, rule.object);
}

/** The member identifier of a member access under `rule`. */
export function memberNodeOf(parent: Node, rule: MemberRule): Node | null {
  if (rule.member === "") {
    const cs = parent.namedChildren.filter(nonNull);
    return cs[cs.length - 1] ?? null;
  }
  return fieldOf(parent, rule.member);
}

/**
 * The dotted receiver chain of `node` (`a`, `a.b`, `self.conn`), or undefined
 * when something unresolvable (a call, an index, a literal) sits in it.
 */
export function genericChain(
  node: Node | null,
  rules: MemberRule[],
): string[] | undefined {
  const out: string[] = [];
  let cur = node;
  let guard = 0;
  while (cur !== null && guard++ < 16) {
    const id = identifierText(cur);
    if (id !== undefined) {
      out.unshift(id);
      return out;
    }
    const rule = rules.find(
      (r) =>
        r.type === cur?.type ||
        (r.viaParent !== undefined && r.viaParent === cur?.type),
    );
    if (rule === undefined) return undefined;
    let holder = cur;
    if (rule.viaParent !== undefined && cur.type === rule.viaParent) {
      const wrapper = cur.namedChildren
        .filter(nonNull)
        .find((c) => c.type === rule.type);
      if (wrapper === undefined) return undefined;
      const mem = memberNodeOf(wrapper, rule);
      if (mem === null) return undefined;
      const memId = identifierText(mem);
      if (memId === undefined) return undefined;
      out.unshift(memId);
      cur = objectNodeOf(holder, rule);
      continue;
    }
    const mem = memberNodeOf(holder, rule);
    if (mem === null) return undefined;
    const memId = identifierText(mem);
    if (memId === undefined) return undefined;
    out.unshift(memId);
    cur = objectNodeOf(holder, rule);
  }
  return undefined;
}

export type GenericRefShape = {
  isCall: boolean;
  isType: boolean;
  isFieldKey?: boolean;
  qualifier?: string;
  chain?: string[];
  keyType?: string;
  keyTypeQualifier?: string;
  /** the identifier is a declaration site / import clause — do not emit */
  skip?: boolean;
};

/** Classify one identifier occurrence with the profile's `refs` rules. */
export function genericRefShape(
  profile: GenericProfile,
  node: Node,
): GenericRefShape {
  const refs = profile.refs;
  const parent = node.parent;
  if (parent === null) return { isCall: false, isType: false, skip: true };
  if (refs.skipParents.includes(parent.type)) {
    return { isCall: false, isType: false, skip: true };
  }
  const grand = parent.parent;

  const callAround = (n: Node): boolean =>
    refs.call.some((c) => {
      const p = n.parent;
      if (p === null || p.type !== c.type) return false;
      return c.fn === ""
        ? (p.namedChildren.find(nonNull)?.startIndex ?? -1) === n.startIndex
        : isFieldNode(p, c.fn, n);
    });

  // member access: a.b / a->b / a::b / a?.b
  for (const rule of refs.member) {
    const holderType = rule.viaParent ?? rule.type;
    const holder =
      parent.type === holderType
        ? parent
        : rule.viaParent !== undefined &&
            parent.type === rule.type &&
            grand !== null &&
            grand.type === rule.viaParent
          ? grand
          : undefined;
    if (holder === undefined) continue;
    const inner =
      rule.viaParent === undefined
        ? holder
        : (holder.namedChildren
            .filter(nonNull)
            .find((c) => c.type === rule.type) ?? holder);
    const mem = memberNodeOf(inner, rule);
    if (
      mem === null ||
      mem.startIndex > node.startIndex ||
      mem.endIndex < node.endIndex
    ) {
      continue;
    }
    const obj = objectNodeOf(holder, rule);
    const chain = obj === null ? undefined : genericChain(obj, refs.member);
    const isCall = rule.call === true || callAround(holder);
    return {
      isCall,
      isType: rule.scoped === true && !isCall,
      ...(chain === undefined
        ? {}
        : { chain, qualifier: chain[chain.length - 1] }),
    };
  }

  // struct-literal / object-initializer keys
  for (const rule of refs.fieldKey ?? []) {
    if (parent.type !== rule.type) continue;
    const key =
      rule.key === ""
        ? (parent.namedChildren.find(nonNull) ?? null)
        : fieldOf(parent, rule.key);
    if (key === null || key.startIndex !== node.startIndex) continue;
    const lit = ancestorOfTypes(node, [rule.literal]);
    if (lit === undefined) continue;
    const tNode = rule.typeField === "" ? null : fieldOf(lit, rule.typeField);
    const head = tNode === null ? {} : headTypeOf(tNode.text);
    return {
      isCall: false,
      isType: false,
      isFieldKey: true,
      ...(head.name === undefined ? {} : { keyType: head.name }),
      ...(head.qualifier === undefined
        ? {}
        : { keyTypeQualifier: head.qualifier }),
    };
  }

  // constructor calls: `new Foo()` / `Foo::new()`
  for (const rule of refs.ctor ?? []) {
    if (parent.type !== rule.type) continue;
    const fn =
      rule.fn === ""
        ? (parent.namedChildren.find(nonNull) ?? null)
        : fieldOf(parent, rule.fn);
    if (fn === null) continue;
    if (fn.startIndex <= node.startIndex && fn.endIndex >= node.endIndex) {
      return { isCall: true, isType: true };
    }
  }

  const isCall = callAround(node);
  const isType =
    !isCall &&
    (refs.typeNodeTypes.includes(node.type) ||
      refs.typeParentTypes.includes(parent.type));
  return { isCall, isType };
}

/* ------------------------------ documentation ---------------------------- */

/** Marker-strip a generic doc block and split off `@param` docs. */
export function genericDoc(
  profile: GenericProfile,
  raw: string[] | undefined,
): { doc?: string[]; params?: Map<string, string> } {
  if (raw === undefined) return {};
  const rule = profile.structure.paramDoc;
  const params = new Map<string, string>();
  const lines: string[] = [];
  for (const l of raw) {
    const s = stripDocLine(l);
    if (rule !== undefined) {
      const m = rule.exec(s.trim());
      if (m !== null) {
        const name = m[1] ?? m[3];
        const text = (m[2] ?? m[4] ?? "").trim();
        if (name !== undefined && text !== "" && !params.has(name)) {
          params.set(name, text);
        }
        continue;
      }
    }
    lines.push(s);
  }
  while (lines.length > 0 && (lines[0] ?? "").trim() === "") lines.shift();
  while (lines.length > 0 && (lines[lines.length - 1] ?? "").trim() === "") {
    lines.pop();
  }
  return {
    ...(lines.length === 0 ? {} : { doc: lines }),
    ...(params.size === 0 ? {} : { params }),
  };
}

/** Pull `:param x: …` / `@param x …` lines out of a doc block into per-param
 *  docs, leaving the prose behind. Used where the doc is NOT comment-marked
 *  (Python docstrings), so no marker stripping happens. */
export function splitParamDocs(
  lines: string[] | undefined,
  re: RegExp | undefined,
): { doc?: string[]; params?: Map<string, string> } {
  if (lines === undefined || re === undefined) {
    return lines === undefined ? {} : { doc: lines };
  }
  const params = new Map<string, string>();
  const kept: string[] = [];
  for (const l of lines) {
    const m = re.exec(l.trim());
    const name = m === null ? undefined : (m[1] ?? m[3]);
    const text = m === null ? "" : (m[2] ?? m[4] ?? "").trim();
    if (name !== undefined && text !== "") {
      if (!params.has(name)) params.set(name, text);
      continue;
    }
    kept.push(l);
  }
  while (kept.length > 0 && (kept[kept.length - 1] ?? "").trim() === "") kept.pop();
  return {
    ...(kept.length === 0 ? {} : { doc: kept }),
    ...(params.size === 0 ? {} : { params }),
  };
}

/* -------------------------------- structure ------------------------------- */

/** The node whose text spells the whole declaration (C: the enclosing
 *  `function_definition`/`declaration`, everywhere else the node itself). */
export function signatureNode(st: StructureRule, node: Node): Node {
  const anc = st.returnAncestor;
  if (anc === undefined) return node;
  const a = ancestorOfTypes(node, anc.split("|"));
  return a ?? node;
}

/**
 * The node the STRUCTURE lives on. A tags.scm capture often lands on a
 * wrapper (`lexical_declaration`, `declaration`, `field_declaration`); the
 * declared type / parameter list sits on the nearest node between the name
 * and that wrapper which actually carries it.
 */
/**
 * Re-anchor a definition capture that upstream hung on the CONTAINER.
 *
 * `tree-sitter-swift`'s own `tags.scm` carries
 * `(class_declaration (class_body (property_declaration (pattern
 * (simple_identifier) @name)))) @definition.property` — the captured
 * definition node is the whole class, so the property would inherit the
 * class's signature, def line and container (`ChunkedTests.fruits` came out as
 * `final class ChunkedTests: XCTestCase` at the class's line). When the
 * captured node is a type SHAPE and the captured name sits deeper than the
 * shape's own name, the real declaration is the last node on the path from the
 * name up to the shape's direct child: return that instead. A capture that
 * names the shape itself (`(class_declaration name: (user_type (type_identifier)
 * @name)) @definition.extension`) is left untouched.
 */
export function reanchorCapture(
  st: StructureRule,
  node: Node,
  nameNode: Node,
): Node {
  if (st.shapes[node.type] === undefined && st.shapeOf?.(node) === undefined) {
    return node;
  }
  let n: Node = nameNode;
  let prev: Node = nameNode;
  for (let guard = 0; guard < 12; guard++) {
    const parent: Node | null = n.parent;
    if (parent === null) break;
    if (
      parent.startIndex === node.startIndex &&
      parent.endIndex === node.endIndex &&
      parent.type === node.type
    ) {
      return prev === nameNode ? node : prev;
    }
    prev = n;
    n = parent;
  }
  return node;
}

export function detailNode(st: StructureRule, node: Node, nameNode: Node): Node {
  const same = (a: Node, b: Node): boolean =>
    a.startIndex === b.startIndex && a.endIndex === b.endIndex && a.type === b.type;
  const chain: Node[] = [];
  let n: Node | null = nameNode;
  let guard = 0;
  while (n !== null && guard++ < 12) {
    if (n.startIndex < node.startIndex || n.endIndex > node.endIndex) break;
    chain.push(n);
    if (same(n, node)) break;
    n = n.parent;
  }
  for (const c of chain) {
    if (st.functionTypes.includes(c.type)) return c;
    if (st.shapes[c.type] !== undefined) return c;
    if (st.shapeOf?.(c) !== undefined) return c;
    if (st.declaredType(c) !== undefined) return c;
  }
  return node;
}

/** One-line signature: the declaration up to its body / initializer. */
export function genericSignature(st: StructureRule, node: Node): string {
  const src = signatureNode(st, node);
  const cut = (n: Node, fields: string[]): number | undefined => {
    for (const f of fields) {
      const c = n.childForFieldName(f);
      if (c !== null) return c.startIndex - src.startIndex;
    }
    return undefined;
  };
  const end =
    cut(src, [st.bodyField, "value", "default_value", "body"]) ??
    (src === node ? undefined : cut(node, [st.bodyField]));
  let text = src.text.slice(0, end);
  // drop a leading doc comment that the grammar folded into the node
  text = text.replace(/^\s*(?:\/\*[\s\S]*?\*\/|(?:\/\/[^\n]*\n\s*)+)/, "");
  return collapse(text)
    .replace(/[\s{=:,;]+$/, "")
    .trim();
}

function paramNodesOf(node: Node, rule: ParamRule): Node[] {
  let scope: Node | null = null;
  if (rule.listField !== undefined) scope = fieldOf(node, rule.listField);
  if (scope === null && rule.listType !== undefined) {
    scope =
      node.namedChildren.filter(nonNull).find((c) => c.type === rule.listType) ??
      null;
  }
  const host = scope ?? node;
  const out = host.namedChildren
    .filter(nonNull)
    .filter((c) => rule.types.includes(c.type));
  if (out.length === 0 && host !== node) {
    return node.namedChildren
      .filter(nonNull)
      .filter((c) => rule.types.includes(c.type));
  }
  return out;
}

function textOfFields(node: Node, fields: string[]): string | undefined {
  for (const f of fields) {
    if (f === ".") return collapse(node.text);
    const c = node.childForFieldName(f);
    if (c !== null) return collapse(c.text.replace(/^:\s*/, ""));
  }
  return undefined;
}

function paramName(p: Node, rule: ParamRule): string | undefined {
  for (const f of rule.nameFields) {
    const raw =
      f === "."
        ? p
        : f === "0"
          ? (p.namedChildren.find(nonNull) ?? null)
          : p.childForFieldName(f);
    if (raw === null) continue;
    const unwrapped = unwrapDeclarator(raw, rule.nameWrappers ?? []);
    const n =
      unwrapped === null
        ? raw
        : (unwrapped.childForFieldName("name") ?? unwrapped);
    const t = collapse(n.text);
    if (t !== "" && /^[A-Za-z_$][\w$]*$/.test(t)) return t;
  }
  const named = p.namedChildren.filter(nonNull);
  const last = named[named.length - 1];
  if (last !== undefined && /^[A-Za-z_$][\w$]*$/.test(last.text)) {
    return last.text;
  }
  return undefined;
}

export function buildSignature(
  st: StructureRule,
  node: Node,
  paramDocs: Map<string, string> | undefined,
  depth = 0,
): IntelSignature | undefined {
  const rule = st.params;
  const isFn =
    st.functionTypes.includes(node.type) ||
    (rule.listField !== undefined && fieldOf(node, rule.listField) !== null);
  if (!isFn) {
    // `const f = (a) => …` / `foo: function (a) {}`: the capture lands on the
    // declaration, the function that carries the parameters is its value
    if (depth > 1) return undefined;
    const inner = node.namedChildren
      .filter(nonNull)
      .find((c) => st.functionTypes.includes(c.type));
    const value = fieldOf(node, "value");
    const next =
      inner ??
      (value !== null && st.functionTypes.includes(value.type) ? value : undefined);
    return next === undefined
      ? undefined
      : buildSignature(st, next, paramDocs, depth + 1);
  }
  const src = signatureNode(st, node);

  const params: IntelParam[] = [];
  let receiver: IntelParam | undefined;
  const recvHost =
    st.receiverField === undefined ? null : fieldOf(node, st.receiverField);
  const recvNode =
    recvHost === null
      ? undefined
      : (recvHost.namedChildren
          .filter(nonNull)
          .find((c) => rule.types.includes(c.type)) ?? recvHost);
  if (recvNode !== undefined) {
    const rn = paramName(recvNode, rule);
    const rt = st.declaredType(recvNode) ?? textOfFields(recvNode, rule.typeFields);
    receiver = {
      ...(rn === undefined ? {} : { name: rn }),
      ...(rt === undefined || rt === "" ? {} : { type: { text: rt } }),
    };
  }
  for (const p of paramNodesOf(node, rule)) {
    const isReceiver = (rule.receiverTypes ?? []).includes(p.type);
    const name = paramName(p, rule);
    const typeText =
      st.declaredType(p) ?? textOfFields(p, rule.typeFields) ?? undefined;
    let def = textOfFields(p, rule.defaultFields);
    if (def === undefined && rule.defaultIsSibling === true) {
      const sib = p.nextNamedSibling;
      if (sib !== null && !rule.types.includes(sib.type)) {
        def = collapse(sib.text);
      }
    }
    const doc = name === undefined ? undefined : paramDocs?.get(name);
    const entry: IntelParam = {
      ...(name === undefined ? {} : { name }),
      ...(typeText === undefined || typeText === ""
        ? {}
        : { type: { text: typeText } }),
      ...(def === undefined || def === "" ? {} : { default: def }),
      ...((rule.variadicTypes ?? []).includes(p.type) || p.text.endsWith("...")
        ? { variadic: true }
        : {}),
      ...((rule.optionalTypes ?? []).includes(p.type) ||
      /\?\s*:/.test(p.text.slice(0, 40))
        ? { optional: true }
        : {}),
      ...(doc === undefined ? {} : { doc }),
    };
    if (isReceiver) {
      receiver = entry;
      continue;
    }
    if (entry.name === undefined && entry.type === undefined) continue;
    params.push(entry);
  }

  let ret = textOfFields(node, st.returnFields);
  if (ret === undefined && src !== node) {
    ret = textOfFields(src, st.returnFields.length === 0 ? ["type"] : st.returnFields);
  }
  const modifiers = st.modifiers(src === node ? node : src).filter((m) => m !== "");
  const tpText =
    st.typeParamsField === undefined
      ? undefined
      : fieldOf(node, st.typeParamsField)?.text;
  const tpNode =
    st.typeParamsType === undefined
      ? undefined
      : node.namedChildren
          .filter(nonNull)
          .find((c) => c.type === st.typeParamsType)?.text;
  const typeParams = splitTypeParams(tpText ?? tpNode);
  const kw = st.keyword[node.type];
  const keyword = kw === undefined || kw === "" ? undefined : kw;

  return {
    ...(keyword === undefined ? {} : { keyword }),
    ...(modifiers.length === 0 ? {} : { modifiers }),
    ...(receiver === undefined ? {} : { receiver }),
    ...(typeParams.length === 0 ? {} : { typeParams }),
    params,
    returns:
      ret === undefined || ret === "" ? [] : [{ type: { text: ret } }],
  };
}

export function buildTypeInfo(
  st: StructureRule,
  node: Node,
): IntelTypeInfo | undefined {
  const shape = st.shapeOf?.(node) ?? st.shapes[node.type];
  if (shape === undefined) return undefined;
  const bases = st.bases(node);
  const tpText =
    st.typeParamsField === undefined
      ? undefined
      : fieldOf(node, st.typeParamsField)?.text;
  const tpNode =
    st.typeParamsType === undefined
      ? undefined
      : node.namedChildren
          .filter(nonNull)
          .find((c) => c.type === st.typeParamsType)?.text;
  const typeParams = splitTypeParams(tpText ?? tpNode);
  const underlying =
    shape === "alias" && st.underlying !== undefined
      ? st.underlying(node)
      : undefined;
  return {
    shape,
    ...(underlying === undefined || underlying === ""
      ? {}
      : { underlying: { text: underlying } }),
    ...(bases.extends.length === 0
      ? {}
      : { extends: bases.extends.map((t) => ({ text: t })) }),
    ...(bases.implements.length === 0
      ? {}
      : { implements: bases.implements.map((t) => ({ text: t })) }),
    ...(typeParams.length === 0 ? {} : { typeParams }),
    members: [],
  };
}

export function declaredTypeOf(
  st: StructureRule,
  node: Node,
): IntelTypeRef | undefined {
  const t = st.declaredType(node);
  if (t === undefined || t === "") return undefined;
  return { text: t };
}

/** Member-kind of a definition that sits inside a type. */
export function memberKindOf(
  profile: GenericProfile | undefined,
  node: Node,
  kind: CodeIntelKind,
): CodeIntelMemberKind {
  const explicit = profile?.memberKind?.(node, kind);
  if (explicit !== undefined) return explicit;
  switch (kind) {
    case "method":
    case "function":
      return "method";
    case "constant":
      return "constant";
    case "type":
    case "struct":
    case "class":
    case "interface":
    case "enum":
      return "type";
    default:
      return "field";
  }
}

/** What a member row shows. `src` is a `Def` (structurally). */
export function memberOf(src: {
  name: string;
  memberKind?: CodeIntelMemberKind;
  kind: CodeIntelKind;
  signature: string;
  doc?: string[];
  sig?: IntelSignature;
  declared?: IntelTypeRef;
  exported: boolean;
  static?: boolean;
  id: string;
}): IntelMember {
  return {
    name: src.name,
    kind: src.memberKind ?? "field",
    ...(src.declared === undefined ? {} : { type: src.declared }),
    ...(src.sig === undefined ? {} : { sig: src.sig }),
    sigText: src.signature.slice(0, 200),
    ...(src.doc === undefined || src.doc[0] === undefined
      ? {}
      : { doc: src.doc[0] }),
    symbol: src.id,
    exported: src.exported,
    ...(src.static === true ? { static: true } : {}),
  } as IntelMember;
}

/** Head identifier of a written type, for name-based resolution. */
export function headOf(text: string | undefined): {
  name?: string;
  qualifier?: string;
} {
  if (text === undefined) return {};
  const h = headTypeOf(text);
  return {
    ...(h.name === undefined ? {} : { name: h.name }),
    ...(h.qualifier === undefined ? {} : { qualifier: h.qualifier }),
  };
}
