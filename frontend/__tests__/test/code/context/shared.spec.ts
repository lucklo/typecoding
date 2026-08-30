// SPDX-License-Identifier: AGPL-3.0-only
import { describe, expect, it } from "vitest";
import {
  CodeFileIntel,
  CodeFileIntelSchema,
  CodeIntelShared,
  CodeIntelSharedSchema,
  CodeIntelSymbol,
  isCodeIntelSymbolStub,
} from "@monkeytype/schemas/codebases";
import {
  isUnresolvedSymbol,
  materialiseIntel,
} from "../../../../src/ts/test/code/context/shared";
import ttyIntel from "../../../fixtures/intel/v2/0026_tty.intel.json";
import ttyShared from "../../../fixtures/intel/v2/bubbletea.intel-shared.json";

const INTEL = ttyIntel as unknown as CodeFileIntel;
const SHARED = ttyShared as unknown as CodeIntelShared;
const RESTORE = "scip-go gomod github.com/charmbracelet/x/term v0.2.2 `github.com/charmbracelet/x/term`/Restore().";
const TERM_STATE = "scip-go gomod github.com/charmbracelet/x/term v0.2.2 `github.com/charmbracelet/x/term`/State#";
const IO_RWC = "scip-go gomod github.com/golang/go/src go1.27.0 io/ReadWriteCloser#";
const IO_READER = "scip-go gomod github.com/golang/go/src go1.27.0 io/Reader#";

describe("shared symbol table merge (materialiseIntel)", () => {
  it("the v2 fixtures parse against the schemas (stubs + shared doc)", () => {
    expect(() => CodeFileIntelSchema.parse(INTEL)).not.toThrow();
    expect(() => CodeIntelSharedSchema.parse(SHARED)).not.toThrow();
    expect(INTEL.symbols.filter(isCodeIntelSymbolStub).length).toBe(7);
  });

  it("materialises every stub from the shared doc and resolves symbolId refs to per-file indices", () => {
    const { intel, unresolvedStubs, unresolvedRefs, appended } = materialiseIntel(INTEL, SHARED);
    expect(unresolvedStubs).toEqual([]);
    expect(unresolvedRefs).toEqual([]);
    expect(intel.symbols.every((s) => !isCodeIntelSymbolStub(s as never))).toBe(true);
    // term.Restore was a stub at #31; now the full record with a structured sig
    const restore = intel.symbols[31] as CodeIntelSymbol;
    expect(restore.id).toBe(RESTORE);
    expect(restore.kind).toBe("function");
    expect(restore.sig?.params.map((p) => p.name)).toEqual(["fd", "oldState"]);
    // `oldState *State` → term.State is NOT referenced by the file: appended
    const stateIdx = restore.sig?.params[1]?.type?.symbol;
    expect(stateIdx).toBeDefined();
    expect(intel.symbols[stateIdx!]?.id).toBe(TERM_STATE);
    expect(appended).toContain(TERM_STATE);
    // returns error → the file's own #20 (a stub, materialised in place)
    expect(restore.sig?.returns[0]?.type?.symbol).toBe(20);
    expect(intel.symbols[20]?.type?.members[0]?.name).toBe("Error");
  });

  it("appends transitively (term.File → io.ReadWriteCloser → io.Reader) in first-reference order", () => {
    const { intel, appended } = materialiseIntel(INTEL, SHARED);
    const ids = intel.symbols.map((s) => s.id);
    expect(ids.indexOf(IO_RWC)).toBeGreaterThan(INTEL.symbols.length - 1);
    // io.Reader is first referenced by Program's `input io.Reader` field (walked
    // before term.File's embeds), so it precedes io.ReadWriteCloser
    expect(ids.indexOf(IO_READER)).toBeGreaterThan(INTEL.symbols.length - 1);
    expect(ids.indexOf(IO_READER)).toBeLessThan(ids.indexOf(IO_RWC));
    expect(new Set(ids).size).toBe(ids.length); // no duplicates
    expect(appended.length).toBe(intel.symbols.length - INTEL.symbols.length);
    // the appended io.ReadWriteCloser's extends chips point at appended io.* symbols
    const rwc = intel.symbols[ids.indexOf(IO_RWC)]!;
    expect(rwc.type?.extends?.map((e) => intel.symbols[e.symbol!]?.name)).toEqual(["Reader", "Writer", "Closer"]);
    // second call is deterministic (same order)
    expect(materialiseIntel(INTEL, SHARED).intel.symbols.map((s) => s.id)).toEqual(ids);
  });

  it("does not mutate the input and works without a shared doc (placeholders, never a guess)", () => {
    const before = JSON.stringify(INTEL);
    const { intel, unresolvedStubs, unresolvedRefs } = materialiseIntel(INTEL, undefined);
    expect(JSON.stringify(INTEL)).toBe(before);
    expect(unresolvedStubs.length).toBe(7);
    expect(unresolvedRefs.length).toBeGreaterThan(0);
    const restore = intel.symbols[31]!;
    expect(isUnresolvedSymbol(restore)).toBe(true);
    expect(restore.id).toBe(RESTORE);
    expect(intel.symbols.length).toBe(INTEL.symbols.length); // nothing appended
    // per-file inline symbols keep their already-numeric refs
    expect(intel.symbols[27]?.declaredType?.symbol).toBe(9);
  });
});
