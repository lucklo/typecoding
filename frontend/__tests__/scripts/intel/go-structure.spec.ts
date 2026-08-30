// SPDX-License-Identifier: AGPL-3.0-only
import { beforeAll, describe, expect, it } from "vitest";
import type { Tree } from "web-tree-sitter";
import { initTokenizer, parseFile } from "../../../scripts/codebases/tokenize";
import {
  builtinTypeInfo,
  collapseWhitespace,
  goDeclarationAt,
  typeRefFromText,
  type GoResolver,
} from "../../../scripts/codebases/intel/adapters/go-structure";

const SRC = [
  "package tea",
  "",
  "import (",
  '\t"io"',
  '\t"os"',
  ")",
  "",
  "// Program is a terminal user interface.",
  "type Program struct {",
  "\tttyInput  *os.File",
  "\tfilter    func(Model, Msg) Msg",
  "\thandlers  map[string]*Program",
  "\tio.Reader",
  "\twidth, height int",
  "}",
  "",
  "type Cmd func() Msg",
  "type Msg = any",
  "type Key int",
  "type Reader interface {",
  "\tio.Closer",
  "\tRead(b []byte) (n int, err error)",
  "}",
  "",
  "func NewProgram(model Model, opts ...ProgramOption) *Program {",
  "\tp := &Program{}",
  "\tvar count int",
  "\treturn p",
  "}",
  "",
  "func (p *Program) Send(msg Msg) error { return nil }",
  "func Map[K comparable, V any](m map[K]V) (keys []K) { return nil }",
].join("\n");

const NS = "x/tea/";
const idAt = new Map<number, string>();
function mark(line: number, text: string, id: string, nth = 0): void {
  const lines = SRC.split("\n");
  let start = 0;
  for (let i = 0; i < line; i++) start += (lines[i]?.length ?? 0) + 1;
  let col = -1;
  for (let k = 0; k <= nth; k++) {
    col = (lines[line] ?? "").indexOf(text, col + 1);
  }
  if (col < 0) throw new Error(`no ${text} on line ${line}`);
  idAt.set(start + col, id);
}
mark(8, "Program", `${NS}Program#`);
mark(9, "File", "std os/File#");
mark(9, "os", "std os/");
mark(10, "Model", `${NS}Model#`);
mark(10, "Msg", `${NS}Msg#`);
mark(10, "Msg", `${NS}Msg#`, 1);
mark(11, "Program", `${NS}Program#`);
mark(12, "Reader", "std io/Reader#");
mark(16, "Msg", `${NS}Msg#`);
mark(20, "Closer", "std io/Closer#");
mark(24, "Model", `${NS}Model#`);
mark(24, "ProgramOption", `${NS}ProgramOption#`);
mark(24, "Program", `${NS}Program#`, 2);
mark(30, "Program", `${NS}Program#`);
mark(30, "Msg", `${NS}Msg#`);

const builtins = new Set<string>();
const resolver: GoResolver = {
  atIndex: (at) => idAt.get(at),
  builtin: (name) => {
    builtins.add(name);
    return `std builtin/${name}#`;
  },
};
const lines = SRC.split("\n");
const at = (line: number, text: string, nth = 0): number => {
  let start = 0;
  for (let i = 0; i < line; i++) start += (lines[i]?.length ?? 0) + 1;
  let col = -1;
  for (let k = 0; k <= nth; k++) {
    col = (lines[line] ?? "").indexOf(text, col + 1);
  }
  return start + col;
};

beforeAll(async () => {
  await initTokenizer("go");
});

