// SPDX-License-Identifier: AGPL-3.0-only
/**
 * Generic per-grammar PROFILES for the tree-sitter fallback tier (v3 fallback
 * rows: c, cpp, csharp, java, javascript, typescript/tsx, php, rust, swift,
 * kotlin). Go / Python / Zig keep their hand-tuned branches in treesitter.ts
 * (treesitter-queries.ts); every other grammar is driven by the DATA below:
 *
 *  - `tags`: the grammar package's own `queries/tags.scm` (vendored in
 *    node_modules) plus inline extras for what tags.scm lacks (fields, enum
 *    members, parameters, locals, type params); Kotlin has no tags.scm
 *    upstream, so its query is hand-written against the vendored wasm;
 *  - `containers` / `localScopeTypes`: how a member finds its type and how a
 *    local finds its function;
 *  - `doc`: which comment nodes count as documentation and how markers are
 *    stripped (Doxygen `///`, Javadoc/JSDoc/KDoc/PHPDoc block comments, C# XML
 *    `///`, rustdoc `///`, Swift `///`);
 *  - `refs`: which parent shapes make an identifier a member access, a call, a
 *    constructor call or a type reference, and what spells `this`/`self`;
 *  - `imports`: the import/use/include/using forms and how a module spec is
 *    classified (stdlib vs external) and mapped onto corpus files;
 *  - `structure`: where a declaration keeps its parameters, return type, type
 *    parameters, bases and body — the v2 `sig` / `type` / `declaredType`
 *    builder (treesitter.ts `structureOf`) reads only these rules.
 *
 * Everything here is deterministic text extraction: no inference, no
 * toolchain (the fallback tier of these languages indexes no stdlib/dependency
 * sources — those symbols are emitted as bare `pkg#name` records with a
 * deterministic origin + url and a confidence that says so).
 */
import type {
  CodeIntelKind,
  CodeIntelMemberKind,
  CodeIntelTypeShape,
} from "@monkeytype/schemas/codebases";
import type { Node } from "web-tree-sitter";
import type { GrammarKey } from "../languages";
import type { DocRule, SymbolQuerySpec, TagsSource } from "./treesitter-queries";

/* --------------------------------- types --------------------------------- */

export type Where = "corpus" | "stdlib" | "external";

/** An import anchor as the extractor records it (see treesitter.ts ImportSpec). */
export type ImportAnchor = {
  alias: string;
  spec: string;
  name?: string;
  row: number;
  col: number;
  length: number;
};

export type MemberRule = {
  /** parent node type of the member identifier */
  type: string;
  /** field of `type` (or of `viaParent`) holding the receiver expression;
   *  "" = first named child */
  object: string;
  /** field holding the member identifier (or its wrapper); "" = last named child */
  member: string;
  /** the member identifier sits in a wrapper whose parent is this node type
   *  (Swift/Kotlin `navigation_suffix` under `navigation_expression`) */
  viaParent?: string;
  /** the access itself is a call (Java `method_invocation`, PHP `member_call_expression`) */
  call?: boolean;
  /** static access (`Type::member`, `Type.member`) — receiver is a type name */
  scoped?: boolean;
};

export type CallRule = {
  type: string;
  /** field holding the callee; "" = first named child */
  fn: string;
};

export type RefRule = {
  member: MemberRule[];
  call: CallRule[];
  ctor?: CallRule[];
  /** identifier node types that are ALWAYS type references */
  typeNodeTypes: string[];
  /** parent node types under which an identifier is a type reference */
  typeParentTypes: string[];
  /** parent node types under which an identifier is NOT a reference (import
   *  clauses, labels, object-literal keys …) */
  skipParents: string[];
  /** node types (and their text) that spell the receiver of the enclosing type */
  selfTypes: string[];
  /** identifier texts that spell the enclosing type (`this`, `self`, `Self`, `static`) */
  selfNames: string[];
  /** struct-literal / initializer field keys: parent type → field of the key */
  fieldKey?: { type: string; key: string; literal: string; typeField: string }[];
};

export type ParamRule = {
  /** field on the function node holding the parameter list */
  listField?: string;
  /** …or the child node type that IS the list (Kotlin) / that are the
   *  parameters themselves when `listField` is absent (Swift `parameter`) */
  listType?: string;
  /** node types that are one parameter */
  types: string[];
  /** fields tried in order for the parameter name; "." = the node itself */
  nameFields: string[];
  typeFields: string[];
  defaultFields: string[];
  /** default value = the next named sibling of the parameter (Kotlin quirk) */
  defaultIsSibling?: boolean;
  variadicTypes?: string[];
  optionalTypes?: string[];
  /** node types wrapping the name (pointer_declarator …) hopped for the name */
  nameWrappers?: string[];
  /** parameter node types that are the receiver (`self`) */
  receiverTypes?: string[];
};

export type StructureRule = {
  /** node type → signature keyword as written */
  keyword: Record<string, string>;
  /** field holding the method receiver (Go `func (p *Point) …`) */
  receiverField?: string;
  /** shape when the node type alone does not decide it (Go `type_spec`,
   *  Zig `variable_declaration`): looks at the value/type child */
  shapeOf?: (node: Node) => CodeIntelTypeShape | undefined;
  functionTypes: string[];
  params: ParamRule;
  /** fields tried in order for the return type */
  returnFields: string[];
  /** C-likes: the return type is the `type` field of this ancestor */
  returnAncestor?: string;
  typeParamsField?: string;
  /** child node type carrying the type parameters when there is no field */
  typeParamsType?: string;
  bodyField: string;
  /** node type → type shape */
  shapes: Record<string, CodeIntelTypeShape>;
  /** base types (texts) of a type node */
  bases: (node: Node) => { extends: string[]; implements: string[] };
  /** alias/newtype target */
  underlying?: (node: Node) => string | undefined;
  /** modifier texts of a declaration node */
  modifiers: (node: Node) => string[];
  /** the declared type of a field/variable/parameter node (full text) */
  declaredType: (node: Node) => string | undefined;
  /** `@param name doc` / `- Parameter name: doc` style per-parameter docs */
  paramDoc?: RegExp;
};

export type Classification = {
  where: Where;
  pkg: string;
  version?: string;
  url?: string;
};

export type GenericProfile = SymbolQuerySpec & {
  /** container node type → its name node */
  containers: Record<string, (n: Node) => Node | null>;
  /** node types whose members are function-local when nested (adds to localScopeTypes) */
  refs: RefRule;
  structure: StructureRule;
  imports: (
    root: Node,
    add: (a: ImportAnchor) => void,
    colOf: (n: Node) => number,
  ) => void;
  /** stdlib/external classification of a module spec that is not corpus */
  classify: (spec: string, ctx: ClassifyContext) => Classification;
  /** repo-relative corpus paths an import spec may name (tried in order) */
  corpusCandidates: (spec: string, fromRel: string) => string[];
  exported: (node: Node, name: string, kind: CodeIntelKind) => boolean;
  /** definition-kind refinements by node shape (constructor, variant, …) */
  memberKind?: (node: Node, kind: CodeIntelKind) => CodeIntelMemberKind | undefined;
  /** true = this definition is a prototype / forward declaration / extension:
   *  it ranks after a real definition of the same name */
  isPrototype?: (node: Node) => boolean;
  /** true = static member */
  isStatic?: (node: Node) => boolean;
  /** module doc: leading comment of the file (`//!` or a leading block comment) */
  moduleDoc?: (root: Node) => string[] | undefined;
  /** names that resolve without an import (Rust prelude, PHP superglobals) */
  builtins?: ReadonlySet<string>;
  /** where a builtin lives (module + doc url), so the panel can link it */
  builtinPkg?: (name: string) => Classification | undefined;
  /** kind of a builtin when the name shape does not give it away */
  builtinKind?: (name: string) => CodeIntelKind | undefined;
  /** separator of a QUALIFIED PATH (`std::path::PathBuf`) — set only where a
   *  dotted/scoped chain really is a module path, so an unresolved chain
   *  whose head is the standard library still gets a record */
  pathSep?: string;
};

export type ClassifyContext = {
  /** rust: Cargo.lock crate versions; js: package.json dependency versions */
  versions: Map<string, string>;
};

/* -------------------------------- helpers -------------------------------- */

const nonNull = (c: Node | null): c is Node => c !== null;

export function fieldOf(node: Node, name: string): Node | null {
  return node.childForFieldName(name);
}

export function firstNamed(node: Node, type?: string): Node | undefined {
  return node.namedChildren
    .filter(nonNull)
    .find((c) => type === undefined || c.type === type);
}

export function lastNamed(node: Node): Node | undefined {
  const cs = node.namedChildren.filter(nonNull);
  return cs[cs.length - 1];
}

export function hasChildOfType(node: Node, types: string[]): boolean {
  return node.children.filter(nonNull).some((c) => types.includes(c.type));
}

export function childTexts(node: Node, types: string[]): string[] {
  return node.children
    .filter(nonNull)
    .filter((c) => types.includes(c.type))
    .map((c) => c.text);
}

/** Walk declarator wrappers (pointer, reference, array) down to the identifier. */
export function unwrapDeclarator(node: Node | null, wrappers: string[]): Node | null {
  let n = node;
  while (n !== null && wrappers.includes(n.type)) {
    n =
      n.childForFieldName("declarator") ??
      n.namedChildren.filter(nonNull).find((c) => c.type !== "type_qualifier") ??
      null;
  }
  return n;
}

const LICENSE = /Copyright|SPDX-License|Licensed under|All rights reserved/;

/** Doc marker stripping shared by the C-family / JSDoc / KDoc / PHPDoc styles. */
function stripBlock(l: string): string {
  return l
    .replace(/^\/\*\*<?\s?/, "")
    .replace(/^\/\*!?\s?/, "")
    .replace(/^\/\/[/!]?\s?/, "")
    .replace(/^\*\s?/, "")
    .replace(/\s*\*\/$/, "");
}
export const BLOCK_DOC: DocRule = {
  style: "comment",
  strip: /^$/,
  accept: /^(?:\/\*\*|\/\/\/|\/\/!)(?![\s\S]*(?:Copyright|SPDX-License|Licensed under))/,
};
/** Any line-comment run or block comment counts (C, C++, JS locals, Swift). */
export const ANY_DOC: DocRule = {
  style: "comment",
  strip: /^$/,
  accept: new RegExp(`^(?!${LICENSE.source.replace(/\|/g, "|").replace(/^/, "[\\s\\S]*(?:")}))`),
};

/** Marker stripping applied to every generic doc line (the DocRule.strip is a
 *  no-op regex; this does the real work so one rule serves all styles). */
export function stripDocLine(l: string): string {
  return stripBlock(l.trim())
    .replace(/^<summary>\s*/, "")
    .replace(/<\/summary>/, "")
    .replace(/<param name="([^"]+)">/g, "@param $1 ")
    .replace(/<\/param>/g, "")
    .replace(/<returns>/g, "@return ")
    .replace(/<\/returns>/g, "")
    .replace(/<see cref="([^"]+)"\s*\/>/g, "$1")
    .replace(/<paramref name="([^"]+)"\s*\/>/g, "$1")
    .replace(/<\/?(?:c|code|para|remarks|example|inheritdoc)[^>]*>/g, "")
    .replace(/\s+$/, "");
}

