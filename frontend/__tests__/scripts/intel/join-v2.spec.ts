// SPDX-License-Identifier: AGPL-3.0-only
import { describe, expect, it } from "vitest";
import {
  CodeFileIntelSchema,
  CodeIntelSharedSchema,
  type CodeLine,
} from "@monkeytype/schemas/codebases";
import {
  joinIntel,
  SHARE_POLICIES,
  sharePolicyOf,
  toServedIntel,
  type JoinInput,
} from "../../../scripts/codebases/intel/join";
import { buildSharedDoc } from "../../../scripts/codebases/intel/shared";
import type {
  IntelFileRecords,
  IntelSymbol,
} from "../../../scripts/codebases/intel/types";
import { materialiseIntel } from "../../../src/ts/test/code/context/shared";

// one typeable line: `func F(p *Program) error {`
const SOURCE = "func F(p *Program) error {";
const seg = (
  text: string,
  tokenType: CodeLine["segments"][number]["tokenType"],
): CodeLine["segments"][number] => ({
  text,
  tokenType,
  typeable: true,
  tokens: tokenType === "whitespace" ? 0 : 1,
});
const LINES: CodeLine[] = [
  {
    typeable: true,
    hasCode: true,
    tokenCount: 7,
    segments: [
      seg("func", "keyword"),
      seg(" ", "whitespace"),
      seg("F", "function"),
      seg("(", "punctuation"),
      seg("p", "variable"),
      seg(" ", "whitespace"),
      seg("*", "punctuation"),
      seg("Program", "type"),
      seg(")", "punctuation"),
      seg(" ", "whitespace"),
      seg("error", "type"),
      seg(" ", "whitespace"),
      seg("{", "punctuation"),
    ],
  },
];
const CHUNKS = [{ kind: "function" as const, startLine: 1, endLine: 1 }];
const sym = (id: string, over: Partial<IntelSymbol> = {}): IntelSymbol => ({
  id,
  kind: "function",
  name: id
    .split("/")
    .pop()!
    .replace(/[#().]+$/, ""),
  signature: id,
  def: { where: "corpus", path: "f.go", line: 1, module: "x" },
  tier: "precise",
  ...over,
});
const PROGRAM = "x/Program#";
const ERROR = "std builtin/error#";
const ERROR_METHOD = "std builtin/error#Error().";
const STRING = "std builtin/string#";
const FILE = "std os/File#";
const FD = "std os/File#Fd().";
const UINTPTR = "std builtin/uintptr#";
const global = new Map<string, IntelSymbol>([
  [
    PROGRAM,
    sym(PROGRAM, {
      kind: "struct",
      type: {
        shape: "struct",
        members: [
          {
            name: "ttyInput",
            kind: "field",
            type: { text: "*os.File", symbol: FILE },
            symbol: "x/Program#ttyInput.",
            exported: false,
          },
        ],
      },
      exported: true,
    }),
  ],
  [
    "x/Program#ttyInput.",
    sym("x/Program#ttyInput.", {
      kind: "field",
      declaredType: { text: "*os.File", symbol: FILE },
    }),
  ],
  [
    ERROR,
    sym(ERROR, {
      kind: "interface",
      def: { where: "stdlib", path: "builtin/builtin.go", module: "std" },
      type: {
        shape: "interface",
        members: [
          {
            name: "Error",
            kind: "method",
            sig: {
              params: [],
              returns: [{ type: { text: "string", symbol: STRING } }],
            },
            symbol: ERROR_METHOD,
            exported: true,
          },
        ],
      },
    }),
  ],
  [
    ERROR_METHOD,
    sym(ERROR_METHOD, {
      kind: "method",
      def: { where: "stdlib", path: "builtin/builtin.go", module: "std" },
      sig: {
        params: [],
        returns: [{ type: { text: "string", symbol: STRING } }],
      },
    }),
  ],
  [
    STRING,
    sym(STRING, {
      kind: "type",
      def: { where: "stdlib", path: "builtin/builtin.go", module: "std" },
      type: { shape: "primitive", members: [] },
    }),
  ],
  [
    FILE,
    sym(FILE, {
      kind: "struct",
      def: { where: "stdlib", path: "os/types.go", module: "std" },
      type: {
        shape: "struct",
        members: [
          {
            name: "Fd",
            kind: "method",
            sig: {
              params: [],
              returns: [{ type: { text: "uintptr", symbol: UINTPTR } }],
            },
            symbol: FD,
            exported: true,
          },
        ],
      },
    }),
  ],
  [
    FD,
    sym(FD, {
      kind: "method",
      def: { where: "stdlib", path: "os/file.go", module: "std" },
      sig: {
        params: [],
        returns: [{ type: { text: "uintptr", symbol: UINTPTR } }],
      },
    }),
  ],
  [
    UINTPTR,
    sym(UINTPTR, {
      kind: "type",
      def: { where: "stdlib", path: "builtin/builtin.go", module: "std" },
      type: { shape: "primitive", members: [] },
    }),
  ],
]);
const F = sym("x/F().", {
  sig: {
    keyword: "func",
    params: [{ name: "p", type: { text: "*Program", symbol: PROGRAM } }],
    returns: [{ type: { text: "error", symbol: ERROR } }],
  },
  exported: true,
});
const P = sym("local:f.go:1", {
  kind: "parameter",
  name: "p",
  signature: "var p *Program",
  declaredType: { text: "*Program", symbol: PROGRAM },
});
const records: IntelFileRecords = {
  path: "f.go",
  symbols: new Map([
    ["x/F().", F],
    ["local:f.go:1", P],
    [PROGRAM, global.get(PROGRAM)!],
    [ERROR, global.get(ERROR)!],
  ]),
  occurrences: [
    { line: 0, col: 5, length: 1, symbolId: "x/F().", role: "def" },
    { line: 0, col: 7, length: 1, symbolId: "local:f.go:1", role: "def" },
    { line: 0, col: 10, length: 7, symbolId: PROGRAM, role: "type" },
    { line: 0, col: 19, length: 5, symbolId: ERROR, role: "type" },
  ],
  lookup: (id) => global.get(id),
};
const input = (policy = SHARE_POLICIES.typed): JoinInput => ({
  source: SOURCE,
  lines: LINES,
  chunkDefs: CHUNKS,
  fileId: "0001_f",
  meta: {
    language: "go",
    codebase: "x",
    commit: "abc",
    tool: "t",
    tier: "precise",
  },
  corpus: {
    fileIdByPath: new Map([["f.go", "0001_f"]]),
    chunkDefsByPath: new Map([["f.go", CHUNKS]]),
  },
  policy,
});

describe("intel/join v2", () => {
  it("resolves ids to file indices, adds level-1 types + members, bounds growth at level 1", () => {
    const { intel, stats, sharedIds } = joinIntel(records, input());
    const ids = intel.symbols.map((s) => s.id);
    // direct: F, p, Program, error; added: ttyInput (member of Program), File (field type), Error() (member of error), string (return of Error)?
    expect(ids.slice(0, 4)).toEqual(["x/F().", "local:f.go:1", PROGRAM, ERROR]);
    expect(ids).toContain("x/Program#ttyInput.");
    expect(ids).toContain(FILE);
    expect(ids).toContain(ERROR_METHOD);
    expect(ids).toContain(STRING); // named by error's member sig (level-0 type's members are part of its record)
    // level-1 File's members (Fd) and Fd's uintptr are NOT added
    expect(ids).not.toContain(FD);
    expect(ids).not.toContain(UINTPTR);
    const idx = (id: string): number => ids.indexOf(id);
    expect(intel.symbols[0]?.sig).toEqual({
      keyword: "func",
      params: [{ name: "p", type: { text: "*Program", symbol: idx(PROGRAM) } }],
      returns: [{ type: { text: "error", symbol: idx(ERROR) } }],
    });
    expect(intel.symbols[1]?.declaredType).toEqual({
      text: "*Program",
      symbol: idx(PROGRAM),
    });
    expect(intel.symbols[idx(PROGRAM)]?.type?.members[0]).toEqual({
      name: "ttyInput",
      kind: "field",
      type: { text: "*os.File", symbol: idx(FILE) },
      symbol: idx("x/Program#ttyInput."),
      exported: false,
    });
    // the level-1 File record resolves nothing new: Fd member without symbol, uintptr without symbol
    expect(intel.symbols[idx(FILE)]?.type?.members[0]).toEqual({
      name: "Fd",
      kind: "method",
      sig: { params: [], returns: [{ type: { text: "uintptr" } }] },
      exported: true,
    });
    expect(intel.symbols[idx(FILE)]?.def.module).toBe("std");
    expect(stats.addedSymbols).toBe(ids.length - 4);
    // typed policy: everything non-local with structure is shared
    expect([...sharedIds].sort()).toEqual(
      [
        ERROR,
        ERROR_METHOD,
        "x/F().",
        "x/Program#ttyInput.",
        PROGRAM,
        STRING,
        FILE,
      ].sort(),
    );
    expect(sharedIds.has("local:f.go:1")).toBe(false);
    const served = toServedIntel(intel, sharedIds);
    expect(() => CodeFileIntelSchema.parse(served)).not.toThrow();
    expect(served.symbols[0]).toEqual({ id: "x/F().", shared: true });
    expect(served.symbols[1]?.id).toBe("local:f.go:1");
    expect(served.symbols[1]).not.toHaveProperty("shared");
  });

  it("external policy keeps corpus inline and does not add members; none = v1 layout", () => {
    const ext = joinIntel(records, input(SHARE_POLICIES.external));
    const ids = ext.intel.symbols.map((s) => s.id);
    expect(ids).not.toContain("x/Program#ttyInput."); // member link not added …
    expect(ids).toContain(FILE); // … but the field TYPE still is (drillable chip)
    expect(ext.intel.symbols[2]?.type?.members[0]?.symbol).toBeUndefined();
    expect([...ext.sharedIds].sort()).toEqual([ERROR, STRING, FILE].sort()); // Error() is a member link → not added under this policy
    const none = joinIntel(records, input(SHARE_POLICIES.none));
    expect(none.sharedIds.size).toBe(0);
    expect(() => sharePolicyOf("bogus")).toThrow(/unknown intel share policy/);
    expect(sharePolicyOf(undefined)).toBe(SHARE_POLICIES.typed);
  });

  it("builds a shared doc with symbolId references (unknown targets pruned) that the loader materialises", () => {
    const { intel, sharedIds, sharedSymbols } = joinIntel(records, input());
    const known = new Set(intel.symbols.map((s) => s.id));
    const shared = buildSharedDoc(
      input().meta,
      sharedSymbols,
      input().corpus,
      known,
    );
    expect(() => CodeIntelSharedSchema.parse(shared)).not.toThrow();
    expect(Object.keys(shared.symbols)).toEqual([...sharedIds].sort());
    const file = shared.symbols[FILE];
    // Fd is not known anywhere → its symbolId is pruned; uintptr likewise
    expect(file?.type?.members[0]).toEqual({
      name: "Fd",
      kind: "method",
      sig: { params: [], returns: [{ type: { text: "uintptr" } }] },
      exported: true,
    });
    const program = shared.symbols[PROGRAM];
    expect(program?.type?.members[0]).toMatchObject({
      symbolId: "x/Program#ttyInput.",
      type: { text: "*os.File", symbolId: FILE },
    });
    expect(JSON.stringify(shared)).not.toMatch(/"symbol":\d/);
    // loader round trip: stubs materialised, symbolId → per-file index
    const served = toServedIntel(intel, sharedIds);
    const back = materialiseIntel(served, shared);
    expect(back.unresolvedStubs).toEqual([]);
    expect(back.appended).toEqual([]);
    expect(back.intel.symbols.map((s) => s.id)).toEqual(
      intel.symbols.map((s) => s.id),
    );
    // the materialised records equal the join's (the loader keeps the
    // `symbolId` it resolved next to the per-file `symbol` it assigned)
    expect(
      JSON.parse(
        JSON.stringify(back.intel.symbols)
          .replace(/"symbolId":"[^"]*",?/g, "")
          .replace(/,}/g, "}"),
      ),
    ).toEqual(intel.symbols);
    // no shared doc: every stub becomes an explicit unresolved placeholder
    const none = materialiseIntel(served, undefined);
    expect(none.unresolvedStubs.sort()).toEqual([...sharedIds].sort());
    expect(
      materialiseIntel(served, { ...shared, symbols: {} }).unresolvedStubs
        .length,
    ).toBe(sharedIds.size);
    expect(
      materialiseIntel(toServedIntel(intel, new Set()), undefined).intel,
    ).toEqual(intel);
  });
});
