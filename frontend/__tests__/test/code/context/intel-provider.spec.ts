// SPDX-License-Identifier: AGPL-3.0-only
import { beforeEach, describe, expect, it, vi } from "vitest";
import { CodeFile, CodeFileIntel } from "@monkeytype/schemas/codebases";
import errorsFile from "../../../fixtures/intel/0002_errors.json";
import errorsIntel from "../../../fixtures/intel/0002_errors.intel.json";

const getFileIntel = vi.fn<
  (l: string, c: string, f: string) => Promise<CodeFileIntel | undefined>
>();
vi.mock("../../../../src/ts/controllers/codebase-controller", () => ({
  getFileIntel: (l: string, c: string, f: string) => getFileIntel(l, c, f),
}));

const { IntelProvider } = await import(
  "../../../../src/ts/test/code/context/providers/intel"
);
const { chunkContextOf, leadInComments, lineTextOf, splitLineElements } =
  await import("../../../../src/ts/test/code/context/elements");

const FILE = errorsFile as unknown as CodeFile;
const INTEL = errorsIntel as unknown as CodeFileIntel;
const META = { language: "go", codebase: "bubbletea", fileId: "0002_errors", path: "pkg/util/errors.go" };

function request(ci: number, li: number) {
  const line = FILE.chunks[ci]!.lines[li]!;
  return {
    key: `${ci}:${li}`,
    chunkIndex: ci,
    lineIndex: li,
    elements: splitLineElements(line),
    leadIn: leadInComments(FILE, ci, li),
    chunk: chunkContextOf(FILE, ci),
    lineText: lineTextOf(line),
  };
}

