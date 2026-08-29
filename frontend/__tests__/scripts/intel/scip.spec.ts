// SPDX-License-Identifier: AGPL-3.0-only
import { describe, expect, it } from "vitest";
import {
  importScipIndex,
  parseScipDescriptors,
  parseScipSymbol,
  scipDoc,
  scipKind,
  scipQualifiedName,
  scipRole,
  scipSignature,
  toUtf16Column,
  type ScipAdapter,
  type ScipPrintIndex,
} from "../../../scripts/codebases/intel/scip";

describe("scip symbol grammar", () => {
  it("parses scip-go / scip-typescript / scip-python symbols", () => {
    const go = parseScipSymbol("scip-go gomod github.com/charmbracelet/bubbletea a23da80 tea/`(*Program)`.releaseTerminal().");
    expect(go).toMatchObject({ local: false, scheme: "scip-go", manager: "gomod", packageName: "github.com/charmbracelet/bubbletea", version: "a23da80" });
    if (go.local) throw new Error("unexpected local");
    expect(go.descriptors).toEqual([
      { name: "tea", kind: "namespace" },
      { name: "(*Program)", kind: "term" },
      { name: "releaseTerminal", kind: "method", disambiguator: "" },
    ]);
    const ts = parseScipSymbol("scip-typescript npm zod 3.22.4 `src/index.ts`/ZodType#parse().");
    if (ts.local) throw new Error("unexpected local");
    expect(ts.descriptors.map((d) => [d.name, d.kind])).toEqual([["src/index.ts", "namespace"], ["ZodType", "type"], ["parse", "method"]]);
    expect(scipQualifiedName(ts)).toBe("ZodType.parse");
    const py = parseScipSymbol("scip-python python httpx 0.27.0 httpx/_client/Client#request().");
    if (py.local) throw new Error("unexpected local");
    expect(py.descriptors.map((d) => d.name)).toEqual(["httpx", "_client", "Client", "request"]);
    expect(scipQualifiedName(py)).toBe("Client.request");
    // escaped spaces in the head, parameters/type parameters, meta, macro
    const odd = parseScipSymbol("rust-analyzer cargo my  crate 1.0 foo/Bar#[T](x)baz!qux:");
    if (odd.local) throw new Error("unexpected local");
    expect(odd.packageName).toBe("my crate");
    expect(odd.descriptors.map((d) => [d.name, d.kind])).toEqual([["foo", "namespace"], ["Bar", "type"], ["T", "typeParameter"], ["x", "parameter"], ["baz", "macro"], ["qux", "meta"]]);
    expect(parseScipSymbol("local 3")).toEqual({ local: true, id: "3", raw: "local 3" });
    expect(parseScipDescriptors("`weird name`#")).toEqual([{ name: "weird name", kind: "type" }]);
  });

  it("maps kinds/roles/signatures/docs", () => {
    const fn = parseScipSymbol("scip-go gomod std go1.27 fmt/Errorf().");
    expect(scipKind(undefined, fn)).toBe("function");
    expect(scipKind({ symbol: "", kind: "Method" }, fn)).toBe("method");
    expect(scipKind({ symbol: "", kind: 15 }, fn)).toBe("field");
    const field = parseScipSymbol("scip-go gomod x v tea/Program#ttyInput.");
    expect(scipKind(undefined, field)).toBe("field");
    expect(scipRole(0, "field", field)).toBe("field");
    expect(scipRole(1, "field", field)).toBe("def");
    expect(scipRole(2, "package", field)).toBe("import");
    expect(scipRole(8, "function", fn)).toBe("call");
    expect(scipRole(0, "variable", parseScipSymbol("local 1"))).toBe("local");
    expect(scipSignature({ symbol: "", signatureDocumentation: { text: "func Errorf(format string,\n a ...any) error" } }, "x")).toBe("func Errorf(format string, a ...any) error");
    expect(scipSignature({ symbol: "", documentation: ["```go\nfunc Errorf(format string, a ...any) error\n```", "Errorf formats."] }, "x")).toBe("func Errorf(format string, a ...any) error");
    expect(scipDoc({ symbol: "", documentation: ["```go\nfunc X()\n```", "X does things.\n\nSecond paragraph."] })).toEqual(["X does things.", "", "Second paragraph."]);
    expect(scipDoc(undefined)).toBeUndefined();
  });

  it("converts UTF-8 / UTF-32 columns to UTF-16", () => {
    const line = "x := \"café\" + y"; // é = 2 bytes in UTF-8
    expect(toUtf16Column(line, 5, "utf8")).toBe(5);
    expect(toUtf16Column(line, 15, "utf8")).toBe(14); // after é
    expect(toUtf16Column("😀a", 4, "utf8")).toBe(2); // 4-byte emoji = 2 UTF-16 units
    expect(toUtf16Column("😀a", 1, "utf32")).toBe(2);
    expect(toUtf16Column(line, 9, "utf16")).toBe(9);
  });
});

