// SPDX-License-Identifier: AGPL-3.0-only
import { describe, expect, it } from "vitest";
import {
  CodeLine,
  CodeFileIntelSchema,
  CodeIntelSharedSchema,
  isCodeIntelSymbolStub,
  type CodeIntelSymbol,
  type CodeIntelSymbolEntry,
} from "@monkeytype/schemas/codebases";
import {
  SHARE_POLICIES,
  toServedIntel,
  joinIntel,
  locateSourceLine,
  normalizeDoc,
  normalizeSignature,
  segmentAtColumn,
  type JoinInput,
} from "../../../scripts/codebases/intel/join";
import { buildSharedDoc } from "../../../scripts/codebases/intel/shared";
import type {
  IntelFileRecords,
  IntelSymbol,
} from "../../../scripts/codebases/intel/types";
import type { CurationChunk } from "../../../scripts/codebases/chunk";

/** A full record (the v1 tests never produce stubs). */
function full(e: CodeIntelSymbolEntry | undefined): CodeIntelSymbol {
  if (e === undefined || isCodeIntelSymbolStub(e)) throw new Error("stub");
  return e;
}

// Synthetic Go-ish file: 6 source lines, hand-tokenized (no tree-sitter needed).
const SOURCE = [
  "package util",
  "",
  "// Title upper-cases.",
  "func Title(s string) string {",
  "\treturn strings.ToUpper(s) // café",
  "}",
].join("\n");

const seg = (
  text: string,
  tokenType: CodeLine["segments"][number]["tokenType"],
  typeable = true,
): CodeLine["segments"][number] => ({
  text,
  tokenType,
  typeable,
  tokens: tokenType === "whitespace" || tokenType === "comment" ? 0 : 1,
});
const L = (segments: CodeLine["segments"], typeable = true): CodeLine => ({
  typeable,
  hasCode: typeable,
  tokenCount: segments.filter((s) => s.tokens > 0).length,
  segments,
});
const LINES: CodeLine[] = [
  L([seg("package", "keyword"), seg(" ", "whitespace"), seg("util", "plain")]),
  L([], false),
  L([seg("// Title upper-cases.", "comment", false)], false),
  L([
    seg("func", "keyword"),
    seg(" ", "whitespace"),
    seg("Title", "function"),
    seg("(", "punctuation"),
    seg("s", "variable"),
    seg(" ", "whitespace"),
    seg("string", "type"),
    seg(")", "punctuation"),
    seg(" ", "whitespace"),
    seg("string", "type"),
    seg(" ", "whitespace"),
    seg("{", "punctuation"),
  ]),
  L([
    seg("\t", "whitespace"),
    seg("return", "keyword"),
    seg(" ", "whitespace"),
    seg("strings", "variable"),
    seg(".", "punctuation"),
    seg("ToUpper", "function"),
    seg("(", "punctuation"),
    seg("s", "variable"),
    seg(")", "punctuation"),
    seg(" ", "whitespace", false),
    seg("// café", "comment", false),
  ]),
  L([seg("}", "punctuation")]),
];
// chunks: [1..2] import, [3..6] function
const CHUNKS = [
  { kind: "import" as const, startLine: 1, endLine: 2 },
  { kind: "function" as const, startLine: 3, endLine: 6 },
];

