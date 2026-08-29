// SPDX-License-Identifier: AGPL-3.0-only
/**
 * Per-language DATA for the tree-sitter fallback extractor (design-data §1.2):
 * which tree-sitter query captures a definition, how a capture maps onto a
 * CodeIntelKind, how the one-line signature is cut out of the source and how
 * documentation comments are attached. Adding a language = adding a row.
 *
 * Go and Python reuse the grammar package's own `queries/tags.scm` (vendored
 * in node_modules) plus inline extras; Zig has no tags.scm upstream, so its
 * query is hand-written against the vendored tree-sitter-zig 1.1.2 grammar.
 * The tags files' `#strip!` / `#set-adjacent!` directives are accepted and
 * ignored by web-tree-sitter; their `@doc` captures are not used — doc
 * adjacency is done uniformly in JS (row-adjacent comment runs) because the
 * `(comment)*` pattern ignores blank-line gaps.
 */
import type { CodeIntelKind } from "@monkeytype/schemas/codebases";
import type { GrammarKey } from "../languages";

export type TagsSource = { pkg: string; query: string } | { inline: string };

export type DocRule = {
  /** "comment": adjacent comment siblings above; "docstring": first string
   *  statement of the body (Python) */
  style: "comment" | "docstring";
  /** per-line marker strip */
  strip: RegExp;
  /** only comments whose text matches count as doc (undefined = any comment) */
  accept?: RegExp;
  /** node types that may sit between the doc and the declaration */
  skipSiblings?: string[];
  /** wrapper node types hopped before looking at previous siblings */
  anchorParents?: string[];
  /** lines dropped from the doc (e.g. `//go:` directives) */
  dropLine?: RegExp;
};

export type SymbolQuerySpec = {
  tags: TagsSource[];
  /** capture name -> kind; unlisted captures are ignored */
  kinds: Record<string, CodeIntelKind>;
  doc: DocRule;
  /** node types whose `name` field gives the container (class/struct) */
  containerTypes: string[];
  /** node types that make a nested definition function-LOCAL (scoped) */
  localScopeTypes: string[];
  /** comment node types of the grammar */
  commentTypes: string[];
  /** identifier-shaped node types that are reference candidates */
  identifierTypes: string[];
};

const GO_EXTRA = `
(const_spec name: (identifier) @name) @definition.constant
(var_spec name: (identifier) @name) @definition.variable
(type_alias name: (type_identifier) @name) @definition.type
(field_declaration name: (field_identifier) @name) @definition.field
(method_elem name: (field_identifier) @name) @definition.method
(parameter_declaration name: (identifier) @name) @definition.parameter
(variadic_parameter_declaration name: (identifier) @name) @definition.parameter
(short_var_declaration left: (expression_list (identifier) @name)) @definition.local
(range_clause left: (expression_list (identifier) @name)) @definition.local
(type_switch_statement alias: (expression_list (identifier) @name)) @definition.local
(type_parameter_declaration name: (identifier) @name) @definition.typeparam
(package_clause (package_identifier) @name) @definition.package
`;

const PY_EXTRA = `
(parameters (identifier) @name) @definition.parameter
(typed_parameter (identifier) @name) @definition.parameter
(default_parameter name: (identifier) @name) @definition.parameter
(typed_default_parameter name: (identifier) @name) @definition.parameter
(list_splat_pattern (identifier) @name) @definition.parameter
(dictionary_splat_pattern (identifier) @name) @definition.parameter
(assignment left: (identifier) @name) @definition.local
(as_pattern alias: (as_pattern_target (identifier) @name)) @definition.local
(for_statement left: (identifier) @name) @definition.local
(assignment left: (attribute object: (identifier) @self attribute: (identifier) @name) (#eq? @self "self")) @definition.selffield
`;

/** Hand-written: tree-sitter-zig 1.1.2 has no tags.scm. `variable_declaration`
 *  also wraps plain assignments (`self.x = 1;`) — the extractor requires a
 *  `const`/`var` keyword child before it counts one as a declaration. */
const ZIG_QUERY = `
(function_declaration name: (identifier) @name) @definition.function
(variable_declaration (identifier) @name) @definition.variable
(container_field name: (identifier) @name) @definition.field
(parameter name: (identifier) @name) @definition.parameter
`;

