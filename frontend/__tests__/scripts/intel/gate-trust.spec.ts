// SPDX-License-Identifier: AGPL-3.0-only
/**
 * v3 — the gate cannot be disabled silently (trust findings N1, N2, N4, N5,
 * N6, N8).
 *
 * Across three rounds `--check-intel` has had three different silent-disable
 * paths: a filtered directory list, counting files instead of content, and a
 * ledger that vanishes. The class, not the ticket, is what these tests hold:
 * turning the gate off must be impossible by accident and impossible without
 * leaving a record in the artefact it applies to.
 *
 * Every case below was observed FAILING first, on the pre-change tree:
 *
 *  N1  ledger deleted → sweep `EXIT=0`, the dead codebase never named (with the
 *      ledger: `EXIT=1`, `1 REGISTERED codebase(s) … zig/n1-dead`); ledger
 *      replaced by `{ this is not json` → `EXIT=0` as well.
 *  N2  `--check-intel --intel-optional` on that corpus → `EXIT=0`, 17 ×
 *      `problems: 0`, while still printing the `REGISTERED …` line; the named
 *      form `--check-intel zig n1-dead --intel-optional` → `EXIT=0`.
 *  N4  `adoptTargetSymbol` on a corpus alias of a generated-`builtin` value:
 *      arm64 `std.builtin.CompilerBackend.stage2_llvm` / `def.line 1176` vs
 *      x86_64 `…stage2_x86_64` / 1190 — not identical across architecture.
 *  N5  a corpus built with `INTEL_CC_ALLOW_STDLIB_MISMATCH=1` recorded only the
 *      TARGET pin and passed the gate; nothing at `9ba099962` read any build
 *      record (`git grep -c intel-build 9ba099962 -- frontend/` → no hits).
 *  N6  199 callables with zero signatures → `EXIT=0`, `problems: 0`.
 *  N8  1070/10709 (fails) and 1071/10709 (passes) both printed `10.0%`.
 */