const sym = (id: string, over: Partial<IntelSymbol> = {}): IntelSymbol => ({
  id,
  kind: "function",
  name: id,
  signature: `func ${id}()`,
  def: { where: "corpus", path: "pkg/util/strings.go", line: 4 },
  tier: "precise",
  ...over,
});
const records: IntelFileRecords = {
  path: "pkg/util/strings.go",
  symbols: new Map<string, IntelSymbol>([
    ["Title", sym("Title", { doc: ["", "Title upper-cases.", ""] })],
    ["s", sym("s", { kind: "parameter", signature: "var s string" })],
    [
      "string",
      sym("string", {
        kind: "type",
        def: {
          where: "stdlib",
          path: "builtin/builtin.go",
          pkg: "builtin",
          version: "go1.27.0",
          url: "https://pkg.go.dev/builtin#string",
        },
      }),
    ],
    [
      "strings",
      sym("strings", {
        kind: "package",
        def: { where: "stdlib", path: "strings", pkg: "strings" },
      }),
    ],
    [
      "ToUpper",
      sym("ToUpper", {
        qualifiedName: "strings.ToUpper",
        signature: "x".repeat(300),
        def: {
          where: "stdlib",
          path: "strings/strings.go",
          pkg: "strings",
          url: "https://pkg.go.dev/strings#ToUpper",
        },
      }),
    ],
    [
      "other",
      sym("other", { def: { where: "corpus", path: "pkg/other.go", line: 9 } }),
    ],
  ]),
  occurrences: [
    { line: 3, col: 5, length: 5, symbolId: "Title", role: "def" },
    { line: 3, col: 11, length: 1, symbolId: "s", role: "def" },
    { line: 3, col: 13, length: 6, symbolId: "string", role: "type" },
    { line: 3, col: 21, length: 6, symbolId: "string", role: "type" },
    { line: 4, col: 8, length: 7, symbolId: "strings", role: "ref" },
    { line: 4, col: 16, length: 7, symbolId: "ToUpper", role: "call" },
    { line: 4, col: 24, length: 1, symbolId: "s", role: "local" },
    { line: 4, col: 24, length: 1, symbolId: "other", role: "ref" }, // duplicate segment → one dropped (deterministic by symbolId)
    { line: 4, col: 17, length: 6, symbolId: "ToUpper", role: "call" }, // mid-segment → dropped
    { line: 2, col: 3, length: 5, symbolId: "Title", role: "ref" }, // comment line → non-typeable
    { line: 4, col: 8, length: 7, symbolId: "nope", role: "ref" }, // unknown symbol
    { line: 0, col: 8, length: 4, symbolId: "other", role: "def" }, // fine: line 0 `util`
  ],
  enclosing: [{ line: 3, endLine: 5, symbolId: "Title" }],
};
const input: JoinInput = {
  source: SOURCE,
  lines: LINES,
  chunkDefs: CHUNKS,
  fileId: "0001_strings",
  meta: {
    language: "go",
    codebase: "bubbletea",
    commit: "abc",
    tool: "test-tool 1.0",
    tier: "precise",
  },
  corpus: {
    fileIdByPath: new Map([
      ["pkg/util/strings.go", "0001_strings"],
      ["pkg/other.go", "0002_other"],
    ]),
    chunkDefsByPath: new Map<string, CurationChunk[]>([
      ["pkg/util/strings.go", CHUNKS],
      ["pkg/other.go", [{ kind: "other", startLine: 1, endLine: 20 }]],
    ]),
  },
};

