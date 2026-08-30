// SPDX-License-Identifier: AGPL-3.0-only
import { describe, expect, it } from "vitest";
import {
  isCalled,
  isImportSpecLine,
  isParameterDecl,
  parseGoDoc,
  pkgGoDevUrl,
  refineRecords,
  scanIdentifiers,
  scipGoVersionKey,
} from "../../../scripts/codebases/intel/adapters/scip-go";
import { normalizeScipJson } from "../../../scripts/codebases/intel/scip";
import { qualifierSegment } from "../../../scripts/codebases/intel/join";
import { segmentNamesSymbol } from "../../../scripts/codebases/intel/check";
import type {
  IntelFileRecords,
  IntelSymbol,
} from "../../../scripts/codebases/intel/types";

describe("scip-go adapter helpers", () => {
  it("derives the module version key scip-go writes into symbols", () => {
    expect(scipGoVersionKey("v0.2.2")).toBe("v0.2.2");
    expect(scipGoVersionKey("v0.0.0-20260525132238-948f4557a654")).toBe(
      "948f4557a654",
    );
    expect(
      scipGoVersionKey("v2.0.0-beta.1.0.20250101000000-0123456789ab"),
    ).toBe("0123456789ab");
    expect(scipGoVersionKey("v1.4.0+incompatible")).toBe("v1.4.0+incompatible");
  });

  it("recognises parameters (receiver, params, named results, multi-line, func literals)", () => {
    const src = [
      "func (p *Program) releaseTerminal(reset bool) error {",
      "\tif err := p.flush(); err != nil {",
      "\t\treturn err",
      "\t}",
      "\tf := func(msg Msg) Msg {",
      "\t\tvar local int",
      "\t\treturn msg",
      "\t}",
      "func NewProgram(",
      "\tmodel Model,",
      "\topts ...ProgramOption,",
      ") (prog *Program) {",
    ];
    expect(isParameterDecl(src, 0, 6)).toBe(true); // p (receiver)
    expect(isParameterDecl(src, 0, 34)).toBe(true); // reset
    expect(isParameterDecl(src, 1, 4)).toBe(false); // err :=
    expect(isParameterDecl(src, 4, 12)).toBe(true); // msg in func literal
    expect(isParameterDecl(src, 5, 6)).toBe(false); // var local
    expect(isParameterDecl(src, 9, 1)).toBe(true); // model (multi-line)
    expect(isParameterDecl(src, 10, 1)).toBe(true); // opts
    expect(isParameterDecl(src, 11, 3)).toBe(true); // named result
  });

  it("tells calls from function values", () => {
    expect(isCalled("return tea.Batch(cmds...)", 16)).toBe(true);
    expect(isCalled("fn := tea.Batch", 15)).toBe(false);
    expect(isCalled("x := Map[int, string](v)", 8)).toBe(true);
    expect(isCalled("p.Fd (", 4)).toBe(true);
  });

  it("recognises import spec lines", () => {
    expect(isImportSpecLine('\t"fmt"')).toBe(true);
    expect(
      isImportSpecLine('\tuv "github.com/charmbracelet/ultraviolet"'),
    ).toBe(true);
    expect(isImportSpecLine('import "os"')).toBe(true);
    expect(isImportSpecLine('\t_ "embed" // side effect')).toBe(true);
    expect(isImportSpecLine('\tx := "abc"')).toBe(false);
    expect(isImportSpecLine('\t"fmt",')).toBe(false);
  });

  it("scans identifiers outside strings/comments and skips members/keys", () => {
    const src = [
      'x := fmt.Sprintf("%v nil", nil) // nil in comment',
      "var s = `raw nil",
      "still raw` + string(b)",
      "case error:",
      "Foo{len: 1}",
      "func Println(args ...any) Cmd {",
    ].join("\n");
    const ids = scanIdentifiers(src).map((i) => `${i.line}:${i.text}`);
    expect(ids).toEqual([
      "0:x",
      "0:fmt",
      "0:nil",
      "1:s",
      "2:string",
      "2:b",
      "3:error",
      "4:Foo",
      "5:Println",
      "5:args",
      "5:any",
      "5:Cmd",
    ]);
  });

  it("parses `go doc builtin.<name>` output", () => {
    const len = parseGoDoc(
      "len",
      'package builtin // import "builtin"\n\nfunc len(v Type) int\n    The len built-in function returns the length of v, according to its type:\n\n      - Array: the number of elements in v.\n',
    );
    expect(len).toEqual({
      signature: "func len(v Type) int",
      doc: [
        "The len built-in function returns the length of v, according to its type:",
        "",
        "  - Array: the number of elements in v.",
      ],
      kind: "function",
    });
    const err = parseGoDoc(
      "error",
      'package builtin // import "builtin"\n\ntype error interface {\n\tError() string\n}\n    The error built-in interface type is the conventional interface for\n    representing an error condition, with the nil value representing no error.\n\n',
    );
    expect(err?.signature).toBe("type error interface { Error() string }");
    expect(err?.kind).toBe("interface");
    const tru = parseGoDoc(
      "true",
      'package builtin // import "builtin"\n\nconst (\n\ttrue  = 0 == 0 // Untyped bool.\n\tfalse = 0 != 0 // Untyped bool.\n)\n    true and false are the two untyped boolean values.\n',
    );
    expect(tru).toEqual({
      signature: "const true = 0 == 0",
      doc: ["true and false are the two untyped boolean values."],
      kind: "constant",
    });
    const nil = parseGoDoc(
      "nil",
      'package builtin // import "builtin"\n\nvar nil Type // Type must be a pointer\n    nil is a predeclared identifier.\n',
    );
    expect(nil).toEqual({
      signature: "var nil Type",
      doc: ["nil is a predeclared identifier."],
      kind: "variable",
    });
    const any = parseGoDoc(
      "any",
      'package builtin // import "builtin"\n\ntype any = interface{}\n    any is an alias for interface{}.\n\nfunc recover() any\n',
    );
    expect(any).toEqual({
      signature: "type any = interface{}",
      doc: ["any is an alias for interface{}."],
      kind: "type",
    });
    expect(parseGoDoc("x", "")).toBeUndefined();
  });

  it("builds deterministic pkg.go.dev urls", () => {
    expect(pkgGoDevUrl("fmt", undefined, "function", "Errorf", undefined)).toBe(
      "https://pkg.go.dev/fmt#Errorf",
    );
    expect(pkgGoDevUrl("fmt", undefined, "package", "fmt", undefined)).toBe(
      "https://pkg.go.dev/fmt",
    );
    expect(
      pkgGoDevUrl(
        "github.com/charmbracelet/x/term",
        "v0.2.2",
        "method",
        "Fd",
        "File.Fd",
      ),
    ).toBe("https://pkg.go.dev/github.com/charmbracelet/x/term@v0.2.2#File.Fd");
    expect(pkgGoDevUrl("os", undefined, "field", "Name", "ProcAttr.Name")).toBe(
      "https://pkg.go.dev/os#ProcAttr",
    );
  });

  it("refines records from the source (imports, call vs value, parameters, package names)", () => {
    const lines = [
      "package tea",
      "",
      "import (",
      '\t"fmt"',
      '\tuv "github.com/charmbracelet/ultraviolet"',
      ")",
      "",
      "func (p *Program) run(fn func()) error {",
      "\tf := fmt.Errorf",
      '\treturn fmt.Errorf("%v", uv.NewCancelReader(p.input))',
      "}",
    ];
    const sym = (
      id: string,
      kind: IntelSymbol["kind"],
      name: string,
      pkg?: string,
    ): IntelSymbol => ({
      id,
      kind,
      name,
      signature: name,
      def:
        pkg === undefined
          ? { where: "corpus", path: "tea.go" }
          : {
              where:
                kind === "package" && pkg === "fmt" ? "stdlib" : "external",
              path: pkg,
              pkg,
            },
      tier: "precise",
    });
    const FMT = "scip-go gomod github.com/golang/go/src go1.27.0 fmt/";
    const UV =
      "scip-go gomod github.com/charmbracelet/ultraviolet 948f4557a654 `github.com/charmbracelet/ultraviolet`/";
    const rec: IntelFileRecords = {
      path: "tea.go",
      symbols: new Map([
        [FMT, sym(FMT, "package", "fmt", "fmt")],
        [
          UV,
          sym(
            UV,
            "package",
            "github.com/charmbracelet/ultraviolet",
            "github.com/charmbracelet/ultraviolet",
          ),
        ],
        [
          `${FMT}Errorf().`,
          sym(`${FMT}Errorf().`, "function", "Errorf", "fmt"),
        ],
        [
          `${UV}NewCancelReader().`,
          sym(
            `${UV}NewCancelReader().`,
            "function",
            "NewCancelReader",
            "github.com/charmbracelet/ultraviolet",
          ),
        ],
        [
          "local:tea.go:0",
          {
            ...sym("local:tea.go:0", "variable", "p"),
            def: { where: "corpus", path: "tea.go", line: 8 },
          },
        ],
        [
          "local:tea.go:1",
          {
            ...sym("local:tea.go:1", "variable", "f"),
            def: { where: "corpus", path: "tea.go", line: 9 },
          },
        ],
      ]),
      occurrences: [
        { line: 3, col: 2, length: 3, symbolId: FMT, role: "ref" },
        { line: 4, col: 1, length: 2, symbolId: UV, role: "ref" },
        { line: 4, col: 5, length: 36, symbolId: UV, role: "ref" },
        { line: 7, col: 6, length: 1, symbolId: "local:tea.go:0", role: "def" },
        { line: 8, col: 1, length: 1, symbolId: "local:tea.go:1", role: "def" },
        { line: 8, col: 6, length: 3, symbolId: FMT, role: "ref" },
        {
          line: 8,
          col: 10,
          length: 6,
          symbolId: `${FMT}Errorf().`,
          role: "call",
        },
        { line: 9, col: 8, length: 3, symbolId: FMT, role: "ref" },
        {
          line: 9,
          col: 12,
          length: 6,
          symbolId: `${FMT}Errorf().`,
          role: "call",
        },
        { line: 9, col: 25, length: 2, symbolId: UV, role: "ref" },
        {
          line: 9,
          col: 28,
          length: 15,
          symbolId: `${UV}NewCancelReader().`,
          role: "call",
        },
      ],
    };
    refineRecords(rec, lines);
    const occ = rec.occurrences.map((o) => [
      o.line,
      o.col,
      o.length,
      o.role,
      o.symbolId.startsWith("import:")
        ? "import-spec"
        : rec.symbols.get(o.symbolId)?.name,
    ]);
    expect(occ).toEqual([
      [3, 1, 5, "import", "fmt"], // quotes covered, same symbol (path ends with the name)
      [4, 1, 2, "import", "uv"],
      [4, 4, 38, "import", "import-spec"], // aliased path → its own import-spec symbol
      [7, 6, 1, "def", "p"],
      [8, 1, 1, "def", "f"],
      [8, 6, 3, "ref", "fmt"],
      [8, 10, 6, "ref", "Errorf"], // function value, not a call
      [9, 8, 3, "ref", "fmt"],
      [9, 12, 6, "call", "Errorf"],
      [9, 25, 2, "ref", "uv"],
      [9, 28, 15, "call", "NewCancelReader"],
    ]);
    expect(rec.symbols.get(UV)).toMatchObject({
      name: "uv",
      qualifiedName: "github.com/charmbracelet/ultraviolet",
      signature: "package uv",
    });
    expect(rec.symbols.get(`import:${UV}`)).toMatchObject({
      name: "github.com/charmbracelet/ultraviolet",
      kind: "package",
    });
    expect(rec.symbols.get("local:tea.go:0")?.kind).toBe("parameter");
    expect(rec.symbols.get("local:tea.go:1")?.kind).toBe("variable");
    expect(rec.symbols.get(`${FMT}Errorf().`)?.qualifiedName).toBe(
      "fmt.Errorf",
    );
    expect(rec.symbols.get(`${UV}NewCancelReader().`)?.qualifiedName).toBe(
      "ultraviolet.NewCancelReader",
    );
  });
});

