// SPDX-License-Identifier: AGPL-3.0-only
import { mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import {
  exportedFromSignature,
  fallbackDocUrl,
  keepIdentifierOccurrences,
  localTypeText,
  raJoinKeys,
  remapGeneratedImpls,
  rustQualifiedName,
  rustTail,
  workspaceCrates,
} from "../../../scripts/codebases/intel/lang/rust/rust-analyzer";
import {
  buildSignature,
  buildTypeInfo,
  docLines,
  docUrl,
  loadRustdocCrate,
  paramDocs,
  publicPaths,
  RdTable,
  TypePrinter,
  type RdInner,
  type RdItem,
  type RdJson,
} from "../../../scripts/codebases/intel/lang/rust/rustdoc";
import { decodeScipIndex } from "../../../scripts/codebases/intel/lang/rust/scip-proto";
import {
  buildCrateMap,
  deserializeOutput,
  macroMemberOwner,
  nativeBuildExclusions,
  serializeOutput,
} from "../../../scripts/codebases/intel/lang/rust/rustintel";
import { parseScipSymbol, type ScipPrintIndex } from "../../../scripts/codebases/intel/scip";
import type { IntelFileRecords, IntelSymbol } from "../../../scripts/codebases/intel/types";

const STD = "rust-analyzer cargo std https://github.com/rust-lang/rust/library/std";
const CORE = "rust-analyzer cargo core https://github.com/rust-lang/rust/library/core";

function nonLocal(raw: string) {
  const s = parseScipSymbol(raw);
  if (s.local) throw new Error("local");
  return s;
}

/* ------------------------------ protobuf ------------------------------- */

function varint(n: number): number[] {
  const out: number[] = [];
  let v = n;
  while (v >= 0x80) {
    out.push((v & 0x7f) | 0x80);
    v = Math.floor(v / 128);
  }
  out.push(v);
  return out;
}
function bytesField(num: number, payload: number[]): number[] {
  return [...varint(num * 8 + 2), ...varint(payload.length), ...payload];
}
function strField(num: number, s: string): number[] {
  return bytesField(num, [...new TextEncoder().encode(s)]);
}
function intField(num: number, n: number): number[] {
  return [...varint(num * 8), ...varint(n)];
}

describe("rust-intel — scip protobuf decoder", () => {
  it("decodes an Index with a document, packed ranges, symbol information and metadata", () => {
    const occ = [
      ...bytesField(1, [...varint(3), ...varint(4), ...varint(10)]), // range packed
      ...strField(2, "rust-analyzer cargo rg 15.1.0 search/Config#"),
      ...intField(3, 1),
      ...bytesField(7, [...varint(3), ...varint(0), ...varint(9), ...varint(1)]),
    ];
    const sigDoc = [...strField(4, "rust"), ...strField(5, "pub struct Config")];
    const info = [
      ...strField(1, "rust-analyzer cargo rg 15.1.0 search/Config#"),
      ...strField(3, "doc line"),
      ...intField(5, 49),
      ...strField(6, "Config"),
      ...bytesField(7, sigDoc),
      ...bytesField(4, [...strField(1, "x"), ...intField(3, 1)]),
    ];
    const doc = [
      ...strField(1, "crates/core/search.rs"),
      ...bytesField(2, occ),
      ...bytesField(3, info),
      ...strField(4, "rust"),
      ...intField(6, 1),
    ];
    const meta = [...bytesField(2, [...strField(1, "rust-analyzer"), ...strField(2, "1.0")]), ...strField(3, "file:///x")];
    const index = [...bytesField(1, meta), ...bytesField(2, doc)];
    const out = decodeScipIndex(new Uint8Array(index));
    expect(out.metadata).toEqual({ toolInfo: { name: "rust-analyzer", version: "1.0" }, projectRoot: "file:///x" });
    const d = out.documents?.[0];
    expect(d?.relativePath).toBe("crates/core/search.rs");
    expect(d?.positionEncoding).toBe(1);
    expect(d?.occurrences?.[0]).toEqual({
      range: [3, 4, 10],
      symbol: "rust-analyzer cargo rg 15.1.0 search/Config#",
      symbolRoles: 1,
      enclosingRange: [3, 0, 9, 1],
    });
    expect(d?.symbols?.[0]).toEqual({
      symbol: "rust-analyzer cargo rg 15.1.0 search/Config#",
      documentation: ["doc line"],
      kind: 49,
      displayName: "Config",
      signatureDocumentation: { language: "rust", text: "pub struct Config" },
      relationships: [{ symbol: "x", isImplementation: true }],
    });
  });
});

/* ------------------------- rust-analyzer helpers ------------------------ */

describe("rust-intel — rust-analyzer symbol helpers", () => {
  it("folds impl blocks and variants", () => {
    expect(rustTail(nonLocal("rust-analyzer cargo ripgrep 15.1.0 search/impl#[Config][Clone]clone()."))).toMatchObject({
      name: "clone",
      last: "method",
      container: "Config",
      trait: "Clone",
    });
    expect(rustTail(nonLocal(`${CORE} cmp/impls/impl#[usize][\`PartialEq<Self>\`]eq().`))).toMatchObject({
      container: "usize",
      trait: "PartialEq",
      traitText: "PartialEq<Self>",
    });
    expect(rustTail(nonLocal(`${CORE} option/Option#Some#`))).toMatchObject({ variantOf: "Option", name: "Some" });
  });

  it("builds qualified names and join keys", () => {
    expect(rustQualifiedName(nonLocal(`${STD} path/PathBuf#`), true)).toBe("std::path::PathBuf");
    expect(rustQualifiedName(nonLocal("rust-analyzer cargo ripgrep 15.1.0 search/impl#[SearchWorkerBuilder]new()."), false)).toBe("SearchWorkerBuilder::new");
    const lib = (p: string): string => (p === "ripgrep" ? "rg" : p.replace(/-/g, "_"));
    expect(raJoinKeys(nonLocal(`${STD} path/PathBuf#`), lib)?.keys).toEqual(["P:T:std::path::PathBuf"]);
    expect(raJoinKeys(nonLocal("rust-analyzer cargo ripgrep 15.1.0 search/impl#[Config][Clone]clone()."), lib)?.keys).toEqual([
      "M:rg::search::Config|Clone|clone",
      "M:rg::search::Config||clone",
    ]);
    expect(raJoinKeys(nonLocal("rust-analyzer cargo grep-cli 0.1.12 decompress/resolve_binary()."), lib)).toMatchObject({
      keys: ["P:F:grep_cli::decompress::resolve_binary"],
      nameKey: "N:grep_cli:F:resolve_binary",
    });
    expect(raJoinKeys(nonLocal(`${CORE} option/Option#Some#`), lib)?.keys).toEqual(["V:core::option::Option::Some"]);
    expect(raJoinKeys(nonLocal("rust-analyzer cargo ripgrep 15.1.0 search/Config#preprocessor."), lib)?.keys[0]).toBe("F:rg::search::Config::preprocessor");
    expect(raJoinKeys(nonLocal(`${STD} macros/eprintln!`), lib)?.keys).toEqual(["P:X:std::macros::eprintln", "P:X:std::eprintln"]);
  });

  it("reads local hover types and visibility", () => {
    expect(localTypeText({ symbol: "local 1", signatureDocumentation: { text: "let config: Config" } })).toBe("Config");
    expect(localTypeText({ symbol: "local 2", signatureDocumentation: { text: "self: &mut SearchWorkerBuilder" } })).toBe("&mut SearchWorkerBuilder");
    expect(localTypeText({ symbol: "local 3", signatureDocumentation: { text: "mut x: Option<PathBuf>" } })).toBe("Option<PathBuf>");
    expect(localTypeText({ symbol: "local 4", signatureDocumentation: { text: "fn main()" } })).toBeUndefined();
    expect(exportedFromSignature("pub fn x()")).toBe(true);
    expect(exportedFromSignature("pub(crate) struct Config")).toBe(false);
    expect(exportedFromSignature("fn x()")).toBe(false);
    expect(exportedFromSignature("let x: u8")).toBeUndefined();
  });

  it("keeps identifier occurrences, remaps derive impls, finds workspace crates", () => {
    const index: ScipPrintIndex = {
      documents: [
        {
          relativePath: "src/lib.rs",
          occurrences: [
            { range: [0, 11, 17], symbol: "rust-analyzer cargo rg 15.1.0 search/Config#", symbolRoles: 1 },
            { range: [1, 2, 4], symbol: `${CORE} ops/impl#[usize][AddAssign]add_assign().` },
            { range: [2, 0, 5], symbol: "rust-analyzer cargo rg 15.1.0 search/impl#[Config][Clone]clone()." },
          ],
          symbols: [],
        },
      ],
    };
    const src = "pub struct Config;\nx += 1;\nclone();";
    const kept = keepIdentifierOccurrences(index, () => src);
    expect(kept.kept).toBe(2);
    expect(kept.dropped).toBe(1);
    const traits = new Map([["Clone", `${CORE} clone/Clone#`]]);
    const known = (s: string): boolean => s === `${CORE} clone/Clone#clone().`;
    const remapped = remapGeneratedImpls(kept.index, known, traits);
    expect(remapped.remapped).toBe(1);
    expect(remapped.index.documents?.[0]?.occurrences?.[1]?.symbol).toBe(`${CORE} clone/Clone#clone().`);
    expect([...workspaceCrates(index)]).toEqual(["rg"]);
  });

  it("derives fallback doc URLs", () => {
    const kinds = (n: string) => (n === "Option" ? "enum" : n === "Clone" ? "interface" : undefined);
    expect(fallbackDocUrl("https://doc.rust-lang.org/nightly/core/", nonLocal(`${CORE} option/Option#Some#`), "constant", kinds)).toBe(
      "https://doc.rust-lang.org/nightly/core/option/enum.Option.html#variant.Some",
    );
    expect(fallbackDocUrl("https://doc.rust-lang.org/nightly/core/", nonLocal(`${CORE} clone/Clone#clone().`), "method", kinds)).toBe(
      "https://doc.rust-lang.org/nightly/core/clone/trait.Clone.html#tymethod.clone",
    );
  });
});

/* -------------------------------- rustdoc ------------------------------- */

function item(id: number, name: string | null, inner: RdInner, extra: Partial<RdItem> = {}): RdItem {
  return {
    id,
    crate_id: 0,
    name,
    span: { filename: "src/lib.rs", begin: [id, 1], end: [id, 2] },
    visibility: "public",
    docs: null,
    links: {},
    attrs: [],
    deprecation: null,
    inner,
    ...extra,
  };
}

/** A tiny crate `demo`: struct Config { preprocessor: Option<PathBuf> } with
 *  `impl Config { fn new(&self, yes: bool) -> Config }`, `impl Clone for Config`,
 *  trait Sink { fn write(&mut self) }, `pub use inner::Hidden` re-export, a fn with
 *  generics + where clause and an `# Arguments` section. `Option`/`PathBuf`/`Clone`
 *  are external (crate 1 = core, 2 = std). */
function demoJson(): RdJson {
  const idx: Record<string, RdItem> = {};
  const put = (it: RdItem): void => {
    idx[String(it.id)] = it;
  };
  put(item(0, "demo", { module: { is_crate: true, items: [1, 3, 5, 6, 8, 20, 30, 40], is_stripped: false } }));
  put(
    item(1, "Config", { struct: { kind: { plain: { fields: [2], has_stripped_fields: false } }, generics: { params: [], where_predicates: [] }, impls: [3, 6] } }, {
      docs: "Configuration of a search.\n\nMore.",
    }),
  );
  put(
    item(2, "preprocessor", {
      struct_field: {
        resolved_path: { path: "Option", id: 100, args: { angle_bracketed: { args: [{ type: { resolved_path: { path: "PathBuf", id: 101, args: null } } }], constraints: [] } } },
      },
    }),
  );
  put(
    item(3, null, {
      impl: {
        is_unsafe: false,
        generics: { params: [], where_predicates: [] },
        provided_trait_methods: [],
        trait: null,
        for: { resolved_path: { path: "Config", id: 1, args: null } },
        items: [4],
        is_negative: false,
        is_synthetic: false,
        blanket_impl: null,
      },
    }),
  );
  put(
    item(4, "new", {
      function: {
        sig: {
          inputs: [
            ["self", { borrowed_ref: { lifetime: null, is_mutable: false, type: { generic: "Self" } } }],
            ["yes", { primitive: "bool" }],
          ],
          output: { resolved_path: { path: "Config", id: 1, args: null } },
          is_c_variadic: false,
        },
        generics: { params: [], where_predicates: [] },
        header: { is_const: false, is_unsafe: false, is_async: false, abi: "Rust" },
        has_body: true,
      },
    }, { docs: "Builds one.\n\n# Arguments\n\n* `yes` - whether to enable it\n" }),
  );
  put(item(5, "inner", { module: { is_crate: false, items: [7], is_stripped: false } }, { visibility: "default" }));
  put(
    item(6, null, {
      impl: {
        is_unsafe: false,
        generics: { params: [], where_predicates: [] },
        provided_trait_methods: [],
        trait: { path: "Clone", id: 102, args: null },
        for: { resolved_path: { path: "Config", id: 1, args: null } },
        items: [9],
        is_negative: false,
        is_synthetic: false,
        blanket_impl: null,
      },
    }, { span: { filename: "src/lib.rs", begin: [1, 10], end: [1, 15] } }),
  );
  put(item(7, "Hidden", { struct: { kind: "unit", generics: { params: [], where_predicates: [] }, impls: [] } }));
  put(item(8, "Hidden", { use: { source: "inner::Hidden", name: "Hidden", id: 7, is_glob: false } }));
  put(
    item(9, "clone", {
      function: {
        sig: { inputs: [["self", { borrowed_ref: { lifetime: null, is_mutable: false, type: { generic: "Self" } } }]], output: { generic: "Self" }, is_c_variadic: false },
        generics: { params: [], where_predicates: [] },
        header: { is_const: false, is_unsafe: false, is_async: false, abi: "Rust" },
        has_body: true,
      },
    }, { visibility: "default" }),
  );
  put(item(20, "Sink", { trait: { is_auto: false, is_unsafe: false, is_dyn_compatible: true, items: [21], generics: { params: [], where_predicates: [] }, bounds: [{ trait_bound: { trait: { path: "Clone", id: 102, args: null }, generic_params: [], modifier: "none" } }], implementations: [] } }));
  put(
    item(21, "write", {
      function: {
        sig: { inputs: [["self", { borrowed_ref: { lifetime: null, is_mutable: true, type: { generic: "Self" } } }]], output: null, is_c_variadic: false },
        generics: { params: [], where_predicates: [] },
        header: { is_const: false, is_unsafe: false, is_async: false, abi: "Rust" },
        has_body: false,
      },
    }, { visibility: "default" }),
  );
  put(
    item(30, "resolve_binary", {
      function: {
        sig: { inputs: [["prog", { generic: "P" }]], output: { resolved_path: { path: "Option", id: 100, args: { angle_bracketed: { args: [{ type: { resolved_path: { path: "PathBuf", id: 101, args: null } } }], constraints: [] } } } }, is_c_variadic: false },
        generics: {
          params: [{ name: "P", kind: { type: { bounds: [], default: null, is_synthetic: false } } }],
          where_predicates: [{ bound_predicate: { type: { generic: "P" }, bounds: [{ trait_bound: { trait: { path: "AsRef", id: 103, args: { angle_bracketed: { args: [{ type: { resolved_path: { path: "Path", id: 104, args: null } } }], constraints: [] } } }, generic_params: [], modifier: "none" } }], generic_params: [] } }],
        },
        header: { is_const: false, is_unsafe: false, is_async: true, abi: "Rust" },
        has_body: true,
      },
    }),
  );
  put(item(40, "Kind", { enum: { generics: { params: [], where_predicates: [] }, has_stripped_variants: false, variants: [41], impls: [] } }));
  put(item(41, "Some", { variant: { kind: { tuple: [42] }, discriminant: null } }, { visibility: "default" }));
  put(item(42, null, { struct_field: { primitive: "u8" } }, { visibility: "default" }));
  return {
    root: 0,
    crate_version: "0.1.0",
    includes_private: true,
    index: idx,
    paths: {
      "1": { crate_id: 0, path: ["demo", "Config"], kind: "struct" },
      "4": { crate_id: 0, path: ["demo", "Config", "new"], kind: "function" },
      "7": { crate_id: 0, path: ["demo", "inner", "Hidden"], kind: "struct" },
      "20": { crate_id: 0, path: ["demo", "Sink"], kind: "trait" },
      "30": { crate_id: 0, path: ["demo", "resolve_binary"], kind: "function" },
      "40": { crate_id: 0, path: ["demo", "Kind"], kind: "enum" },
      "41": { crate_id: 0, path: ["demo", "Kind", "Some"], kind: "variant" },
      "5": { crate_id: 0, path: ["demo", "inner"], kind: "module" },
      "100": { crate_id: 1, path: ["core", "option", "Option"], kind: "enum" },
      "101": { crate_id: 2, path: ["std", "path", "PathBuf"], kind: "struct" },
      "102": { crate_id: 1, path: ["core", "clone", "Clone"], kind: "trait" },
      "103": { crate_id: 1, path: ["core", "convert", "AsRef"], kind: "trait" },
      "104": { crate_id: 2, path: ["std", "path", "Path"], kind: "struct" },
    },
    external_crates: { "1": { name: "core", html_root_url: "https://doc.rust-lang.org/nightly/" }, "2": { name: "std", html_root_url: "https://doc.rust-lang.org/nightly/" } },
    format_version: 61,
  };
}

function loadDemo() {
  const dir = mkdtempSync(join(tmpdir(), "rustintel-"));
  const f = join(dir, "demo.json");
  writeFileSync(f, JSON.stringify(demoJson()));
  return loadRustdocCrate(f);
}

describe("rust-intel — rustdoc table, printer and structure", () => {
  const crate = loadDemo();
  const table = new RdTable((_c, file) => file);
  table.add(crate);
  const idOf = (e: { key: string }): string => `id:${e.key}`;
  const printer = new TypePrinter(table, (e) => idOf(e));

  it("keys items, members, fields, variants and spans", () => {
    expect(table.byKey.get("P:T:demo::Config")?.item.name).toBe("Config");
    expect(table.byKey.get("F:demo::Config::preprocessor")?.parent?.item.name).toBe("Config");
    expect(table.byKey.get("M:demo::Config||new")?.impl?.id).toBe(3);
    expect(table.byKey.get("M:demo::Config|Clone|clone")?.traitPath?.path).toBe("Clone");
    expect(table.byKey.get("M:demo::Sink||write")?.parent?.item.name).toBe("Sink");
    expect(table.byKey.get("V:demo::Kind::Some")?.item.name).toBe("Some");
    expect(table.bySpan.get("S:src/lib.rs:1")?.map((e) => e.item.name ?? "impl")).toEqual(["Config", "clone"]);
    expect(crate.moduleOf.get(7)).toEqual(["demo", "inner"]);
    expect(crate.moduleOf.get(3)).toEqual(["demo"]);
  });

  it("prints types with resolvable parts (unresolved externals keep text only)", () => {
    const field = crate.json.index["2"]?.inner as { struct_field: never };
    const ref = printer.print(crate, field.struct_field);
    expect(ref.text).toBe("Option<PathBuf>");
    // core/std are not loaded in this table → no symbol, no parts
    expect(ref.symbol).toBeUndefined();
    expect(printer.text(crate, { borrowed_ref: { lifetime: "'a", is_mutable: true, type: { slice: { primitive: "u8" } } } })).toBe("&'a mut [u8]");
    expect(printer.text(crate, { tuple: [{ primitive: "u8" }, { generic: "T" }] })).toBe("(u8, T)");
    expect(printer.text(crate, { array: { type: { primitive: "u8" }, len: "4" } })).toBe("[u8; 4]");
    expect(printer.text(crate, { raw_pointer: { is_mutable: false, type: { primitive: "u8" } } })).toBe("*const u8");
    expect(
      printer.text(crate, {
        dyn_trait: { traits: [{ trait: { path: "Error", id: 999, args: null }, generic_params: [] }], lifetime: "'static" },
      }),
    ).toBe("dyn Error + 'static");
    expect(
      printer.text(crate, {
        impl_trait: [{ trait_bound: { trait: { path: "FnOnce", id: 998, args: { parenthesized: { inputs: [{ generic: "T" }], output: { primitive: "bool" } } } }, generic_params: [], modifier: "none" } }],
      }),
    ).toBe("impl FnOnce(T) -> bool");
    expect(printer.text(crate, { qualified_path: { name: "Item", args: null, self_type: { generic: "I" }, trait: { path: "Iterator", id: 997, args: null } } })).toBe("<I as Iterator>::Item");
    const cfg = printer.print(crate, { resolved_path: { path: "Config", id: 1, args: null } });
    expect(cfg).toEqual({ text: "Config", symbol: "id:P:T:demo::Config", parts: [{ text: "Config", symbol: "id:P:T:demo::Config", at: [0, 6] }] });
  });

  it("builds structured signatures with receiver, modifiers, generics and per-param docs", () => {
    const fnItem = crate.json.index["4"] as RdItem;
    const sig = buildSignature(printer, crate, fnItem, (fnItem.inner as { function: never }).function);
    expect(sig.receiver).toEqual({ name: "&self" });
    expect(sig.params).toEqual([{ name: "yes", type: { text: "bool" }, doc: "whether to enable it" }]);
    expect(sig.returns[0]?.type?.text).toBe("Config");
    expect(sig.modifiers).toEqual(["pub"]);
    const rb = crate.json.index["30"] as RdItem;
    const sig2 = buildSignature(printer, crate, rb, (rb.inner as { function: never }).function);
    expect(sig2.typeParams).toEqual(["P", "where P: AsRef<Path>"]);
    expect(sig2.modifiers).toEqual(["pub", "async"]);
    expect(sig2.receiver).toBeUndefined();
    expect(paramDocs("# Arguments\n\n- `a`: first\n* `b` - second\n\n# Examples\n- `c` - not a param").size).toBe(2);
  });

  it("builds type shapes with fields, methods, implements and supertraits", () => {
    const cfg = table.byKey.get("P:T:demo::Config");
    if (cfg === undefined) throw new Error("no Config");
    const info = buildTypeInfo(table, printer, cfg, (e) => idOf(e), { methodCap: 60 });
    expect(info.shape).toBe("struct");
    expect(info.members.map((m) => `${m.kind}:${m.name}`)).toEqual(["field:preprocessor", "method:new", "method:clone"]);
    expect(info.members[0]?.type?.text).toBe("Option<PathBuf>");
    expect(info.members[1]?.sig?.params[0]?.name).toBe("yes");
    expect(info.members[1]?.symbol).toBe("id:M:demo::Config||new");
    expect(info.implements?.map((i) => i.text)).toEqual(["Clone"]);
    expect(info.memberTotal).toBeUndefined();
    const sink = table.byKey.get("P:T:demo::Sink");
    if (sink === undefined) throw new Error("no Sink");
    const tinfo = buildTypeInfo(table, printer, sink, (e) => idOf(e), { methodCap: 60 });
    expect(tinfo.shape).toBe("trait");
    expect(tinfo.extends?.[0]?.text).toBe("Clone");
    expect(tinfo.members[0]).toMatchObject({ kind: "method", name: "write", exported: true });
    const kind = table.byKey.get("P:T:demo::Kind");
    if (kind === undefined) throw new Error("no Kind");
    const einfo = buildTypeInfo(table, printer, kind, (e) => idOf(e), { methodCap: 60 });
    expect(einfo.members[0]).toMatchObject({ kind: "variant", name: "Some", sigText: "Some(u8)" });
    // caps keep the fields and cut methods, carrying the true count
    const capped = buildTypeInfo(table, printer, cfg, () => undefined, { methodCap: 1 });
    expect(capped.members.map((m) => m.name)).toEqual(["preprocessor"]);
    expect(capped.memberTotal).toBe(3);
  });

  it("finds public paths through re-exports and builds doc URLs", () => {
    const pub = publicPaths(crate);
    expect(pub.own.get(7)).toEqual(["demo", "Hidden"]);
    expect(pub.own.get(1)).toEqual(["demo", "Config"]);
    const hidden = table.byKey.get("P:T:demo::inner::Hidden");
    if (hidden === undefined) throw new Error("no Hidden");
    expect(docUrl("https://docs.rs/demo/0.1.0/", hidden, pub.own.get(7))).toBe("https://docs.rs/demo/0.1.0/demo/struct.Hidden.html");
    const newFn = table.byKey.get("M:demo::Config||new");
    if (newFn === undefined) throw new Error("no new");
    expect(docUrl("https://docs.rs/demo/0.1.0/", newFn, pub.own.get(1))).toBe("https://docs.rs/demo/0.1.0/demo/struct.Config.html#method.new");
    const write = table.byKey.get("M:demo::Sink||write");
    if (write === undefined) throw new Error("no write");
    expect(docUrl("https://docs.rs/demo/0.1.0/", write, undefined)).toBe("https://docs.rs/demo/0.1.0/demo/trait.Sink.html#tymethod.write");
    const some = table.byKey.get("V:demo::Kind::Some");
    if (some === undefined) throw new Error("no Some");
    expect(docUrl("https://docs.rs/demo/0.1.0/", some, undefined)).toBe("https://docs.rs/demo/0.1.0/demo/enum.Kind.html#variant.Some");
  });
});

/* ------------------------------- rustintel ------------------------------ */

describe("rust-intel — crate map and serialisation", () => {
  it("maps rustdoc crate names to cargo packages and finds workspace members", () => {
    const m = buildCrateMap(
      [
        { name: "ripgrep", version: "15.1.0", id: "path+file:///x#ripgrep@15.1.0", source: null, manifest_path: "/x/Cargo.toml", repository: null, targets: [{ kind: ["bin"], name: "rg" }] },
        { name: "grep-cli", version: "0.1.12", id: "path+file:///x/crates/cli#0.1.12", source: null, manifest_path: "/x/crates/cli/Cargo.toml", repository: null, targets: [{ kind: ["lib"], name: "grep_cli" }] },
        { name: "anyhow", version: "1.0.100", id: "registry+https://github.com/rust-lang/crates.io-index#anyhow@1.0.100", source: "registry+https://github.com/rust-lang/crates.io-index", manifest_path: "/r/anyhow/Cargo.toml", repository: "https://github.com/dtolnay/anyhow", targets: [{ kind: ["lib"], name: "anyhow" }] },
      ],
      ["path+file:///x#ripgrep@15.1.0", "path+file:///x/crates/cli#0.1.12"],
    );
    expect(m.byLib.get("rg")?.name).toBe("ripgrep");
    expect(m.byLib.get("grep_cli")?.version).toBe("0.1.12");
    expect([...m.workspace].sort()).toEqual(["grep-cli", "ripgrep"]);
    expect(m.byLib.get("anyhow")?.source).toContain("registry+");
  });

  it("excludes native-build crates and their dependents from the rustdoc set", () => {
    const pkg = (name: string, id: string, deps: { name: string; kind?: string | null }[] = [], links?: string) => ({
      name,
      version: "1.0.0",
      id,
      source: null,
      manifest_path: `/x/${name}/Cargo.toml`,
      repository: null,
      targets: [{ kind: ["lib"], name: name.replace(/-/g, "_") }],
      ...(links === undefined ? {} : { links }),
      dependencies: deps,
    });
    const packages = [
      pkg("pcre2-sys", "p#pcre2-sys", [{ name: "cc", kind: "build" }, { name: "libc", kind: null }], "pcre2"),
      pkg("pcre2", "p#pcre2", [{ name: "pcre2-sys", kind: null }]),
      pkg("grep-pcre2", "p#grep-pcre2", [{ name: "pcre2", kind: null }]),
      pkg("grep", "p#grep", [{ name: "grep-searcher", kind: null }]),
      pkg("grep-searcher", "p#grep-searcher", []),
      pkg("build-only-user", "p#bou", [{ name: "cc", kind: "dev" }]),
    ];
    const resolve = {
      nodes: [
        { id: "p#pcre2-sys", deps: [] },
        { id: "p#pcre2", deps: [{ pkg: "p#pcre2-sys", dep_kinds: [{ kind: null }] }] },
        { id: "p#grep-pcre2", deps: [{ pkg: "p#pcre2", dep_kinds: [{ kind: null }] }] },
        { id: "p#grep", deps: [{ pkg: "p#grep-searcher", dep_kinds: [{ kind: null }] }] },
        { id: "p#grep-searcher", deps: [] },
        { id: "p#bou", deps: [{ pkg: "p#pcre2", dep_kinds: [{ kind: "dev" }] }] },
      ],
    };
    const n = nativeBuildExclusions(packages, resolve);
    expect(n.roots).toEqual(["pcre2-sys"]);
    expect(n.packages).toEqual(["grep-pcre2", "pcre2", "pcre2-sys"]);
    expect([...n.crates].sort()).toEqual(["grep_pcre2", "pcre2", "pcre2_sys"]);
    // a dev-only edge does not propagate, an unrelated crate stays
    expect(n.crates.has("build_only_user")).toBe(false);
    expect(n.crates.has("grep")).toBe(false);
  });

  it("finds the owning type of a macro-generated member", () => {
    const base = "rust-analyzer cargo tokio 1.52.3 io/util/lines/";
    expect(macroMemberOwner(`${base}impl#[\`Lines<R>\`]project().`)).toBe(`${base}Lines#`);
    expect(macroMemberOwner(`${base}Lines#project_ref().`)).toBe(`${base}Lines#`);
    expect(macroMemberOwner(`${base}Lines#`)).toBeUndefined();
    expect(macroMemberOwner(`${base}lines().`)).toBeUndefined();
  });

  it("drops markdown link-reference definitions from doc text but keeps fenced code", () => {
    expect(docLines("Returns a copy.\n\n[`Arc`]: ../../std/sync/struct.Arc.html")).toEqual([
      "Returns a copy.",
    ]);
    expect(docLines("Example:\n```\n[a]: b\n```\n[`x`]: mod::x\n")).toEqual([
      "Example:",
      "```",
      "[a]: b",
      "```",
    ]);
    expect(docLines("[link][x] in text.\n[x]: https://example.com \"t\"")).toEqual([
      "[link][x] in text.",
    ]);
  });

  it("round-trips records through the JSON form with sorted keys", () => {
    const sym: IntelSymbol = { id: "b", kind: "struct", name: "B", signature: "struct B", def: { where: "corpus", path: "src/b.rs", line: 3 }, tier: "precise" };
    const sym2: IntelSymbol = { ...sym, id: "a", name: "A" };
    const rec: IntelFileRecords = {
      path: "src/b.rs",
      symbols: new Map([
        ["b", sym],
        ["a", sym2],
      ]),
      occurrences: [
        { line: 5, col: 2, length: 1, symbolId: "b", role: "type" },
        { line: 1, col: 0, length: 1, symbolId: "a", role: "def" },
      ],
      enclosing: [{ line: 1, endLine: 9, symbolId: "a" }],
    };
    const out = serializeOutput({ version: 1, tool: "t", records: new Map([["src/b.rs", rec]]), canonical: new Map([["b", sym], ["a", sym2]]) });
    expect(Object.keys(out.records["src/b.rs"]?.symbols ?? {})).toEqual(["a", "b"]);
    expect(out.records["src/b.rs"]?.occurrences[0]?.line).toBe(1);
    expect(Object.keys(out.canonical)).toEqual(["a", "b"]);
    const back = deserializeOutput(structuredClone(out));
    expect(back.records.get("src/b.rs")?.lookup?.("a")?.name).toBe("A");
    expect(back.records.get("src/b.rs")?.enclosing).toEqual([{ line: 1, endLine: 9, symbolId: "a" }]);
  });
});
