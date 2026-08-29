// SPDX-License-Identifier: AGPL-3.0-only
import { readdirSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import {
  CodeFileIntelSchema,
  CodeIntelSharedSchema,
  CodebaseIndexSchema,
  intelSharedFiles,
  type CodeIntelShared,
  type CodeIntelSymbol,
} from "@monkeytype/schemas/codebases";
import { materialiseIntel } from "../../src/ts/test/code/context/shared";

const DIR = join(__dirname, "../../static/code_sequential/python/httpx");

function load() {
  const index = CodebaseIndexSchema.parse(
    JSON.parse(readFileSync(join(DIR, "index.json"), "utf8")),
  );
  // v3 §2: one document, or a manifest of prefix shards — the loader fetches
  // only what a sidecar needs; this whole-corpus check merges them.
  const names = intelSharedFiles(index.intelShared);
  let shared: CodeIntelShared | undefined;
  for (const name of names) {
    const doc = CodeIntelSharedSchema.parse(
      JSON.parse(readFileSync(join(DIR, name), "utf8")),
    );
    shared =
      shared === undefined
        ? doc
        : { ...shared, symbols: { ...shared.symbols, ...doc.symbols } };
  }
  return { index, shared };
}

describe("shared table on the REAL python/httpx corpus (materialiseIntel)", () => {
  it("materialises every stub of every built httpx sidecar (transitively) with in-range indices", () => {
    const { index, shared } = load();
    if (index.intel === undefined || shared === undefined) return; // no built corpus in this checkout
    let stubs = 0;
    let appended = 0;
    for (const n of readdirSync(join(DIR, "files")).filter((f) =>
      f.endsWith(".intel.json"),
    )) {
      const intel = CodeFileIntelSchema.parse(
        JSON.parse(readFileSync(join(DIR, "files", n), "utf8")),
      );
      const before = intel.symbols.length;
      const resolved = materialiseIntel(intel, shared).intel;
      stubs += intel.symbols.filter((s) => "shared" in s).length;
      appended += resolved.symbols.length - before;
      const n2 = resolved.symbols.length;
      const inRange = (i: number | undefined) =>
        i === undefined || (i >= 0 && i < n2);
      for (const s of resolved.symbols) {
        expect(s.kind === "unknown" && s.signature === "").toBe(false); // every stub found
        for (const p of [...(s.sig?.params ?? []), ...(s.sig?.returns ?? [])]) {
          expect(inRange(p.type?.symbol)).toBe(true);
          for (const part of p.type?.parts ?? []) {
            expect(inRange(part.symbol)).toBe(true);
          }
        }
        expect(inRange(s.declaredType?.symbol)).toBe(true);
        for (const m of s.type?.members ?? []) {
          expect(inRange(m.symbol)).toBe(true);
          expect(inRange(m.type?.symbol)).toBe(true);
        }
        for (const e of s.type?.extends ?? []) {
          expect(inRange(e.symbol)).toBe(true);
        }
      }
      // the file's own order is untouched
      resolved.symbols
        .slice(0, before)
        .forEach((s, i) => expect(s.id).toBe(intel.symbols[i]?.id));
    }
    expect(stubs).toBeGreaterThan(0);
    expect(appended).toBeGreaterThan(0);
    // zod-parses and materialises the whole built corpus: seconds, and it grows
    // with the richness of the extractor's records (v3 python: 53 sidecars,
    // 4.7k stubs, 6.0s) — the 5s default would make it flaky, not wrong.
  }, 60_000);

  it("httpcore.ConnectionPool drills to its __init__ params, methods and base class", () => {
    const { index, shared } = load();
    if (index.intel === undefined || shared === undefined) return;
    const intel = CodeFileIntelSchema.parse(
      JSON.parse(
        readFileSync(join(DIR, "files/0008_default.intel.json"), "utf8"),
      ),
    );
    const resolved = materialiseIntel(intel, shared).intel;
    const pool = resolved.symbols.find(
      (s) => s.name === "ConnectionPool" && s.kind === "class",
    ) as CodeIntelSymbol;
    expect(pool.def).toMatchObject({
      where: "external",
      version: "1.0.9",
      module: "httpcore",
      line: 43,
    });
    expect(pool.type?.shape).toBe("class");
    const init = pool.type?.members.find((m) => m.kind === "constructor");
    expect(init?.sig?.params.map((p) => p.name)).toContain("max_connections");
    const mc = init?.sig?.params.find((p) => p.name === "max_connections");
    expect(mc).toMatchObject({ type: { text: "int | None" }, default: "10" });
    expect(mc?.type?.symbol).toBeDefined();
    expect(resolved.symbols[mc!.type!.symbol!]?.name).toBe("int");
    const ext = pool.type?.extends?.[0];
    expect(ext?.text).toBe("RequestInterface");
    expect(
      resolved.symbols[ext!.symbol!]?.type?.members.map((m) => m.name),
    ).toContain("request");
    const hr = pool.type?.members.find((m) => m.name === "handle_request");
    expect(hr?.symbol).toBeDefined();
    expect(resolved.symbols[hr!.symbol!]?.sig?.returns[0]?.type?.text).toBe(
      "Response",
    );
  });
});