describe("intel/go-structure", () => {
  it("collapses whitespace with an index map", () => {
    const c = collapseWhitespace("func(Model,\n\tMsg)  Msg");
    expect(c.text).toBe("func(Model, Msg) Msg");
    expect(c.text.slice(c.map[13], c.map[16])).toBe("Msg");
    expect(c.text.slice(c.map[19], c.map[22])).toBe("Msg");
  });

  it("reads a struct type: fields, func/map parts, embedded field → extends", () => {
    const tree = parseFile("go", SRC);
    try {
      const d = goDeclarationAt(tree, at(8, "Program"), resolver);
      expect(d?.kind).toBe("type");
      if (d?.kind !== "type") return;
      expect(d.type.shape).toBe("struct");
      const byName = new Map(d.type.members.map((m) => [m.name, m]));
      expect(byName.get("ttyInput")?.type).toEqual({
        text: "*os.File",
        symbol: "std os/File#",
      });
      const filter = byName.get("filter")?.type;
      expect(filter?.text).toBe("func(Model, Msg) Msg");
      expect(filter?.symbol).toBeUndefined();
      expect(filter?.parts).toEqual([
        { text: "Model", symbol: `${NS}Model#`, at: [5, 10] },
        { text: "Msg", symbol: `${NS}Msg#`, at: [12, 15] },
        { text: "Msg", symbol: `${NS}Msg#`, at: [17, 20] },
      ]);
      for (const p of filter?.parts ?? []) {
        expect(filter?.text.slice(p.at[0], p.at[1])).toBe(p.text);
      }
      const handlers = byName.get("handlers")?.type;
      expect(handlers).toEqual({
        text: "map[string]*Program",
        parts: [
          { text: "string", symbol: "std builtin/string#", at: [4, 10] },
          { text: "Program", symbol: `${NS}Program#`, at: [12, 19] },
        ],
      });
      expect(byName.get("Reader")).toMatchObject({
        kind: "embedded",
        symbol: "std io/Reader#",
        exported: true,
      });
      expect(d.type.extends).toEqual([
        { text: "io.Reader", symbol: "std io/Reader#" },
      ]);
      expect(byName.get("width")?.type).toEqual({
        text: "int",
        symbol: "std builtin/int#",
      });
      expect(byName.get("height")?.type).toEqual({
        text: "int",
        symbol: "std builtin/int#",
      });
    } finally {
      tree.delete();
    }
  });

  it("reads defined / alias / function types and interfaces", () => {
    const tree = parseFile("go", SRC);
    try {
      const cmd = goDeclarationAt(tree, at(16, "Cmd"), resolver);
      expect(cmd).toMatchObject({
        kind: "type",
        type: {
          shape: "function",
          underlying: {
            text: "func() Msg",
            parts: [{ text: "Msg", symbol: `${NS}Msg#`, at: [7, 10] }],
          },
        },
      });
      const msg = goDeclarationAt(tree, at(17, "Msg"), resolver);
      expect(msg).toMatchObject({
        kind: "type",
        type: {
          shape: "alias",
          underlying: { text: "any", symbol: "std builtin/any#" },
        },
      });
      const key = goDeclarationAt(tree, at(18, "Key"), resolver);
      expect(key).toMatchObject({
        kind: "type",
        type: {
          shape: "primitive",
          underlying: { text: "int", symbol: "std builtin/int#" },
        },
      });
      const reader = goDeclarationAt(tree, at(19, "Reader"), resolver);
      expect(reader?.kind).toBe("type");
      if (reader?.kind !== "type") return;
      expect(reader.type.shape).toBe("interface");
      expect(reader.type.extends).toEqual([
        { text: "io.Closer", symbol: "std io/Closer#" },
      ]);
      const read = reader.type.members.find((m) => m.name === "Read");
      expect(read?.sig).toEqual({
        keyword: "func",
        params: [
          {
            name: "b",
            type: {
              text: "[]byte",
              parts: [
                { text: "byte", symbol: "std builtin/byte#", at: [2, 6] },
              ],
            },
          },
        ],
        returns: [
          { name: "n", type: { text: "int", symbol: "std builtin/int#" } },
          {
            name: "err",
            type: { text: "error", symbol: "std builtin/error#" },
          },
        ],
      });
      expect(reader.type.members.find((m) => m.name === "Closer")?.kind).toBe(
        "embedded",
      );
    } finally {
      tree.delete();
    }
  });

  it("reads function / method signatures: variadic, receiver, type params, named results", () => {
    const tree = parseFile("go", SRC);
    try {
      const np = goDeclarationAt(tree, at(24, "NewProgram"), resolver);
      expect(np).toEqual({
        kind: "func",
        name: "NewProgram",
        sig: {
          keyword: "func",
          params: [
            { name: "model", type: { text: "Model", symbol: `${NS}Model#` } },
            {
              name: "opts",
              type: { text: "ProgramOption", symbol: `${NS}ProgramOption#` },
              variadic: true,
            },
          ],
          returns: [{ type: { text: "*Program", symbol: `${NS}Program#` } }],
        },
      });
      const send = goDeclarationAt(tree, at(30, "Send"), resolver);
      expect(send).toMatchObject({
        kind: "func",
        sig: {
          receiver: {
            name: "p",
            type: { text: "*Program", symbol: `${NS}Program#` },
          },
          params: [{ name: "msg", type: { text: "Msg", symbol: `${NS}Msg#` } }],
          returns: [{ type: { text: "error", symbol: "std builtin/error#" } }],
        },
      });
      const map = goDeclarationAt(tree, at(31, "Map"), resolver);
      expect(map).toMatchObject({
        kind: "func",
        sig: {
          typeParams: ["K comparable", "V any"],
          returns: [{ name: "keys", type: { text: "[]K" } }],
        },
      });
      // positions that name a parameter / receiver give its declared type
      expect(goDeclarationAt(tree, at(24, "opts"), resolver)).toMatchObject({
        kind: "var",
        declaredType: {
          text: "[]ProgramOption",
          symbol: `${NS}ProgramOption#`,
        },
      });
      expect(goDeclarationAt(tree, at(30, "p"), resolver)).toMatchObject({
        kind: "var",
        form: "parameter_declaration",
        declaredType: { text: "*Program" },
      });
      expect(goDeclarationAt(tree, at(26, "count"), resolver)).toMatchObject({
        kind: "var",
        declaredType: { text: "int", symbol: "std builtin/int#" },
      });
      // `:=` has no written type
      const p = goDeclarationAt(tree, at(25, "p"), resolver);
      expect(p).toEqual({
        kind: "var",
        form: "short_var_declaration",
        name: "p",
      });
    } finally {
      tree.delete();
    }
  });

  it("parses hover text with a name-based resolver (never guesses unknown names)", () => {
    const hover: GoResolver = {
      atIndex: () => undefined,
      builtin: resolver.builtin,
      byName: (pkg, name) =>
        pkg === undefined && name === "Program"
          ? `${NS}Program#`
          : pkg === "os" && name === "File"
            ? "std os/File#"
            : undefined,
    };
    const parse = (src: string): Tree => parseFile("go", src);
    expect(typeRefFromText("*Program", parse, hover)).toEqual({
      text: "*Program",
      symbol: `${NS}Program#`,
    });
    expect(typeRefFromText("map[string]*os.File", parse, hover)).toEqual({
      text: "map[string]*os.File",
      parts: [
        { text: "string", symbol: "std builtin/string#", at: [4, 10] },
        { text: "File", symbol: "std os/File#", at: [15, 19] },
      ],
    });
    expect(typeRefFromText("chan Unknown", parse, hover)).toEqual({
      text: "chan Unknown",
    });
    expect(typeRefFromText("not a type (", parse, hover)).toBeUndefined();
  });

  it("derives builtin type shapes from builtin.go", () => {
    const builtinGo = [
      "package builtin",
      "type error interface {",
      "\tError() string",
      "}",
      "type byte = uint8",
      "type any = interface{}",
      "type int int",
    ].join("\n");
    const tree = parseFile("go", builtinGo);
    try {
      const err = builtinTypeInfo("error", tree, resolver);
      expect(err).toMatchObject({
        shape: "interface",
        members: [
          {
            name: "Error",
            kind: "method",
            sig: {
              params: [],
              returns: [
                { type: { text: "string", symbol: "std builtin/string#" } },
              ],
            },
          },
        ],
      });
      expect(builtinTypeInfo("byte", tree, resolver)).toMatchObject({
        shape: "alias",
        underlying: { text: "uint8", symbol: "std builtin/uint8#" },
      });
      expect(builtinTypeInfo("int", tree, resolver)).toEqual({
        shape: "primitive",
        members: [],
      });
      expect(builtinTypeInfo("any", tree, resolver)).toMatchObject({
        shape: "alias",
        underlying: { text: "interface{}" },
      });
    } finally {
      tree.delete();
    }
  });
});