/** `@param x doc` (Javadoc/JSDoc/KDoc/PHPDoc/Doxygen `\param`) and Swift
 *  `- Parameter x: doc` → name → doc. */
export const PARAM_DOC =
  /^(?:[@\\]param\s+(?:\{[^}]*\}\s+)?(?:\[[^\]]*\]\s+)?\$?(\w+)\s*[:-]?\s*(.*)|-\s*Parameter\s+(\w+)\s*:\s*(.*))$/;

/** Head identifier of a written type: `List<String>` → List; `std::vector<int>`
 *  → {qualifier: std, name: vector}; `const T&` → T; `?Foo` → Foo; `[]Bar` →
 *  Bar; `Promise<Response>` → Promise; `io::Result<()>` → {io, Result}. */
export function headTypeOf(text: string): {
  name?: string;
  qualifier?: string;
  chain?: string[];
} {
  let t = text.replace(/\s+/g, " ").trim();
  t = t
    .replace(/^(?:(?:const|volatile|readonly|static|mut|unsigned|signed|struct|enum|union|typename|inout|dyn|impl|new|ref|out|in|params|await|typeof|keyof)\s+)+/, "")
    .replace(/^[&*?!'\[\]\s.]+/, "")
    .replace(/^(?:'\w+\s+)/, "");
  const m = /^((?:[A-Za-z_$][\w$]*)(?:(?:::|\.|\\)[A-Za-z_$][\w$]*)*)/.exec(t);
  if (m === null || m[1] === undefined) return {};
  const parts = m[1].split(/::|\.|\\/).filter(Boolean);
  const name = parts[parts.length - 1];
  if (name === undefined) return {};
  if (parts.length === 1) return { name };
  return { name, qualifier: parts[parts.length - 2], chain: parts.slice(0, -1) };
}

/** Split `<A, B extends C<D, E>>` at top-level commas, brackets stripped. */
export function splitTypeParams(text: string | undefined): string[] {
  if (text === undefined) return [];
  let t = text.trim();
  if (/^[<([]/.test(t)) t = t.slice(1, -1);
  const out: string[] = [];
  let depth = 0;
  let cur = "";
  for (const ch of t) {
    if ("<([{".includes(ch)) depth++;
    if (">)]}".includes(ch)) depth--;
    if (ch === "," && depth === 0) {
      out.push(cur.trim());
      cur = "";
      continue;
    }
    cur += ch;
  }
  if (cur.trim() !== "") out.push(cur.trim());
  return out.map((s) => s.replace(/\s+/g, " ")).filter((s) => s !== "");
}

const collapse = (s: string): string => s.replace(/\s+/g, " ").trim();

function modifiersOf(types: string[]): (node: Node) => string[] {
  return (node) =>
    node.children
      .filter(nonNull)
      .filter((c) => types.includes(c.type))
      .flatMap((c) => c.text.split(/\s+/))
      .filter((s) => s !== "");
}

function typeFieldText(fields: string[]): (node: Node) => string | undefined {
  return (node) => {
    for (const f of fields) {
      const t = node.childForFieldName(f);
      if (t !== null) return collapse(t.text.replace(/^:\s*/, ""));
    }
    return undefined;
  };
}

/** Bases from child nodes of the given types (each child's named children's texts). */
function basesFrom(
  extendsTypes: string[],
  implementsTypes: string[],
): (node: Node) => { extends: string[]; implements: string[] } {
  return (node) => {
    const pick = (types: string[]): string[] =>
      node.children
        .filter(nonNull)
        .filter((c) => types.includes(c.type))
        .flatMap((c) =>
          c.namedChildren
            .filter(nonNull)
            .filter((n) => !/modifier|specifier|keyword|comment/.test(n.type))
            .map((n) => collapse(n.text)),
        );
    return { extends: pick(extendsTypes), implements: pick(implementsTypes) };
  };
}

const NODE_BUILTINS: ReadonlySet<string> = new Set([
  "assert", "async_hooks", "buffer", "child_process", "cluster", "console",
  "constants", "crypto", "dgram", "diagnostics_channel", "dns", "domain",
  "events", "fs", "http", "http2", "https", "inspector", "module", "net", "os",
  "path", "perf_hooks", "process", "punycode", "querystring", "readline",
  "repl", "stream", "string_decoder", "sys", "timers", "tls", "trace_events",
  "tty", "url", "util", "v8", "vm", "wasi", "worker_threads", "zlib", "test",
]);

const APPLE_MODULES: ReadonlySet<string> = new Set([
  "Swift", "Foundation", "Dispatch", "Combine", "UIKit", "AppKit", "SwiftUI",
  "CoreFoundation", "CoreData", "CoreGraphics", "CoreImage", "CoreLocation",
  "CoreMedia", "CoreText", "CoreVideo", "AVFoundation", "AVKit", "Metal",
  "MetalKit", "QuartzCore", "Security", "XCTest", "os", "Darwin", "Glibc",
  "Observation", "Synchronization", "Testing", "WebKit", "MapKit", "StoreKit",
  "CloudKit", "Photos", "Contacts", "EventKit", "HealthKit", "HomeKit",
  "Network", "UniformTypeIdentifiers", "CryptoKit", "Accelerate", "simd",
  "_Concurrency", "Distributed", "RegexBuilder", "System", "Cocoa", "ObjectiveC",
]);

const C_STD_HEADERS: ReadonlySet<string> = new Set([
  "assert.h", "complex.h", "ctype.h", "errno.h", "fenv.h", "float.h",
  "inttypes.h", "iso646.h", "limits.h", "locale.h", "math.h", "setjmp.h",
  "signal.h", "stdalign.h", "stdarg.h", "stdatomic.h", "stdbit.h", "stdbool.h",
  "stddef.h", "stdint.h", "stdio.h", "stdlib.h", "stdnoreturn.h", "string.h",
  "tgmath.h", "threads.h", "time.h", "uchar.h", "wchar.h", "wctype.h",
]);

/* ------------------------------ C / C++ --------------------------------- */

const C_DECLARATORS = [
  "pointer_declarator",
  "reference_declarator",
  "array_declarator",
  "parenthesized_declarator",
  "attributed_declarator",
  "init_declarator",
];

const C_EXTRA = `
(field_declaration declarator: (field_identifier) @name) @definition.field
(field_declaration declarator: (pointer_declarator declarator: (field_identifier) @name)) @definition.field
(field_declaration declarator: (pointer_declarator declarator: (pointer_declarator declarator: (field_identifier) @name))) @definition.field
(field_declaration declarator: (array_declarator declarator: (field_identifier) @name)) @definition.field
(enumerator name: (identifier) @name) @definition.constant
(preproc_def name: (identifier) @name) @definition.constant
(preproc_function_def name: (identifier) @name) @definition.macro
(parameter_declaration declarator: (identifier) @name) @definition.parameter
(parameter_declaration declarator: (pointer_declarator declarator: (identifier) @name)) @definition.parameter
(parameter_declaration declarator: (pointer_declarator declarator: (pointer_declarator declarator: (identifier) @name))) @definition.parameter
(parameter_declaration declarator: (array_declarator declarator: (identifier) @name)) @definition.parameter
(declaration declarator: (identifier) @name) @definition.variable
(declaration declarator: (init_declarator declarator: (identifier) @name)) @definition.variable
(declaration declarator: (pointer_declarator declarator: (identifier) @name)) @definition.variable
(declaration declarator: (init_declarator declarator: (pointer_declarator declarator: (identifier) @name))) @definition.variable
(declaration declarator: (array_declarator declarator: (identifier) @name)) @definition.variable
(declaration declarator: (init_declarator declarator: (array_declarator declarator: (identifier) @name))) @definition.variable
(preproc_include path: (_) @name) @definition.include
`;

const CPP_EXTRA = `
(field_declaration declarator: (reference_declarator (field_identifier) @name)) @definition.field
(function_declarator declarator: (destructor_name (identifier) @name)) @definition.method
(alias_declaration name: (type_identifier) @name) @definition.type
(namespace_definition name: (namespace_identifier) @name) @definition.module
(type_parameter_declaration (type_identifier) @name) @definition.typeparam
(optional_parameter_declaration declarator: (identifier) @name) @definition.parameter
(optional_parameter_declaration declarator: (reference_declarator (identifier) @name)) @definition.parameter
(optional_parameter_declaration declarator: (pointer_declarator declarator: (identifier) @name)) @definition.parameter
(parameter_declaration declarator: (reference_declarator (identifier) @name)) @definition.parameter
(declaration declarator: (reference_declarator (identifier) @name)) @definition.variable
(declaration declarator: (init_declarator declarator: (reference_declarator (identifier) @name))) @definition.variable
(field_declaration declarator: (field_identifier) @name default_value: (_)) @definition.field
`;

function cIncludeSpec(text: string): string {
  return text.replace(/^[<"]|[>"]$/g, "");
}

function cLikeProfile(key: "c" | "cpp"): GenericProfile {
  const cpp = key === "cpp";
  return {
    tags: [
      { pkg: `tree-sitter-${key}`, query: "queries/tags.scm" },
      { inline: C_EXTRA },
      ...(cpp ? [{ inline: CPP_EXTRA }] : []),
    ],
    kinds: {
      "definition.class": "struct",
      "definition.function": "function",
      "definition.method": "method",
      "definition.type": "type",
      "definition.field": "field",
      "definition.constant": "constant",
      "definition.macro": "function",
      "definition.parameter": "parameter",
      "definition.variable": "variable",
      "definition.module": "module",
      "definition.typeparam": "type",
      "definition.include": "package",
    },
    doc: { ...ANY_DOC, anchorParents: ["template_declaration", "declaration", "function_definition", "type_definition"] },
    containerTypes: ["struct_specifier", "union_specifier", "class_specifier", "enum_specifier"],
    localScopeTypes: ["function_definition", "lambda_expression"],
    commentTypes: ["comment"],
    identifierTypes: ["identifier", "type_identifier", "field_identifier", "namespace_identifier"],
    containers: {
      struct_specifier: (n) => fieldOf(n, "name"),
      union_specifier: (n) => fieldOf(n, "name"),
      class_specifier: (n) => fieldOf(n, "name"),
      enum_specifier: (n) => fieldOf(n, "name"),
    },
    refs: {
      member: [{ type: "field_expression", object: "argument", member: "field" }],
      call: [{ type: "call_expression", fn: "function" }],
      typeNodeTypes: ["type_identifier"],
      typeParentTypes: ["template_type", "base_class_clause", "type_descriptor"],
      skipParents: ["preproc_include"],
      selfTypes: ["this"],
      selfNames: ["this"],
      fieldKey: [{ type: "field_designator", key: "", literal: "initializer_list", typeField: "" }],
    },
    structure: {
      keyword: {},
      functionTypes: ["function_declarator"],
      params: {
        listField: "parameters",
        types: ["parameter_declaration", "optional_parameter_declaration", "variadic_parameter", "variadic_parameter_declaration"],
        nameFields: ["declarator"],
        typeFields: ["type"],
        defaultFields: ["default_value"],
        variadicTypes: ["variadic_parameter", "variadic_parameter_declaration"],
        nameWrappers: C_DECLARATORS,
      },
      returnFields: [],
      returnAncestor: "function_definition|declaration|field_declaration",
      typeParamsType: "template_parameter_list",
      bodyField: "body",
      shapes: {
        struct_specifier: "struct",
        union_specifier: "union",
        class_specifier: "class",
        enum_specifier: "enum",
        type_definition: "alias",
        alias_declaration: "alias",
      },
      bases: basesFrom(["base_class_clause"], []),
      underlying: (n) => {
        const t = fieldOf(n, "type");
        return t === null ? undefined : collapse(t.text);
      },
      modifiers: modifiersOf(["storage_class_specifier", "type_qualifier", "virtual", "explicit_function_specifier", "access_specifier"]),
      declaredType: (n) => {
        const t = fieldOf(n, "type");
        if (t === null) return undefined;
        let stars = "";
        let d = fieldOf(n, "declarator");
        while (d !== null && C_DECLARATORS.includes(d.type)) {
          if (d.type === "pointer_declarator") stars += "*";
          if (d.type === "reference_declarator") stars += "&";
          if (d.type === "array_declarator") stars += "[]";
          d = d.childForFieldName("declarator") ?? d.namedChildren.filter(nonNull).find((c) => c.type !== "type_qualifier") ?? null;
        }
        return collapse(`${t.text}${stars}`);
      },
      paramDoc: PARAM_DOC,
    },
    imports: (root, add, colOf) => {
      for (const inc of root.descendantsOfType("preproc_include").filter(nonNull)) {
        const p = fieldOf(inc, "path");
        if (p === null) continue;
        const spec = cIncludeSpec(p.text);
        add({ alias: `\0${spec}`, spec, row: p.startPosition.row, col: colOf(p), length: p.text.length });
      }
    },
    classify: (spec) => {
      const base = spec.split("/").pop() ?? spec;
      const isC = C_STD_HEADERS.has(base);
      const isCpp = cpp && !base.includes(".");
      if (isC || isCpp || base.startsWith("sys/") || spec.startsWith("sys/")) {
        return {
          where: "stdlib",
          pkg: spec,
          url: isCpp
            ? `https://en.cppreference.com/w/cpp/header/${base}`
            : isC
              ? `https://en.cppreference.com/w/c/header/${base.replace(/\.h$/, "")}`
              : undefined,
        };
      }
      return { where: "external", pkg: spec };
    },
    corpusCandidates: (spec, fromRel) => {
      const dir = fromRel.includes("/") ? fromRel.slice(0, fromRel.lastIndexOf("/")) : "";
      const rel = dir === "" ? spec : `${dir}/${spec}`;
      return [rel.replace(/\/\.\//g, "/"), spec, `include/${spec}`, `src/${spec}`, `*/${spec}`];
    },
    exported: (node, name) => !name.startsWith("_") && !(node.parent?.text.slice(0, 7) ?? "").includes("static"),
    isPrototype: (node) => {
      // a function_declarator inside a `declaration` (no body) / field_declaration
      let n: Node | null = node;
      while (n !== null && (n.type === "function_declarator" || C_DECLARATORS.includes(n.type))) n = n.parent;
      return n !== null && (n.type === "declaration" || n.type === "field_declaration");
    },
    isStatic: (node) => /^static\b/.test(node.parent?.parent?.text ?? ""),
  };
}

/* --------------------------------- C# ----------------------------------- */

const CS_EXTRA = `
(struct_declaration name: (identifier) @name) @definition.struct
(enum_declaration name: (identifier) @name) @definition.enum
(record_declaration name: (identifier) @name) @definition.record
(delegate_declaration name: (identifier) @name) @definition.type
(constructor_declaration name: (identifier) @name) @definition.constructor
(property_declaration name: (identifier) @name) @definition.property
(field_declaration (variable_declaration (variable_declarator name: (identifier) @name))) @definition.field
(event_field_declaration (variable_declaration (variable_declarator name: (identifier) @name))) @definition.field
(enum_member_declaration name: (identifier) @name) @definition.constant
(parameter name: (identifier) @name) @definition.parameter
(local_declaration_statement (variable_declaration (variable_declarator name: (identifier) @name))) @definition.local
(foreach_statement left: (identifier) @name) @definition.local
(type_parameter name: (identifier) @name) @definition.typeparam
(local_function_statement name: (identifier) @name) @definition.function
(file_scoped_namespace_declaration name: (identifier) @name) @definition.module
(file_scoped_namespace_declaration name: (qualified_name name: (identifier) @name)) @definition.module
(namespace_declaration name: (qualified_name name: (identifier) @name)) @definition.module
`;

const CS_CONTAINERS = ["class_declaration", "struct_declaration", "interface_declaration", "enum_declaration", "record_declaration"];

const csharpProfile: GenericProfile = {
  tags: [{ pkg: "tree-sitter-c-sharp", query: "queries/tags.scm" }, { inline: CS_EXTRA }],
  kinds: {
    "definition.class": "class",
    "definition.struct": "struct",
    "definition.interface": "interface",
    "definition.enum": "enum",
    "definition.record": "class",
    "definition.type": "type",
    "definition.method": "method",
    "definition.constructor": "method",
    "definition.property": "field",
    "definition.field": "field",
    "definition.constant": "constant",
    "definition.parameter": "parameter",
    "definition.local": "variable",
    "definition.typeparam": "type",
    "definition.function": "function",
    "definition.module": "module",
  },
  doc: BLOCK_DOC,
  containerTypes: CS_CONTAINERS,
  localScopeTypes: ["method_declaration", "constructor_declaration", "local_function_statement", "lambda_expression", "accessor_declaration", "operator_declaration"],
  commentTypes: ["comment"],
  identifierTypes: ["identifier"],
  containers: Object.fromEntries(CS_CONTAINERS.map((t) => [t, (n: Node) => fieldOf(n, "name")])),
  refs: {
    member: [
      { type: "member_access_expression", object: "expression", member: "name" },
      { type: "conditional_access_expression", object: "condition", member: "" },
      { type: "member_binding_expression", object: "", member: "name" },
    ],
    call: [{ type: "invocation_expression", fn: "function" }],
    ctor: [{ type: "object_creation_expression", fn: "type" }],
    typeNodeTypes: [],
    typeParentTypes: ["base_list", "generic_name", "type_argument_list", "array_type", "nullable_type", "pointer_type", "type_parameter_constraint", "tuple_element", "qualified_name"],
    skipParents: ["using_directive", "namespace_declaration", "file_scoped_namespace_declaration", "attribute", "attribute_list", "name_colon", "name_equals", "goto_statement", "labeled_statement"],
    selfTypes: ["this"],
    selfNames: ["this"],
    fieldKey: [{ type: "assignment_expression", key: "left", literal: "initializer_expression", typeField: "" }],
  },
  structure: {
    keyword: {},
    functionTypes: ["method_declaration", "constructor_declaration", "local_function_statement", "delegate_declaration"],
    params: {
      listField: "parameters",
      types: ["parameter"],
      nameFields: ["name"],
      typeFields: ["type"],
      defaultFields: [],
      defaultIsSibling: false,
    },
    returnFields: ["returns", "type"],
    typeParamsField: "type_parameters",
    bodyField: "body",
    shapes: {
      class_declaration: "class",
      struct_declaration: "struct",
      interface_declaration: "interface",
      enum_declaration: "enum",
      record_declaration: "record",
      delegate_declaration: "function",
    },
    bases: (n) => {
      const bl = n.children.filter(nonNull).find((c) => c.type === "base_list");
      const all = bl === undefined ? [] : bl.namedChildren.filter(nonNull).map((c) => collapse(c.text));
      const isIface = (t: string): boolean => /^I[A-Z]/.test(t.replace(/^.*\./, ""));
      return n.type === "interface_declaration"
        ? { extends: all, implements: [] }
        : { extends: all.filter((t) => !isIface(t)), implements: all.filter(isIface) };
    },
    modifiers: modifiersOf(["modifier"]),
    declaredType: (n) => {
      const t = fieldOf(n, "type") ?? firstNamed(n, "variable_declaration")?.childForFieldName("type") ?? null;
      return t === null ? undefined : collapse(t.text);
    },
    paramDoc: PARAM_DOC,
  },
  imports: (root, add, colOf) => {
    for (const u of root.descendantsOfType("using_directive").filter(nonNull)) {
      const target = u.namedChildren.filter(nonNull).find((c) => c.type === "identifier" || c.type === "qualified_name");
      if (target === undefined) continue;
      const spec = collapse(target.text);
      const last = target.type === "qualified_name" ? fieldOf(target, "name") ?? target : target;
      add({ alias: `\0${spec}`, spec, row: last.startPosition.row, col: colOf(last), length: last.text.length });
    }
  },
  classify: (spec) => {
    if (/^(System|Microsoft)(\.|$)/.test(spec)) {
      return { where: "stdlib", pkg: spec, url: `https://learn.microsoft.com/dotnet/api/${spec.toLowerCase()}` };
    }
    return { where: "external", pkg: spec };
  },
  pathSep: ".",
  corpusCandidates: () => [],
  exported: (node) => {
    const mods = childTexts(node, ["modifier"]);
    if (node.type === "enum_member_declaration" || node.type === "parameter" || node.type === "type_parameter") return true;
    if (node.parent?.type === "interface_declaration" || node.parent?.parent?.type === "interface_declaration") return true;
    return mods.includes("public") || mods.includes("protected") || mods.includes("internal");
  },
  memberKind: (node) =>
    node.type === "constructor_declaration"
      ? "constructor"
      : node.type === "property_declaration"
        ? "property"
        : node.type === "enum_member_declaration"
          ? "variant"
          : undefined,
  isStatic: (node) => childTexts(node, ["modifier"]).includes("static"),
};

/* --------------------------------- Java --------------------------------- */

const JAVA_EXTRA = `
(enum_declaration name: (identifier) @name) @definition.enum
(record_declaration name: (identifier) @name) @definition.record
(annotation_type_declaration name: (identifier) @name) @definition.interface
(constructor_declaration name: (identifier) @name) @definition.constructor
(field_declaration declarator: (variable_declarator name: (identifier) @name)) @definition.field
(constant_declaration declarator: (variable_declarator name: (identifier) @name)) @definition.field
(enum_constant name: (identifier) @name) @definition.constant
(formal_parameter name: (identifier) @name) @definition.parameter
(spread_parameter (variable_declarator name: (identifier) @name)) @definition.parameter
(catch_formal_parameter name: (identifier) @name) @definition.parameter
(local_variable_declaration declarator: (variable_declarator name: (identifier) @name)) @definition.local
(enhanced_for_statement name: (identifier) @name) @definition.local
(type_parameter (type_identifier) @name) @definition.typeparam
(lambda_expression parameters: (identifier) @name @definition.parameter)
(inferred_parameters (identifier) @name @definition.parameter)
`;

const JAVA_CONTAINERS = ["class_declaration", "interface_declaration", "enum_declaration", "record_declaration", "annotation_type_declaration"];

const javaProfile: GenericProfile = {
  tags: [{ pkg: "tree-sitter-java", query: "queries/tags.scm" }, { inline: JAVA_EXTRA }],
  kinds: {
    "definition.class": "class",
    "definition.interface": "interface",
    "definition.enum": "enum",
    "definition.record": "class",
    "definition.method": "method",
    "definition.constructor": "method",
    "definition.field": "field",
    "definition.constant": "constant",
    "definition.parameter": "parameter",
    "definition.local": "variable",
    "definition.typeparam": "type",
  },
  doc: { ...BLOCK_DOC, skipSiblings: ["marker_annotation", "annotation"] },
  containerTypes: JAVA_CONTAINERS,
  localScopeTypes: ["method_declaration", "constructor_declaration", "lambda_expression", "static_initializer", "block"],
  commentTypes: ["line_comment", "block_comment"],
  identifierTypes: ["identifier", "type_identifier"],
  containers: Object.fromEntries(JAVA_CONTAINERS.map((t) => [t, (n: Node) => fieldOf(n, "name")])),
  refs: {
    member: [
      { type: "method_invocation", object: "object", member: "name", call: true },
      { type: "field_access", object: "object", member: "field" },
      { type: "method_reference", object: "", member: "" },
    ],
    call: [{ type: "method_invocation", fn: "name" }],
    ctor: [{ type: "object_creation_expression", fn: "type" }],
    typeNodeTypes: ["type_identifier"],
    typeParentTypes: ["generic_type", "type_arguments", "array_type", "scoped_type_identifier", "superclass", "type_list", "annotation", "marker_annotation"],
    skipParents: ["import_declaration", "package_declaration", "scoped_identifier", "annotation", "marker_annotation", "labeled_statement", "break_statement", "continue_statement"],
    selfTypes: ["this"],
    selfNames: ["this"],
  },
  structure: {
    keyword: {},
    functionTypes: ["method_declaration", "constructor_declaration"],
    params: {
      listField: "parameters",
      types: ["formal_parameter", "spread_parameter", "receiver_parameter"],
      nameFields: ["name", "declarator"],
      typeFields: ["type"],
      defaultFields: [],
      variadicTypes: ["spread_parameter"],
      nameWrappers: ["variable_declarator"],
    },
    returnFields: ["type"],
    typeParamsField: "type_parameters",
    bodyField: "body",
    shapes: {
      class_declaration: "class",
      interface_declaration: "interface",
      enum_declaration: "enum",
      record_declaration: "record",
      annotation_type_declaration: "interface",
    },
    bases: (n) => {
      const sup = fieldOf(n, "superclass");
      const ifs = fieldOf(n, "interfaces");
      const ext = n.type === "interface_declaration"
        ? n.children.filter(nonNull).find((c) => c.type === "extends_interfaces")
        : undefined;
      const texts = (x: Node | null | undefined): string[] =>
        x === null || x === undefined ? [] : x.descendantsOfType(["type_identifier", "generic_type", "scoped_type_identifier"]).filter(nonNull).filter((d) => d.parent?.type === "type_list" || d.parent === x).map((d) => collapse(d.text));
      return { extends: [...texts(sup), ...texts(ext)], implements: texts(ifs) };
    },
    modifiers: (n) => {
      const m = n.children.filter(nonNull).find((c) => c.type === "modifiers");
      return m === undefined ? [] : m.children.filter(nonNull).filter((c) => !c.type.includes("annotation")).map((c) => c.text);
    },
    declaredType: (n) => {
      const t = fieldOf(n, "type") ?? (n.type === "spread_parameter" ? firstNamed(n) : null) ?? null;
      return t === null || t === undefined ? undefined : collapse(`${t.text}${n.type === "spread_parameter" ? "..." : ""}`);
    },
    paramDoc: PARAM_DOC,
  },
  imports: (root, add, colOf) => {
    for (const imp of root.descendantsOfType("import_declaration").filter(nonNull)) {
      const sid = imp.namedChildren.filter(nonNull).find((c) => c.type === "scoped_identifier" || c.type === "identifier");
      if (sid === undefined) continue;
      const wildcard = imp.children.filter(nonNull).some((c) => c.type === "asterisk");
      const spec = collapse(sid.text);
      const last = sid.type === "scoped_identifier" ? fieldOf(sid, "name") ?? sid : sid;
      if (wildcard) {
        add({ alias: "*", spec, row: last.startPosition.row, col: colOf(last), length: last.text.length });
        continue;
      }
      const pkg = spec.includes(".") ? spec.slice(0, spec.lastIndexOf(".")) : spec;
      add({ alias: last.text, spec: pkg, name: last.text, row: last.startPosition.row, col: colOf(last), length: last.text.length });
    }
  },
  classify: (spec) => {
    if (/^(java|javax|jdk)\./.test(spec)) return { where: "stdlib", pkg: spec };
    return { where: "external", pkg: spec };
  },
  pathSep: ".",
  corpusCandidates: (spec) => [`*/${spec.replace(/\./g, "/")}.java`],
  exported: (node) => {
    if (["enum_constant", "formal_parameter", "spread_parameter", "type_parameter"].includes(node.type)) return true;
    const mods = childTexts(node, ["modifiers"]).join(" ");
    if (node.parent?.type === "interface_body" || node.parent?.type === "annotation_type_body") return true;
    return /\b(public|protected)\b/.test(mods) || (mods === "" && node.parent?.type === "program");
  },
  memberKind: (node) =>
    node.type === "constructor_declaration" ? "constructor" : node.type === "enum_constant" ? "variant" : undefined,
  isStatic: (node) => /\bstatic\b/.test(childTexts(node, ["modifiers"]).join(" ")),
};

/* ------------------------- JavaScript / TypeScript ------------------------- */

const JS_EXTRA = `
(method_definition name: (property_identifier) @name (#eq? @name "constructor")) @definition.constructor
(lexical_declaration (variable_declarator name: (identifier) @name)) @definition.variable
(variable_declaration (variable_declarator name: (identifier) @name)) @definition.variable
(arrow_function parameter: (identifier) @name @definition.parameter)
(for_in_statement left: (identifier) @name) @definition.local
(catch_clause parameter: (identifier) @name) @definition.local
`;

/** Shapes the TypeScript grammar spells differently (its `formal_parameters`
 *  hold `required_parameter`/`optional_parameter`, never a bare identifier,
 *  and a class field is `public_field_definition`). */
const JS_ONLY_EXTRA = `
(field_definition property: (property_identifier) @name) @definition.field
(formal_parameters (identifier) @name @definition.parameter)
(formal_parameters (assignment_pattern left: (identifier) @name) @definition.parameter)
(formal_parameters (rest_pattern (identifier) @name) @definition.parameter)
`;

const TS_EXTRA = `
(type_alias_declaration name: (type_identifier) @name) @definition.type
(enum_declaration name: (identifier) @name) @definition.enum
(enum_body name: (property_identifier) @name) @definition.constant
(enum_assignment name: (property_identifier) @name) @definition.constant
(public_field_definition name: (property_identifier) @name) @definition.field
(property_signature name: (property_identifier) @name) @definition.field
(required_parameter pattern: (identifier) @name) @definition.parameter
(optional_parameter pattern: (identifier) @name) @definition.parameter
(required_parameter pattern: (rest_pattern (identifier) @name)) @definition.parameter
(type_parameter name: (type_identifier) @name) @definition.typeparam
(internal_module name: (identifier) @name) @definition.module
`;

const JS_CONTAINERS = ["class_declaration", "class", "abstract_class_declaration", "interface_declaration", "enum_declaration", "object"];

function jsProfile(key: "javascript" | "typescript" | "tsx"): GenericProfile {
  const ts = key !== "javascript";
  return {
    tags: [
      { pkg: "tree-sitter-javascript", query: "queries/tags.scm" },
      { inline: JS_EXTRA },
      ...(ts ? [] : [{ inline: JS_ONLY_EXTRA }]),
      ...(ts
        ? [
            { pkg: "tree-sitter-typescript", query: "queries/tags.scm" },
            { inline: TS_EXTRA },
          ]
        : []),
    ],
    kinds: {
      "definition.class": "class",
      "definition.function": "function",
      "definition.method": "method",
      "definition.constructor": "method",
      "definition.constant": "constant",
      "definition.field": "field",
      "definition.variable": "variable",
      "definition.parameter": "parameter",
      "definition.local": "variable",
      "definition.interface": "interface",
      "definition.type": "type",
      "definition.enum": "enum",
      "definition.typeparam": "type",
      "definition.module": "module",
    },
    doc: { ...BLOCK_DOC, anchorParents: ["export_statement", "lexical_declaration", "variable_declaration", "variable_declarator"] },
    containerTypes: JS_CONTAINERS,
    localScopeTypes: ["function_declaration", "function_expression", "generator_function_declaration", "generator_function", "arrow_function", "method_definition", "method_signature", "function_signature", "abstract_method_signature"],
    commentTypes: ["comment"],
    identifierTypes: ts
      ? ["identifier", "property_identifier", "type_identifier", "shorthand_property_identifier", "shorthand_property_identifier_pattern", "private_property_identifier"]
      : ["identifier", "property_identifier", "shorthand_property_identifier", "shorthand_property_identifier_pattern", "private_property_identifier"],
    containers: {
      class_declaration: (n) => fieldOf(n, "name"),
      class: (n) => fieldOf(n, "name") ?? (n.parent?.type === "variable_declarator" ? fieldOf(n.parent, "name") : null),
      abstract_class_declaration: (n) => fieldOf(n, "name"),
      interface_declaration: (n) => fieldOf(n, "name"),
      enum_declaration: (n) => fieldOf(n, "name"),
      object: (n) => (n.parent?.type === "variable_declarator" ? fieldOf(n.parent, "name") : null),
    },
    refs: {
      member: [{ type: "member_expression", object: "object", member: "property" }],
      call: [{ type: "call_expression", fn: "function" }],
      ctor: [{ type: "new_expression", fn: "constructor" }],
      typeNodeTypes: ts ? ["type_identifier"] : [],
      typeParentTypes: ts ? ["type_annotation", "generic_type", "type_arguments", "array_type", "union_type", "intersection_type", "extends_clause", "implements_clause", "extends_type_clause", "nested_type_identifier", "constraint", "default_type", "as_expression", "satisfies_expression", "type_predicate", "lookup_type", "index_type_query"] : [],
      skipParents: ["import_specifier", "import_clause", "namespace_import", "export_specifier", "pair", "jsx_attribute", "labeled_statement", "break_statement", "continue_statement", "namespace_export", "export_clause"],
      selfTypes: ["this"],
      selfNames: ["this"],
    },
    structure: {
      keyword: { function_declaration: "function", generator_function_declaration: "function*", function_expression: "function", arrow_function: "=>", method_definition: "", method_signature: "", function_signature: "function", abstract_method_signature: "" },
      functionTypes: ["function_declaration", "generator_function_declaration", "function_expression", "generator_function", "arrow_function", "method_definition", "method_signature", "function_signature", "abstract_method_signature", "function_type"],
      params: {
        listField: "parameters",
        types: ["identifier", "assignment_pattern", "rest_pattern", "required_parameter", "optional_parameter", "object_pattern", "array_pattern"],
        nameFields: ["pattern", "left", "."],
        typeFields: ["type"],
        defaultFields: ["value", "right"],
        variadicTypes: ["rest_pattern"],
        optionalTypes: ["optional_parameter", "assignment_pattern"],
        nameWrappers: ["rest_pattern"],
      },
      returnFields: ["return_type"],
      typeParamsField: "type_parameters",
      bodyField: "body",
      shapes: {
        class_declaration: "class",
        class: "class",
        abstract_class_declaration: "class",
        interface_declaration: "interface",
        type_alias_declaration: "alias",
        enum_declaration: "enum",
        internal_module: "other",
        object: "other",
      },
      bases: (n) => {
        const h = n.children.filter(nonNull).find((c) => c.type === "class_heritage");
        const out = { extends: [] as string[], implements: [] as string[] };
        if (h !== undefined) {
          if (ts) {
            for (const c of h.namedChildren.filter(nonNull)) {
              const list = c.namedChildren.filter(nonNull).filter((x) => x.type !== "type_arguments" || true).map((x) => collapse(x.text));
              if (c.type === "extends_clause") {
                const v = fieldOf(c, "value");
                const ta = fieldOf(c, "type_arguments");
                out.extends.push(collapse(`${v?.text ?? ""}${ta?.text ?? ""}`));
              } else if (c.type === "implements_clause") {
                out.implements.push(...list);
              }
            }
          } else {
            out.extends.push(...h.namedChildren.filter(nonNull).map((x) => collapse(x.text)));
          }
        }
        const etc = n.children.filter(nonNull).find((c) => c.type === "extends_type_clause");
        if (etc !== undefined) out.extends.push(...etc.namedChildren.filter(nonNull).map((x) => collapse(x.text)));
        return out;
      },
      underlying: (n) => (n.type === "type_alias_declaration" ? collapse(fieldOf(n, "value")?.text ?? "") || undefined : undefined),
      modifiers: (n) => {
        const out = childTexts(n, ["accessibility_modifier", "override_modifier"]);
        for (const c of n.children.filter(nonNull)) {
          if (!c.isNamed && ["static", "async", "readonly", "abstract", "get", "set", "declare", "export", "default"].includes(c.type)) out.push(c.type);
        }
        if (n.parent?.type === "export_statement") out.unshift("export");
        return out;
      },
      declaredType: (n) => {
        const t = fieldOf(n, "type");
        return t === null ? undefined : collapse(t.text.replace(/^:\s*/, ""));
      },
      paramDoc: PARAM_DOC,
    },
    imports: (root, add, colOf) => {
      for (const st of root.descendantsOfType("import_statement").filter(nonNull)) {
        const src = fieldOf(st, "source");
        if (src === null) continue;
        const spec = src.text.replace(/^['"`]|['"`]$/g, "");
        const clause = st.namedChildren.filter(nonNull).find((c) => c.type === "import_clause");
        if (clause === undefined) continue;
        for (const c of clause.namedChildren.filter(nonNull)) {
          if (c.type === "identifier") {
            add({ alias: c.text, spec, name: "default", row: c.startPosition.row, col: colOf(c), length: c.text.length });
          } else if (c.type === "namespace_import") {
            const id = firstNamed(c, "identifier");
            if (id !== undefined) add({ alias: id.text, spec, row: id.startPosition.row, col: colOf(id), length: id.text.length });
          } else if (c.type === "named_imports") {
            for (const s of c.namedChildren.filter(nonNull).filter((x) => x.type === "import_specifier")) {
              const nameNode = fieldOf(s, "name");
              const aliasNode = fieldOf(s, "alias");
              if (nameNode === null) continue;
              const anchor = aliasNode ?? nameNode;
              add({ alias: anchor.text, spec, name: nameNode.text, row: anchor.startPosition.row, col: colOf(anchor), length: anchor.text.length });
              if (aliasNode !== null) {
                add({ alias: `\0${nameNode.text}`, spec, name: nameNode.text, row: nameNode.startPosition.row, col: colOf(nameNode), length: nameNode.text.length });
              }
            }
          }
        }
      }
      // `const x = require("m")`
      for (const call of root.descendantsOfType("call_expression").filter(nonNull)) {
        const fn = fieldOf(call, "function");
        if (fn === null || fn.text !== "require") continue;
        const arg = fieldOf(call, "arguments")?.namedChildren.find(nonNull);
        const decl = call.parent;
        if (arg === undefined || arg.type !== "string" || decl?.type !== "variable_declarator") continue;
        const name = fieldOf(decl, "name");
        if (name === null || name.type !== "identifier") continue;
        add({ alias: name.text, spec: arg.text.replace(/^['"`]|['"`]$/g, ""), row: name.startPosition.row, col: colOf(name), length: name.text.length });
      }
    },
    classify: (spec, ctx) => {
      const bare = spec.replace(/^node:/, "");
      const top = bare.split("/")[0] ?? bare;
      if (spec.startsWith("node:") || NODE_BUILTINS.has(top)) {
        return { where: "stdlib", pkg: `node:${top}`, url: `https://nodejs.org/api/${top}.html` };
      }
      const pkg = bare.startsWith("@") ? bare.split("/").slice(0, 2).join("/") : top;
      const version = ctx.versions.get(pkg);
      return {
        where: "external",
        pkg,
        ...(version === undefined ? {} : { version }),
        url: `https://www.npmjs.com/package/${pkg}${version === undefined ? "" : `/v/${version}`}`,
      };
    },
    corpusCandidates: (spec, fromRel) => {
      if (!spec.startsWith(".")) return [];
      const dir = fromRel.includes("/") ? fromRel.slice(0, fromRel.lastIndexOf("/")) : "";
      const parts = (dir === "" ? spec : `${dir}/${spec}`).split("/");
      const norm: string[] = [];
      for (const p of parts) {
        if (p === "." || p === "") continue;
        if (p === "..") norm.pop();
        else norm.push(p);
      }
      const base = norm.join("/");
      const stripped = base.replace(/\.(js|mjs|cjs|jsx)$/, "");
      return [
        base,
        `${stripped}.ts`, `${stripped}.tsx`, `${stripped}.js`, `${stripped}.jsx`, `${stripped}.mjs`, `${stripped}.mts`,
        `${stripped}/index.ts`, `${stripped}/index.tsx`, `${stripped}/index.js`, `${stripped}/index.mjs`,
      ];
    },
    exported: (node, name) => {
      if (name.startsWith("#") || name.startsWith("_")) return false;
      if (childTexts(node, ["accessibility_modifier"]).some((m) => m === "private" || m === "protected")) return false;
      let n: Node | null = node;
      for (let i = 0; i < 3 && n !== null; i++) {
        if (n.type === "export_statement") return true;
        if (["class_body", "interface_body", "enum_body", "object", "object_type"].includes(n.type)) return true;
        n = n.parent;
      }
      return false;
    },
    memberKind: (node) =>
      node.type === "method_definition" && fieldOf(node, "name")?.text === "constructor" ? "constructor" : undefined,
    isStatic: (node) => node.children.filter(nonNull).some((c) => !c.isNamed && c.type === "static"),
    moduleDoc: undefined,
  };
}

/* ---------------------------------- PHP ---------------------------------- */

const PHP_EXTRA = `
(enum_declaration name: (name) @name) @definition.enum
(enum_case name: (name) @name) @definition.constant
(const_element (name) @name) @definition.constant
(simple_parameter name: (variable_name) @name) @definition.parameter
(variadic_parameter name: (variable_name) @name) @definition.parameter
(property_promotion_parameter name: (variable_name) @name) @definition.parameter
(assignment_expression left: (variable_name) @name) @definition.local
(static_variable_declaration name: (variable_name) @name) @definition.local
(foreach_statement (variable_name) @name) @definition.local
(method_declaration name: (name) @name) @definition.method
`;

const PHP_CONTAINERS = ["class_declaration", "interface_declaration", "trait_declaration", "enum_declaration"];

const phpProfile: GenericProfile = {
  tags: [{ inline: PHP_EXTRA }, { pkg: "tree-sitter-php", query: "queries/tags.scm" }],
  kinds: {
    "definition.class": "class",
    "definition.interface": "interface",
    "definition.enum": "enum",
    "definition.field": "field",
    "definition.function": "function",
    "definition.method": "method",
    "definition.constant": "constant",
    "definition.parameter": "parameter",
    "definition.local": "variable",
  },
  doc: BLOCK_DOC,
  containerTypes: PHP_CONTAINERS,
  localScopeTypes: ["function_definition", "method_declaration", "anonymous_function", "arrow_function"],
  commentTypes: ["comment"],
  identifierTypes: ["name", "variable_name"],
  containers: Object.fromEntries(PHP_CONTAINERS.map((t) => [t, (n: Node) => fieldOf(n, "name")])),
  refs: {
    member: [
      { type: "member_access_expression", object: "object", member: "name" },
      { type: "nullsafe_member_access_expression", object: "object", member: "name" },
      { type: "member_call_expression", object: "object", member: "name", call: true },
      { type: "nullsafe_member_call_expression", object: "object", member: "name", call: true },
      { type: "scoped_call_expression", object: "scope", member: "name", call: true, scoped: true },
      { type: "class_constant_access_expression", object: "", member: "", scoped: true },
      { type: "scoped_property_access_expression", object: "scope", member: "name", scoped: true },
    ],
    call: [{ type: "function_call_expression", fn: "function" }],
    ctor: [{ type: "object_creation_expression", fn: "" }],
    typeNodeTypes: [],
    typeParentTypes: ["named_type", "base_clause", "class_interface_clause", "optional_type", "union_type", "intersection_type", "class_constant_access_expression"],
    // the inner `name` of a `$var` is covered by the `variable_name` wrapper
    // (whose text is what the tokenizer emits as one segment)
    skipParents: ["namespace_use_clause", "namespace_definition", "namespace_name", "namespace_use_group", "named_label_statement", "goto_statement", "property_element", "variable_name"],
    selfTypes: [],
    selfNames: ["$this", "this", "self", "static"],
  },
  structure: {
    keyword: { function_definition: "function", method_declaration: "function" },
    functionTypes: ["function_definition", "method_declaration", "anonymous_function", "arrow_function"],
    params: {
      listField: "parameters",
      types: ["simple_parameter", "variadic_parameter", "property_promotion_parameter"],
      nameFields: ["name"],
      typeFields: ["type"],
      defaultFields: ["default_value"],
      variadicTypes: ["variadic_parameter"],
    },
    returnFields: ["return_type"],
    bodyField: "body",
    shapes: { class_declaration: "class", interface_declaration: "interface", trait_declaration: "trait", enum_declaration: "enum" },
    bases: basesFrom(["base_clause"], ["class_interface_clause"]),
    modifiers: modifiersOf(["visibility_modifier", "static_modifier", "abstract_modifier", "final_modifier", "readonly_modifier"]),
    declaredType: (n) => {
      const t = fieldOf(n, "type");
      return t === null ? undefined : collapse(t.text);
    },
    paramDoc: PARAM_DOC,
  },
  imports: (root, add, colOf) => {
    for (const u of root.descendantsOfType("namespace_use_clause").filter(nonNull)) {
      const q = u.namedChildren.filter(nonNull).find((c) => c.type === "qualified_name" || c.type === "name");
      if (q === undefined) continue;
      const nameNode = q.type === "qualified_name" ? fieldOf(q, "name") ?? q : q;
      const aliasNode = fieldOf(u, "alias");
      const spec = collapse(q.text).replace(/^\\/, "");
      const anchor = aliasNode ?? nameNode;
      add({ alias: anchor.text, spec, name: nameNode.text, row: anchor.startPosition.row, col: colOf(anchor), length: anchor.text.length });
      if (aliasNode !== null) {
        add({ alias: `\0${nameNode.text}`, spec, name: nameNode.text, row: nameNode.startPosition.row, col: colOf(nameNode), length: nameNode.text.length });
      }
    }
  },
  classify: (spec) => {
    const parts = spec.split("\\");
    const vendor = parts.slice(0, 2).join("\\");
    return { where: "external", pkg: vendor, url: `https://packagist.org/?query=${encodeURIComponent(parts[0]?.toLowerCase() ?? spec)}` };
  },
  corpusCandidates: (spec) => {
    const parts = spec.split("\\");
    const name = parts[parts.length - 1] ?? spec;
    return [`*/${parts.slice(1).join("/")}.php`, `*/${name}.php`];
  },
  exported: (node, name) => {
    if (node.type === "simple_parameter" || node.type === "variadic_parameter" || node.type === "enum_case") return true;
    const v = childTexts(node, ["visibility_modifier"])[0];
    if (v === "private" || v === "protected") return false;
    return !name.startsWith("_") || name.startsWith("__");
  },
  memberKind: (node) =>
    node.type === "method_declaration" && fieldOf(node, "name")?.text === "__construct"
      ? "constructor"
      : node.type === "enum_case"
        ? "variant"
        : undefined,
  isStatic: (node) => hasChildOfType(node, ["static_modifier"]),
};

/* --------------------------------- Rust --------------------------------- */

const RUST_EXTRA = `
(field_declaration name: (field_identifier) @name) @definition.field
(enum_variant name: (identifier) @name) @definition.variant
(const_item name: (identifier) @name) @definition.constant
(static_item name: (identifier) @name) @definition.variable
(function_signature_item name: (identifier) @name) @definition.method
(parameter pattern: (identifier) @name) @definition.parameter
(parameter pattern: (mut_pattern (identifier) @name)) @definition.parameter
(let_declaration pattern: (identifier) @name) @definition.local
(let_declaration pattern: (mut_pattern (identifier) @name)) @definition.local
(let_declaration pattern: (tuple_pattern (identifier) @name)) @definition.local
(closure_parameters (identifier) @name) @definition.parameter
(closure_parameters (mut_pattern (identifier) @name)) @definition.parameter
(for_expression pattern: (identifier) @name) @definition.local
(let_condition pattern: (identifier) @name) @definition.local
(type_parameter name: (type_identifier) @name) @definition.typeparam
(associated_type name: (type_identifier) @name) @definition.type
(match_arm pattern: (match_pattern (identifier) @name)) @definition.local
`;

/** `std::prelude::v1` (Rust 2021): resolvable without a `use`. */
const RUST_PRELUDE: Record<string, string> = {
  Option: "core::option", Some: "core::option", None: "core::option",
  Result: "core::result", Ok: "core::result", Err: "core::result",
  Iterator: "core::iter", IntoIterator: "core::iter", DoubleEndedIterator: "core::iter",
  ExactSizeIterator: "core::iter", Extend: "core::iter",
  Clone: "core::clone", Copy: "core::marker", Send: "core::marker", Sync: "core::marker",
  Sized: "core::marker", Unpin: "core::marker", Default: "core::default", Drop: "core::ops",
  Fn: "core::ops", FnMut: "core::ops", FnOnce: "core::ops",
  From: "core::convert", Into: "core::convert", TryFrom: "core::convert", TryInto: "core::convert",
  AsRef: "core::convert", AsMut: "core::convert",
  Eq: "core::cmp", PartialEq: "core::cmp", Ord: "core::cmp", PartialOrd: "core::cmp",
  Box: "alloc::boxed", String: "alloc::string", ToString: "alloc::string",
  Vec: "alloc::vec", ToOwned: "alloc::borrow",
  Debug: "core::fmt", Display: "core::fmt",
};

const rustProfile: GenericProfile = {
  tags: [{ pkg: "tree-sitter-rust", query: "queries/tags.scm" }, { inline: RUST_EXTRA }],
  kinds: {
    "definition.class": "struct",
    "definition.function": "function",
    "definition.method": "method",
    "definition.interface": "interface",
    "definition.module": "module",
    "definition.macro": "function",
    "definition.field": "field",
    "definition.variant": "constant",
    "definition.constant": "constant",
    "definition.variable": "variable",
    "definition.parameter": "parameter",
    "definition.local": "variable",
    "definition.typeparam": "type",
    "definition.type": "type",
  },
  doc: {
    style: "comment",
    strip: /^$/,
    accept: /^(?:\/\/\/(?!\/)|\/\*\*(?!\*))/,
    skipSiblings: ["attribute_item"],
  },
  containerTypes: ["struct_item", "enum_item", "union_item", "trait_item", "impl_item"],
  localScopeTypes: ["function_item", "closure_expression"],
  commentTypes: ["line_comment", "block_comment"],
  identifierTypes: ["identifier", "type_identifier", "field_identifier", "self", "crate"],
  containers: {
    struct_item: (n) => fieldOf(n, "name"),
    enum_item: (n) => fieldOf(n, "name"),
    union_item: (n) => fieldOf(n, "name"),
    trait_item: (n) => fieldOf(n, "name"),
    impl_item: (n) => {
      let t = fieldOf(n, "type");
      while (t !== null && (t.type === "generic_type" || t.type === "reference_type" || t.type === "scoped_type_identifier")) {
        t = t.childForFieldName("type") ?? t.childForFieldName("name") ?? null;
      }
      return t;
    },
  },
  refs: {
    member: [
      { type: "field_expression", object: "value", member: "field" },
      { type: "scoped_identifier", object: "path", member: "name", scoped: true },
      { type: "scoped_type_identifier", object: "path", member: "name", scoped: true },
    ],
    call: [
      { type: "call_expression", fn: "function" },
      { type: "macro_invocation", fn: "macro" },
      { type: "generic_function", fn: "function" },
    ],
    ctor: [{ type: "struct_expression", fn: "name" }],
    typeNodeTypes: ["type_identifier"],
    typeParentTypes: ["generic_type", "type_arguments", "reference_type", "scoped_type_identifier", "trait_bounds", "bounded_type", "impl_item", "dynamic_type", "abstract_type", "tuple_type", "array_type"],
    skipParents: ["use_declaration", "use_list", "scoped_use_list", "use_as_clause", "use_wildcard", "attribute", "attribute_item", "inner_attribute_item", "token_tree", "label", "lifetime", "mod_item", "extern_crate_declaration"],
    selfTypes: ["self"],
    selfNames: ["self", "Self"],
    fieldKey: [{ type: "field_initializer", key: "field", literal: "struct_expression", typeField: "name" }],
  },
  structure: {
    keyword: { function_item: "fn", function_signature_item: "fn", closure_expression: "|…|" },
    functionTypes: ["function_item", "function_signature_item"],
    params: {
      listField: "parameters",
      types: ["parameter", "self_parameter", "variadic_parameter"],
      nameFields: ["pattern", "."],
      typeFields: ["type"],
      defaultFields: [],
      variadicTypes: ["variadic_parameter"],
      nameWrappers: ["mut_pattern", "reference_pattern"],
      receiverTypes: ["self_parameter"],
    },
    returnFields: ["return_type"],
    typeParamsField: "type_parameters",
    bodyField: "body",
    shapes: { struct_item: "struct", enum_item: "enum", union_item: "union", trait_item: "trait", type_item: "alias", impl_item: "other" },
    bases: (n) => {
      if (n.type === "trait_item") {
        const b = n.children.filter(nonNull).find((c) => c.type === "trait_bounds");
        return { extends: b === undefined ? [] : b.namedChildren.filter(nonNull).map((c) => collapse(c.text)), implements: [] };
      }
      return { extends: [], implements: [] };
    },
    underlying: (n) => (n.type === "type_item" ? collapse(fieldOf(n, "type")?.text ?? "") || undefined : undefined),
    modifiers: (n) => [
      ...childTexts(n, ["visibility_modifier"]).map((t) => t.replace(/\s+/g, "")),
      ...(n.children.filter(nonNull).find((c) => c.type === "function_modifiers")?.text.split(/\s+/) ?? []),
    ].filter((s) => s !== ""),
    declaredType: (n) => {
      const t = fieldOf(n, "type");
      return t === null ? undefined : collapse(t.text);
    },
    paramDoc: undefined,
  },
  imports: (root, add, colOf) => {
    const emit = (base: string[], node: Node): void => {
      // node: identifier | scoped_identifier | use_list | scoped_use_list | use_as_clause | use_wildcard | self | crate | super
      if (node.type === "identifier" || node.type === "self" || node.type === "crate" || node.type === "super") {
        const name = node.text;
        const isSelf = name === "self";
        const spec = isSelf ? base.join("::") : [...base, name].join("::");
        const last = isSelf ? (base[base.length - 1] ?? name) : name;
        add({ alias: last, spec: isSelf ? base.slice(0, -1).join("::") || spec : base.join("::") || spec, ...(isSelf ? { name: last } : base.length === 0 ? {} : { name }), row: node.startPosition.row, col: colOf(node), length: node.text.length });
        return;
      }
      if (node.type === "scoped_identifier") {
        const path = fieldOf(node, "path");
        const name = fieldOf(node, "name");
        const prefix = path === null ? [] : path.text.split("::");
        if (name !== null) emit([...base, ...prefix], name);
        return;
      }
      if (node.type === "scoped_use_list") {
        const path = fieldOf(node, "path");
        const list = fieldOf(node, "list");
        const prefix = path === null ? [] : path.text.split("::");
        if (list !== null) emit([...base, ...prefix], list);
        return;
      }
      if (node.type === "use_list") {
        for (const c of node.namedChildren.filter(nonNull)) emit(base, c);
        return;
      }
      if (node.type === "use_as_clause") {
        const path = fieldOf(node, "path");
        const alias = fieldOf(node, "alias");
        if (path === null || alias === null) return;
        const full = [...base, ...path.text.split("::")];
        const name = full[full.length - 1] ?? "";
        add({ alias: alias.text, spec: full.slice(0, -1).join("::"), name, row: alias.startPosition.row, col: colOf(alias), length: alias.text.length });
        const pn = path.type === "scoped_identifier" ? fieldOf(path, "name") ?? path : path;
        add({ alias: `\0${name}`, spec: full.slice(0, -1).join("::"), name, row: pn.startPosition.row, col: colOf(pn), length: pn.text.length });
        return;
      }
      if (node.type === "use_wildcard") {
        const path = node.namedChildren.find(nonNull);
        add({ alias: "*", spec: [...base, ...(path === undefined ? [] : path.text.split("::"))].join("::"), row: node.startPosition.row, col: colOf(node), length: 1 });
      }
    };
    for (const u of root.descendantsOfType("use_declaration").filter(nonNull)) {
      const arg = fieldOf(u, "argument");
      if (arg !== null) emit([], arg);
    }
  },
  classify: (spec, ctx) => {
    const parts = spec.split("::").filter((p) => p !== "");
    const crate = parts[0] ?? spec;
    if (["std", "core", "alloc", "proc_macro", "test"].includes(crate)) {
      return { where: "stdlib", pkg: spec, url: `https://doc.rust-lang.org/${crate}/${parts.slice(1).join("/")}${parts.length > 1 ? "/" : ""}` };
    }
    const version = ctx.versions.get(crate.replace(/_/g, "-")) ?? ctx.versions.get(crate);
    return {
      where: "external",
      pkg: spec,
      ...(version === undefined ? {} : { version }),
      url: `https://docs.rs/${crate.replace(/_/g, "-")}/${version ?? "latest"}/${crate}/${parts.slice(1).join("/")}${parts.length > 1 ? "/" : ""}`,
    };
  },
  corpusCandidates: (spec, fromRel) => {
    const parts = spec.split("::").filter((p) => p !== "");
    const head = parts[0];
    if (head === "crate") {
      const p = parts.slice(1);
      const out: string[] = [];
      for (let i = p.length; i >= 1; i--) {
        const sub = p.slice(0, i).join("/");
        out.push(`*/src/${sub}.rs`, `*/src/${sub}/mod.rs`);
      }
      return out;
    }
    if (head === "super" || head === "self") {
      let dir = fromRel.includes("/") ? fromRel.slice(0, fromRel.lastIndexOf("/")) : "";
      let i = 0;
      while (parts[i] === "super") {
        if (fromRel.endsWith("/mod.rs") || i > 0) dir = dir.includes("/") ? dir.slice(0, dir.lastIndexOf("/")) : "";
        i++;
      }
      if (head === "self") i = 1;
      const rest = parts.slice(i);
      const out: string[] = [];
      if (rest.length === 0) return [fromRel];
      for (let k = rest.length; k >= 1; k--) {
        const sub = rest.slice(0, k).join("/");
        out.push(`${dir === "" ? "" : `${dir}/`}${sub}.rs`, `${dir === "" ? "" : `${dir}/`}${sub}/mod.rs`);
      }
      return out;
    }
    return [];
  },
  exported: (node) => {
    if (["parameter", "enum_variant", "type_parameter", "function_signature_item"].includes(node.type)) return true;
    if (node.parent?.type === "declaration_list" && node.parent.parent?.type === "trait_item") return true;
    return hasChildOfType(node, ["visibility_modifier"]);
  },
  builtins: new Set(Object.keys(RUST_PRELUDE)),
  builtinPkg: (name) => {
    const mod = RUST_PRELUDE[name];
    if (mod === undefined) return undefined;
    const crate = mod.split("::")[0] ?? "core";
    return {
      where: "stdlib",
      pkg: mod,
      url: `https://doc.rust-lang.org/${crate}/${mod.split("::").slice(1).join("/")}/`,
    };
  },
  builtinKind: (name) =>
    ["Some", "None", "Ok", "Err"].includes(name) ? "constant" : undefined,
  pathSep: "::",
  memberKind: (node) => (node.type === "enum_variant" ? "variant" : undefined),
  isStatic: (node) => {
    if (node.type !== "function_item" && node.type !== "function_signature_item") return false;
    const params = fieldOf(node, "parameters");
    return params === null || !hasChildOfType(params, ["self_parameter"]);
  },
  moduleDoc: (root) => {
    const out: string[] = [];
    for (const c of root.namedChildren.filter(nonNull)) {
      if (c.type !== "line_comment" || !c.text.startsWith("//!")) {
        if (c.type === "inner_attribute_item" || (c.type === "line_comment" && !c.text.startsWith("//!"))) continue;
        break;
      }
      out.push(c.text.replace(/^\/\/!\s?/, ""));
    }
    return out.length === 0 ? undefined : out;
  },
};

/* --------------------------------- Swift --------------------------------- */

const SWIFT_EXTRA = `
(class_declaration name: (user_type (type_identifier) @name)) @definition.extension
(enum_entry name: (simple_identifier) @name) @definition.constant
(typealias_declaration name: (type_identifier) @name) @definition.type
(parameter name: (simple_identifier) @name) @definition.parameter
(lambda_parameter name: (simple_identifier) @name) @definition.parameter
(property_declaration name: (pattern bound_identifier: (simple_identifier) @name)) @definition.property
(type_parameter (type_identifier) @name) @definition.typeparam
(protocol_function_declaration name: (simple_identifier) @name) @definition.method
(function_declaration name: (simple_identifier) @name) @definition.function
(for_statement item: (pattern bound_identifier: (simple_identifier) @name)) @definition.local
`;

const swiftProfile: GenericProfile = {
  tags: [{ inline: SWIFT_EXTRA }, { pkg: "tree-sitter-swift", query: "queries/tags.scm" }],
  kinds: {
    "definition.class": "class",
    "definition.extension": "type",
    "definition.interface": "interface",
    "definition.method": "method",
    "definition.function": "function",
    "definition.property": "field",
    "definition.constant": "constant",
    "definition.type": "type",
    "definition.parameter": "parameter",
    "definition.typeparam": "type",
    "definition.local": "variable",
  },
  doc: { ...BLOCK_DOC, skipSiblings: ["attribute", "modifiers"] },
  containerTypes: ["class_declaration", "protocol_declaration"],
  localScopeTypes: ["function_declaration", "init_declaration", "deinit_declaration", "lambda_literal", "computed_property", "computed_getter", "computed_setter", "subscript_declaration"],
  commentTypes: ["comment", "multiline_comment"],
  identifierTypes: ["simple_identifier", "type_identifier"],
  containers: {
    class_declaration: (n) => {
      const name = fieldOf(n, "name");
      return name?.type === "user_type" ? firstNamed(name, "type_identifier") ?? null : name;
    },
    protocol_declaration: (n) => fieldOf(n, "name"),
  },
  refs: {
    member: [{ type: "navigation_suffix", viaParent: "navigation_expression", object: "target", member: "suffix" }],
    call: [{ type: "call_expression", fn: "" }],
    typeNodeTypes: ["type_identifier"],
    typeParentTypes: ["user_type", "type_arguments", "inheritance_specifier", "type_annotation"],
    skipParents: ["import_declaration", "identifier", "value_argument_label", "external_name", "attribute", "modifiers", "key_path_expression"],
    selfTypes: ["self_expression"],
    selfNames: ["self", "Self"],
  },
  structure: {
    keyword: { function_declaration: "func", protocol_function_declaration: "func", init_declaration: "init" },
    functionTypes: ["function_declaration", "protocol_function_declaration", "init_declaration", "deinit_declaration"],
    params: {
      types: ["parameter"],
      nameFields: ["name"],
      typeFields: ["name"],
      defaultFields: ["default_value"],
      defaultIsSibling: true,
    },
    returnFields: [],
    typeParamsType: "type_parameters",
    bodyField: "body",
    shapes: { class_declaration: "class", protocol_declaration: "protocol", typealias_declaration: "alias" },
    bases: (n) => {
      const inh = n.children.filter(nonNull).filter((c) => c.type === "inheritance_specifier").map((c) => collapse(c.text));
      return n.type === "protocol_declaration" ? { extends: inh, implements: [] } : { extends: inh.slice(0, 1), implements: inh.slice(1) };
    },
    underlying: (n) => {
      if (n.type !== "typealias_declaration") return undefined;
      const v = n.namedChildren.filter(nonNull).filter((c) => c.type !== "modifiers" && c.type !== "type_identifier" && c.type !== "type_parameters");
      return v.length === 0 ? undefined : collapse(v[v.length - 1]?.text ?? "");
    },
    modifiers: (n) => {
      const m = n.children.filter(nonNull).find((c) => c.type === "modifiers");
      return m === undefined ? [] : m.namedChildren.filter(nonNull).map((c) => c.text);
    },
    declaredType: (n) => {
      if (n.type === "parameter") {
        const types = n.children.filter(nonNull).filter((c, i) => n.fieldNameForChild(i) === "name" && c.type !== "simple_identifier");
        return types.length === 0 ? undefined : collapse(types[0]?.text ?? "");
      }
      const ta = n.children.filter(nonNull).find((c) => c.type === "type_annotation");
      return ta === undefined ? undefined : collapse(ta.text.replace(/^:\s*/, ""));
    },
    paramDoc: PARAM_DOC,
  },
  imports: (root, add, colOf) => {
    for (const imp of root.descendantsOfType("import_declaration").filter(nonNull)) {
      const id = imp.namedChildren.filter(nonNull).find((c) => c.type === "identifier");
      const first = id === undefined ? undefined : firstNamed(id, "simple_identifier");
      if (first === undefined) continue;
      add({ alias: first.text, spec: first.text, row: first.startPosition.row, col: colOf(first), length: first.text.length });
    }
  },
  classify: (spec) =>
    APPLE_MODULES.has(spec)
      ? { where: "stdlib", pkg: spec, url: `https://developer.apple.com/documentation/${spec.toLowerCase()}` }
      : { where: "external", pkg: spec },
  corpusCandidates: () => [],
  exported: (node) => {
    const m = node.children.filter(nonNull).find((c) => c.type === "modifiers");
    const vis = m === undefined ? [] : m.namedChildren.filter(nonNull).filter((c) => c.type === "visibility_modifier").map((c) => c.text);
    return !vis.some((v) => v.startsWith("private") || v.startsWith("fileprivate"));
  },
  memberKind: (node) =>
    node.type === "init_declaration" ? "constructor" : node.type === "enum_entry" ? "variant" : node.type === "property_declaration" ? "property" : undefined,
  isPrototype: (node) => node.type === "class_declaration" && fieldOf(node, "declaration_kind")?.text === "extension",
  isStatic: (node) => {
    const m = node.children.filter(nonNull).find((c) => c.type === "modifiers");
    return m !== undefined && /\b(static|class)\b/.test(m.text);
  },
};

/* -------------------------------- Kotlin -------------------------------- */

const KOTLIN_QUERY = `
(function_declaration (simple_identifier) @name) @definition.function
(class_declaration (type_identifier) @name) @definition.class
(object_declaration (type_identifier) @name) @definition.class
(class_parameter (simple_identifier) @name) @definition.classparam
(property_declaration (variable_declaration (simple_identifier) @name)) @definition.property
(parameter (simple_identifier) @name) @definition.parameter
(enum_entry (simple_identifier) @name) @definition.constant
(type_alias (type_identifier) @name) @definition.type
(type_parameter (type_identifier) @name) @definition.typeparam
(for_statement (variable_declaration (simple_identifier) @name)) @definition.local
(multi_variable_declaration (variable_declaration (simple_identifier) @name)) @definition.local
(lambda_literal (lambda_parameters (variable_declaration (simple_identifier) @name))) @definition.parameter
`;

const kotlinProfile: GenericProfile = {
  tags: [{ inline: KOTLIN_QUERY }],
  kinds: {
    "definition.function": "function",
    "definition.class": "class",
    "definition.classparam": "field",
    "definition.property": "field",
    "definition.parameter": "parameter",
    "definition.constant": "constant",
    "definition.type": "type",
    "definition.typeparam": "type",
    "definition.local": "variable",
  },
  doc: { ...BLOCK_DOC, skipSiblings: ["annotation", "modifiers"] },
  containerTypes: ["class_declaration", "object_declaration"],
  localScopeTypes: ["function_declaration", "lambda_literal", "anonymous_function", "secondary_constructor", "getter", "setter", "init_block"],
  commentTypes: ["line_comment", "multiline_comment"],
  identifierTypes: ["simple_identifier", "type_identifier"],
  containers: {
    class_declaration: (n) => firstNamed(n, "type_identifier") ?? null,
    object_declaration: (n) => firstNamed(n, "type_identifier") ?? null,
  },
  refs: {
    member: [{ type: "navigation_suffix", viaParent: "navigation_expression", object: "", member: "" }],
    call: [{ type: "call_expression", fn: "" }],
    typeNodeTypes: ["type_identifier"],
    typeParentTypes: ["user_type", "type_arguments", "type_projection", "delegation_specifier", "constructor_invocation", "nullable_type"],
    skipParents: ["import_header", "package_header", "identifier", "value_argument", "annotation", "label", "import_alias"],
    selfTypes: ["this_expression"],
    selfNames: ["this"],
  },
  structure: {
    keyword: { function_declaration: "fun" },
    functionTypes: ["function_declaration", "secondary_constructor", "anonymous_function"],
    params: {
      listType: "function_value_parameters",
      types: ["parameter"],
      nameFields: ["."],
      typeFields: [],
      defaultFields: [],
      defaultIsSibling: true,
    },
    returnFields: [],
    typeParamsType: "type_parameters",
    bodyField: "",
    shapes: { class_declaration: "class", object_declaration: "class", type_alias: "alias" },
    bases: (n) => {
      const specs = n.children.filter(nonNull).filter((c) => c.type === "delegation_specifier");
      const out = { extends: [] as string[], implements: [] as string[] };
      for (const s of specs) {
        const inv = firstNamed(s, "constructor_invocation");
        if (inv !== undefined) out.extends.push(collapse(firstNamed(inv, "user_type")?.text ?? inv.text));
        else out.implements.push(collapse(s.text));
      }
      return out;
    },
    underlying: (n) => (n.type === "type_alias" ? collapse(lastNamed(n)?.text ?? "") || undefined : undefined),
    modifiers: (n) => {
      const m = n.children.filter(nonNull).find((c) => c.type === "modifiers");
      return m === undefined ? [] : m.namedChildren.filter(nonNull).filter((c) => c.type !== "annotation").map((c) => c.text);
    },
    declaredType: (n) => {
      const holder = n.type === "property_declaration" ? firstNamed(n, "variable_declaration") ?? n : n;
      const t = holder.namedChildren.filter(nonNull).find((c) => ["user_type", "nullable_type", "function_type", "parenthesized_type"].includes(c.type));
      return t === undefined ? undefined : collapse(t.text);
    },
    paramDoc: PARAM_DOC,
  },
  imports: (root, add, colOf) => {
    for (const h of root.descendantsOfType("import_header").filter(nonNull)) {
      const id = firstNamed(h, "identifier");
      if (id === undefined) continue;
      const parts = id.namedChildren.filter(nonNull).filter((c) => c.type === "simple_identifier");
      const last = parts[parts.length - 1];
      if (last === undefined) continue;
      const wildcard = h.children.filter(nonNull).some((c) => c.type === "wildcard_import" || c.text === "*");
      const spec = parts.map((p) => p.text).join(".");
      if (wildcard) {
        add({ alias: "*", spec, row: last.startPosition.row, col: colOf(last), length: last.text.length });
        continue;
      }
      const aliasNode = firstNamed(h, "import_alias");
      const aliasId = aliasNode === undefined ? undefined : firstNamed(aliasNode, "type_identifier") ?? firstNamed(aliasNode, "simple_identifier");
      const pkg = parts.slice(0, -1).map((p) => p.text).join(".");
      if (aliasId !== undefined) {
        add({ alias: aliasId.text, spec: pkg, name: last.text, row: aliasId.startPosition.row, col: colOf(aliasId), length: aliasId.text.length });
        add({ alias: `\0${last.text}`, spec: pkg, name: last.text, row: last.startPosition.row, col: colOf(last), length: last.text.length });
      } else {
        add({ alias: last.text, spec: pkg, name: last.text, row: last.startPosition.row, col: colOf(last), length: last.text.length });
      }
    }
  },
  classify: (spec) => {
    if (/^(kotlin|java|javax)(\.|$)/.test(spec)) {
      return {
        where: "stdlib",
        pkg: spec,
        ...(spec.startsWith("kotlin") ? { url: `https://kotlinlang.org/api/core/kotlin-stdlib/${spec}/` } : {}),
      };
    }
    return { where: "external", pkg: spec };
  },
  pathSep: ".",
  corpusCandidates: (spec) => [`*/${spec.replace(/\./g, "/")}.kt`, `*/${spec.split(".").pop() ?? spec}.kt`],
  exported: (node) => {
    const m = node.children.filter(nonNull).find((c) => c.type === "modifiers");
    const vis = m === undefined ? [] : m.namedChildren.filter(nonNull).filter((c) => c.type === "visibility_modifier").map((c) => c.text);
    return !vis.some((v) => v === "private" || v === "protected" || v === "internal");
  },
  memberKind: (node) =>
    node.type === "enum_entry" ? "variant" : node.type === "property_declaration" || node.type === "class_parameter" ? "property" : undefined,
  isStatic: (node) => node.parent?.parent?.type === "companion_object" || node.parent?.parent?.type === "object_declaration",
};

/* ---------------- Go / Python / Zig: structure rules only ----------------
 * These three keep their hand-tuned definition + reference branches in
 * treesitter.ts (SYMBOL_QUERIES); only the v2 STRUCTURE builder is shared, so
 * every fallback row emits `sig` / `type` / `declaredType` the same way. */

const GO_STRUCTURE: StructureRule = {
  keyword: {
    function_declaration: "func",
    method_declaration: "func",
    method_elem: "func",
    type_spec: "type",
    type_alias: "type",
    var_spec: "var",
    const_spec: "const",
  },
  receiverField: "receiver",
  functionTypes: ["function_declaration", "method_declaration", "method_elem", "func_literal"],
  params: {
    listField: "parameters",
    types: ["parameter_declaration", "variadic_parameter_declaration"],
    nameFields: ["name"],
    typeFields: ["type"],
    defaultFields: [],
    variadicTypes: ["variadic_parameter_declaration"],
  },
  returnFields: ["result"],
  typeParamsField: "type_parameters",
  bodyField: "body",
  shapes: {},
  shapeOf: (n) => {
    if (n.type === "type_alias") return "alias";
    if (n.type !== "type_spec") return undefined;
    const t = fieldOf(n, "type");
    if (t === null) return undefined;
    if (t.type === "struct_type") return "struct";
    if (t.type === "interface_type") return "interface";
    return "alias";
  },
  bases: (n) => {
    const t = fieldOf(n, "type");
    if (t === null) return { extends: [], implements: [] };
    // embedded struct fields / embedded interfaces have no `name`
    const list = t.namedChildren.find(nonNull);
    const host = t.type === "struct_type" ? list : t;
    const out: string[] = [];
    for (const c of (host ?? t).namedChildren.filter(nonNull)) {
      if (c.type === "field_declaration" && fieldOf(c, "name") === null) {
        const ft = fieldOf(c, "type");
        if (ft !== null) out.push(collapse(ft.text));
      }
      if (c.type === "type_elem") out.push(collapse(c.text));
    }
    return { extends: out, implements: [] };
  },
  underlying: (n) => {
    const t = fieldOf(n, "type");
    if (t === null || t.type === "struct_type" || t.type === "interface_type") {
      return undefined;
    }
    return collapse(t.text);
  },
  modifiers: () => [],
  declaredType: typeFieldText(["type"]),
};

const PY_STRUCTURE: StructureRule = {
  keyword: { function_definition: "def", class_definition: "class", lambda: "lambda" },
  functionTypes: ["function_definition", "lambda"],
  params: {
    listField: "parameters",
    types: [
      "identifier",
      "typed_parameter",
      "default_parameter",
      "typed_default_parameter",
      "list_splat_pattern",
      "dictionary_splat_pattern",
      "keyword_separator",
      "positional_separator",
    ],
    nameFields: ["name", "0", "."],
    typeFields: ["type"],
    defaultFields: ["value"],
    variadicTypes: ["list_splat_pattern", "dictionary_splat_pattern"],
  },
  returnFields: ["return_type"],
  bodyField: "body",
  shapes: { class_definition: "class" },
  bases: (n) => {
    const s = fieldOf(n, "superclasses");
    if (s === null) return { extends: [], implements: [] };
    return {
      extends: s.namedChildren
        .filter(nonNull)
        .filter((c) => c.type !== "keyword_argument" && c.type !== "comment")
        .map((c) => collapse(c.text)),
      implements: [],
    };
  },
  modifiers: (n) =>
    n.parent?.type === "decorated_definition"
      ? n.parent.namedChildren
          .filter(nonNull)
          .filter((c) => c.type === "decorator")
          .map((c) => collapse(c.text))
      : [],
  declaredType: typeFieldText(["type"]),
  paramDoc: /^(?::param\s+(?:[\w.\[\]]+\s+)?(\w+):\s*(.*)|(\w+)\s*\([^)]*\):\s*(.*))$/,
};

const ZIG_STRUCTURE: StructureRule = {
  keyword: { function_declaration: "fn", variable_declaration: "const" },
  functionTypes: ["function_declaration"],
  params: {
    listType: "parameters",
    types: ["parameter"],
    nameFields: ["name"],
    typeFields: ["type"],
    defaultFields: [],
  },
  returnFields: ["type"],
  bodyField: "body",
  shapes: {},
  shapeOf: (n) => {
    if (n.type !== "variable_declaration") return undefined;
    const v = n.namedChildren
      .filter(nonNull)
      .find((c) => c.type.endsWith("_declaration") && c.type !== "variable_declaration");
    if (v === undefined) return undefined;
    if (v.type === "struct_declaration") return "struct";
    if (v.type === "enum_declaration") return "enum";
    if (v.type === "union_declaration") return "union";
    if (v.type === "opaque_declaration") return "other";
    return undefined;
  },
  bases: () => ({ extends: [], implements: [] }),
  modifiers: (n) =>
    n.children
      .filter(nonNull)
      .filter((c) => ["pub", "export", "inline", "extern", "threadlocal", "comptime"].includes(c.type))
      .map((c) => c.text),
  declaredType: typeFieldText(["type"]),
};

/** Structure-only rules for the hand-tuned grammars. */
export const STRUCTURES: Partial<Record<GrammarKey, StructureRule>> = {
  go: GO_STRUCTURE,
  python: PY_STRUCTURE,
  zig: ZIG_STRUCTURE,
};

/* ------------------------------ the table ------------------------------- */

export const PROFILES: Partial<Record<GrammarKey, GenericProfile>> = {
  c: cLikeProfile("c"),
  cpp: cLikeProfile("cpp"),
  csharp: csharpProfile,
  java: javaProfile,
  javascript: jsProfile("javascript"),
  typescript: jsProfile("typescript"),
  tsx: jsProfile("tsx"),
  php: phpProfile,
  rust: rustProfile,
  swift: swiftProfile,
  kotlin: kotlinProfile,
};

export type { TagsSource };
