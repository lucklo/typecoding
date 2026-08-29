// SPDX-License-Identifier: AGPL-3.0-only
import { describe, expect, it } from "vitest";
import {
  CodeFile,
  CodeFileIntel,
  CodeFileIntelResolved,
} from "@monkeytype/schemas/codebases";
import {
  checkFileIntel,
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

  it("segmentNamesSymbol: exact, quoted import paths, qualified tails", () => {
    expect(segmentNamesSymbol("Is", "Is")).toBe(true);
    expect(segmentNamesSymbol('"errors"', "errors")).toBe(true);
    expect(segmentNamesSymbol('"github.com/x/ansi"', "ansi")).toBe(true);
    expect(segmentNamesSymbol("pkg.Name", "Name")).toBe(true);
    expect(segmentNamesSymbol("MyName", "Name")).toBe(false);
    expect(segmentNamesSymbol("x", "")).toBe(false);
  });
});