export const SYMBOL_QUERIES: Partial<Record<GrammarKey, SymbolQuerySpec>> = {
  go: {
    tags: [
      { pkg: "tree-sitter-go", query: "queries/tags.scm" },
      { inline: GO_EXTRA },
    ],
    kinds: {
      "definition.function": "function",
      "definition.method": "method",
      "definition.type": "type",
      "definition.constant": "constant",
      "definition.variable": "variable",
      "definition.field": "field",
      "definition.parameter": "parameter",
      "definition.local": "variable",
      "definition.typeparam": "type",
      "definition.package": "package",
    },
    doc: {
      style: "comment",
      strip: /^\/\/\s?/,
      dropLine: /^\/\/go:|^\/\/nolint|^\/\/lint:/,
      anchorParents: [
        "type_declaration",
        "const_declaration",
        "var_declaration",
        "var_spec_list",
      ],
    },
    containerTypes: ["type_spec"],
    localScopeTypes: [
      "function_declaration",
      "method_declaration",
      "func_literal",
    ],
    commentTypes: ["comment"],
    identifierTypes: [
      "identifier",
      "type_identifier",
      "field_identifier",
      "package_identifier",
    ],
  },
  python: {
    tags: [
      { pkg: "tree-sitter-python", query: "queries/tags.scm" },
      { inline: PY_EXTRA },
    ],
    kinds: {
      "definition.class": "class",
      "definition.function": "function",
      "definition.constant": "variable",
      "definition.parameter": "parameter",
      "definition.local": "variable",
      "definition.selffield": "field",
    },
    doc: {
      style: "docstring",
      strip: /^\s*$/,
      anchorParents: ["decorated_definition"],
    },
    containerTypes: ["class_definition"],
    localScopeTypes: ["function_definition", "lambda"],
    commentTypes: ["comment"],
    identifierTypes: ["identifier"],
  },
  zig: {
    tags: [{ inline: ZIG_QUERY }],
    kinds: {
      "definition.function": "function",
      "definition.variable": "variable",
      "definition.field": "field",
      "definition.parameter": "parameter",
    },
    doc: {
      style: "comment",
      strip: /^\/\/[/!]?\s?/,
    },
    containerTypes: ["variable_declaration"],
    localScopeTypes: ["function_declaration"],
    commentTypes: ["comment"],
    identifierTypes: ["identifier", "builtin_identifier"],
  },
};

/** Go predeclared identifiers (GOROOT/src/builtin/builtin.go). Resolved to the
 *  `builtin` pseudo-package unless shadowed by a corpus definition in scope. */
export const GO_BUILTINS: ReadonlySet<string> = new Set([
  "append",
  "cap",
  "clear",
  "close",
  "complex",
  "copy",
  "delete",
  "imag",
  "len",
  "make",
  "max",
  "min",
  "new",
  "panic",
  "print",
  "println",
  "real",
  "recover",
  "bool",
  "byte",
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
  "any",
  "comparable",
  "true",
  "false",
  "iota",
  "nil",
]);

/** Python builtins that the corpus refers to unqualified (docs.python.org). */
export const PY_BUILTINS: ReadonlySet<string> = new Set([
  "abs",
  "all",
  "any",
  "ascii",
  "bin",
  "bool",
  "bytearray",
  "bytes",
  "callable",
  "chr",
  "classmethod",
  "complex",
  "dict",
  "dir",
  "divmod",
  "enumerate",
  "eval",
  "exec",
  "filter",
  "float",
  "format",
  "frozenset",
  "getattr",
  "globals",
  "hasattr",
  "hash",
  "hex",
  "id",
  "input",
  "int",
  "isinstance",
  "issubclass",
  "iter",
  "len",
  "list",
  "locals",
  "map",
  "max",
  "memoryview",
  "min",
  "next",
  "object",
  "oct",
  "open",
  "ord",
  "pow",
  "print",
  "property",
  "range",
  "repr",
  "reversed",
  "round",
  "set",
  "setattr",
  "slice",
  "sorted",
  "staticmethod",
  "str",
  "sum",
  "super",
  "tuple",
  "type",
  "vars",
  "zip",
  "Exception",
  "BaseException",
  "ValueError",
  "TypeError",
  "KeyError",
  "RuntimeError",
  "StopIteration",
  "NotImplementedError",
  "AttributeError",
  "OSError",
  "IndexError",
  "None",
  "True",
  "False",
  "NotImplemented",
  "Ellipsis",
]);

/** Go: does the import path name a standard-library package? (go/build rule:
 *  the first path element has no dot.) */
export function isGoStdlibPath(importPath: string): boolean {
  const first = importPath.split("/")[0] ?? importPath;
  return !first.includes(".");
}

/** Go module cache escaping: uppercase letters become `!` + lowercase. */
export function escapeGoModulePath(p: string): string {
  return p.replace(/[A-Z]/g, (c) => `!${c.toLowerCase()}`);
}

/** The version string used in the module cache directory name and the symbol
 *  version: `vX.Y.Z`, or the full pseudo-version as written in go.mod. */
export function goVersionDir(version: string): string {
  return version;
}
