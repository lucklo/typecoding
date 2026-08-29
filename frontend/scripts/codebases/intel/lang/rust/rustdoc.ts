// SPDX-License-Identifier: AGPL-3.0-only
/**
 * rustdoc JSON (`cargo doc --output-format json`, format_version 61) as the
 * source of STRUCTURE for Rust: structured signatures, type shapes, members,
 * impls, docs and public paths — for the workspace crates (private items
 * included), every dependency crate documented in the same run, and
 * std/core/alloc from the pinned `rust-docs-json` component tarball.
 *
 * Everything here is a pure function of the JSON files: no process is
 * spawned, no path of the machine is kept (the one machine-dependent field,
 * `external_crates[*].path`, is dropped at load; `span.filename` is
 * normalised by the caller through `normalizeSpanFile`).
 *
 * Join keys (both sides produce the same string, see `rustintel.ts`):
 *   P:<class>:<crate>::<path…>            items with a path (`paths[id]`)
 *   M:<crate>::<TypePath>|<Trait>|<name>   impl / trait members
 *   F:<crate>::<TypePath>::<field>         struct fields
 *   V:<crate>::<EnumPath>::<Variant>       enum variants
 * class ∈ T (type-like) F (function) V (value) M (module) X (macro).
 */
import { readFileSync } from "node:fs";
import type { CodeIntelKind } from "@monkeytype/schemas/codebases";
import type {
  IntelMember,
  IntelParam,
  IntelSignature,
  IntelTypeInfo,
  IntelTypeRef,
} from "../../types";

/* ------------------------------ JSON shapes ----------------------------- */

export type RdId = number;
export type RdSpan = {
  filename: string;
  begin: [number, number];
  end: [number, number];
};
export type RdPath = { path: string; id: RdId; args?: RdGenericArgs | null };
export type RdGenericArgs =
  | {
      angle_bracketed: {
        args: RdGenericArg[];
        constraints: {
          name: string;
          args?: RdGenericArgs | null;
          binding:
            | { equality: RdTerm }
            | { constraint: RdGenericBound[] };
        }[];
      };
    }
  | { parenthesized: { inputs: RdType[]; output: RdType | null } }
  | "return_type_notation";
export type RdGenericArg =
  | { lifetime: string }
  | { type: RdType }
  | { const: { expr: string; value?: string | null; is_literal?: boolean } }
  | "infer";
export type RdTerm =
  | { type: RdType }
  | { constant: { expr: string; value?: string | null } };
export type RdGenericBound =
  | {
      trait_bound: {
        trait: RdPath;
        generic_params: RdGenericParamDef[];
        modifier: string;
      };
    }
  | { outlives: string }
  | { use: unknown[] };
export type RdGenericParamDef = {
  name: string;
  kind:
    | { lifetime: { outlives: string[] } }
    | {
        type: {
          bounds: RdGenericBound[];
          default: RdType | null;
          is_synthetic: boolean;
        };
      }
    | { const: { type: RdType; default: string | null } };
};
export type RdWherePredicate =
  | {
      bound_predicate: {
        type: RdType;
        bounds: RdGenericBound[];
        generic_params: RdGenericParamDef[];
      };
    }
  | { lifetime_predicate: { lifetime: string; outlives: string[] } }
  | { eq_predicate: { lhs: RdType; rhs: RdTerm } };
export type RdGenerics = {
  params: RdGenericParamDef[];
  where_predicates: RdWherePredicate[];
};
export type RdFunctionSig = {
  inputs: [string, RdType][];
  output: RdType | null;
  is_c_variadic: boolean;
};
export type RdType =
  | { resolved_path: RdPath }
  | {
      dyn_trait: {
        traits: { trait: RdPath; generic_params: RdGenericParamDef[] }[];
        lifetime: string | null;
      };
    }
  | { generic: string }
  | { primitive: string }
  | {
      function_pointer: {
        sig: RdFunctionSig;
        generic_params: RdGenericParamDef[];
        header: RdHeader;
      };
    }
  | { tuple: RdType[] }
  | { slice: RdType }
  | { array: { type: RdType; len: string } }
  | { pat: { type: RdType } }
  | { impl_trait: RdGenericBound[] }
  | "infer"
  | { raw_pointer: { is_mutable: boolean; type: RdType } }
  | {
      borrowed_ref: { lifetime: string | null; is_mutable: boolean; type: RdType };
    }
  | {
      qualified_path: {
        name: string;
        args?: RdGenericArgs | null;
        self_type: RdType;
        trait: RdPath | null;
      };
    };
export type RdHeader = {
  is_const: boolean;
  is_unsafe: boolean;
  is_async: boolean;
  abi: string | Record<string, unknown>;
};
export type RdStructKind =
  | "unit"
  | { tuple: (RdId | null)[] }
  | { plain: { fields: RdId[]; has_stripped_fields: boolean } };
export type RdVariantKind =
  | "plain"
  | { tuple: (RdId | null)[] }
  | { struct: { fields: RdId[]; has_stripped_fields: boolean } };
export type RdInner =
  | { module: { is_crate: boolean; items: RdId[]; is_stripped: boolean } }
  | { extern_crate: { name: string; rename: string | null } }
  | { use: { source: string; name: string; id: RdId | null; is_glob: boolean } }
  | {
      union: {
        generics: RdGenerics;
        has_stripped_fields: boolean;
        fields: RdId[];
        impls: RdId[];
      };
    }
  | { struct: { kind: RdStructKind; generics: RdGenerics; impls: RdId[] } }
  | { struct_field: RdType }
  | {
      enum: {
        generics: RdGenerics;
        has_stripped_variants: boolean;
        variants: RdId[];
        impls: RdId[];
      };
    }
  | {
      variant: {
        kind: RdVariantKind;
        discriminant: { expr: string; value: string } | null;
      };
    }
  | {
      function: {
        sig: RdFunctionSig;
        generics: RdGenerics;
        header: RdHeader;
        has_body: boolean;
      };
    }
  | {
      trait: {
        is_auto: boolean;
        is_unsafe: boolean;
        is_dyn_compatible: boolean;
        items: RdId[];
        generics: RdGenerics;
        bounds: RdGenericBound[];
        implementations: RdId[];
      };
    }
  | { trait_alias: { generics: RdGenerics; params: RdGenericBound[] } }
  | {
      impl: {
        is_unsafe: boolean;
        generics: RdGenerics;
        provided_trait_methods: string[];
        trait: RdPath | null;
        for: RdType;
        items: RdId[];
        is_negative: boolean;
        is_synthetic: boolean;
        blanket_impl: RdType | null;
      };
    }
  | { type_alias: { type: RdType; generics: RdGenerics } }
  | { constant: { type: RdType; const: { expr: string; value: string | null } } }
  | { static: { type: RdType; is_mutable: boolean; expr: string } }
  | "extern_type"
  | { macro: string }
  | { proc_macro: { kind: "bang" | "attr" | "derive"; helpers: string[] } }
  | { primitive: { name: string; impls: RdId[] } }
  | { assoc_const: { type: RdType; value: string | null } }
  | {
      assoc_type: {
        generics: RdGenerics;
        bounds: RdGenericBound[];
        type: RdType | null;
      };
    };
