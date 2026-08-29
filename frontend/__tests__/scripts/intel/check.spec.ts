// SPDX-License-Identifier: AGPL-3.0-only
import { describe, expect, it } from "vitest";
import {
  CodeFile,
  CodeFileIntel,
  CodeIntelSymbol,
} from "@monkeytype/schemas/codebases";
import {
  checkFileIntel,
  checkSymbolStructure,
  emptyStats,
  formatIntelReport,
  segmentNamesSymbol,
  type IntelCheckStats,
} from "../../../scripts/codebases/intel/check";
import errorsFile from "../../fixtures/intel/0002_errors.json";
import errorsIntel from "../../fixtures/intel/0002_errors.intel.json";

const FILE = errorsFile as unknown as CodeFile;
const INTEL = errorsIntel as unknown as CodeFileIntel;

function run(intel: CodeFileIntel, file: CodeFile = FILE) {
  const stats: IntelCheckStats = {
    ...emptyStats(),
    files: 1,
    filesWithIntel: 1,
  };
  const problems: string[] = [];
  const warnings: string[] = [];
  checkFileIntel(file, intel, {
    stats,
    problems,
    warnings,
    spineIds: new Set(["0002_errors", "0001_strings"]),
    loadFile: () => undefined,
  });
  return { stats, problems, warnings };
}

describe("intel/check", () => {
  it("accepts the hand-authored sample sidecar and reports coverage", () => {
    const { stats, problems, warnings } = run(INTEL);
    expect(problems).toEqual([]);
    expect(warnings).toEqual([]);
    expect(stats.typeableLines).toBe(6);
    expect(stats.linesWithRef).toBe(5);
    expect(stats.linesWithEnclosing).toBe(3);
    expect(stats.refs).toBe(13);
    expect(stats.symbols).toBe(INTEL.symbols.length);
    expect(stats.symbolsWithDoc).toBe(8);
    expect(stats.identifierSegments).toBeGreaterThan(10);
    expect(stats.identifierSegmentsReferenced).toBe(12); // every identifier except none... string import ref not an identifier segment
    expect(stats.tierMix).toEqual({
      "file:precise": 1,
      precise: INTEL.symbols.length,
    });
    expect(stats.whereMix).toEqual({ corpus: 4, stdlib: 5 });
    expect(stats.roleMix).toMatchObject({
      def: 4,
      call: 2,
      ref: 3,
      type: 2,
      import: 1,
    });
    const text = formatIntelReport({ dir: "x", problems, warnings, stats });
    expect(text).toContain("problems: 0");
  });

  it("flags bad coordinates, wrong segment text, unsorted lines, out-of-range indices", () => {
    const bad: CodeFileIntel = {
      ...INTEL,
      lines: [
        {
          c: 4,
          l: 1,
          refs: [
            [5, 8, "call"],
            [3, 1, "ref"],
          ],
        }, // unsorted refs
        { c: 4, l: 0, enclosing: 99, refs: [[2, 3, "def"]] }, // unsorted line, enclosing out of range, wrong symbol (New != IsNotFound)
        { c: 9, l: 0, refs: [] }, // no such line
        { c: 3, l: 1, refs: [[0, 0, "ref"]] }, // blank line: not typeable; segment 0 does not exist
      ],
    };
    const { problems } = run(bad);
    expect(problems.some((p) => p.includes("refs not sorted"))).toBe(true);
    expect(problems.some((p) => p.includes("lines not sorted"))).toBe(true);
    expect(problems.some((p) => p.includes("enclosing #99 out of range"))).toBe(
      true,
    );
    expect(
      problems.some((p) => p.includes('"IsNotFound" != symbol "New"')),
    ).toBe(true);
    expect(problems.some((p) => p.includes("line 9:0 does not exist"))).toBe(
      true,
    );
    expect(problems.some((p) => p.includes("line 3:1 is not typeable"))).toBe(
      true,
    );
    expect(problems.some((p) => p.includes("segment 0 does not exist"))).toBe(
      true,
    );
  });

  it("flags duplicate ids, unknown def fileIds and fileId mismatch; warns on fallback without confidence", () => {
    const bad: CodeFileIntel = {
      ...INTEL,
      fileId: "0009_wrong",
      symbols: (INTEL.symbols as CodeIntelSymbol[]).map((s, i) =>
        i === 1
          ? { ...s, id: INTEL.symbols[0]!.id, tier: "fallback" }
          : i === 2
            ? { ...s, def: { ...s.def, fileId: "0042_nope" } }
            : s,
      ),
    };
    const { problems, warnings } = run(bad);
    expect(problems.some((p) => p.includes("sidecar fileId 0009_wrong"))).toBe(
      true,
    );
    expect(problems.some((p) => p.includes("duplicate symbol id"))).toBe(true);
    expect(
      problems.some((p) => p.includes("def.fileId 0042_nope not in spine")),
    ).toBe(true);
    expect(warnings.some((w) => w.includes("has no confidence"))).toBe(true);
  });

  it("segmentNamesSymbol: exact, quoted import paths, qualified tails", () => {
    expect(segmentNamesSymbol("Is", "Is")).toBe(true);
    expect(segmentNamesSymbol('"errors"', "errors")).toBe(true);
    expect(segmentNamesSymbol('"github.com/x/ansi"', "ansi")).toBe(true);
    expect(segmentNamesSymbol("pkg.Name", "Name")).toBe(true);
    expect(segmentNamesSymbol("MyName", "Name")).toBe(false);
    expect(segmentNamesSymbol("x", "")).toBe(false);
  });
});

