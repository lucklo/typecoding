// SPDX-License-Identifier: AGPL-3.0-only
/**
 * The three shared-layer defects fixed for v3 (intel-spec-v2 §1.1 / §2):
 *  S1 import aliases — a file may write a symbol under a name of its own;
 *  S2 corpus `def.path` validation — a path that is nowhere is a defect, a
 *     path outside the SERVED subset is not;
 *  S3 shared-doc sharding — a prefix partition of the sorted id space with a
 *     manifest the loader can binary-search.
 */
import { describe, expect, it } from "vitest";
import {
  CODE_INTEL_SHARED_MAX_BYTES,
  CodeFile,
  CodeFileIntel,
  CodeIntelShared,
  CodeIntelSymbol,
  intelSharedFileFor,
  intelSharedFiles,
} from "@monkeytype/schemas/codebases";
import {
  checkFileIntel,
  emptyIntelStats,
  segmentNamesSymbol,
} from "../../../scripts/codebases/intel/check";
import {
  collectAliases,
  type AliasSite,
} from "../../../scripts/codebases/intel/join";
import type { IntelSymbol } from "../../../scripts/codebases/intel/types";
import { shardSharedDoc } from "../../../scripts/codebases/intel/shared";
import ttyFile from "../../fixtures/intel/v2/0026_tty.json";
import ttyIntel from "../../fixtures/intel/v2/0026_tty.intel.json";
import ttyShared from "../../fixtures/intel/v2/bubbletea.intel-shared.json";

const FILE = ttyFile as unknown as CodeFile;
const INTEL = ttyIntel as unknown as CodeFileIntel;
const SHARED = ttyShared as unknown as CodeIntelShared;
const SPINE_IDS = new Set([
  "0026_tty",
  "0032_tea",
  "0002_clipboard",
  "0006_tty_unix",
  "0019_screen",
]);
const SPINE_PATHS = new Set(["tty.go", "tea.go", "clipboard.go", "screen.go"]);

function run(
  intel: CodeFileIntel,
  extra: Partial<Parameters<typeof checkFileIntel>[2]> = {},
) {
  const stats = { ...emptyIntelStats(), files: 1, filesWithIntel: 1 };
  const problems: string[] = [];
  const warnings: string[] = [];
  checkFileIntel(FILE, intel, {
    stats,
    problems,
    warnings,
    spineIds: SPINE_IDS,
    spinePaths: SPINE_PATHS,
    loadFile: () => undefined,
    shared: SHARED,
    language: "go",
    ...extra,
  });
  return { stats, problems, warnings };
}

/** The fixture's first line is `package tea` with a ref on segment 2. */
function withRenamedSegment(name: string): CodeFileIntel {
  const intel = structuredClone(INTEL);
  const sym = intel.symbols[0] as CodeIntelSymbol;
  sym.name = name;
  delete sym.qualifiedName;
  return intel;
}