describe("IntelProvider", () => {
  beforeEach(() => {
    getFileIntel.mockReset();
  });

  it("v3 §1.1: exposes the sidecar's per-file alias bindings", async () => {
    getFileIntel.mockResolvedValue({ ...INTEL, aliases: [[1, "alias1"]] });
    const p = new IntelProvider();
    await p.prepare(FILE, META, new AbortController().signal);
    expect(p.aliasOf(1)).toBe("alias1");
    expect(p.aliasOf(0)).toBeUndefined();
    // and a sidecar without the table answers undefined, never throws
    getFileIntel.mockResolvedValue(INTEL);
    const q = new IntelProvider();
    await q.prepare(FILE, META, new AbortController().signal);
    expect(q.aliasOf(1)).toBeUndefined();
  });

  it("answers synchronously from the sidecar after prepare()", async () => {
    getFileIntel.mockResolvedValue(INTEL);
    const p = new IntelProvider();
    await p.prepare(FILE, META, new AbortController().signal);
    expect(getFileIntel).toHaveBeenCalledWith("go", "bubbletea", "0002_errors");
    const r = p.contextFor(request(4, 1)); // return errors.Is(err, ErrNotFound)
    expect(r).not.toBeInstanceOf(Promise);
    const ctx = r as Exclude<typeof r, Promise<unknown>>;
    expect(ctx.hasFileData).toBe(true);
    expect(ctx.hasLineData).toBe(true);
    expect(ctx.tier).toBe("precise");
    const byText = Object.fromEntries(ctx.elements.map((e) => [`${e.element.text}@${e.element.segmentIndex}`, e]));
    // errors.Is → call with stdlib def + url
    const is = byText["Is@5"]!;
    expect(is.element.role).toBe("call");
    expect(is.element.qualifier).toBe("errors");
    expect(is.candidates[0]).toMatchObject({
      kind: "function",
      qualifiedName: "errors.Is",
      signature: "func Is(err, target error) bool",
      url: "https://pkg.go.dev/errors#Is",
      tier: "precise",
      confidence: 1,
      source: "intel",
    });
    expect(is.candidates[0]?.def.where).toBe("stdlib");
    expect(is.candidates[0]?.doc?.startsWith("Is reports whether")).toBe(true);
    // ErrNotFound → same-file variable with served def coordinates + doc
    const enf = byText["ErrNotFound@10"]!;
    expect(enf.element.role).toBe("identifier");
    expect(enf.candidates[0]).toMatchObject({
      kind: "variable",
      doc: "ErrNotFound is returned when a lookup misses.",
    });
    expect(enf.candidates[0]?.def).toMatchObject({ where: "corpus", fileId: "0002_errors", chunkIndex: 3, lineIndex: 0, line: 7 });
    // err → parameter (local ref, kind parameter)
    expect(byText["err@7"]!.element.role).toBe("parameter");
    // errors → package
    expect(byText["errors@3"]!.element.role).toBe("package");
    // keyword has no candidate
    expect(byText["return@1"]!.candidates).toEqual([]);
    // enclosing symbol → chunk context
    expect(ctx.chunk).toMatchObject({ kind: "function", name: "IsNotFound", signature: "func IsNotFound(err error) bool", source: "intel" });
    expect(ctx.leadIn).toEqual([]);
  });

  it("marks definitions, types and imports", async () => {
    getFileIntel.mockResolvedValue(INTEL);
    const p = new IntelProvider();
    await p.prepare(FILE, META, new AbortController().signal);
    const def = p.contextFor(request(4, 0)) as Awaited<ReturnType<typeof p.contextFor>>;
    const roles = Object.fromEntries(def.elements.map((e) => [e.element.text, e.element.role]));
    expect(roles).toMatchObject({ IsNotFound: "definition", err: "definition", error: "type", bool: "type", func: "keyword" });
    expect(def.leadIn).toEqual(["IsNotFound reports whether err is ErrNotFound."]);
    const imp = p.contextFor(request(2, 0)) as Awaited<ReturnType<typeof p.contextFor>>;
    expect(imp.elements.find((e) => e.element.text === '"errors"')?.element.role).toBe("package");
    expect(imp.elements.find((e) => e.element.text === '"errors"')?.candidates[0]?.kind).toBe("package");
  });

  it("reports an explicit no-data state without a sidecar or without a line record", async () => {
    getFileIntel.mockResolvedValue(undefined);
    const p = new IntelProvider();
    await p.prepare(FILE, META, new AbortController().signal);
    const ctx = p.contextFor(request(4, 1)) as Awaited<ReturnType<typeof p.contextFor>>;
    expect(ctx.hasFileData).toBe(false);
    expect(ctx.hasLineData).toBe(false);
    expect(ctx.elements.every((e) => e.candidates.length === 0)).toBe(true);
    expect(ctx.chunk).toEqual({ kind: "function" });
    expect(p.stats()).toMatchObject({ providerId: "intel" });

    getFileIntel.mockResolvedValue({ ...INTEL, lines: INTEL.lines.filter((l) => l.c !== 4) });
    const q = new IntelProvider();
    await q.prepare(FILE, META, new AbortController().signal);
    const noLine = q.contextFor(request(4, 1)) as Awaited<ReturnType<typeof q.contextFor>>;
    expect(noLine.hasFileData).toBe(true);
    expect(noLine.hasLineData).toBe(false);
    expect(q.stats()).toMatchObject({ tier: "precise", symbols: INTEL.symbols.length });
    expect(q.stats().prepareBytes).toBeGreaterThan(100);
  });

  it("ignores a result that arrives after abort", async () => {
    let resolve: (v: CodeFileIntel) => void = () => undefined;
    getFileIntel.mockReturnValue(new Promise<CodeFileIntel | undefined>((r) => { resolve = r; }));
    const p = new IntelProvider();
    const ac = new AbortController();
    const done = p.prepare(FILE, META, ac.signal);
    ac.abort();
    resolve(INTEL);
    await done;
    expect((p.contextFor(request(4, 1)) as Awaited<ReturnType<typeof p.contextFor>>).hasFileData).toBe(false);
  });
});