export type RdItem = {
  id: RdId;
  crate_id: number;
  name: string | null;
  span: RdSpan | null;
  visibility: "public" | "default" | "crate" | { restricted: unknown };
  docs: string | null;
  links: Record<string, RdId>;
  attrs: unknown[];
  deprecation: { since: string | null; note: string | null } | null;
  inner: RdInner;
};
export type RdItemSummary = { crate_id: number; path: string[]; kind: string };
export type RdJson = {
  root: RdId;
  crate_version: string | null;
  includes_private: boolean;
  index: Record<string, RdItem>;
  paths: Record<string, RdItemSummary>;
  external_crates: Record<string, { name: string; html_root_url: string | null }>;
  format_version: number;
};

/** One loaded crate JSON. `name` = rustdoc crate name (underscores). */
export type RdCrate = {
  name: string;
  json: RdJson;
  /** item id → module path (crate name first) of the module DEFINING it */
  moduleOf: Map<RdId, string[]>;
};

export const RUSTDOC_FORMAT_VERSION = 61;
export const STD_CRATES = new Set(["std", "core", "alloc", "proc_macro", "test"]);

/** Parse one crate JSON; strips the machine path of `external_crates`. */
export function loadRustdocCrate(file: string): RdCrate {
  const json = JSON.parse(readFileSync(file, "utf8")) as RdJson;
  for (const ec of Object.values(json.external_crates)) {
    delete (ec as { path?: string }).path;
  }
  const root = json.index[String(json.root)];
  const name = root?.name ?? "";
  const moduleOf = new Map<RdId, string[]>();
  const walk = (modId: RdId, path: string[]): void => {
    const mod = json.index[String(modId)];
    if (mod === undefined || innerTag(mod) !== "module") {
      return;
    }
    for (const child of (mod.inner as Extract<RdInner, { module: unknown }>).module.items) {
      if (moduleOf.has(child)) {
        continue;
      }
      moduleOf.set(child, path);
      const c = json.index[String(child)];
      if (c !== undefined && innerTag(c) === "module" && c.name !== null) {
        walk(child, [...path, c.name]);
      }
    }
  };
  moduleOf.set(json.root, []);
  walk(json.root, [name]);
  return { name, json, moduleOf };
}

/* ------------------------------- helpers -------------------------------- */

export type RdKindClass = "T" | "F" | "V" | "M" | "X";

/** Kind class of an item (for join keys) from its `inner` tag. */
export function innerTag(item: RdItem): string {
  const inner: unknown = item.inner;
  if (typeof inner === "string") {
    return inner; // unit variants (`extern_type`) serialise as a bare string
  }
  return Object.keys(inner as object)[0] ?? "";
}

export function classOfTag(tag: string): RdKindClass | undefined {
  switch (tag) {
    case "struct":
    case "enum":
    case "union":
    case "trait":
    case "trait_alias":
    case "type_alias":
    case "primitive":
    case "assoc_type":
    case "extern_type":
      return "T";
    case "function":
      return "F";
    case "constant":
    case "static":
    case "assoc_const":
    case "struct_field":
      return "V";
    case "module":
      return "M";
    case "macro":
    case "proc_macro":
      return "X";
    default:
      return undefined;
  }
}

/** Kind class from an `ItemSummary.kind` string (paths table). */
export function classOfSummaryKind(kind: string): RdKindClass | undefined {
  switch (kind) {
    case "struct":
    case "enum":
    case "union":
    case "trait":
    case "trait_alias":
    case "type_alias":
    case "primitive":
    case "assoc_type":
    case "extern_type":
      return "T";
    case "function":
      return "F";
    case "constant":
    case "static":
    case "assoc_const":
    case "struct_field":
      return "V";
    case "module":
      return "M";
    case "macro":
    case "proc_attribute":
    case "proc_derive":
      return "X";
    case "variant":
      return "T";
    default:
      return undefined;
  }
}

/** Our sidecar kind for a rustdoc item (`inMethodPosition` = item of an impl/trait). */
export function intelKindOf(item: RdItem, inMethodPosition: boolean): CodeIntelKind {
  switch (innerTag(item)) {
    case "struct":
    case "union":
      return "struct";
    case "enum":
      return "enum";
    case "trait":
    case "trait_alias":
      return "interface";
    case "type_alias":
    case "primitive":
    case "assoc_type":
    case "extern_type":
      return "type";
    case "function":
      return inMethodPosition ? "method" : "function";
    case "struct_field":
      return "field";
    case "variant":
    case "constant":
    case "assoc_const":
      return "constant";
    case "static":
      return "variable";
    case "module":
      return "module";
    case "macro":
    case "proc_macro":
      return "function";
    default:
      return "unknown";
  }
}

export function shapeOf(item: RdItem): IntelTypeInfo["shape"] {
  switch (innerTag(item)) {
    case "struct":
      return "struct";
    case "union":
      return "union";
    case "enum":
      return "enum";
    case "trait":
    case "trait_alias":
      return "trait";
    case "type_alias":
    case "assoc_type":
      return "alias";
    case "primitive":
      return "primitive";
    default:
      return "other";
  }
}

export function isPublic(item: RdItem): boolean {
  return item.visibility === "public";
}

/** First paragraph's first line of a markdown doc (for member rows). */
export function firstDocLine(docs: string | null | undefined): string | undefined {
  if (docs === null || docs === undefined) {
    return undefined;
  }
  for (const raw of docs.split("\n")) {
    const l = raw.trim();
    if (l === "" || l.startsWith("```") || l.startsWith("#")) {
      continue;
    }
    return l;
  }
  return undefined;
}

/** ``[`Arc`]: ../../std/sync/struct.Arc.html`` / ``[`x`]: mod::x`` — a
 *  markdown link-reference definition. Rustdoc renders it as nothing (it only
 *  gives `[`Arc`]` elsewhere in the text its target), so it is doc plumbing,
 *  not doc text, and must not reach the panel. */