describe("S1 — import aliases (intel-spec-v2 §1.1)", () => {
  it("a segment that is neither the name nor a declared alias is a problem", () => {
    const { problems } = run(withRenamedSegment("Renamed"));
    expect(
      problems.some((p) => p.includes('"tea" != symbol "Renamed"')),
    ).toBe(true);
  });

  it("the same segment passes once the file DECLARES it as an alias", () => {
    const intel = withRenamedSegment("Renamed");
    intel.aliases = [[0, "tea"]];
    const { problems, warnings, stats } = run(intel);
    expect(problems).toEqual([]);
    expect(warnings).toEqual([]);
    expect(stats.aliases).toBe(1);
    expect(stats.aliasedRefs).toBe(1);
  });

  it("an alias declared for a DIFFERENT symbol does not launder the ref", () => {
    const intel = withRenamedSegment("Renamed");
    intel.aliases = [[7, "tea"]];
    const { problems, warnings } = run(intel);
    expect(problems.some((p) => p.includes("!= symbol"))).toBe(true);
    // and the unused declaration is called out
    expect(warnings.some((w) => w.includes("no ref is written that way"))).toBe(
      true,
    );
  });

  it("rejects a malformed alias table (order, range, shape)", () => {
    const bad = structuredClone(INTEL);
    bad.aliases = [
      [1, "b"],
      [0, "a"],
    ];
    expect(run(bad).problems.some((p) => p.includes("aliases not sorted"))).toBe(
      true,
    );
    const oob = structuredClone(INTEL);
    oob.aliases = [[9999, "a"]];
    expect(run(oob).problems.some((p) => p.includes("out of range"))).toBe(true);
    const nonIdent = structuredClone(INTEL);
    nonIdent.aliases = [[0, "not an identifier"]];
    expect(
      run(nonIdent).problems.some((p) => p.includes("is not an identifier")),
    ).toBe(true);
  });

  describe("collectAliases — what the join derives without the adapter", () => {
    type Line = CodeFile["chunks"][0]["lines"][0];
    const line = (texts: string[]): Line => ({
      typeable: true,
      hasCode: true,
      tokenCount: texts.length,
      segments: texts.map((t) => ({
        text: t,
        tokenType: /^[A-Za-z_]\w*$/.test(t)
          ? ("plain" as const)
          : ("punctuation" as const),
        typeable: true,
        tokens: t.length,
      })),
    });
    // `import okio.Socket as OkioSocket` … then `OkioSocket` used twice
    const lines = [
      line(["import", " ", "okio", ".", "Socket", " as ", "OkioSocket"]),
      line(["val", " ", "s", ": ", "OkioSocket"]),
    ];
    const sym = (name: string): IntelSymbol => ({
      id: "kt:okio/Socket",
      kind: "class",
      name,
      signature: "",
      def: { where: "external", path: "" },
      tier: "precise",
    });
    const sites: AliasSite[] = [
      {
        sourceLine: 0,
        segmentIndex: 4,
        symbolId: "kt:okio/Socket",
        role: "import",
        ident: "Socket",
      },
      {
        sourceLine: 1,
        segmentIndex: 4,
        symbolId: "kt:okio/Socket",
        role: "type",
        ident: "OkioSocket",
      },
    ];

    it("binds a name written on the symbol's own import line", () => {
      const out = collectAliases(
        sites,
        lines,
        () => sym("Socket"),
        new Map(),
        "kotlin",
      );
      expect([...(out.get("kt:okio/Socket") ?? [])]).toEqual(["OkioSocket"]);
    });

    it("binds it for every symbol OF THAT NAME (class + constructor)", () => {
      const ctor = "kt:okio/Socket#<init>()";
      const out = collectAliases(
        [
          ...sites,
          {
            sourceLine: 1,
            segmentIndex: 6,
            symbolId: ctor,
            role: "call",
            ident: "OkioSocket",
          },
        ],
        lines,
        () => sym("Socket"),
        new Map(),
        "kotlin",
      );
      expect([...(out.get(ctor) ?? [])]).toEqual(["OkioSocket"]);
    });

    it("does NOT invent a binding for a name no import line spells", () => {
      const out = collectAliases(
        [
          {
            sourceLine: 1,
            segmentIndex: 4,
            symbolId: "kt:okio/Socket",
            role: "type",
            ident: "OkioSocket",
          },
        ],
        lines,
        () => sym("Socket"),
        new Map(),
        "kotlin",
      );
      expect(out.size).toBe(0);
    });

    it("takes the adapter's binding when it supplies one", () => {
      const out = collectAliases(
        [
          {
            sourceLine: 1,
            segmentIndex: 4,
            symbolId: "kt:okio/Socket",
            role: "type",
            ident: "OkioSocket",
          },
        ],
        lines,
        () => sym("Socket"),
        new Map([["kt:okio/Socket", new Set(["OkioSocket"])]]),
        "kotlin",
      );
      expect([...(out.get("kt:okio/Socket") ?? [])]).toEqual(["OkioSocket"]);
    });

    it("never binds a segment that already carries a ref of its own", () => {
      // `import okio.buffer` — `buffer` is unreferenced on the line but the
      // symbol is never written that way, so nothing is bound
      const out = collectAliases(
        [
          {
            sourceLine: 0,
            segmentIndex: 2,
            symbolId: "pkg:okio",
            role: "import",
            ident: "okio",
          },
        ],
        lines,
        () => sym("okio"),
        new Map(),
        "kotlin",
      );
      expect(out.size).toBe(0);
    });
  });

  it("C# spells an attribute without its `Attribute` suffix", () => {
    expect(segmentNamesSymbol("Obsolete", "ObsoleteAttribute", "csharp")).toBe(
      true,
    );
    expect(segmentNamesSymbol("[Obsolete]", "ObsoleteAttribute", "csharp")).toBe(
      true,
    );
    // not a suffix rule for other languages, and never a prefix match
    expect(segmentNamesSymbol("Obsolete", "ObsoleteAttribute", "go")).toBe(
      false,
    );
    expect(segmentNamesSymbol("Obs", "ObsoleteAttribute", "csharp")).toBe(false);
  });
});