describe("intel/check v2", () => {
  const base = INTEL.symbols[0]!;
  const withStructure = (over: Partial<typeof base>) =>
    ({ ...base, ...over }) as typeof base & { shared?: never };
  it("validates sig/type/member indices, parts and member order", () => {
    const stats = emptyStats();
    const problems: string[] = [];
    const ok = withStructure({
      sig: {
        params: [
          {
            name: "fd",
            type: {
              text: "map[string]*Program",
              symbol: 0,
              parts: [{ text: "Program", symbol: 1, at: [12, 19] }],
            },
          },
        ],
        returns: [],
      },
      type: {
        shape: "struct",
        members: [
          { name: "B", kind: "field", exported: true, symbol: 1 },
          { name: "a", kind: "method" },
        ],
        memberTotal: 2,
      },
    });
    checkSymbolStructure(ok, 2, "t", problems, stats, {
      sig: "symbolsWithSig",
      type: "symbolsWithType",
    });
    expect(problems).toEqual([]);
    expect(stats).toMatchObject({
      symbolsWithSig: 1,
      symbolsWithType: 1,
      members: 2,
      typeRefs: 1,
      typeRefsResolved: 1,
    });
    const bad = withStructure({
      sig: {
        params: [
          {
            type: {
              text: "X",
              symbol: 7,
              parts: [{ text: "Y", symbol: 0, at: [0, 1] }],
            },
          },
        ],
        returns: [],
      },
      type: {
        shape: "class",
        members: [
          { name: "a", kind: "method" },
          { name: "B", kind: "field", exported: true, symbol: 9 },
        ],
        memberTotal: 1,
      },
      declaredType: { text: "T", symbol: 3 },
    });
    problems.length = 0;
    checkSymbolStructure(bad, 2, "t", problems, stats, {
      sig: "symbolsWithSig",
      type: "symbolsWithType",
    });
    expect(problems.join("\n")).toMatch(/type ref #7 out of range/);
    expect(problems.join("\n")).toMatch(/part text "Y" != slice/);
    expect(problems.join("\n")).toMatch(/members not sorted at B/);
    expect(problems.join("\n")).toMatch(/member B #9 out of range/);
    expect(problems.join("\n")).toMatch(/memberTotal < members/);
    expect(problems.join("\n")).toMatch(
      /declaredType type ref #3 out of range/,
    );
  });

  it("accepts shared stubs that the shared doc knows and flags the others", () => {
    const intel = {
      ...INTEL,
      symbols: [
        ...INTEL.symbols,
        { id: "shared-1", shared: true as const },
        { id: "shared-2", shared: true as const },
      ],
    };
    const stats = emptyStats();
    const problems: string[] = [];
    checkFileIntel(FILE, intel, {
      stats,
      problems,
      warnings: [],
      sharedIds: new Set(["shared-1"]),
    });
    expect(stats.sharedStubs).toBe(2);
    expect(problems).toEqual([
      `0002_errors: shared stub #${INTEL.symbols.length + 1} shared-2 not in the shared doc`,
    ]);
  });
});