import { mkdtemp, mkdir, writeFile, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { CodeFile, CodeFileIntel } from "@monkeytype/schemas/codebases";
import {
  checkIntelDir,
  INTEL_BUILD_RECORD,
  INTEL_SIG_RATIO_MIN_CALLABLES,
  parseIntelLedger,
} from "../../../scripts/codebases/intel/check";
import {
  ccStdlibPinCheck,
  ccToolString,
} from "../../../scripts/codebases/intel/lang/cc";
import {
  adoptTargetSymbol,
  generatedBuiltinBindings,
  initialisedFromGeneratedBuiltin,
  type Origin,
} from "../../../scripts/codebases/intel/lang/zig/zigintel";
import type { IntelSymbol } from "../../../scripts/codebases/intel/types";
import ttyFile from "../../fixtures/intel/v2/0026_tty.json";
import ttyIntel from "../../fixtures/intel/v2/0026_tty.intel.json";

const FILE = ttyFile as unknown as CodeFile;
const INTEL = ttyIntel as unknown as CodeFileIntel;

const made: string[] = [];
afterEach(async () => {
  for (const d of made.splice(0)) {
    await rm(d, { recursive: true, force: true });
  }
});

async function corpusDir(n = 4): Promise<string> {
  const dir = await mkdtemp(join(tmpdir(), "intel-trust-"));
  made.push(dir);
  await mkdir(join(dir, "files"));
  for (let i = 0; i < n; i++) {
    const fileId = `${String(i).padStart(4, "0")}_tty`;
    await writeFile(
      join(dir, "files", `${fileId}.json`),
      JSON.stringify({ ...structuredClone(FILE), fileId }),
    );
    await writeFile(
      join(dir, "files", `${fileId}.intel.json`),
      JSON.stringify(structuredClone(INTEL)),
    );
  }
  return dir;
}

/* ------------------------------- N1 -------------------------------------- */

describe("N1 — a ledger that cannot be read fails the check, it does not empty it", () => {
  const P = "/repo/curation/intel.json";

  it("reads a real ledger", () => {
    expect([...parseIntelLedger('["zig/http.zig", "c/mimalloc"]', P)]).toEqual([
      "zig/http.zig",
      "c/mimalloc",
    ]);
  });

  it("an EMPTY ledger is legal, and is spelled []", () => {
    expect(parseIntelLedger("[]", P).size).toBe(0);
  });

  it("malformed JSON throws instead of registering nothing", () => {
    expect(() => parseIntelLedger("{ this is not json", P)).toThrow(
      /not valid JSON/,
    );
  });

  it("a JSON value that is not an array throws", () => {
    expect(() => parseIntelLedger('{"zig/http.zig": true}', P)).toThrow(
      /expected a JSON array/,
    );
    expect(() => parseIntelLedger("null", P)).toThrow(/expected a JSON array/);
  });

  it("an entry that is not <lang>/<slug> throws and is named", () => {
    expect(() => parseIntelLedger('["zig/http.zig", 7, "nope"]', P)).toThrow(
      /2 entry\/entries are not "<lang>\/<slug>": 7, "nope"/,
    );
  });
});

/* ------------------------------- N5 -------------------------------------- */

describe("N5 — an escape hatch is recorded in the artefact and fails the gate", () => {
  const TARGET = "ubuntu-24.04/clang-21/libstdc++-13/glibc-2.39";
  const BOX = "ubuntu-26.04/clang-21/libstdc++-15/glibc-2.43";
  const MAC = "macos-26/appleclang-21/libc++/darwin";
  const BASE = `ccintel 0.1.0 / libclang 21 (clang-python 21.1.7) / stdlib ${TARGET}`;

  it("the override marks the corpus NOT portable and names itself", () => {
    const v = ccStdlibPinCheck(BOX, TARGET, "linux", true);
    expect(v.level).toBe("foreign");
    expect(v.portable).toBe(false);
    expect(v.overrides).toEqual(["INTEL_CC_ALLOW_STDLIB_MISMATCH"]);
    expect(ccToolString(BASE, v)).toBe(
      `${BASE} (ingest host ${BOX}, MISMATCH allowed by INTEL_CC_ALLOW_STDLIB_MISMATCH=1 — NOT portable)`,
    );
  });

  it("macOS is foreign BY DESIGN and portable, but the host is now named", () => {
    const v = ccStdlibPinCheck(MAC, TARGET, "darwin", false);
    expect(v.portable).toBe(true);
    expect(v.overrides).toEqual([]);
    expect(ccToolString(BASE, v)).toContain(`ingest host ${MAC}`);
  });

  it("a host that IS the target records nothing extra", () => {
    const v = ccStdlibPinCheck(TARGET, TARGET, "linux", false);
    expect(v.level).toBe("match");
    expect(ccToolString(BASE, v)).toBe(BASE);
  });

  it("a non-portable build record is a PROBLEM", async () => {
    const dir = await corpusDir();
    await writeFile(
      join(dir, INTEL_BUILD_RECORD),
      JSON.stringify({
        version: 1,
        portable: false,
        overrides: ["INTEL_CC_ALLOW_STDLIB_MISMATCH"],
        host: BOX,
        target: TARGET,
        note: "MISMATCHED Linux host",
      }),
    );
    const r = await checkIntelDir(dir);
    expect(
      r.problems.filter((p) => p.includes("built NON-PORTABLY")),
    ).toHaveLength(1);
  });

  it("a build record that cannot be parsed is a PROBLEM, not an empty answer", async () => {
    const dir = await corpusDir();
    await writeFile(join(dir, INTEL_BUILD_RECORD), "{ not json");
    const r = await checkIntelDir(dir);
    expect(
      r.problems.filter((p) =>
        p.includes(`${INTEL_BUILD_RECORD} is unreadable`),
      ),
    ).toHaveLength(1);
  });

  it("no record at all is the normal case and adds nothing", async () => {
    const r = await checkIntelDir(await corpusDir());
    expect(r.problems.filter((p) => p.includes(INTEL_BUILD_RECORD))).toEqual(
      [],
    );
    expect(r.warnings.filter((w) => w.includes(INTEL_BUILD_RECORD))).toEqual(
      [],
    );
  });
});

/* ------------------------------- N6 / N8 --------------------------------- */

describe("N6 — zero signatures is a problem below the ratio guard too", () => {
  it("a corpus under the 200-callable guard with no sig at all fails", async () => {
    const dir = await mkdtemp(join(tmpdir(), "intel-trust-sig-"));
    made.push(dir);
    await mkdir(join(dir, "files"));
    const intel = structuredClone(INTEL);
    // 3 callables, none with a sig — under INTEL_SIG_RATIO_MIN_CALLABLES
    intel.symbols = intel.symbols.slice(0, 3).map((s) => {
      const next = { ...s, kind: "function" as const };
      delete (next as { sig?: unknown }).sig;
      return next;
    });
    await writeFile(
      join(dir, "files", "0000_tty.json"),
      JSON.stringify({ ...structuredClone(FILE), fileId: "0000_tty" }),
    );
    await writeFile(
      join(dir, "files", "0000_tty.intel.json"),
      JSON.stringify(intel),
    );
    const r = await checkIntelDir(dir);
    expect(r.stats.functionSymbols).toBeGreaterThan(0);
    expect(r.stats.functionSymbols).toBeLessThan(INTEL_SIG_RATIO_MIN_CALLABLES);
    expect(r.stats.functionSymbolsWithSig).toBe(0);
    expect(
      r.problems.filter((p) =>
        p.includes("the adapter emitted no signature at all"),
      ),
    ).toHaveLength(1);
  });

  it("N8 — a floor message distinguishes the two sides of its own boundary", async () => {
    const dir = await mkdtemp(join(tmpdir(), "intel-trust-pct-"));
    made.push(dir);
    await mkdir(join(dir, "files"));
    const intel = structuredClone(INTEL);
    intel.symbols = [];
    intel.lines = [];
    delete intel.aliases;
    await writeFile(
      join(dir, "files", "0000_tty.json"),
      JSON.stringify({ ...structuredClone(FILE), fileId: "0000_tty" }),
    );
    await writeFile(
      join(dir, "files", "0000_tty.intel.json"),
      JSON.stringify(intel),
    );
    const r = await checkIntelDir(dir);
    const msg = r.problems.find((p) =>
      p.includes("typeable line(s) carry a ref"),
    );
    // three decimals: 1070/10709 = 9.992% FAILS where 1071/10709 = 10.001%
    // PASSES; both used to print "10.0%"
    expect(msg).toMatch(/\(\d+\.\d{3}%, floor 10%\)/);
  });
});

/* ------------------------------- N4 -------------------------------------- */

describe("N4 — a CORPUS alias of a generated-builtin value is architecture-neutral", () => {
  const CORPUS: Origin = { where: "corpus", path: "src/posix.zig" };
  const SOURCE = [
    'const std = @import("std");',
    'const builtin = @import("builtin");',
    "const native_os = builtin.os.tag;",
    "",
  ].join("\n");

  const alias = (): IntelSymbol => ({
    id: "zig:src/posix.zig#be",
    kind: "constant",
    name: "be",
    signature: "const be = builtin.zig_backend",
    def: { where: "corpus", path: "src/posix.zig", line: 7 },
    tier: "precise",
    exported: false,
  });

  const backendMember = (
    name: "stage2_llvm" | "stage2_x86_64",
  ): IntelSymbol => ({
    id: `zig:std/builtin.zig#CompilerBackend.${name}`,
    kind: "constant",
    name,
    qualifiedName: `std.builtin.CompilerBackend.${name}`,
    signature: `${name} = ${name === "stage2_llvm" ? 2 : 6}`,
    doc: ["…", name === "stage2_llvm" ? "LLVM backend." : "x86_64 backend."],
    def: {
      where: "stdlib",
      path: "std/builtin.zig",
      line: name === "stage2_llvm" ? 1176 : 1190,
      pkg: "std",
      version: "0.16.0",
      url: `https://ziglang.org/documentation/0.16.0/std/#std.builtin.CompilerBackend.${name}`,
      module: "std",
    },
    tier: "precise",
    declaredType: {
      text: "CompilerBackend",
      symbol: "zig:std/builtin.zig#CompilerBackend",
    },
    exported: true,
  });

  it("recognises the local name bound to the generated builtin", () => {
    expect([...generatedBuiltinBindings(SOURCE)]).toEqual(["builtin"]);
    // `std.builtin` is an ordinary std file, not the generated one
    expect([...generatedBuiltinBindings("const b = std.builtin;\n")]).toEqual(
      [],
    );
  });

  it("recognises a declaration initialised from it, in both spellings", () => {
    const binds = generatedBuiltinBindings(SOURCE);
    expect(
      initialisedFromGeneratedBuiltin("const be = builtin.zig_backend", binds),
    ).toBe(true);
    expect(
      initialisedFromGeneratedBuiltin(
        'const os = @import("builtin").os.tag',
        new Set(),
      ),
    ).toBe(true);
    // ordinary corpus aliases are untouched
    expect(
      initialisedFromGeneratedBuiltin(
        "const Allocator = std.mem.Allocator",
        binds,
      ),
    ).toBe(false);
    expect(
      initialisedFromGeneratedBuiltin("const T = std.builtin.Type", binds),
    ).toBe(false);
  });

  it("resolves the same record on aarch64 and on x86_64", () => {
    const binds = generatedBuiltinBindings(SOURCE);
    const arm = alias();
    const x86 = alias();
    const hostDependent = initialisedFromGeneratedBuiltin(arm.signature, binds);
    expect(hostDependent).toBe(true);
    adoptTargetSymbol(arm, backendMember("stage2_llvm"), CORPUS, hostDependent);
    adoptTargetSymbol(
      x86,
      backendMember("stage2_x86_64"),
      CORPUS,
      hostDependent,
    );
    expect(x86).toEqual(arm);
    expect(JSON.stringify(arm)).not.toMatch(/stage2_/);
  });

  it("keeps the corpus declaration's OWN position and adopts the declared type", () => {
    const sym = alias();
    adoptTargetSymbol(sym, backendMember("stage2_llvm"), CORPUS, true);
    expect(sym.def).toEqual({
      where: "corpus",
      path: "src/posix.zig",
      line: 7,
    });
    expect(sym.doc).toBeUndefined();
    expect(sym.declaredType).toEqual({
      text: "CompilerBackend",
      symbol: "zig:std/builtin.zig#CompilerBackend",
    });
  });
});