describe("S2 — corpus def.path validation", () => {
  const withDefPath = (path: string): CodeFileIntel => {
    const intel = structuredClone(INTEL);
    const sym = intel.symbols[9] as CodeIntelSymbol; // struct Program, tea.go
    delete sym.def.fileId;
    delete sym.def.chunkIndex;
    delete sym.def.lineIndex;
    sym.def.path = path;
    return intel;
  };

  it("warns when the defining file IS served but no fileId was joined", () => {
    const { warnings, stats } = run(withDefPath("tea.go"));
    expect(
      warnings.some((w) => w.includes("is served (join miss)")),
    ).toBe(true);
    expect(stats.corpusDefsMissing).toBe(1);
  });

  it("warns when the path exists nowhere in the clone (the java case)", () => {
    const { warnings, stats } = run(withDefPath("com/google/gson/nowhere"), {
      inClone: (p) => p === "tea.go",
    });
    expect(
      warnings.some((w) =>
        w.includes(
          "def.path com/google/gson/nowhere does not exist in the clone",
        ),
      ),
    ).toBe(true);
    expect(stats.corpusDefsMissing).toBe(1);
  });

  it("does NOT warn for a real file the corpus does not serve", () => {
    const { warnings, stats } = run(withDefPath("internal/unserved.go"), {
      inClone: () => true,
    });
    expect(warnings).toEqual([]);
    expect(stats.corpusDefsUnserved).toBe(1);
    expect(stats.corpusDefsMissing).toBe(0);
  });

  it("without a clone it counts, never guesses (no false warnings)", () => {
    const { warnings, stats } = run(withDefPath("internal/unserved.go"));
    expect(warnings).toEqual([]);
    expect(stats.corpusDefsUnknown).toBe(1);
  });

  it("a package/module with no path at all is unverifiable, not a defect", () => {
    const intel = structuredClone(INTEL);
    const sym = intel.symbols[0] as CodeIntelSymbol; // package tea
    delete sym.def.fileId;
    delete sym.def.chunkIndex;
    delete sym.def.lineIndex;
    sym.def.path = "";
    const { warnings, stats } = run(intel, { inClone: () => false });
    expect(warnings).toEqual([]);
    expect(stats.corpusDefsUnknown).toBe(1);
  });
});

describe("S3 — shared-doc sharding (intel-spec-v2 §2)", () => {
  const doc = (n: number, pad: number): CodeIntelShared => {
    const symbols: Record<string, CodeIntelSymbol> = {};
    for (let i = 0; i < n; i++) {
      const id = `scip pkg${String(i).padStart(4, "0")} Sym#`;
      symbols[id] = {
        id,
        kind: "class",
        name: `Sym${i}`,
        signature: "x".repeat(pad),
        def: { where: "external", path: "p" },
        tier: "precise",
      };
    }
    return {
      version: 1,
      language: "go",
      codebase: "x",
      commit: "c",
      tool: "t",
      symbols,
    };
  };

  it("leaves a document that fits untouched (byte-for-byte)", () => {
    const d = doc(10, 10);
    const out = shardSharedDoc(d);
    expect(out).toHaveLength(1);
    expect(out[0]).toBe(d);
    expect(out[0]?.shard).toBeUndefined();
  });

  it("splits into contiguous id ranges, each under the cap", () => {
    const d = doc(400, 200);
    const out = shardSharedDoc(d, 20_000);
    expect(out.length).toBeGreaterThan(1);
    let prev = "";
    for (const [i, shard] of out.entries()) {
      const json = JSON.stringify(shard);
      expect(Buffer.byteLength(json)).toBeLessThanOrEqual(20_000);
      expect(shard.shard?.index).toBe(i);
      expect(shard.shard?.of).toBe(out.length);
      const ids = Object.keys(shard.symbols);
      expect(ids[0]).toBe(shard.shard?.from);
      expect(ids[ids.length - 1]).toBe(shard.shard?.to);
      const from = shard.shard?.from ?? "";
      expect(from > prev).toBe(true);
      prev = shard.shard?.to ?? "";
    }
    // every record survives, exactly once
    const all = out.flatMap((x) => Object.keys(x.symbols));
    expect(all).toEqual(Object.keys(d.symbols));
  });

  it("is deterministic: same input → same cut points", () => {
    const a = shardSharedDoc(doc(400, 200), 20_000).map((x) => x.shard?.from);
    const b = shardSharedDoc(doc(400, 200), 20_000).map((x) => x.shard?.from);
    expect(a).toEqual(b);
  });

  it("never splits one record, however large", () => {
    const out = shardSharedDoc(doc(3, 50_000), 1_000);
    expect(out).toHaveLength(3);
  });

  it("the manifest routes every id to the shard that holds it", () => {
    const d = doc(400, 200);
    const shards = shardSharedDoc(d, 20_000);
    const ref = {
      version: 1 as const,
      shards: shards.map((x, i) => ({
        from: x.shard?.from ?? "",
        file: `s${i}.intel-shared.json`,
        symbols: Object.keys(x.symbols).length,
      })),
    };
    expect(intelSharedFiles(ref)).toHaveLength(shards.length);
    shards.forEach((shard, i) => {
      for (const id of Object.keys(shard.symbols)) {
        expect(intelSharedFileFor(ref, id)).toBe(`s${i}.intel-shared.json`);
      }
    });
    // an id below the first shard still resolves (to shard 0), so one fetch
    // is always enough to decide that nothing holds it
    expect(intelSharedFileFor(ref, "")).toBe("s0.intel-shared.json");
    expect(intelSharedFileFor(ref, "zzz")).toBe(
      `s${shards.length - 1}.intel-shared.json`,
    );
    expect(intelSharedFileFor("one.intel-shared.json", "anything")).toBe(
      "one.intel-shared.json",
    );
    expect(intelSharedFileFor(undefined, "anything")).toBeUndefined();
  });

  it("the production cap is the spec's 8 MB", () => {
    expect(CODE_INTEL_SHARED_MAX_BYTES).toBe(8 * 1024 * 1024);
  });
});