describe("intel/join", () => {
  it("maps (line, col) → (chunk, line, segment), drops bad occurrences, numbers symbols by first use", () => {
    const { intel, stats } = joinIntel(records, input);
    expect(() => CodeFileIntelSchema.parse(intel)).not.toThrow();
    expect(intel.lines.map((l) => [l.c, l.l, l.enclosing, l.refs])).toEqual([
      [0, 0, undefined, [[2, 0, "def"]]], // util → other (def)
      [
        1,
        1,
        1,
        [
          [2, 1, "def"],
          [4, 2, "def"],
          [6, 3, "type"],
          [9, 3, "type"],
        ],
      ], // chunk 1 starts at the comment
      [
        1,
        2,
        1,
        [
          [3, 4, "ref"],
          [5, 5, "call"],
          [7, 0, "ref"],
        ],
      ], // duplicate segment: (line, col, symbolId) order → "other" wins over "s"
      [1, 3, 1, []], // `}` only enclosing
    ]);
    expect(intel.symbols.map((s) => s.id)).toEqual([
      "other",
      "Title",
      "s",
      "string",
      "strings",
      "ToUpper",
    ]);
    expect(stats).toMatchObject({
      occurrences: 12,
      refs: 8,
      lines: 4,
      symbols: 6,
      symbolsWithDoc: 1,
      droppedDuplicate: 1,
      droppedNoSegment: 1,
      droppedNonTypeable: 1,
      droppedUnknownSymbol: 1,
    });
    // corpus defs get served coordinates from the corpus index
    const title = full(intel.symbols[1]);
    expect(title.def).toEqual({
      where: "corpus",
      path: "pkg/util/strings.go",
      line: 4,
      fileId: "0001_strings",
      chunkIndex: 1,
      lineIndex: 1,
    });
    expect(full(intel.symbols[4]).def).toEqual({
      where: "stdlib",
      path: "strings",
      pkg: "strings",
    });
    expect(title.doc).toEqual(["Title upper-cases."]);
    expect(full(intel.symbols[0]).def).toEqual({
      where: "corpus",
      path: "pkg/other.go",
      line: 9,
      fileId: "0002_other",
      chunkIndex: 0,
      lineIndex: 8,
    });
    // caps + key order
    expect(full(intel.symbols[5]).signature.length).toBe(200);
    expect(full(intel.symbols[5]).signature.endsWith("…")).toBe(true);
    expect(Object.keys(full(intel.symbols[5]))).toEqual([
      "id",
      "kind",
      "name",
      "qualifiedName",
      "signature",
      "def",
      "tier",
    ]);
    expect(intel).toMatchObject({
      version: 1,
      fileId: "0001_strings",
      tool: "test-tool 1.0",
      tier: "precise",
      commit: "abc",
    });
  });

  it("is deterministic regardless of occurrence order", () => {
    const shuffled: IntelFileRecords = {
      ...records,
      occurrences: [...records.occurrences].reverse(),
    };
    expect(JSON.stringify(joinIntel(shuffled, input).intel)).toBe(
      JSON.stringify(joinIntel(records, input).intel),
    );
  });

  it("drops occurrences outside every chunk (curated gaps) and handles empty records", () => {
    const gappy: JoinInput = {
      ...input,
      chunkDefs: [{ kind: "function", startLine: 4, endLine: 6 }],
    };
    const { intel, stats } = joinIntel(records, gappy);
    expect(stats.droppedOutsideChunks).toBe(1); // `util` on line 1 (the comment line is counted as non-typeable first)
    expect(intel.lines[0]).toMatchObject({ c: 0, l: 0, enclosing: 0 }); // func Title is now chunk 0 line 0
    expect(intel.symbols[0]!.id).toBe("Title");
    expect(joinIntel(undefined, input).intel.lines).toEqual([]);
  });

  it("helpers: locateSourceLine / segmentAtColumn / normalizers", () => {
    expect(locateSourceLine(CHUNKS, 3)).toEqual({
      chunkIndex: 1,
      lineIndex: 0,
    });
    expect(locateSourceLine(CHUNKS, 7)).toBeUndefined();
    expect(segmentAtColumn(LINES[4]!, 16)).toEqual({
      segmentIndex: 5,
      text: "ToUpper",
    });
    expect(segmentAtColumn(LINES[4]!, 17)).toBeUndefined();
    expect(normalizeSignature("  func   X(\n a int) ")).toBe("func X( a int)");
    expect(normalizeDoc(["", " a ", "", "b", ""])).toEqual([" a", "", "b"]);
    expect(normalizeDoc([""])).toBeUndefined();
    expect(
      normalizeDoc(Array.from({ length: 20 }, (_, i) => `l${i}`))?.length,
    ).toBe(12);
  });
});