describe("base patches used by scip-go", () => {
  it("normalizes the scip CLI's snake_case JSON", () => {
    const idx = normalizeScipJson({
      metadata: {
        tool_info: { name: "scip-go", version: "0.2.7" },
        project_root: "file:///x",
      },
      documents: [
        {
          relative_path: "tty.go",
          language: "go",
          occurrences: [
            {
              range: [1, 2, 3],
              symbol: "local 0",
              symbol_roles: 1,
              enclosing_range: [1, 0, 4, 1],
            },
          ],
          symbols: [
            {
              symbol: "local 0",
              kind: 61,
              display_name: "p",
              signature_documentation: {
                language: "go",
                text: "var p *Program",
              },
            },
          ],
        },
      ],
      external_symbols: [{ symbol: "x", documentation: ["d"] }],
    });
    expect(idx).toEqual({
      metadata: {
        toolInfo: { name: "scip-go", version: "0.2.7" },
        projectRoot: "file:///x",
      },
      documents: [
        {
          relativePath: "tty.go",
          language: "go",
          occurrences: [
            {
              range: [1, 2, 3],
              symbol: "local 0",
              symbolRoles: 1,
              enclosingRange: [1, 0, 4, 1],
            },
          ],
          symbols: [
            {
              symbol: "local 0",
              kind: 61,
              displayName: "p",
              signatureDocumentation: {
                language: "go",
                text: "var p *Program",
              },
            },
          ],
        },
      ],
      externalSymbols: [{ symbol: "x", documentation: ["d"] }],
    });
    // camelCase input passes through unchanged
    expect(
      normalizeScipJson({
        documents: [
          {
            relativePath: "a.go",
            occurrences: [{ range: [0, 0, 1], symbol: "s", symbolRoles: 8 }],
          },
        ],
      }).documents?.[0],
    ).toEqual({
      relativePath: "a.go",
      occurrences: [{ range: [0, 0, 1], symbol: "s", symbolRoles: 8 }],
    });
  });

  it("lands a package qualifier on the glued `pkg.` segment", () => {
    const line = {
      typeable: true,
      segments: [
        { text: "\t", tokenType: "whitespace", typeable: false },
        { text: "cmds", tokenType: "variable", typeable: true },
        { text: " ", tokenType: "whitespace", typeable: true },
        { text: "[]tea.", tokenType: "plain", typeable: true },
        { text: "Cmd", tokenType: "type", typeable: true },
      ],
    } as never;
    expect(qualifierSegment(line, 8, "tea")).toEqual({
      segmentIndex: 3,
      text: "[]tea.",
    });
    expect(qualifierSegment(line, 7, "tea")).toBeUndefined(); // must start right after the punctuation
    expect(qualifierSegment(line, 1, "cmds")).toBeUndefined(); // exact segment: not a qualifier
    expect(segmentNamesSymbol("[]tea.", "tea")).toBe(true);
    expect(segmentNamesSymbol("(tea.", "tea")).toBe(true);
    expect(segmentNamesSymbol("tea.", "tea")).toBe(true);
    expect(segmentNamesSymbol("xtea.", "tea")).toBe(false);
  });
});
