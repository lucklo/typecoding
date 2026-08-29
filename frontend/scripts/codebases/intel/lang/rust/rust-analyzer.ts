// SPDX-License-Identifier: AGPL-3.0-only
/**
 * rust-analyzer side of the Rust source set: the `rust-analyzer scip` index
 * over the work copy (workspace + `cargo vendor --locked` dependencies as
 * documents) is the source of RESOLUTION — every identifier occurrence,
 * locals/params with inferred types, enclosing ranges, one-line signature
 * strings — exactly as round 1 (`feat/context-panel-rs`) established it.
 *
 * This module holds the pure symbol-string helpers and the index passes;
 * `rustintel.ts` runs the processes and joins with rustdoc JSON.
 *
 * Symbol forms rust-analyzer emits (verified on ripgrep):
 *   rust-analyzer cargo ripgrep 15.1.0 search/Config#preprocessor.        field
 *   rust-analyzer cargo ripgrep 15.1.0 search/impl#[Config][Clone]clone(). trait impl method
 *   rust-analyzer cargo grep-searcher 0.1.16 searcher/impl#[Searcher]new(). inherent method
 *   rust-analyzer cargo core https://github.com/rust-lang/rust/library/core option/Option#Some#  variant
 *   rust-analyzer cargo core https://github.com/rust-lang/rust/library/core iter/traits/iterator/Iterator#nth().  trait item
 *   rust-analyzer cargo std https://github.com/rust-lang/rust/library/std macros/eprintln!  macro
 *   rust-analyzer cargo core https://github.com/rust-lang/rust/library/core clone/Clone:  derive macro
 *   rust-analyzer cargo grep-searcher 0.1.16 crate/                       crate root module
 */
import type { CodeIntelKind } from "@monkeytype/schemas/codebases";
import {
  parseScipSymbol,
  type ParsedScipSymbol,
  type ScipDocument,
  type ScipPrintIndex,
  type ScipSymbolInformation,
} from "../../scip";
import type { IntelFileRecords } from "../../types";

export const LANG_CRATE_URL = "https://github.com/rust-lang/rust/library/";

export type NonLocal = Exclude<ParsedScipSymbol, { local: true }>;

export function isLangCrate(sym: NonLocal): boolean {
  return sym.version.startsWith(LANG_CRATE_URL);
}

/** `Vec<T>` → `Vec`, `PartialEq<Self>` → `PartialEq`, `[T]` → `[T]` */
export function bareTypeName(name: string): string {
  const m = /^([A-Za-z_][A-Za-z0-9_]*)/.exec(name.trim());
  return m?.[1] ?? name;
}

/** Module chain (`crate` root dropped): ["io", "stdio"]. */
export function rustModules(sym: NonLocal): string[] {
  return sym.descriptors
    .filter((d) => d.kind === "namespace")
    .map((d) => d.name)
    .filter((n) => n !== "crate");
}

export type RustTail = {
  container?: string;
  /** the impl's self type as rust-analyzer wrote it (`Vec<T>`, `[T]`) */
  containerText?: string;
  trait?: string;
  traitText?: string;
  name: string;
  last:
    | "type"
    | "method"
    | "term"
    | "macro"
    | "meta"
    | "namespace"
    | "parameter"
    | "typeParameter";
  variantOf?: string;
};

