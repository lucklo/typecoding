// SPDX-License-Identifier: AGPL-3.0-only
import { describe, expect, it } from "vitest";
import {
  CodeFile,
  CodeFileIntel,
  CodeFileIntelResolved,
  type CodeIntelShared,
  type CodeIntelSymbol,
} from "@monkeytype/schemas/codebases";
import {
  checkFileIntel,
  checkSharedDoc,
  emptyIntelStats,
  formatIntelReport,
  segmentNamesSymbol,
} from "../../../scripts/codebases/intel/check";
import errorsFile from "../../fixtures/intel/0002_errors.json";
import errorsIntel from "../../fixtures/intel/0002_errors.intel.json";

const FILE = errorsFile as unknown as CodeFile;
const INTEL = errorsIntel as unknown as CodeFileIntelResolved;

function run(intel: CodeFileIntel, file: CodeFile = FILE) {
  const stats = { ...emptyIntelStats(), files: 1, filesWithIntel: 1 };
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
      symbols: INTEL.symbols.map((s, i) =>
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

  it("v2: validates structure indices, parts offsets, member order, stubs and the shared table", () => {
    const base = structuredClone(INTEL);
    const fn = base.symbols.find((s) => s.kind === "function")!;
    fn.sig = {
      keyword: "func",
      params: [{ name: "err", type: { text: "error", symbol: 999 } }],
      returns: [],
    };
    const ty = base.symbols.find(
      (s) => s.kind === "type" || s.kind === "interface",
    )!;
    ty.type = {
      shape: "interface",
      members: [
        { name: "b", kind: "method", exported: false },
        { name: "A", kind: "method", exported: true, symbol: 0 },
      ],
      memberTotal: 1,
    };
    const v = base.symbols.find(
      (s) => s.kind === "parameter" || s.kind === "variable",
    )!;
    v.declaredType = {
      text: "map[string]*Program",
      parts: [{ text: "Program", symbol: 0, at: [11, 18] }],
    };
    const { problems, stats } = run(base);
    expect(problems.some((p) => p.includes("symbol #999 out of range"))).toBe(
      true,
    );
    expect(problems.some((p) => p.includes("members not sorted"))).toBe(true);
    expect(problems.some((p) => p.includes("memberTotal 1 < 2"))).toBe(true);
    expect(
      problems.some((p) => p.includes('part "Program" != text slice')),
    ).toBe(true);
    expect(stats.functionSymbols).toBeGreaterThan(0);
    expect(stats.functionSymbolsWithSig).toBe(1);
    expect(stats.typeSymbolsWithMembers).toBe(1);
    // a stub without a shared table is a hard problem; with one it resolves
    const stubbed = structuredClone(INTEL);
    const target = stubbed.symbols[0]!;
    (stubbed.symbols as unknown[])[0] = { id: target.id, shared: true };
    const noShared = run(stubbed);
    expect(
      noShared.problems.some((p) =>
        p.includes("has no record in the shared doc"),
      ),
    ).toBe(true);
    const shared: CodeIntelShared = {
      version: 1,
      language: "go",
      codebase: "bubbletea",
      commit: stubbed.commit,
      tool: stubbed.tool,
      symbols: {
        [target.id]: {
          ...target,
          sig: {
            params: [{ name: "x", type: { text: "T", symbolId: "nope" } }],
            returns: [],
          },
        } as CodeIntelSymbol,
      },
    };
    const stats2 = { ...emptyIntelStats(), sharedTargets: new Set<string>() };
    const problems2: string[] = [];
    const warnings2: string[] = [];
    checkFileIntel(FILE, stubbed, {
      stats: stats2,
      problems: problems2,
      warnings: warnings2,
      loadFile: () => undefined,
      shared,
    });
    expect(problems2).toEqual([]);
    expect(stats2.sharedStubs).toBe(1);
    checkSharedDoc(shared, {
      stats: stats2,
      problems: problems2,
      warnings: warnings2,
    });
    expect(
      problems2.some((p) => p.includes("symbolId nope resolves to nothing")),
    ).toBe(true);
    expect(stats2.sharedSymbols).toBe(1);
    // a symbolId that some sidecar carries inline is resolvable
    const stats3 = { ...emptyIntelStats(), sharedTargets: new Set(["nope"]) };
    const problems3: string[] = [];
    checkSharedDoc(shared, {
      stats: stats3,
      problems: problems3,
      warnings: [],
    });
    expect(problems3).toEqual([]);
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