/** Hand-written `scip print --json` shape (no indexer installed here). */
const FIXTURE: ScipPrintIndex = {
  metadata: { toolInfo: { name: "scip-go", version: "v0.1.24" }, projectRoot: "file:///tmp/bubbletea" },
  documents: [
    {
      relativePath: "pkg/util/errors.go",
      language: "go",
      positionEncoding: "UTF8CodeUnitOffsetFromLineStart",
      occurrences: [
        { range: [0, 8, 12], symbol: "scip-go gomod github.com/charmbracelet/bubbletea SAMPLE pkg/util/", symbolRoles: 1 },
        { range: [2, 7, 15], symbol: "scip-go gomod std go1.27.0 errors/", symbolRoles: 2 },
        { range: [6, 4, 15], symbol: "scip-go gomod github.com/charmbracelet/bubbletea SAMPLE pkg/util/ErrNotFound.", symbolRoles: 1 },
        { range: [6, 18, 24], symbol: "scip-go gomod std go1.27.0 errors/", symbolRoles: 8 },
        { range: [6, 25, 28], symbol: "scip-go gomod std go1.27.0 errors/New().", symbolRoles: 8 },
        { range: [9, 5, 15], symbol: "scip-go gomod github.com/charmbracelet/bubbletea SAMPLE pkg/util/IsNotFound().", symbolRoles: 1, enclosingRange: [9, 0, 11, 1] },
        { range: [9, 16, 19], symbol: "local 0", symbolRoles: 1 },
        { range: [9, 20, 25], symbol: "scip-go gomod std go1.27.0 builtin/error#", symbolRoles: 8 },
        { range: [10, 8, 14], symbol: "scip-go gomod std go1.27.0 errors/", symbolRoles: 8 },
        { range: [10, 15, 17], symbol: "scip-go gomod std go1.27.0 errors/Is().", symbolRoles: 8 },
        { range: [10, 18, 21], symbol: "local 0", symbolRoles: 8 },
        { range: [10, 23, 34], symbol: "scip-go gomod github.com/charmbracelet/bubbletea SAMPLE pkg/util/ErrNotFound.", symbolRoles: 8 },
        { range: [3, 0, 4, 2], symbol: "scip-go gomod std go1.27.0 errors/", symbolRoles: 8 }, // multi-line → dropped
      ],
      symbols: [
        { symbol: "scip-go gomod github.com/charmbracelet/bubbletea SAMPLE pkg/util/ErrNotFound.", kind: "Variable", documentation: ["```go\nvar ErrNotFound error\n```", "ErrNotFound is returned when a lookup misses."] },
        { symbol: "scip-go gomod github.com/charmbracelet/bubbletea SAMPLE pkg/util/IsNotFound().", kind: 17, signatureDocumentation: { text: "func IsNotFound(err error) bool" }, documentation: ["IsNotFound reports whether err is ErrNotFound."] },
        { symbol: "local 0", kind: "Parameter", signatureDocumentation: { text: "var err error" } },
      ],
    },
    { relativePath: "pkg/util/ignored_test.go", occurrences: [{ range: [0, 0, 3], symbol: "local 0", symbolRoles: 1 }] },
  ],
  externalSymbols: [
    { symbol: "scip-go gomod std go1.27.0 errors/New().", kind: "Function", signatureDocumentation: { text: "func New(text string) error" }, documentation: ["New returns an error that formats as the given text."] },
    { symbol: "scip-go gomod std go1.27.0 errors/Is().", kind: "Function", documentation: ["```go\nfunc Is(err, target error) bool\n```", "Is reports whether any error in err's tree matches target."] },
    { symbol: "scip-go gomod std go1.27.0 errors/", kind: "Package", documentation: ["Package errors implements functions to manipulate errors."] },
    { symbol: "scip-go gomod std go1.27.0 builtin/error#", kind: "Interface", signatureDocumentation: { text: "type error interface { Error() string }" } },
  ],
};
const SOURCE = [
  "package util",
  "",
  'import "errors"',
  "/* multi",
  " line */",
  "// ErrNotFound is returned when a lookup misses.",
  'var ErrNotFound = errors.New("not found")',
  "",
  "// IsNotFound reports whether err is ErrNotFound.",
  "func IsNotFound(err error) bool {",
  "\treturn errors.Is(err, ErrNotFound)",
  "}",
].join("\n");