export function rustTail(sym: NonLocal): RustTail {
  const ds = sym.descriptors.filter((d) => d.kind !== "namespace");
  const last = ds[ds.length - 1];
  if (last === undefined) {
    return {
      name: sym.descriptors[sym.descriptors.length - 1]?.name ?? "",
      last: "namespace",
    };
  }
  const out: RustTail = { name: last.name, last: last.kind };
  const first = ds[0];
  if (first !== undefined && first.kind === "type" && first.name === "impl") {
    const params = ds.filter((d) => d.kind === "typeParameter");
    const t = params[0];
    if (t !== undefined) {
      out.container = bareTypeName(t.name);
      out.containerText = t.name;
    }
    const tr = params[1];
    if (tr !== undefined) {
      out.trait = bareTypeName(tr.name);
      out.traitText = tr.name;
    }
    return out;
  }
  if (ds.length >= 2) {
    const prev = ds[ds.length - 2];
    if (
      prev !== undefined &&
      prev.kind === "type" &&
      last.kind !== "typeParameter" &&
      last.kind !== "parameter"
    ) {
      out.container = prev.name;
      if (last.kind === "type") {
        out.variantOf = prev.name;
      }
    }
  }
  return out;
}

/** Rust-style qualified name: `std::path::PathBuf`, `Config::clone`. */
export function rustQualifiedName(sym: NonLocal, withCrate: boolean): string | undefined {
  const tail = rustTail(sym);
  if (tail.last === "parameter" || tail.last === "typeParameter") {
    return undefined;
  }
  const parts: string[] = [];
  if (withCrate) {
    parts.push(sym.packageName.replace(/-/g, "_"));
  }
  parts.push(...rustModules(sym));
  if (tail.container !== undefined) {
    if (tail.last === "namespace") {
      return undefined;
    }
    const member = [tail.container, tail.name];
    return withCrate ? [...parts, ...member].join("::") : member.join("::");
  }
  if (tail.last === "namespace") {
    return parts.length > 1 ? parts.join("::") : undefined;
  }
  parts.push(tail.name);
  return parts.length > 1 ? parts.join("::") : undefined;
}

/* --------------------------- rustdoc join keys --------------------------- */

export type RaJoinKeys = {
  /** exact keys in priority order */
  keys: string[];
  /** `N:<crate>:<cls>:<name>` fallback (only used when unique) */
  nameKey?: string;
  crate: string;
};

/**
 * Join keys of a rust-analyzer symbol in the rustdoc table's vocabulary
 * (see rustdoc.ts header). The rustdoc crate name is the package name with
 * `-` → `_`; `libName` overrides it for packages whose lib target is named
 * differently (`ripgrep` → `rg`).
 */
export function raJoinKeys(sym: NonLocal, libName: (pkg: string) => string): RaJoinKeys | undefined {
  const crate = libName(sym.packageName);
  const mods = rustModules(sym);
  const tail = rustTail(sym);
  const p = (xs: string[]): string => [crate, ...xs].join("::");
  const keys: string[] = [];
  let nameKey: string | undefined;
  switch (tail.last) {
    case "namespace":
      keys.push(`P:M:${p(mods)}`);
      break;
    case "macro":
      keys.push(`P:X:${p([...mods, tail.name])}`, `P:X:${p([tail.name])}`);
      nameKey = `N:${crate}:X:${tail.name}`;
      break;
    case "meta":
      keys.push(`P:X:${p([...mods, tail.name])}`, `P:X:${p([tail.name])}`);
      nameKey = `N:${crate}:X:${tail.name}`;
      break;
    case "type":
      if (tail.variantOf !== undefined) {
        keys.push(`V:${p([...mods, tail.variantOf, tail.name])}`);
        nameKey = `N:${crate}:T:${tail.name}`;
      } else if (tail.container !== undefined) {
        // associated type of an impl / trait
        keys.push(`M:${p([...mods, tail.container])}|${tail.trait ?? ""}|${tail.name}`);
        keys.push(`M:${p([...mods, tail.container])}||${tail.name}`);
      } else {
        keys.push(`P:T:${p([...mods, tail.name])}`);
        nameKey = `N:${crate}:T:${tail.name}`;
      }
      break;
    case "method":
      if (tail.container === undefined) {
        keys.push(`P:F:${p([...mods, tail.name])}`);
        nameKey = `N:${crate}:F:${tail.name}`;
      } else {
        keys.push(`M:${p([...mods, tail.container])}|${tail.trait ?? ""}|${tail.name}`);
        if (tail.trait !== undefined) {
          // derive/macro impls may live next to the type while the RA module differs
          keys.push(`M:${p([...mods, tail.container])}||${tail.name}`);
        }
      }
      break;
    case "term":
      if (tail.container === undefined) {
        keys.push(`P:V:${p([...mods, tail.name])}`);
        nameKey = `N:${crate}:V:${tail.name}`;
      } else {
        keys.push(`F:${p([...mods, tail.container, tail.name])}`);
        keys.push(`M:${p([...mods, tail.container])}|${tail.trait ?? ""}|${tail.name}`);
      }
      break;
    default:
      return undefined;
  }
  return { keys, ...(nameKey === undefined ? {} : { nameKey }), crate };
}

