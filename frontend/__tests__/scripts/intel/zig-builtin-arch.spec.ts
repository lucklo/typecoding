// SPDX-License-Identifier: AGPL-3.0-only
/**
 * A1 — `@import("builtin")` must never carry a value of the RUNNING compiler.
 *
 * zig's `builtin.zig` is a source file the compiler GENERATES for the machine
 * it is running on. `zigintel.ts` already strips the value, the doc and the
 * line at build time, but an alias whose definition zls resolves THROUGH the
 * generated file (`pub const zig_backend = std.builtin.CompilerBackend.<x>;`)
 * then adopted the resolved target's `qualifiedName`, `doc` and `def` — which
 * name the backend of the host that ran the ingest.
 *
 * Measured on the x86_64 conformance leg at 96bcc9c51: `zig / http.zig` came
 * out with 67 of 71 files identical and 4 differing, and all four are this one
 * record's blast radius (the shared doc, its content-hash name, `index.json`,
 * `_hashes.json`):
 *
 *   macOS arm64   qualifiedName std.builtin.CompilerBackend.stage2_llvm
 *                 def.line 1176   doc […, "LLVM backend."]
 *   linux x86_64  qualifiedName std.builtin.CompilerBackend.stage2_x86_64
 *                 def.line 1190   doc […, "x86_64 backend."]
 *
 * The two target records below are verbatim from those two builds
 * (`$SCRATCH/x86m/{out,x86}/zig/http.zig/…intel-shared.json`); the line numbers
 * are the real ones in `lib/std/builtin.zig` of the pinned zig 0.16.0
 * (1165 `pub const CompilerBackend`, 1176 `stage2_llvm = 2`,
 * 1190 `stage2_x86_64 = 6`).
 */
import { describe, expect, it } from "vitest";
import { adoptTargetSymbol, type Origin } from "../../../scripts/codebases/intel/lang/zig/zigintel";
import type { IntelSymbol } from "../../../scripts/codebases/intel/types";

/** the origin of the compiler-generated `builtin.zig` (`originOf`, zigintel.ts) */
const GENERATED_BUILTIN: Origin = {
  where: "stdlib",
  path: "builtin.zig",
  module: "builtin",
  version: "0.16.0",
  fqn: "builtin",
};

/** the origin of a corpus file — a control */
const CORPUS: Origin = { where: "corpus", path: "src/httpz.zig" };

/** `zig:builtin.zig#zig_backend` as `build()` leaves it: the value, the doc and
 *  the line are already stripped, the def points at the generated file. */
function aliasSymbol(): IntelSymbol {
  return {
    id: "zig:builtin.zig#zig_backend",
    kind: "constant",
    name: "zig_backend",
    qualifiedName: "zig_backend",
    signature: "pub const zig_backend",
    def: { where: "stdlib", path: "builtin.zig", pkg: "builtin", version: "0.16.0", module: "builtin" },
    tier: "precise",
    exported: true,
  };
}

/** what zls' definition resolves to, per architecture */
function backendMember(name: "stage2_llvm" | "stage2_x86_64"): IntelSymbol {
  const line = name === "stage2_llvm" ? 1176 : 1190;
  const value = name === "stage2_llvm" ? 2 : 6;
  const backend = name === "stage2_llvm" ? "LLVM backend." : "x86_64 backend.";
  return {
    id: `zig:std/builtin.zig#CompilerBackend.${name}`,
    kind: "constant",
    name,
    qualifiedName: `std.builtin.CompilerBackend.${name}`,
    signature: `${name} = ${value}`,
    doc: ["The reference implementation self-hosted compiler of Zig, using the", backend],
    def: {
      where: "stdlib",
      path: "std/builtin.zig",
      line,
      pkg: "std",
      version: "0.16.0",
      url: `https://ziglang.org/documentation/0.16.0/std/#std.builtin.CompilerBackend.${name}`,
      module: "std",
    },
    tier: "precise",
    declaredType: { text: "CompilerBackend", symbol: "zig:std/builtin.zig#CompilerBackend" },
    exported: true,
  };
}

describe("zig — generated builtin.zig is architecture-neutral", () => {
  it("resolves the same record on aarch64 and on x86_64", () => {
    const arm = aliasSymbol();
    const x86 = aliasSymbol();
    expect(adoptTargetSymbol(arm, backendMember("stage2_llvm"), GENERATED_BUILTIN)).toBe(true);
    expect(adoptTargetSymbol(x86, backendMember("stage2_x86_64"), GENERATED_BUILTIN)).toBe(true);
    expect(x86).toEqual(arm);
  });

  it("keeps no field that names the running compiler", () => {
    const sym = aliasSymbol();
    adoptTargetSymbol(sym, backendMember("stage2_x86_64"), GENERATED_BUILTIN);
    expect(sym.qualifiedName).toBe("zig_backend");
    expect(sym.doc).toBeUndefined();
    expect(sym.def.path).toBe("builtin.zig");
    expect(sym.def.line).toBeUndefined();
    expect(sym.def.url).toBeUndefined();
    expect(JSON.stringify(sym)).not.toMatch(/stage2_/);
  });

  it("still adopts the type the declaration lacks", () => {
    const sym = aliasSymbol();
    adoptTargetSymbol(sym, backendMember("stage2_llvm"), GENERATED_BUILTIN);
    expect(sym.declaredType).toEqual({ text: "CompilerBackend", symbol: "zig:std/builtin.zig#CompilerBackend" });
    expect(sym.signature).toBe("pub const zig_backend");
  });

  it("control: a corpus alias still adopts the target's origin", () => {
    const sym: IntelSymbol = {
      id: "zig:src/httpz.zig#Allocator",
      kind: "constant",
      name: "Allocator",
      signature: "const Allocator = std.mem.Allocator",
      def: { where: "corpus", path: "src/httpz.zig", line: 12 },
      tier: "precise",
      exported: false,
    };
    const target = backendMember("stage2_llvm");
    expect(adoptTargetSymbol(sym, target, CORPUS)).toBe(true);
    expect(sym.qualifiedName).toBe("std.builtin.CompilerBackend.stage2_llvm");
    expect(sym.def.line).toBe(1176);
    expect(sym.doc).toEqual(target.doc);
  });

  it("control: adoption is still a no-op for a self-alias and for a module", () => {
    const self = aliasSymbol();
    expect(adoptTargetSymbol(self, aliasSymbol(), GENERATED_BUILTIN)).toBe(false);
    const mod: IntelSymbol = {
      id: "zig:builtin.zig#",
      kind: "module",
      name: "builtin",
      signature: "builtin = struct {…} (builtin.zig)",
      def: { where: "stdlib", path: "builtin.zig", line: 1, pkg: "builtin", version: "0.16.0", module: "builtin" },
      tier: "precise",
      exported: true,
    };
    expect(adoptTargetSymbol(mod, backendMember("stage2_llvm"), GENERATED_BUILTIN)).toBe(false);
    expect(mod.def.line).toBe(1);
  });
});