/** A minimal Go-like adapter (what P-go will register for real). */
const goAdapter: ScipAdapter = {
  id: "scip-go-test",
  probe: async () => "scip-go v0.1.24 / go1.27.0",
  indexer: () => ({ cmd: "scip-go", args: [] }),
  classify(sym, ctx) {
    const ns = sym.descriptors.filter((d) => d.kind === "namespace").map((d) => d.name).join("/");
    if (ctx.definedIn !== undefined) return { where: "corpus", pkg: `${sym.packageName}/${ns}` };
    if (sym.packageName === "std") {
      const url = ctx.kind === "package" ? `https://pkg.go.dev/${ns}` : `https://pkg.go.dev/${ns}#${ctx.name}`;
      return { where: "stdlib", path: ns, pkg: ns, version: sym.version, url };
    }
    return { where: "external", path: `${sym.packageName}@${sym.version}/${ns}`, pkg: sym.packageName, version: sym.version };
  },
};

describe("importScipIndex", () => {
  it("turns a scip print --json document into per-file records", () => {
    const { records, stats } = importScipIndex(FIXTURE, {
      adapter: goAdapter,
      files: new Set(["pkg/util/errors.go"]),
      readSource: (rel) => (rel === "pkg/util/errors.go" ? SOURCE : undefined),
    });
    expect(stats).toMatchObject({ documents: 1, droppedMultiline: 1 });
    const r = records.get("pkg/util/errors.go")!;
    expect(records.has("pkg/util/ignored_test.go")).toBe(false);
    expect(r.occurrences.map((o) => [o.line, o.col, o.length, o.role])).toEqual([
      [0, 8, 4, "def"],
      [2, 7, 8, "import"],
      [6, 4, 11, "def"],
      [6, 18, 6, "ref"],
      [6, 25, 3, "call"],
      [9, 5, 10, "def"],
      [9, 16, 3, "def"],
      [9, 20, 5, "type"],
      [10, 8, 6, "ref"],
      [10, 15, 2, "call"],
      [10, 18, 3, "local"],
      [10, 23, 11, "ref"],
    ]);
    expect(r.enclosing).toEqual([{ line: 9, endLine: 11, symbolId: "scip-go gomod github.com/charmbracelet/bubbletea SAMPLE pkg/util/IsNotFound()." }]);
    const enf = r.symbols.get("scip-go gomod github.com/charmbracelet/bubbletea SAMPLE pkg/util/ErrNotFound.")!;
    expect(enf).toMatchObject({ kind: "variable", name: "ErrNotFound", signature: "var ErrNotFound error", doc: ["ErrNotFound is returned when a lookup misses."], tier: "precise" });
    expect(enf.def).toEqual({ where: "corpus", path: "pkg/util/errors.go", line: 7, pkg: "github.com/charmbracelet/bubbletea/pkg/util" });
    const isFn = r.symbols.get("scip-go gomod std go1.27.0 errors/Is().")!;
    expect(isFn).toMatchObject({ kind: "function", name: "Is", signature: "func Is(err, target error) bool" });
    expect(isFn.qualifiedName).toBeUndefined();
    expect(isFn.def).toEqual({ where: "stdlib", path: "errors", pkg: "errors", version: "go1.27.0", url: "https://pkg.go.dev/errors#Is" });
    const pkg = r.symbols.get("scip-go gomod std go1.27.0 errors/")!;
    expect(pkg).toMatchObject({ kind: "package", name: "errors", def: { url: "https://pkg.go.dev/errors" } });
    const local = r.symbols.get("local:pkg/util/errors.go:0")!;
    expect(local).toMatchObject({ kind: "parameter", name: "err", signature: "var err error" });
    expect(local.def).toEqual({ where: "corpus", path: "pkg/util/errors.go", line: 10 });
    const isNotFound = r.symbols.get("scip-go gomod github.com/charmbracelet/bubbletea SAMPLE pkg/util/IsNotFound().")!;
    expect(isNotFound).toMatchObject({ kind: "function", signature: "func IsNotFound(err error) bool", doc: ["IsNotFound reports whether err is ErrNotFound."] });
  });
});
