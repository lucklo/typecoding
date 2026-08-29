// SPDX-License-Identifier: AGPL-3.0-only
import { mkdtemp, mkdir, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import {
  initTokenizer,
  isTokenizerReady,
} from "../../../scripts/codebases/tokenize";
import { createTreesitterExtractor } from "../../../scripts/codebases/intel/treesitter";
import { INTEL_TOOLS } from "../../../scripts/codebases/intel";
import { normalizeExtractResult } from "../../../scripts/codebases/intel/types";
import type {
  IntelFileRecords,
  IntelSymbol,
} from "../../../scripts/codebases/intel/types";

// Three tiny repos exercising the per-language rules: doc attachment,
// receiver/container resolution, function-local scoping, import aliases,
// stdlib/external classification and zig alias following.
const GO_FILES: Record<string, string> = {
  "go.mod": "module example.com/demo\n\ngo 1.22\n",
  "util/errors.go": `// Package util has helpers.
package util

import (
	"errors"
	"fmt"
)

// ErrNotFound is returned when a lookup misses.
var ErrNotFound = errors.New("not found")

// Program drives things.
type Program struct {
	// name is the program name.
	name string
	width, height int
}

// Run runs the program.
func (p *Program) Run(reset bool) error {
	if reset {
		p.width = 0
	}
	if len(p.name) == 0 {
		return fmt.Errorf("util: %w", ErrNotFound)
	}
	return nil
}

// IsNotFound reports whether err is ErrNotFound.
func IsNotFound(err error) bool {
	return errors.Is(err, ErrNotFound)
}
`,
  "main.go": `package main

import "example.com/demo/util"

func main() {
	p := &util.Program{}
	if err := p.Run(true); err != nil && !util.IsNotFound(err) {
		panic(err)
	}
}
`,
};

const PY_FILES: Record<string, string> = {
  "pkg/__init__.py": "",
  "pkg/_client.py": `import typing


class Client:
    """A client."""

    def __init__(self, base: str) -> None:
        self.base = base

    def request(self, method: str) -> typing.Any:
        """Build and send a request."""
        return self.base + method
`,
  "pkg/_api.py": `from ._client import Client


def request(method: str, base: str = "x"):
    """Module-level convenience."""
    with Client(base) as client:
        return client.request(method)
`,
};

const ZIG_FILES: Record<string, string> = {
  "src/worker.zig": `const std = @import("std");

/// A connection.
pub const HTTPConn = struct {
    /// bytes so far
    written: usize,

    pub fn reset(self: *HTTPConn) void {
        self.written = 0;
    }
};
`,
  "src/response.zig": `const std = @import("std");
const HTTPConn = @import("worker.zig").HTTPConn;

pub const Response = struct {
    conn: *HTTPConn,
    status: u16,

    /// Writes the status.
    pub fn setStatus(self: *Response, status: u16) void {
        self.status = status;
        self.conn.reset();
    }

    pub fn init(conn: *HTTPConn) Response {
        return .{ .conn = conn, .status = 200 };
    }
};
`,
};

const GO = GO_FILES["util/errors.go"] ?? "";
const MAIN = GO_FILES["main.go"] ?? "";
const PYC = PY_FILES["pkg/_client.py"] ?? "";
const PYA = PY_FILES["pkg/_api.py"] ?? "";
const ZR = ZIG_FILES["src/response.zig"] ?? "";

let ready = false;
let root = "";
beforeAll(async () => {
  try {
    await initTokenizer("go");
    await initTokenizer("python");
    await initTokenizer("zig");
    ready =
      isTokenizerReady("go") &&
      isTokenizerReady("python") &&
      isTokenizerReady("zig");
  } catch (e) {
    console.warn(
      "web-tree-sitter unavailable, skipping treesitter intel tests:",
      e,
    );
  }
  root = await mkdtemp(join(tmpdir(), "intel-ts-"));
  for (const [dir, files] of [
    ["go", GO_FILES],
    ["py", PY_FILES],
    ["zig", ZIG_FILES],
  ] as const) {
    for (const [rel, src] of Object.entries(files)) {
      await mkdir(join(root, dir, rel, ".."), { recursive: true });
      await writeFile(join(root, dir, rel), src);
    }
  }
});
afterAll(async () => {
  if (root !== "") await rm(root, { recursive: true, force: true });
});

async function extract(
  lang: "go" | "python" | "zig",
  dir: string,
  files: string[],
): Promise<Map<string, IntelFileRecords>> {
  const ex = createTreesitterExtractor(lang);
  await ex.probe();
  return normalizeExtractResult(
    await ex.extract({
      inputDir: join(root, dir),
      language: lang,
      slug: "demo",
      files,
      log: () => undefined,
    }),
  ).records;
}

/** The symbol at identifier `ident` (nth occurrence in the line) on the first
 *  source line containing `lineText`. */
function symbolAt(
  rec: IntelFileRecords,
  source: string,
  lineText: string,
  ident: string,
  nth = 0,
): IntelSymbol & { role: string } {
  const lines = source.split("\n");
  const line = lines.findIndex((l) => l.includes(lineText));
  if (line < 0) throw new Error(`no line containing ${lineText}`);
  let col = -1;
  for (let i = 0; i <= nth; i++) col = lines[line]!.indexOf(ident, col + 1);
  if (col < 0) throw new Error(`no ${ident} in ${lineText}`);
  const occ = rec.occurrences.find((o) => o.line === line && o.col === col);
  if (occ === undefined) {
    throw new Error(`no occurrence at ${line + 1}:${col} (${ident})`);
  }
  const sym = rec.symbols.get(occ.symbolId);
  if (sym === undefined) throw new Error(`unknown symbol ${occ.symbolId}`);
  return { ...sym, role: occ.role };
}

describe("treesitter fallback extractor", () => {
  it("is registered as the fallback tier for go, python and zig", () => {
    expect(INTEL_TOOLS.go?.fallback?.id).toBe("treesitter");
    expect(INTEL_TOOLS.python?.fallback?.tier).toBe("fallback");
    expect(INTEL_TOOLS.zig?.fallback?.id).toBe("treesitter");
  });

  it("probe records the grammar + web-tree-sitter versions", async () => {
    const tool = await createTreesitterExtractor("go").probe();
    expect(tool).toMatch(
      /^tree-sitter fallback: tree-sitter-go \d+\.\d+\.\d+ tags\.scm\+extras \(web-tree-sitter \d+\.\d+\.\d+(, .+)?\)$/,
    );
    const zig = await createTreesitterExtractor("zig").probe();
    expect(zig).toContain("hand-written query");
  });

  // The three toolchain-coupled languages CAN read the HOST (GOROOT, the venv,
  // `zig env`) for stdlib source, which makes their bytes depend on it. The
  // tier therefore defaults to hermetic — the probe must say `hermetic` with no
  // env set at all — and INTEL_FALLBACK_COUPLED=1 must turn the lookup back on
  // and stamp the host toolchain that produced the bytes.
  it("probe stamps hermetic by default for go/python/zig only", async () => {
    const prev = {
      h: process.env["INTEL_FALLBACK_HERMETIC"],
      c: process.env["INTEL_FALLBACK_COUPLED"],
    };
    // "" is what isHermetic() sees as "unset": it matches neither "1" nor "0"
    const restore = (): void => {
      process.env["INTEL_FALLBACK_HERMETIC"] = prev.h ?? "";
      process.env["INTEL_FALLBACK_COUPLED"] = prev.c ?? "";
    };
    try {
      process.env["INTEL_FALLBACK_HERMETIC"] = "";
      process.env["INTEL_FALLBACK_COUPLED"] = "";
      for (const lang of ["go", "python", "zig"] as const) {
        expect(await createTreesitterExtractor(lang).probe()).toMatch(
          /\(web-tree-sitter \d+\.\d+\.\d+, hermetic\)$/,
        );
      }
      // a language with no toolchain gets no stamp, in either mode
      for (const lang of ["java", "rust", "typescript"] as const) {
        expect(await createTreesitterExtractor(lang).probe()).toMatch(
          /\(web-tree-sitter \d+\.\d+\.\d+\)$/,
        );
      }
      // opting back in names the host toolchain instead of `hermetic`
      process.env["INTEL_FALLBACK_COUPLED"] = "1";
      expect(await createTreesitterExtractor("go").probe()).not.toMatch(
        /, hermetic\)$/,
      );
      expect(await createTreesitterExtractor("java").probe()).toMatch(
        /\(web-tree-sitter \d+\.\d+\.\d+\)$/,
      );
    } finally {
      restore();
    }
  });

  it("go: definitions with row-adjacent doc, receiver containers, locals and stdlib", async () => {
    if (!ready) return;
    const recs = await extract("go", "go", ["util/errors.go", "main.go"]);
    const util = recs.get("util/errors.go");
    expect(util).toBeDefined();
    if (util === undefined) return;
    // `Run` method: container from the receiver, doc from the comment above
    const run = symbolAt(util, GO, "Run(reset bool)", "Run");
    expect(run.role).toBe("def");
    expect(run.kind).toBe("method");
    expect(run.qualifiedName).toBe("Program.Run");
    expect(run.signature).toBe("func (p *Program) Run(reset bool) error");
    expect(run.doc).toEqual(["Run runs the program."]);
    expect(run.tier).toBe("fallback");
    // package doc does NOT leak onto ErrNotFound; its own comment does
    const errNotFound = symbolAt(util, GO, "var ErrNotFound", "ErrNotFound");
    expect(errNotFound.doc).toEqual([
      "ErrNotFound is returned when a lookup misses.",
    ]);
    expect(errNotFound.signature).toBe(
      'var ErrNotFound = errors.New("not found")',
    );
    // struct field with its own comment, container qualified
    const nameField = symbolAt(util, GO, "\tname string", "name");
    expect(nameField.kind).toBe("field");
    expect(nameField.qualifiedName).toBe("Program.name");
    expect(nameField.doc).toEqual(["name is the program name."]);
    // `p.width = 0`: receiver `p *Program` → field of Program (role field)
    const width = symbolAt(util, GO, "p.width = 0", "width");
    expect(width.role).toBe("field");
    expect(width.qualifiedName).toBe("Program.width");
    // `reset` inside the body resolves to the parameter (role local)
    const reset = symbolAt(util, GO, "if reset {", "reset");
    expect(reset.role).toBe("local");
    expect(reset.kind).toBe("parameter");
    expect(reset.signature).toBe("reset bool");
    // fmt.Errorf: stdlib, pkg + deterministic url; signature+doc when GOROOT is indexable
    const errorf = symbolAt(util, GO, "fmt.Errorf", "Errorf");
    expect(errorf.role).toBe("call");
    expect(errorf.def.where).toBe("stdlib");
    expect(errorf.def.pkg).toBe("fmt");
    expect(errorf.def.url).toBe("https://pkg.go.dev/fmt#Errorf");
    expect(errorf.confidence).toBeGreaterThanOrEqual(0.5);
    if (errorf.doc !== undefined) {
      expect(errorf.signature).toMatch(
        /^func Errorf\(format string, a \.\.\.any\)/,
      );
      expect(errorf.def.path).toBe("fmt/errors.go");
    }
    // builtin `len`
    const len = symbolAt(util, GO, "len(p.name)", "len");
    expect(len.def.where).toBe("stdlib");
    expect(len.def.pkg).toBe("builtin");
    // enclosing ranges cover method bodies
    expect(
      util.enclosing?.some(
        (e) =>
          e.symbolId === run.id &&
          e.line ===
            GO.split("\n").findIndex((l) => l.includes("Run(reset bool)")) &&
          e.endLine === e.line + 8,
      ),
    ).toBe(true);
    // cross-package: main.go → util.Program / util.IsNotFound through the module path
    const main = recs.get("main.go");
    expect(main).toBeDefined();
    if (main === undefined) return;
    const program = symbolAt(main, MAIN, "&util.Program{}", "Program");
    expect(program.def.path).toBe("util/errors.go");
    expect(program.kind).toBe("struct");
    // `p := &util.Program{}` gives p the type Program → p.Run is the method
    const runCall = symbolAt(main, MAIN, "p.Run(true)", "Run");
    expect(runCall.role).toBe("call");
    expect(runCall.qualifiedName).toBe("Program.Run");
    const isNotFound = symbolAt(main, MAIN, "p.Run(true)", "IsNotFound");
    expect(isNotFound.def.path).toBe("util/errors.go");
    expect(isNotFound.doc).toEqual([
      "IsNotFound reports whether err is ErrNotFound.",
    ]);
  });

  it("python: docstrings, methods, self fields, relative imports and `as` locals", async () => {
    if (!ready) return;
    const recs = await extract("python", "py", [
      "pkg/__init__.py",
      "pkg/_client.py",
      "pkg/_api.py",
    ]);
    const client = recs.get("pkg/_client.py");
    const api = recs.get("pkg/_api.py");
    expect(client).toBeDefined();
    expect(api).toBeDefined();
    if (client === undefined || api === undefined) return;
    const cls = symbolAt(client, PYC, "class Client:", "Client");
    expect(cls.kind).toBe("class");
    expect(cls.doc).toEqual(["A client."]);
    const request = symbolAt(client, PYC, "def request(self", "request");
    expect(request.kind).toBe("method");
    expect(request.qualifiedName).toBe("Client.request");
    expect(request.signature).toBe(
      "def request(self, method: str) -> typing.Any",
    );
    expect(request.doc).toEqual(["Build and send a request."]);
    // `self.base = base` in __init__ DEFINES the field; `self.base + method` reads it
    const baseDef = symbolAt(client, PYC, "self.base = base", "base");
    expect(baseDef.role).toBe("def");
    expect(baseDef.kind).toBe("field");
    const base = symbolAt(client, PYC, "return self.base + method", "base");
    expect(base.role).toBe("field");
    expect(base.qualifiedName).toBe("Client.base");
    expect(base.id).toBe(baseDef.id);
    // typing.Any: stdlib module member
    const any = symbolAt(client, PYC, "typing.Any", "Any");
    expect(any.def.where).toBe("stdlib");
    expect(any.def.pkg).toBe("typing");
    // `from ._client import Client` anchors: module + class (cross-file)
    const imported = symbolAt(
      api,
      PYA,
      "from ._client import Client",
      "Client",
    );
    expect(imported.role).toBe("import");
    expect(imported.def.path).toBe("pkg/_client.py");
    expect(imported.kind).toBe("class");
    // `with Client(base) as client:` → client local typed Client → client.request is the method
    const clientLocal = symbolAt(api, PYA, "return client.request", "client");
    expect(clientLocal.role).toBe("local");
    expect(clientLocal.signature).toBe("with Client(…) as client");
    const call = symbolAt(api, PYA, "return client.request", "request");
    expect(call.role).toBe("call");
    expect(call.qualifiedName).toBe("Client.request");
    expect(call.def.path).toBe("pkg/_client.py");
    expect(call.confidence).toBeGreaterThanOrEqual(0.8);
  });

  it("zig: hand-written query, /// docs, @import aliases followed across files", async () => {
    if (!ready) return;
    const recs = await extract("zig", "zig", [
      "src/worker.zig",
      "src/response.zig",
    ]);
    const resp = recs.get("src/response.zig");
    expect(resp).toBeDefined();
    if (resp === undefined) return;
    // struct + method with container and /// doc
    const setStatus = symbolAt(resp, ZR, "pub fn setStatus", "setStatus");
    expect(setStatus.kind).toBe("method");
    expect(setStatus.qualifiedName).toBe("Response.setStatus");
    expect(setStatus.signature).toBe(
      "pub fn setStatus(self: *Response, status: u16) void",
    );
    expect(setStatus.doc).toEqual(["Writes the status."]);
    // field def
    const conn = symbolAt(resp, ZR, "conn: *HTTPConn,", "conn");
    expect(conn.kind).toBe("field");
    expect(conn.qualifiedName).toBe("Response.conn");
    // `const HTTPConn = @import("worker.zig").HTTPConn;` — the alias is followed to worker.zig
    const alias = symbolAt(resp, ZR, "conn: *HTTPConn,", "HTTPConn");
    expect(alias.def.path).toBe("src/worker.zig");
    expect(alias.kind).toBe("struct");
    expect(alias.doc).toEqual(["A connection."]);
    // self.status → Response.status (self typed *Response)
    const status = symbolAt(resp, ZR, "self.status = status", "status");
    expect(status.role).toBe("field");
    expect(status.qualifiedName).toBe("Response.status");
    // self.conn.reset(): chain through the field's declared type *HTTPConn
    const reset = symbolAt(resp, ZR, "self.conn.reset()", "reset");
    expect(reset.role).toBe("call");
    expect(reset.qualifiedName).toBe("HTTPConn.reset");
    expect(reset.def.path).toBe("src/worker.zig");
    // `.conn = conn` initializer key → field of the enclosing struct
    const key = symbolAt(resp, ZR, ".conn = conn", "conn");
    expect(key.role).toBe("field");
    expect(key.qualifiedName).toBe("Response.conn");
    // `@import` builtin: stdlib, deterministic url
    const imp = symbolAt(resp, ZR, "const std = @import", "@import");
    expect(imp.def.where).toBe("stdlib");
    expect(imp.def.pkg).toBe("builtin");
  });

  it("is deterministic: two extractions produce identical records", async () => {
    if (!ready) return;
    const a = await extract("go", "go", ["util/errors.go", "main.go"]);
    const b = await extract("go", "go", ["util/errors.go", "main.go"]);
    const dump = (m: Map<string, IntelFileRecords>): string =>
      JSON.stringify(
        [...m.entries()].map(([k, v]) => [
          k,
          [...v.symbols.entries()],
          v.occurrences,
          v.enclosing,
        ]),
      );
    expect(dump(a)).toBe(dump(b));
  });
});