describe("intel/join v2", () => {
  it("carries sig/type/declaredType with ids resolved to per-file indices, appends referenced symbols, emits stubs for shared ones", () => {
    const v2: IntelFileRecords = {
      ...records,
      symbols: new Map<string, IntelSymbol>([
        [
          "Title",
          sym("Title", {
            exported: true,
            sig: {
              keyword: "func",
              params: [
                { name: "s", type: { text: "string", symbol: "string" } },
              ],
              returns: [
                {
                  type: {
                    text: "*Program",
                    symbol: "Program",
                    parts: [{ text: "Program", symbol: "Program", at: [1, 8] }],
                  },
                },
              ],
            },
          }),
        ],
        [
          "s",
          sym("s", {
            kind: "parameter",
            declaredType: { text: "string", symbol: "string" },
          }),
        ],
        [
          "string",
          sym("string", {
            kind: "type",
            shared: true,
            def: {
              where: "stdlib",
              path: "builtin/builtin.go",
              pkg: "builtin",
              module: "builtin",
            },
          }),
        ],
        [
          "strings",
          sym("strings", {
            kind: "package",
            def: { where: "stdlib", path: "strings", pkg: "strings" },
          }),
        ],
        [
          "ToUpper",
          sym("ToUpper", {
            shared: true,
            def: {
              where: "stdlib",
              path: "strings/strings.go",
              pkg: "strings",
            },
          }),
        ],
        [
          "other",
          sym("other", {
            def: { where: "corpus", path: "pkg/other.go", line: 9 },
          }),
        ],
        [
          "Program",
          sym("Program", {
            kind: "struct",
            def: { where: "corpus", path: "pkg/other.go", line: 20 },
            type: {
              shape: "struct",
              members: [
                {
                  name: "b",
                  kind: "field",
                  type: { text: "string", symbol: "string" },
                },
                {
                  name: "Run",
                  kind: "method",
                  exported: true,
                  symbol: "Title",
                },
                {
                  name: "x",
                  kind: "field",
                  type: { text: "Missing", symbol: "nope" },
                },
              ],
            },
          }),
        ],
      ]),
    };
    // the spec's rule of thumb (corpus inline, stdlib/external structure or
    // `shared: true` records stubbed); the `typed` default is covered by
    // join-v2.spec
    const {
      intel: full,
      stats,
      sharedIds,
    } = joinIntel(v2, {
      ...input,
      policy: SHARE_POLICIES.external,
    });
    const intel = toServedIntel(full, sharedIds);
    expect(() => CodeFileIntelSchema.parse(intel)).not.toThrow();
    // occurrence order first, then Program appended by Title's return type
    expect(intel.symbols.map((s) => s.id)).toEqual([
      "other",
      "Title",
      "s",
      "string",
      "strings",
      "ToUpper",
      "Program",
    ]);
    expect(intel.symbols[3]).toEqual({ id: "string", shared: true });
    expect(intel.symbols[5]).toEqual({ id: "ToUpper", shared: true });
    const title = intel.symbols[1] as Extract<
      (typeof intel.symbols)[number],
      { kind: string }
    >;
    expect(title.sig).toEqual({
      keyword: "func",
      params: [{ name: "s", type: { text: "string", symbol: 3 } }],
      returns: [
        {
          type: {
            text: "*Program",
            symbol: 6,
            parts: [{ text: "Program", symbol: 6, at: [1, 8] }],
          },
        },
      ],
    });
    expect(title.exported).toBe(true);
    expect(Object.keys(title)).toEqual([
      "id",
      "kind",
      "name",
      "signature",
      "def",
      "tier",
      "exported",
      "sig",
    ]);
    const program = intel.symbols[6] as typeof title;
    // members: exported first, then by name; unresolvable ids dropped, not guessed
    expect(
      program.type?.members.map((m) => [m.name, m.symbol, m.type?.symbol]),
    ).toEqual([
      ["Run", 1, undefined],
      ["b", undefined, 3],
      ["x", undefined, undefined],
    ]);
    expect(program.def).toMatchObject({
      fileId: "0002_other",
      chunkIndex: 0,
      lineIndex: 19,
    });
    expect((intel.symbols[2] as typeof title).declaredType).toEqual({
      text: "string",
      symbol: 3,
    });
    expect(stats).toMatchObject({
      symbols: 7,
      addedSymbols: 1,
      sharedSymbols: 2,
    });
  });

  it("buildSharedDoc: sorted keys, symbolId references, corpus coordinates never", () => {
    const shared = new Map<string, IntelSymbol>([
      [
        "b/Two",
        sym("b/Two", {
          kind: "type",
          def: { where: "stdlib", path: "b", pkg: "b", module: "b" },
          type: {
            shape: "interface",
            members: [
              {
                name: "M",
                kind: "method",
                exported: true,
                sig: {
                  params: [],
                  returns: [{ type: { text: "One", symbol: "a/One" } }],
                },
              },
            ],
          },
        }),
      ],
      [
        "a/One",
        sym("a/One", {
          kind: "type",
          def: { where: "stdlib", path: "a", pkg: "a" },
          type: {
            shape: "struct",
            members: [],
            underlying: { text: "Two", symbol: "b/Two" },
          },
        }),
      ],
    ]);
    const doc = buildSharedDoc(input.meta, shared, input.corpus, new Set());
    expect(() => CodeIntelSharedSchema.parse(doc)).not.toThrow();
    expect(Object.keys(doc.symbols)).toEqual(["a/One", "b/Two"]);
    expect(doc.symbols["a/One"]?.type?.underlying).toEqual({
      text: "Two",
      symbolId: "b/Two",
    });
    expect(
      doc.symbols["b/Two"]?.type?.members[0]?.sig?.returns[0]?.type,
    ).toEqual({ text: "One", symbolId: "a/One" });
    expect(JSON.stringify(doc)).not.toMatch(/"symbol":\d/);
    expect(doc.symbols["b/Two"]?.def.module).toBe("b");
    expect(doc).toMatchObject({
      version: 1,
      language: "go",
      codebase: "bubbletea",
      commit: "abc",
      tool: "test-tool 1.0",
    });
  });
});