/* ------------------------------ index passes ---------------------------- */

/** Workspace crates = packages with a definition in a non-vendor document. */
export function workspaceCrates(index: ScipPrintIndex): Set<string> {
  const out = new Set<string>();
  for (const d of index.documents ?? []) {
    if (d.relativePath.startsWith("vendor/")) {
      continue;
    }
    for (const o of d.occurrences ?? []) {
      if (((o.symbolRoles ?? 0) & 1) === 0 || o.symbol.startsWith("local ")) {
        continue;
      }
      const s = parseScipSymbol(o.symbol);
      if (!s.local) {
        out.add(s.packageName);
      }
    }
  }
  return out;
}

const IDENT_RE = /^(?:r#)?[A-Za-z_][A-Za-z0-9_]*$/;

/**
 * rust-analyzer also emits occurrences for operator tokens (`+=` →
 * `AddAssign::add_assign`, `?` → `Try::branch`, `[`/`]` → `Index::index`) and,
 * inside macro-generated code, ranges that do not map back to the
 * identifier. Keep an occurrence only when the source slice is an identifier
 * AND names the symbol (descriptor name; display name for locals). Pure.
 */
export function keepIdentifierOccurrences(
  index: ScipPrintIndex,
  readSource: (rel: string) => string | undefined,
): { index: ScipPrintIndex; dropped: number; kept: number } {
  let dropped = 0;
  let kept = 0;
  const documents = (index.documents ?? []).map((d): ScipDocument => {
    const source = readSource(d.relativePath);
    if (source === undefined) {
      return d;
    }
    const lines = source.split("\n");
    const localNames = new Map<string, string>();
    for (const s of d.symbols ?? []) {
      if (s.symbol.startsWith("local ") && s.displayName !== undefined) {
        localNames.set(s.symbol, s.displayName);
      }
    }
    const occurrences = (d.occurrences ?? []).filter((o) => {
      const r = o.range;
      if (r.length === 4) {
        return true; // multi-line: the importer drops + counts it
      }
      const line = lines[r[0] ?? -1];
      const slice = line === undefined ? "" : line.slice(r[1] ?? 0, r[2] ?? 0);
      let ok = IDENT_RE.test(slice);
      if (ok) {
        const bare = slice.replace(/^r#/, "");
        if (o.symbol.startsWith("local ")) {
          const n = localNames.get(o.symbol);
          ok = n === undefined || n === slice || n === bare;
        } else {
          const sym = parseScipSymbol(o.symbol);
          const n = sym.local ? "" : (sym.descriptors[sym.descriptors.length - 1]?.name ?? "");
          ok = n.length === 0 || n === slice || n === bare;
        }
      }
      if (ok) {
        kept++;
      } else {
        dropped++;
      }
      return ok;
    });
    return { ...d, occurrences };
  });
  return { index: { ...index, documents }, dropped, kept };
}

/**
 * Derive- and macro-generated impl methods (`impl#[Config][Clone]clone().`)
 * have no source definition and no SymbolInformation. When such an
 * occurrence is not otherwise known and exactly one trait of that name is
 * known, rewrite it to the trait's own method (`clone/Clone#clone().`) — the
 * hover an IDE shows. Pure; returns a copy + counts.
 */
export function remapGeneratedImpls(
  index: ScipPrintIndex,
  known: (symbol: string) => boolean,
  traitByName: Map<string, string>,
): { index: ScipPrintIndex; remapped: number; unresolved: number } {
  let remapped = 0;
  let unresolved = 0;
  const cache = new Map<string, string | undefined>();
  const target = (raw: string): string | undefined => {
    if (cache.has(raw)) {
      return cache.get(raw);
    }
    let out: string | undefined;
    if (!raw.startsWith("local ") && !known(raw)) {
      const sym = parseScipSymbol(raw);
      if (!sym.local) {
        const tail = rustTail(sym);
        if (tail.last === "method" && tail.trait !== undefined) {
          const trait = traitByName.get(tail.trait);
          if (trait !== undefined && trait.endsWith("#")) {
            const candidate = `${trait}${tail.name}().`;
            if (known(candidate)) {
              out = candidate;
            }
          }
        }
      }
    }
    cache.set(raw, out);
    return out;
  };
  const documents = (index.documents ?? []).map((d): ScipDocument => {
    if (d.relativePath.startsWith("vendor/")) {
      return d;
    }
    return {
      ...d,
      occurrences: (d.occurrences ?? []).map((o) => {
        const t = target(o.symbol);
        if (t === undefined) {
          if (!o.symbol.startsWith("local ") && !known(o.symbol) && ((o.symbolRoles ?? 0) & 1) === 0) {
            unresolved++;
          }
          return o;
        }
        remapped++;
        return { ...o, symbol: t };
      }),
    };
  });
  return { index: { ...index, documents }, remapped, unresolved };
}

const ENCLOSING_KINDS = new Set<CodeIntelKind>([
  "function",
  "method",
  "struct",
  "enum",
  "interface",
  "type",
  "class",
  "module",
]);

/**
 * Post-import refinement (pure): `call` only when the identifier is followed
 * by `(` / `::<` / `!` in the source (functions, methods AND tuple-variant
 * constructors), enclosing ranges limited to item-like kinds.
 */
export function refineRoles(records: Map<string, IntelFileRecords>, readSource: (rel: string) => string | undefined): void {
  for (const [rel, rec] of records) {
    const source = readSource(rel);
    const lines = source === undefined ? [] : source.split("\n");
    for (const occ of rec.occurrences) {
      const sym = rec.symbols.get(occ.symbolId);
      if (sym === undefined) {
        continue;
      }
      const text = lines[occ.line] ?? "";
      const after = text.slice(occ.col + occ.length).replace(/^\s+/, "");
      const called = after.startsWith("(") || after.startsWith("::<") || after.startsWith("!");
      if (occ.role === "call" && !called) {
        occ.role = "ref";
      } else if (occ.role === "ref" && called && sym.kind === "constant" && sym.id.endsWith("#")) {
        occ.role = "call"; // `Some(x)` — tuple-variant constructor
      }
    }
    if (rec.enclosing !== undefined) {
      rec.enclosing = rec.enclosing.filter((e) => {
        const k = rec.symbols.get(e.symbolId)?.kind;
        return k !== undefined && ENCLOSING_KINDS.has(k) && e.endLine > e.line;
      });
      if (rec.enclosing.length === 0) {
        delete rec.enclosing;
      }
    }
  }
}

/** `let config: Config` / `config: Config` / `self: &Foo` / `mut x: usize` →
 *  the declared type text of a local/param hover, if the hover has one. */
export function localTypeText(info: ScipSymbolInformation | undefined): string | undefined {
  const t = info?.signatureDocumentation?.text?.trim();
  if (t === undefined) {
    return undefined;
  }
  const m = /^(?:let\s+)?(?:mut\s+)?(?:ref\s+)?(?:r#)?[A-Za-z_]\w*\s*:\s*([\s\S]+)$/.exec(t);
  if (m?.[1] === undefined) {
    return undefined;
  }
  return m[1].replace(/\s+/g, " ").trim();
}

/** `pub(crate) struct Config` / `pub fn x()` → visibility → exported. */
export function exportedFromSignature(sig: string | undefined): boolean | undefined {
  if (sig === undefined) {
    return undefined;
  }
  if (/^pub\b(?!\()/.test(sig)) {
    return true;
  }
  if (/^(pub\(|fn |struct |enum |trait |type |const |static |mod |union |macro_rules)/.test(sig)) {
    return false;
  }
  return undefined;
}

export const RUST_KEYWORD_TYPES = new Set([
  "mut",
  "dyn",
  "impl",
  "for",
  "fn",
  "as",
  "const",
  "unsafe",
  "extern",
  "Self",
  "self",
  "where",
  "ref",
]);

/* ------------------------- fallback rustdoc URLs ------------------------- */

const PRIMITIVES = new Set([
  "bool", "char", "str", "u8", "u16", "u32", "u64", "u128", "usize", "i8", "i16", "i32", "i64", "i128", "isize",
  "f32", "f64", "unit", "never", "slice", "array", "tuple", "pointer", "reference", "fn",
]);

/**
 * rustdoc URL from the DEFINING module chain (round 1) — used only for
 * stdlib/external symbols rustdoc JSON could not be joined to (private
 * re-export chains give pages rustdoc does not publish; documented).
 */
export function fallbackDocUrl(
  base: string,
  sym: NonLocal,
  kind: CodeIntelKind,
  kindOfType: (typeName: string) => CodeIntelKind | undefined,
): string | undefined {
  const mods = rustModules(sym);
  const tail = rustTail(sym);
  const dir = mods.length > 0 ? `${mods.join("/")}/` : "";
  const prefix = (k: CodeIntelKind | undefined, name: string): string =>
    PRIMITIVES.has(name) ? "primitive" : k === "enum" ? "enum" : k === "interface" ? "trait" : k === "type" ? "type" : "struct";
  const typePage = (name: string): string => `${dir}${prefix(kindOfType(name), name)}.${name}.html`;
  switch (tail.last) {
    case "namespace":
      return `${base}${dir}index.html`;
    case "macro":
      return `${base}${dir}macro.${tail.name}.html`;
    case "meta":
      return sym.descriptors.some((d) => d.name === "builtin") ? undefined : `${base}${dir}derive.${tail.name}.html`;
    case "type":
      if (tail.variantOf !== undefined) {
        return `${base}${typePage(tail.variantOf)}#variant.${tail.name}`;
      }
      if (tail.container !== undefined) {
        return `${base}${typePage(tail.container)}#associatedtype.${tail.name}`;
      }
      return `${base}${dir}${prefix(kind, tail.name)}.${tail.name}.html`;
    case "method": {
      if (tail.container === undefined) {
        return `${base}${dir}fn.${tail.name}.html`;
      }
      const traitPage = kindOfType(tail.container) === "interface" && tail.trait === undefined;
      return `${base}${typePage(tail.container)}#${traitPage ? "tymethod" : "method"}.${tail.name}`;
    }
    case "term": {
      if (tail.container === undefined) {
        return `${base}${dir}${kind === "variable" ? "static" : "constant"}.${tail.name}.html`;
      }
      return `${base}${typePage(tail.container)}#${kind === "constant" ? "associatedconstant" : "structfield"}.${tail.name}`;
    }
    default:
      return undefined;
  }
}

export function docsRsBase(crate: string, version: string): string {
  return `https://docs.rs/${crate}/${version}/${crate.replace(/-/g, "_")}/`;
}

export function stdDocBase(crate: string): string {
  return `https://doc.rust-lang.org/nightly/${crate}/`;
}