const LINK_DEF_RE = /^ {0,3}\[[^\]]+\]:\s+\S+(\s+["'(].*)?$/;

/** Markdown doc → sidecar doc lines (whole text minus link-reference
 *  definitions, code fences kept out of the first paragraph position by the
 *  reader; the join caps at 12 lines). */
export function docLines(docs: string | null | undefined): string[] | undefined {
  if (docs === null || docs === undefined || docs.trim() === "") {
    return undefined;
  }
  const raw = docs.replace(/\r/g, "").split("\n").map((l) => l.replace(/\s+$/, ""));
  const lines: string[] = [];
  let fence = "";
  for (const l of raw) {
    const t = l.trimStart();
    if (fence === "") {
      if (t.startsWith("```")) {
        fence = "```";
      } else if (t.startsWith("~~~")) {
        fence = "~~~";
      } else if (LINK_DEF_RE.test(l)) {
        continue;
      }
    } else if (t.startsWith(fence)) {
      fence = "";
    }
    lines.push(l);
  }
  while (lines.length > 0 && lines[0] === "") {
    lines.shift();
  }
  while (lines.length > 0 && lines[lines.length - 1] === "") {
    lines.pop();
  }
  return lines.length > 0 ? lines : undefined;
}

/**
 * Per-parameter docs from a rustdoc `# Arguments` / `# Parameters` section
 * (`* `name` - text`, `- `name`: text`). Rare in Rust; empty when absent.
 */
export function paramDocs(docs: string | null | undefined): Map<string, string> {
  const out = new Map<string, string>();
  if (docs === null || docs === undefined) {
    return out;
  }
  const lines = docs.split("\n");
  let inSection = false;
  for (const raw of lines) {
    const l = raw.trim();
    if (/^#+\s*(Arguments|Parameters|Params)\b/i.test(l)) {
      inSection = true;
      continue;
    }
    if (inSection && /^#+\s/.test(l)) {
      break;
    }
    if (!inSection) {
      continue;
    }
    const m = /^[-*]\s*`([A-Za-z_][\w]*)`\s*[-–—:]\s*(.+)$/.exec(l);
    if (m?.[1] !== undefined && m[2] !== undefined && !out.has(m[1])) {
      out.set(m[1], m[2].trim());
    }
  }
  return out;
}

/* --------------------------------- table -------------------------------- */

export type RdEntry = {
  crate: RdCrate;
  id: RdId;
  item: RdItem;
  /** join key (see header) */
  key: string;
  /** kind class */
  cls: RdKindClass;
  /** full path (crate first) when the item has one */
  path?: string[];
  /** owning type entry for members / fields / variants */
  parent?: RdEntry;
  /** trait of an `impl Trait for T` member (as-written path) */
  traitPath?: RdPath;
  /** the impl block item (members only) */
  impl?: RdItem;
  /** RA symbol string this entry was joined to (set by the join) */
  raSymbol?: string;
  /** synthesised RA-form id when no RA symbol exists (set lazily) */
  synthId?: string;
};

export type RdResolver = {
  /** resolve a `Path.id` of `crate` to an entry */
  resolvePath: (crate: RdCrate, id: RdId) => RdEntry | undefined;
  /** symbol id (RA string) for an entry */
  idOf: (entry: RdEntry) => string;
};

/** The merged item table over every loaded crate. */
export class RdTable {
  readonly crates = new Map<string, RdCrate>();
  readonly byKey = new Map<string, RdEntry>();
  /** `S:<file>:<line>` → entries (workspace + vendored crates only) */
  readonly bySpan = new Map<string, RdEntry[]>();
  /** `N:<crate>:<cls>:<name>` → entries (fallback when the module chain differs) */
  readonly byName = new Map<string, RdEntry[]>();
  readonly entries: RdEntry[] = [];
  private readonly normalizeSpanFile: (crate: RdCrate, file: string) => string | undefined;

  constructor(normalizeSpanFile: (crate: RdCrate, file: string) => string | undefined) {
    this.normalizeSpanFile = normalizeSpanFile;
  }

  add(crate: RdCrate): void {
    this.crates.set(crate.name, crate);
    const { json } = crate;
    const entryOf = new Map<RdId, RdEntry>();
    const register = (e: RdEntry): RdEntry => {
      const known = entryOf.get(e.id);
      if (known !== undefined) {
        // one item, two vocabularies (a trait method is both a path item
        // `P:F:…::Iterator::next` and a member `M:…::Iterator||next`): the
        // FIRST registration owns the entry, later keys become aliases
        if (!this.byKey.has(e.key)) {
          this.byKey.set(e.key, known);
        }
        return known;
      }
      entryOf.set(e.id, e);
      this.entries.push(e);
      if (!this.byKey.has(e.key)) {
        this.byKey.set(e.key, e);
      }
      const name = e.item.name;
      if (name !== null) {
        const nk = `N:${crate.name}:${e.cls}:${name}`;
        const list = this.byName.get(nk) ?? [];
        list.push(e);
        this.byName.set(nk, list);
      }
      // own span, plus the impl block's span for members (a derive-generated
      // method's only source position is the `#[derive(…)]` attribute line)
      const spanKeys = new Set<string>();
      for (const span of [e.item.span, e.impl?.span ?? null]) {
        if (span === null) {
          continue;
        }
        const file = this.normalizeSpanFile(crate, span.filename);
        if (file !== undefined) {
          spanKeys.add(`S:${file}:${span.begin[0]}`);
        }
      }
      for (const sk of spanKeys) {
        const list = this.bySpan.get(sk) ?? [];
        list.push(e);
        this.bySpan.set(sk, list);
      }
      return e;
    };
    // 1. items with a path (own crate only) — functions are deferred to
    //    pass 3 so that trait/impl methods (which std's `paths` table also
    //    lists) are owned by their MEMBER registration (parent + impl known)
    const pathOf = new Map<RdId, string[]>();
    for (const [idStr, sum] of Object.entries(json.paths)) {
      if (sum.crate_id !== 0) {
        continue;
      }
      pathOf.set(Number(idStr), sum.path);
    }
    const sortedIds = Object.keys(json.index)
      .map(Number)
      .sort((a, b) => a - b);
    const registerPathItems = (functions: boolean): void => {
      for (const id of sortedIds) {
        const item = json.index[String(id)];
        if (item === undefined) {
          continue;
        }
        const tag = innerTag(item);
        const cls = classOfTag(tag);
        const path = pathOf.get(id);
        if (cls === undefined || path === undefined || (tag === "function") !== functions) {
          continue;
        }
        if (tag === "struct_field" || tag === "assoc_const" || tag === "assoc_type") {
          continue; // registered through their owner below
        }
        register({
          crate,
          id,
          item,
          key: `P:${cls}:${path.join("::")}`,
          cls,
          path,
        });
      }
    };
    registerPathItems(false);
    /** fields of a struct-like variant (`Shape::Rect { w, h }`) */
    const registerVariantFields = (ve: RdEntry, v: RdItem, prefix: string): void => {
      const vk = (v.inner as { variant: { kind: RdVariantKind } }).variant.kind;
      if (typeof vk !== "object" || !("struct" in vk)) {
        return;
      }
      for (const fid of vk.struct.fields) {
        const f = json.index[String(fid)];
        if (f !== undefined && f.name !== null) {
          register({ crate, id: fid, item: f, key: `F:${prefix}::${f.name}`, cls: "V", parent: ve });
        }
      }
    };
    // 2. members: fields, variants, impl items, trait items
    for (const id of sortedIds) {
      const item = json.index[String(id)];
      if (item === undefined) {
        continue;
      }
      const owner = entryOf.get(id);
      const tag = innerTag(item);
      if (owner === undefined || owner.path === undefined) {
        continue;
      }
      const typePath = owner.path.join("::");
      const fieldIds: RdId[] = [];
      if (tag === "struct") {
        const k = (item.inner as { struct: { kind: RdStructKind } }).struct.kind;
        if (typeof k === "object" && "plain" in k) {
          fieldIds.push(...k.plain.fields);
        } else if (typeof k === "object" && "tuple" in k) {
          for (const f of k.tuple) {
            if (f !== null) {
              fieldIds.push(f);
            }
          }
        }
      } else if (tag === "union") {
        fieldIds.push(...(item.inner as { union: { fields: RdId[] } }).union.fields);
      } else if (tag === "enum") {
        for (const vid of (item.inner as { enum: { variants: RdId[] } }).enum.variants) {
          const v = json.index[String(vid)];
          if (v === undefined || v.name === null) {
            continue;
          }
          const ve = register({
            crate,
            id: vid,
            item: v,
            key: `V:${typePath}::${v.name}`,
            cls: "T",
            path: [...owner.path, v.name],
            parent: owner,
          });
          registerVariantFields(ve, v, `${typePath}::${v.name}`);
        }
      } else if (tag === "trait") {
        for (const mid of (item.inner as { trait: { items: RdId[] } }).trait.items) {
          const m = json.index[String(mid)];
          if (m === undefined || m.name === null) {
            continue;
          }
          register({
            crate,
            id: mid,
            item: m,
            key: `M:${typePath}||${m.name}`,
            cls: classOfTag(innerTag(m)) ?? "F",
            parent: owner,
          });
        }
      }
      for (const fid of fieldIds) {
        const f = json.index[String(fid)];
        if (f !== undefined && f.name !== null) {
          register({
            crate,
            id: fid,
            item: f,
            key: `F:${typePath}::${f.name}`,
            cls: "V",
            parent: owner,
          });
        }
      }
      const implIds =
        tag === "struct" || tag === "enum" || tag === "union" || tag === "primitive"
          ? (item.inner as Record<string, { impls?: RdId[] }>)[tag]?.impls ?? []
          : [];
      for (const iid of implIds) {
        const impl = json.index[String(iid)];
        if (impl === undefined || innerTag(impl) !== "impl") {
          continue;
        }
        const im = (impl.inner as Extract<RdInner, { impl: unknown }>).impl;
        if (im.is_synthetic || im.blanket_impl !== null) {
          continue;
        }
        const traitName = im.trait === null ? "" : bareName(im.trait.path);
        for (const mid of im.items) {
          const m = json.index[String(mid)];
          if (m === undefined || m.name === null) {
            continue;
          }
          register({
            crate,
            id: mid,
            item: m,
            key: `M:${typePath}|${traitName}|${m.name}`,
            cls: classOfTag(innerTag(m)) ?? "F",
            parent: owner,
            ...(im.trait === null ? {} : { traitPath: im.trait }),
            impl,
          });
        }
      }
    }
    // 3. free functions (and path aliases for the methods registered above)
    registerPathItems(true);
  }

  /** Resolve a `Path.id` of `crate` (own or external item). */
  resolvePath(crate: RdCrate, id: RdId): RdEntry | undefined {
    const sum = crate.json.paths[String(id)];
    if (sum === undefined) {
      return undefined;
    }
    const cls = classOfSummaryKind(sum.kind);
    if (cls === undefined) {
      return undefined;
    }
    const crateName =
      sum.crate_id === 0 ? crate.name : crate.json.external_crates[String(sum.crate_id)]?.name;
    if (crateName === undefined) {
      return undefined;
    }
    const target = this.crates.get(crateName);
    if (target === undefined) {
      return undefined;
    }
    const path = sum.path.join("::");
    if (sum.kind === "variant") {
      return this.byKey.get(`V:${path}`);
    }
    return this.byKey.get(`P:${cls}:${path}`);
  }
}

/** `PartialEq<Self>` → `PartialEq`; `io::Result` → `Result`. */
export function bareName(pathText: string): string {
  const noArgs = pathText.replace(/<.*$/, "");
  return noArgs.split("::").pop() ?? noArgs;
}

/* --------------------------------- printer ------------------------------ */

/** Prints rustdoc type trees into `{text, symbol, parts}`; total over the
 *  `Type` enum of format_version 61 (unknown shapes print as `_`). */
export class TypePrinter {
  private readonly table: RdTable;
  private readonly idOf: (e: RdEntry) => string | undefined;

  constructor(table: RdTable, idOf: (e: RdEntry) => string | undefined) {
    this.table = table;
    this.idOf = idOf;
  }

  private parts: { text: string; symbol: string; at: [number, number] }[] = [];
  private out = "";
  private head: string | undefined;
  private depth = 0;

  private emit(s: string): void {
    this.out += s;
  }

  private emitPath(crate: RdCrate, p: RdPath, asWritten?: string): void {
    const entry = this.table.resolvePath(crate, p.id);
    const text = asWritten ?? p.path;
    const start = this.out.length;
    this.emit(text);
    const id = entry === undefined ? undefined : this.idOf(entry);
    if (id !== undefined) {
      this.head ??= id;
      // the last path segment is the resolvable name
      const seg = text.split("::").pop() ?? text;
      const at: [number, number] = [start + text.length - seg.length, start + text.length];
      this.parts.push({ text: seg, symbol: id, at });
    }
    if (p.args !== undefined && p.args !== null) {
      this.emitArgs(crate, p.args);
    }
  }

  private emitArgs(crate: RdCrate, a: RdGenericArgs): void {
    if (a === "return_type_notation") {
      this.emit("(..)");
      return;
    }
    if ("angle_bracketed" in a) {
      const items: (() => void)[] = [];
      for (const g of a.angle_bracketed.args) {
        if (g === "infer") {
          items.push(() => this.emit("_"));
        } else if ("lifetime" in g) {
          items.push(() => this.emit(g.lifetime));
        } else if ("type" in g) {
          items.push(() => this.emitType(crate, g.type));
        } else if ("const" in g) {
          items.push(() => this.emit(g.const.value ?? g.const.expr));
        }
      }
      for (const c of a.angle_bracketed.constraints) {
        items.push(() => {
          this.emit(c.name);
          if (c.args !== undefined && c.args !== null) {
            this.emitArgs(crate, c.args);
          }
          if ("equality" in c.binding) {
            this.emit(" = ");
            this.emitTerm(crate, c.binding.equality);
          } else {
            this.emit(": ");
            this.emitBounds(crate, c.binding.constraint);
          }
        });
      }
      if (items.length === 0) {
        return;
      }
      this.emit("<");
      items.forEach((f, i) => {
        if (i > 0) {
          this.emit(", ");
        }
        f();
      });
      this.emit(">");
      return;
    }
    this.emit("(");
    a.parenthesized.inputs.forEach((t, i) => {
      if (i > 0) {
        this.emit(", ");
      }
      this.emitType(crate, t);
    });
    this.emit(")");
    if (a.parenthesized.output !== null) {
      this.emit(" -> ");
      this.emitType(crate, a.parenthesized.output);
    }
  }

  private emitTerm(crate: RdCrate, t: RdTerm): void {
    if ("type" in t) {
      this.emitType(crate, t.type);
    } else {
      this.emit(t.constant.value ?? t.constant.expr);
    }
  }

  private emitBounds(crate: RdCrate, bounds: RdGenericBound[]): void {
    let first = true;
    for (const b of bounds) {
      if ("use" in b) {
        continue;
      }
      if (!first) {
        this.emit(" + ");
      }
      first = false;
      if ("outlives" in b) {
        this.emit(b.outlives);
      } else {
        const tb = b.trait_bound;
        if (tb.generic_params.length > 0) {
          this.emit(`for<${tb.generic_params.map((g) => g.name).join(", ")}> `);
        }
        if (tb.modifier === "maybe") {
          this.emit("?");
        } else if (tb.modifier === "maybe_const") {
          this.emit("~const ");
        }
        this.emitPath(crate, tb.trait);
      }
    }
  }

  private emitSigTypes(crate: RdCrate, sig: RdFunctionSig): void {
    this.emit("(");
    sig.inputs.forEach(([, t], i) => {
      if (i > 0) {
        this.emit(", ");
      }
      this.emitType(crate, t);
    });
    if (sig.is_c_variadic) {
      this.emit(sig.inputs.length > 0 ? ", ..." : "...");
    }
    this.emit(")");
    if (sig.output !== null) {
      this.emit(" -> ");
      this.emitType(crate, sig.output);
    }
  }

  private emitType(crate: RdCrate, t: RdType): void {
    this.depth++;
    try {
      if (this.depth > 40) {
        this.emit("…");
        return;
      }
      if (t === "infer") {
        this.emit("_");
        return;
      }
      if ("resolved_path" in t) {
        this.emitPath(crate, t.resolved_path);
      } else if ("generic" in t) {
        this.emit(t.generic);
      } else if ("primitive" in t) {
        const start = this.out.length;
        this.emit(t.primitive);
        const e = this.primitiveEntry(t.primitive);
        const id = e === undefined ? undefined : this.idOf(e);
        if (id !== undefined) {
          this.head ??= id;
          this.parts.push({ text: t.primitive, symbol: id, at: [start, start + t.primitive.length] });
        }
      } else if ("borrowed_ref" in t) {
        this.emit("&");
        if (t.borrowed_ref.lifetime !== null) {
          this.emit(`${t.borrowed_ref.lifetime} `);
        }
        if (t.borrowed_ref.is_mutable) {
          this.emit("mut ");
        }
        this.emitType(crate, t.borrowed_ref.type);
      } else if ("raw_pointer" in t) {
        this.emit(t.raw_pointer.is_mutable ? "*mut " : "*const ");
        this.emitType(crate, t.raw_pointer.type);
      } else if ("slice" in t) {
        this.emit("[");
        this.emitType(crate, t.slice);
        this.emit("]");
      } else if ("array" in t) {
        this.emit("[");
        this.emitType(crate, t.array.type);
        this.emit(`; ${t.array.len}]`);
      } else if ("tuple" in t) {
        this.emit("(");
        t.tuple.forEach((x, i) => {
          if (i > 0) {
            this.emit(", ");
          }
          this.emitType(crate, x);
        });
        if (t.tuple.length === 1) {
          this.emit(",");
        }
        this.emit(")");
      } else if ("dyn_trait" in t) {
        this.emit("dyn ");
        t.dyn_trait.traits.forEach((pt, i) => {
          if (i > 0) {
            this.emit(" + ");
          }
          if (pt.generic_params.length > 0) {
            this.emit(`for<${pt.generic_params.map((g) => g.name).join(", ")}> `);
          }
          this.emitPath(crate, pt.trait);
        });
        if (t.dyn_trait.lifetime !== null) {
          this.emit(` + ${t.dyn_trait.lifetime}`);
        }
      } else if ("impl_trait" in t) {
        this.emit("impl ");
        this.emitBounds(crate, t.impl_trait);
      } else if ("function_pointer" in t) {
        const fp = t.function_pointer;
        if (fp.generic_params.length > 0) {
          this.emit(`for<${fp.generic_params.map((g) => g.name).join(", ")}> `);
        }
        if (fp.header.is_unsafe) {
          this.emit("unsafe ");
        }
        const abi = abiText(fp.header.abi);
        if (abi !== undefined) {
          this.emit(`extern "${abi}" `);
        }
        this.emit("fn");
        this.emitSigTypes(crate, fp.sig);
      } else if ("qualified_path" in t) {
        const q = t.qualified_path;
        if (q.trait === null) {
          this.emitType(crate, q.self_type);
        } else {
          this.emit("<");
          this.emitType(crate, q.self_type);
          this.emit(" as ");
          this.emitPath(crate, q.trait);
          this.emit(">");
        }
        this.emit(`::${q.name}`);
        if (q.args !== undefined && q.args !== null) {
          this.emitArgs(crate, q.args);
        }
      } else if ("pat" in t) {
        this.emitType(crate, t.pat.type);
      } else {
        this.emit("_");
      }
    } finally {
      this.depth--;
    }
  }

  private primitiveEntry(name: string): RdEntry | undefined {
    return this.table.byKey.get(`P:T:core::${name}`);
  }

  /** Print one type. */
  print(crate: RdCrate, t: RdType): IntelTypeRef {
    this.parts = [];
    this.out = "";
    this.head = undefined;
    this.emitType(crate, t);
    const ref: IntelTypeRef = { text: this.out };
    if (this.head !== undefined) {
      ref.symbol = this.head;
    }
    if (this.parts.length > 0) {
      ref.parts = this.parts.sort((a, b) => a.at[0] - b.at[0]);
    }
    return ref;
  }

  /** Path (trait bound, impl trait) as a type ref. */
  printPath(crate: RdCrate, p: RdPath): IntelTypeRef {
    this.parts = [];
    this.out = "";
    this.head = undefined;
    this.emitPath(crate, p);
    const ref: IntelTypeRef = { text: this.out };
    if (this.head !== undefined) {
      ref.symbol = this.head;
    }
    if (this.parts.length > 0) {
      ref.parts = this.parts.sort((a, b) => a.at[0] - b.at[0]);
    }
    return ref;
  }

  /** Text-only rendering (generic params, where clauses). */
  text(crate: RdCrate, t: RdType): string {
    return this.print(crate, t).text;
  }

  boundsText(crate: RdCrate, bounds: RdGenericBound[]): string {
    this.parts = [];
    this.out = "";
    this.head = undefined;
    this.emitBounds(crate, bounds);
    return this.out;
  }

  /** `T: Clone + Send`, `'a`, `const N: usize` … + where predicates. */
  typeParams(crate: RdCrate, g: RdGenerics): string[] {
    const out: string[] = [];
    for (const p of g.params) {
      if ("lifetime" in p.kind) {
        const o = p.kind.lifetime.outlives;
        out.push(o.length > 0 ? `${p.name}: ${o.join(" + ")}` : p.name);
      } else if ("type" in p.kind) {
        if (p.kind.type.is_synthetic) {
          continue; // `impl Trait` in argument position
        }
        const b = this.boundsText(crate, p.kind.type.bounds);
        let s = b === "" ? p.name : `${p.name}: ${b}`;
        if (p.kind.type.default !== null) {
          s += ` = ${this.text(crate, p.kind.type.default)}`;
        }
        out.push(s);
      } else {
        let s = `const ${p.name}: ${this.text(crate, p.kind.const.type)}`;
        if (p.kind.const.default !== null) {
          s += ` = ${p.kind.const.default}`;
        }
        out.push(s);
      }
    }
    for (const w of g.where_predicates) {
      if ("bound_predicate" in w) {
        const t = this.text(crate, w.bound_predicate.type);
        const b = this.boundsText(crate, w.bound_predicate.bounds);
        const hr =
          w.bound_predicate.generic_params.length > 0
            ? `for<${w.bound_predicate.generic_params.map((g) => g.name).join(", ")}> `
            : "";
        out.push(`where ${hr}${t}: ${b}`);
      } else if ("lifetime_predicate" in w) {
        out.push(`where ${w.lifetime_predicate.lifetime}: ${w.lifetime_predicate.outlives.join(" + ")}`);
      } else {
        const lhs = this.text(crate, w.eq_predicate.lhs);
        const rhs =
          "type" in w.eq_predicate.rhs
            ? this.text(crate, w.eq_predicate.rhs.type)
            : (w.eq_predicate.rhs.constant.value ?? w.eq_predicate.rhs.constant.expr);
        out.push(`where ${lhs} = ${rhs}`);
      }
    }
    return out;
  }
}

export function abiText(abi: string | Record<string, unknown>): string | undefined {
  if (typeof abi === "string") {
    return abi === "Rust" ? undefined : abi;
  }
  const k = Object.keys(abi)[0];
  return k === undefined ? undefined : k.replace(/_/g, "-");
}

/* ------------------------------- structure ------------------------------ */

const RECEIVER_RE = /^(&(?:'\w+ )?(?:mut )?)?Self$/;

/** Structured signature of a `function` item. */
export function buildSignature(
  printer: TypePrinter,
  crate: RdCrate,
  item: RdItem,
  fn: Extract<RdInner, { function: unknown }>["function"],
): IntelSignature {
  const params: IntelParam[] = [];
  let receiver: IntelParam | undefined;
  const pdocs = paramDocs(item.docs);
  fn.sig.inputs.forEach(([name, t], i) => {
    const ref = printer.print(crate, t);
    const p: IntelParam = { name, type: ref };
    const d = pdocs.get(name);
    if (d !== undefined) {
      p.doc = d;
    }
    if (i === 0 && name === "self") {
      // `&self` / `&mut self` / `self` / `self: Box<Self>` (explicit forms keep their type)
      const m = RECEIVER_RE.exec(ref.text);
      receiver = m === null ? p : { name: `${m[1] ?? ""}self` };
      return;
    }
    params.push(p);
  });
  if (fn.sig.is_c_variadic) {
    params.push({ name: "...", variadic: true });
  }
  const returns: IntelParam[] = [];
  if (fn.sig.output !== null) {
    const r = printer.print(crate, fn.sig.output);
    if (r.text !== "()") {
      returns.push({ type: r });
    }
  }
  const modifiers: string[] = [];
  if (item.visibility === "public") {
    modifiers.push("pub");
  } else if (item.visibility === "crate") {
    modifiers.push("pub(crate)");
  } else if (typeof item.visibility === "object") {
    modifiers.push("pub(restricted)");
  }
  if (fn.header.is_const) {
    modifiers.push("const");
  }
  if (fn.header.is_async) {
    modifiers.push("async");
  }
  if (fn.header.is_unsafe) {
    modifiers.push("unsafe");
  }
  const abi = abiText(fn.header.abi);
  if (abi !== undefined) {
    modifiers.push(`extern "${abi}"`);
  }
  const typeParams = printer.typeParams(crate, fn.generics);
  return {
    keyword: "fn",
    ...(modifiers.length > 0 ? { modifiers } : {}),
    ...(receiver === undefined ? {} : { receiver }),
    ...(typeParams.length > 0 ? { typeParams } : {}),
    params,
    returns,
  };
}

/** `fn name(params) -> ret` text (the one-line fallback signature). */
export function signatureText(name: string, sig: IntelSignature): string {
  const p = (x: IntelParam): string =>
    x.variadic === true
      ? "..."
      : x.name === undefined
        ? (x.type?.text ?? "_")
        : x.type === undefined
          ? x.name
          : `${x.name}: ${x.type.text}`;
  const parts: string[] = [];
  if (sig.receiver !== undefined) {
    parts.push(
      sig.receiver.type === undefined
        ? (sig.receiver.name ?? "self")
        : `self: ${sig.receiver.type.text}`,
    );
  }
  for (const x of sig.params) {
    parts.push(p(x));
  }
  const mods = (sig.modifiers ?? []).filter((m) => m !== "pub(restricted)");
  const generics = (sig.typeParams ?? []).filter((t) => !t.startsWith("where "));
  const where = (sig.typeParams ?? []).filter((t) => t.startsWith("where "));
  let s = `${mods.length > 0 ? `${mods.join(" ")} ` : ""}fn ${name}${generics.length > 0 ? `<${generics.join(", ")}>` : ""}(${parts.join(", ")})`;
  if (sig.returns.length > 0) {
    s += ` -> ${sig.returns.map((r) => r.type?.text ?? "_").join(", ")}`;
  }
  if (where.length > 0) {
    s += ` where ${where.map((w) => w.slice("where ".length)).join(", ")}`;
  }
  return s;
}

export type MemberBuild = {
  member: IntelMember;
  entry: RdEntry;
};

/**
 * Type shape + members of a struct/enum/union/trait/type alias/primitive.
 * Members: fields/variants first, then inherent methods, then trait-impl
 * methods (exported first within each group); the join sorts + caps.
 * `memberTotal` is the TRUE count. `implements` = real trait impls (not
 * synthetic auto traits, not blanket impls).
 */
export function buildTypeInfo(
  table: RdTable,
  printer: TypePrinter,
  entry: RdEntry,
  memberSymbol: (e: RdEntry) => string | undefined,
  opts: { methodCap: number },
): IntelTypeInfo {
  const { crate, item } = entry;
  const json = crate.json;
  const tag = innerTag(item);
  const info: IntelTypeInfo = { shape: shapeOf(item), members: [] };
  const generics = (item.inner as Record<string, { generics?: RdGenerics }>)[tag]?.generics;
  if (generics !== undefined) {
    const tp = printer.typeParams(crate, generics);
    if (tp.length > 0) {
      info.typeParams = tp;
    }
  }
  const typePath = entry.path?.join("::") ?? "";
  const fields: IntelMember[] = [];
  const memberFor = (mid: RdId, key: string, kind: IntelMember["kind"]): IntelMember | undefined => {
    const m = json.index[String(mid)];
    if (m === undefined || m.name === null) {
      return undefined;
    }
    const e = table.byKey.get(key);
    const out: IntelMember = { name: m.name, kind };
    const mtag = innerTag(m);
    if (mtag === "struct_field") {
      out.type = printer.print(crate, (m.inner as { struct_field: RdType }).struct_field);
    } else if (mtag === "function") {
      const sig = buildSignature(printer, crate, m, (m.inner as Extract<RdInner, { function: unknown }>).function);
      out.sig = sig;
    } else if (mtag === "assoc_const") {
      out.type = printer.print(crate, (m.inner as { assoc_const: { type: RdType } }).assoc_const.type);
    } else if (mtag === "assoc_type") {
      const at = (m.inner as { assoc_type: { type: RdType | null } }).assoc_type;
      if (at.type !== null) {
        out.type = printer.print(crate, at.type);
      }
    } else if (mtag === "variant") {
      const vk = (m.inner as { variant: { kind: RdVariantKind } }).variant.kind;
      if (typeof vk === "object" && "tuple" in vk) {
        const texts: string[] = [];
        for (const fid of vk.tuple) {
          const f = fid === null ? undefined : json.index[String(fid)];
          if (f !== undefined && innerTag(f) === "struct_field") {
            texts.push(printer.print(crate, (f.inner as { struct_field: RdType }).struct_field).text);
          }
        }
        out.sigText = `${m.name}(${texts.join(", ")})`;
      } else if (typeof vk === "object" && "struct" in vk) {
        const names: string[] = [];
        for (const fid of vk.struct.fields) {
          const f = json.index[String(fid)];
          if (f?.name !== null && f?.name !== undefined) {
            names.push(f.name);
          }
        }
        out.sigText = `${m.name} { ${names.join(", ")} }`;
      }
    }
    const d = firstDocLine(m.docs);
    if (d !== undefined) {
      out.doc = d;
    }
    if (e !== undefined) {
      const sym = memberSymbol(e);
      if (sym !== undefined) {
        out.symbol = sym;
      }
    }
    out.exported = m.visibility === "public" || (mtag === "variant" && item.visibility === "public") || (m.visibility === "default" && e?.traitPath !== undefined && item.visibility === "public");
    return out;
  };
  if (tag === "struct") {
    const k = (item.inner as { struct: { kind: RdStructKind } }).struct.kind;
    const ids = typeof k === "object" && "plain" in k ? k.plain.fields : typeof k === "object" && "tuple" in k ? k.tuple.filter((x): x is number => x !== null) : [];
    for (const fid of ids) {
      const f = json.index[String(fid)];
      if (f?.name === null || f === undefined) {
        continue;
      }
      const m = memberFor(fid, `F:${typePath}::${f.name}`, "field");
      if (m !== undefined) {
        fields.push(m);
      }
    }
    if (typeof k === "object" && "tuple" in k && k.tuple.length === 1 && fields.length === 1) {
      const only = fields[0];
      if (only?.type !== undefined) {
        info.underlying = only.type; // newtype
      }
    }
  } else if (tag === "union") {
    for (const fid of (item.inner as { union: { fields: RdId[] } }).union.fields) {
      const f = json.index[String(fid)];
      if (f?.name === null || f === undefined) {
        continue;
      }
      const m = memberFor(fid, `F:${typePath}::${f.name}`, "field");
      if (m !== undefined) {
        fields.push(m);
      }
    }
  } else if (tag === "enum") {
    for (const vid of (item.inner as { enum: { variants: RdId[] } }).enum.variants) {
      const v = json.index[String(vid)];
      if (v?.name === null || v === undefined) {
        continue;
      }
      const m = memberFor(vid, `V:${typePath}::${v.name}`, "variant");
      if (m !== undefined) {
        fields.push(m);
      }
    }
  } else if (tag === "type_alias") {
    info.underlying = printer.print(crate, (item.inner as { type_alias: { type: RdType } }).type_alias.type);
  } else if (tag === "trait") {
    const tr = (item.inner as Extract<RdInner, { trait: unknown }>).trait;
    const ext: IntelTypeRef[] = [];
    for (const b of tr.bounds) {
      if ("trait_bound" in b) {
        ext.push(printer.printPath(crate, b.trait_bound.trait));
      }
    }
    if (ext.length > 0) {
      info.extends = ext;
    }
    for (const mid of tr.items) {
      const m = json.index[String(mid)];
      if (m?.name === null || m === undefined) {
        continue;
      }
      const mt = innerTag(m);
      const kind: IntelMember["kind"] = mt === "function" ? "method" : mt === "assoc_const" ? "constant" : "type";
      const mm = memberFor(mid, `M:${typePath}||${m.name}`, kind);
      if (mm !== undefined) {
        mm.exported = item.visibility === "public";
        fields.push(mm);
      }
    }
  }
  // impls: inherent first, then trait impls
  const implIds =
    tag === "struct" || tag === "enum" || tag === "union" || tag === "primitive"
      ? ((item.inner as Record<string, { impls?: RdId[] }>)[tag]?.impls ?? [])
      : [];
  const inherent: IntelMember[] = [];
  const viaTrait: IntelMember[] = [];
  const implementsRefs: IntelTypeRef[] = [];
  const seenTrait = new Set<string>();
  for (const iid of implIds) {
    const impl = json.index[String(iid)];
    if (impl === undefined || innerTag(impl) !== "impl") {
      continue;
    }
    const im = (impl.inner as Extract<RdInner, { impl: unknown }>).impl;
    if (im.is_synthetic || im.blanket_impl !== null || im.is_negative) {
      continue;
    }
    if (im.trait !== null) {
      // impls of a crate-private trait (`core::slice::cmp::AlwaysApplicableOrd`)
      // are implementation detail, not something a learner can use
      const traitEntry = table.resolvePath(crate, im.trait.id);
      if (traitEntry !== undefined && !isPublic(traitEntry.item)) {
        continue;
      }
      const ref = printer.printPath(crate, im.trait);
      if (!seenTrait.has(ref.text)) {
        seenTrait.add(ref.text);
        implementsRefs.push(ref);
      }
    }
    const traitName = im.trait === null ? "" : bareName(im.trait.path);
    for (const mid of im.items) {
      const m = json.index[String(mid)];
      if (m?.name === null || m === undefined) {
        continue;
      }
      const mt = innerTag(m);
      const kind: IntelMember["kind"] = mt === "function" ? "method" : mt === "assoc_const" ? "constant" : "type";
      const mm = memberFor(mid, `M:${typePath}|${traitName}|${m.name}`, kind);
      if (mm === undefined) {
        continue;
      }
      if (im.trait === null) {
        inherent.push(mm);
      } else {
        // trait impl members are as visible as the trait + type
        mm.exported = item.visibility === "public";
        viaTrait.push(mm);
      }
    }
  }
  if (implementsRefs.length > 0) {
    implementsRefs.sort((a, b) => (a.text < b.text ? -1 : a.text > b.text ? 1 : 0));
    info.implements = implementsRefs.slice(0, 24);
  }
  const byExported = (a: IntelMember, b: IntelMember): number =>
    Number(b.exported === true) - Number(a.exported === true) || (a.name < b.name ? -1 : a.name > b.name ? 1 : 0);
  inherent.sort(byExported);
  viaTrait.sort(byExported);
  // dedupe trait-impl members by name (Clone::clone once, not per impl of a generic trait)
  const seenNames = new Set<string>(fields.map((m) => `${m.kind}:${m.name}`));
  const pushUnique = (list: IntelMember[], into: IntelMember[]): void => {
    for (const m of list) {
      const k = `${m.kind}:${m.name}`;
      if (seenNames.has(k)) {
        continue;
      }
      seenNames.add(k);
      into.push(m);
    }
  };
  const methods: IntelMember[] = [];
  pushUnique(inherent, methods);
  pushUnique(viaTrait, methods);
  const total = fields.length + methods.length;
  const room = Math.max(0, opts.methodCap - fields.length);
  info.members = [...fields, ...methods.slice(0, room)];
  if (total > info.members.length) {
    info.memberTotal = total;
  }
  return info;
}

/* ------------------------------ public paths ---------------------------- */

/**
 * Shortest PUBLIC path of every item reachable from the crate root through
 * public modules and `pub use` re-exports (BFS, deterministic order) — the
 * path rustdoc publishes pages under (`std::path::PathBuf`, not the defining
 * `std::path::PathBuf`; `std::collections::HashMap`, not `…::hash::map::HashMap`).
 * Returns id → public path (crate name first). Cross-crate `pub use` targets
 * (`std` re-exporting `core::option::Option`) map by the TARGET crate name +
 * the re-exported name, recorded under `external` as `<crate>::<path>` → path.
 */
export function publicPaths(crate: RdCrate): {
  own: Map<RdId, string[]>;
  /** key `<crateName>::<defining path>` for items of OTHER crates re-exported here */
  external: Map<string, string[]>;
} {
  const { json } = crate;
  const own = new Map<RdId, string[]>();
  const external = new Map<string, string[]>();
  const queue: { id: RdId; path: string[] }[] = [{ id: json.root, path: [crate.name] }];
  const seen = new Set<RdId>([json.root]);
  const enqueueModule = (id: RdId, path: string[]): void => {
    if (!seen.has(id)) {
      seen.add(id);
      queue.push({ id, path });
    }
  };
  /** a `pub use` item: names its target under the current module */
  const visitUse = (child: RdItem, curPath: string[]): void => {
    const u = (child.inner as Extract<RdInner, { use: unknown }>).use;
    if (child.visibility !== "public" || u.id === null) {
      return;
    }
    const sum = json.paths[String(u.id)];
    const target = json.index[String(u.id)];
    if (u.is_glob) {
      // glob re-export of a module: its items become children here
      if (target !== undefined && innerTag(target) === "module") {
        enqueueModule(u.id, curPath);
      }
      return;
    }
    const path = [...curPath, u.name];
    if (target !== undefined) {
      if (!own.has(u.id)) {
        own.set(u.id, path);
      }
      if (innerTag(target) === "module") {
        enqueueModule(u.id, path);
      }
      return;
    }
    const ec = sum === undefined ? undefined : json.external_crates[String(sum.crate_id)]?.name;
    if (sum !== undefined && ec !== undefined && !external.has(sum.path.join("::"))) {
      external.set(sum.path.join("::"), path);
    }
  };
  while (queue.length > 0) {
    const cur = queue.shift();
    if (cur === undefined) {
      break;
    }
    const mod = json.index[String(cur.id)];
    if (mod === undefined || innerTag(mod) !== "module") {
      continue;
    }
    for (const childId of (mod.inner as Extract<RdInner, { module: unknown }>).module.items) {
      const child = json.index[String(childId)];
      if (child === undefined) {
        continue;
      }
      if (innerTag(child) === "use") {
        visitUse(child, cur.path);
        continue;
      }
      if (child.visibility !== "public" || child.name === null) {
        continue;
      }
      const path = [...cur.path, child.name];
      if (!own.has(childId)) {
        own.set(childId, path);
      }
      if (innerTag(child) === "module") {
        enqueueModule(childId, path);
      }
    }
  }
  return { own, external };
}

/** rustdoc page + anchor for an entry under `base` (`https://docs.rs/x/1.0/x/`
 *  or `https://doc.rust-lang.org/nightly/std/`) given the item's PUBLIC path
 *  (crate first). Returns undefined for items without a page. */
export function docUrl(base: string, entry: RdEntry, publicPath: string[] | undefined): string | undefined {
  const tag = innerTag(entry.item);
  // `base` ends at the version (`https://docs.rs/anyhow/1.0.100/`,
  // `https://doc.rust-lang.org/nightly/`); the crate name is the first
  // path segment of every page (`…/anyhow/type.Result.html`,
  // `…/std/path/struct.PathBuf.html`)
  const page = (p: string[], kindWord: string): string => {
    const dirs = p.slice(0, -1);
    const name = p[p.length - 1] ?? "";
    return `${base}${dirs.length > 0 ? `${dirs.join("/")}/` : ""}${kindWord}.${name}.html`;
  };
  const typeWord = (e: RdEntry): string => {
    switch (innerTag(e.item)) {
      case "enum":
        return "enum";
      case "trait":
        return "trait";
      case "trait_alias":
        return "traitalias";
      case "type_alias":
        return "type";
      case "union":
        return "union";
      case "primitive":
        return "primitive";
      default:
        return "struct";
    }
  };
  if (entry.parent !== undefined) {
    // members: the owner's page + an anchor
    const owner = entry.parent;
    const ownerPath = publicPath ?? owner.path;
    if (ownerPath === undefined) {
      return undefined;
    }
    const ownerPage = page(ownerPath, typeWord(owner));
    const name = entry.item.name ?? "";
    switch (tag) {
      case "variant":
        return `${ownerPage}#variant.${name}`;
      case "struct_field":
        return owner.parent === undefined
          ? `${ownerPage}#structfield.${name}`
          : `${page(owner.parent.path ?? ownerPath, typeWord(owner.parent))}#variant.${owner.item.name ?? ""}.field.${name}`;
      case "function":
        return `${ownerPage}#${innerTag(owner.item) === "trait" && entry.traitPath === undefined ? "tymethod" : "method"}.${name}`;
      case "assoc_const":
        return `${ownerPage}#associatedconstant.${name}`;
      case "assoc_type":
        return `${ownerPage}#associatedtype.${name}`;
      default:
        return ownerPage;
    }
  }
  const p = publicPath ?? entry.path;
  if (p === undefined) {
    return undefined;
  }
  switch (tag) {
    case "module":
      return `${base}${p.join("/")}/index.html`;
    case "function":
      return page(p, "fn");
    case "constant":
      return page(p, "constant");
    case "static":
      return page(p, "static");
    case "macro":
      return page(p, "macro");
    case "proc_macro": {
      const k = (entry.item.inner as { proc_macro: { kind: string } }).proc_macro.kind;
      return page(p, k === "derive" ? "derive" : k === "attr" ? "attr" : "macro");
    }
    case "struct":
    case "enum":
    case "trait":
    case "trait_alias":
    case "type_alias":
    case "union":
    case "primitive":
      return page(p, typeWord(entry));
    default:
      return undefined;
  }
}
