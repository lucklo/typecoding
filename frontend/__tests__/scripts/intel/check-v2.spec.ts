// SPDX-License-Identifier: AGPL-3.0-only
import { describe, expect, it } from "vitest";
import {
  CodeFile,
  CodeFileIntel,
  CodeIntelShared,
  CodeIntelSymbol,
} from "@monkeytype/schemas/codebases";
import {
  checkFileIntel,
  checkSharedDoc,
  emptyIntelStats,
  formatIntelReport,
} from "../../../scripts/codebases/intel/check";
import ttyFile from "../../fixtures/intel/v2/0026_tty.json";
import ttyIntel from "../../fixtures/intel/v2/0026_tty.intel.json";
import ttyShared from "../../fixtures/intel/v2/bubbletea.intel-shared.json";

const FILE = ttyFile as unknown as CodeFile;
const INTEL = ttyIntel as unknown as CodeFileIntel;
const SHARED = ttyShared as unknown as CodeIntelShared;

function run(
  intel: CodeFileIntel,
  shared: CodeIntelShared | undefined = SHARED,
) {
  const stats = { ...emptyIntelStats(), files: 1, filesWithIntel: 1 };
  const problems: string[] = [];
  const warnings: string[] = [];
  if (shared !== undefined) {
    checkSharedDoc(shared, { stats, problems, warnings });
  }
  checkFileIntel(FILE, intel, {
    stats,
    problems,
    warnings,
    spineIds: new Set([
      "0026_tty",
      "0032_tea",
      "0002_clipboard",
      "0006_tty_unix",
      "0019_screen",
    ]),
    loadFile: () => undefined,
    shared,
  });
  return { stats, problems, warnings };
}

describe("intel/check v2 (sig / type / members / shared table)", () => {
  it("accepts the v2 fixture + shared doc and reports the v2 coverage", () => {
    const { stats, problems, warnings } = run(INTEL);
    expect(problems).toEqual([]);
    expect(warnings).toEqual([]);
    expect(stats.sharedStubs).toBe(7);
    expect(stats.sharedSymbols).toBe(15);
    expect(stats.symbolsWithSig).toBe(20); // 20 inline (corpus) sigs; the 5 shared sigs are counted by checkSharedDoc
    expect(stats.symbolsWithType).toBeGreaterThanOrEqual(8);
    expect(stats.symbolsWithDeclaredType).toBeGreaterThan(30);
    expect(stats.members).toBeGreaterThan(80);
    expect(stats.typeRefsResolved).toBeGreaterThan(0);
    expect(
      formatIntelReport({ dir: "x", problems, warnings, stats }),
    ).toContain("shared: 7 stubs in files; shared doc 15 symbols");
  });

  it("flags a stub without a shared record, out-of-range / unresolvable refs, bad parts and memberTotal", () => {
    const symbols = INTEL.symbols.map((s) =>
      structuredClone(s),
    ) as CodeFileIntel["symbols"];
    symbols[31] = { id: "nowhere", shared: true };
    const program = symbols[9] as CodeIntelSymbol;
    program.type!.memberTotal = 3; // < members.length
    program.type!.members[0]!.symbol = 9999;
    program.type!.members[1]!.type = {
      text: "map[string]*Program",
      symbol: 9,
      parts: [
        { text: "Program", at: [20, 27] },
        { text: "string", at: [4, 10] },
      ],
    };
    const p = symbols[27] as CodeIntelSymbol;
    p.declaredType = { text: "*Program", symbolId: "not-a-symbol" };
    const { problems } = run({ ...INTEL, symbols });
    expect(
      problems.some((x) => x.includes("shared stub #31 nowhere has no record")),
    ).toBe(true);
    expect(problems.some((x) => x.includes("memberTotal 3 <"))).toBe(true);
    expect(problems.some((x) => x.includes("symbol #9999 out of range"))).toBe(
      true,
    );
    expect(problems.some((x) => x.includes("parts not sorted"))).toBe(true);
    expect(
      problems.some((x) => x.includes("part") && x.includes("!= text slice")),
    ).toBe(true);
    expect(
      problems.some((x) =>
        x.includes("symbolId not-a-symbol resolves to nothing"),
      ),
    ).toBe(true);
  });

  it("flags unsorted members, warns on structure on the wrong kind; forbids per-file indices in the shared doc", () => {
    const symbols = INTEL.symbols.map((s) =>
      structuredClone(s),
    ) as CodeFileIntel["symbols"];
    const program = symbols[9] as CodeIntelSymbol;
    program.type!.members.reverse();
    // a parameter with a sig and NO type at all: nothing describes it
    const param = symbols[27] as CodeIntelSymbol;
    param.sig = { params: [], returns: [] };
    delete param.declaredType;
    delete param.type;
    const { warnings, problems } = run({ ...INTEL, symbols });
    expect(problems.every((p) => p.includes("members not sorted"))).toBe(true);
    expect(problems.some((p) => p.includes("members not sorted"))).toBe(true);
    expect(warnings.some((w) => w.includes("has sig but kind parameter"))).toBe(
      true,
    );
    // ...but a function-VALUED parameter/constant/field (a `sig` next to the
    // declared type) is the ordinary shape wherever functions are values
    const ok = INTEL.symbols.map((x) =>
      structuredClone(x),
    ) as CodeFileIntel["symbols"];
    const valued = ok[27] as CodeIntelSymbol;
    valued.sig = { params: [], returns: [] };
    valued.declaredType = { text: "func()" };
    expect(
      run({ ...INTEL, symbols: ok }).warnings.some((w) =>
        w.includes("has sig but kind"),
      ),
    ).toBe(false);
    const shared = structuredClone(SHARED);
    const first = Object.values(shared.symbols)[0]!;
    first.declaredType = { text: "x", symbol: 1 };
    const bad = run(INTEL, shared);
    expect(
      bad.problems.some((x) =>
        x.includes("per-file symbol index inside the shared doc"),
      ),
    ).toBe(true);
  });
});
