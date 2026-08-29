// SPDX-License-Identifier: AGPL-3.0-only
import { describe, expect, it } from "vitest";
import {
  docLines,
  importLines,
  parseHover,
  pyNameOf,
  resolveModuleFile,
  signatureFromHover,
  stdlibUrl,
} from "../../../scripts/codebases/intel/adapters/scip-python";
import {
  importScipIndex,
  normalizeScipPrintJson,
  parseScipSymbol,
  type ScipAdapter,
} from "../../../scripts/codebases/intel/scip";

const SHA = "b5addb64f0161ff6bfe94c124ef76f6a1fba5254";

describe("scip-python adapter: symbol → python name", () => {
  it("maps descriptors to (module, qualname, param) and collapses doubled names", () => {
    const s = (raw: string) => {
      const p = parseScipSymbol(raw);
      if (p.local) throw new Error("local");
      return pyNameOf(p);
    };
    expect(
      s(
        "scip-python python python-stdlib 3.11 typing/TYPE_CHECKING.TYPE_CHECKING.",
      ),
    ).toEqual({ module: "typing", qualname: "TYPE_CHECKING" });
    expect(
      s("scip-python python python-stdlib 3.11 builtins/str#split()."),
    ).toEqual({ module: "builtins", qualname: "str.split" });
    expect(
      s("scip-python python python-stdlib 3.11 `urllib.parse`/__init__:"),
    ).toEqual({ module: "urllib.parse", qualname: "" });
    expect(
      s(
        `scip-python python httpx ${SHA} \`httpcore._models\`/Request#__init__().(url)`,
      ),
    ).toEqual({
      module: "httpcore._models",
      qualname: "Request.__init__",
      param: "url",
      parentId: `scip-python python httpx ${SHA} \`httpcore._models\`/Request#__init__().`,
    });
  });

  it("builds deterministic docs.python.org urls", () => {
    expect(stdlibUrl("typing", "TYPE_CHECKING", "constant")).toBe(
      "https://docs.python.org/3/library/typing.html#typing.TYPE_CHECKING",
    );
    expect(stdlibUrl("contextlib", "", "module")).toBe(
      "https://docs.python.org/3/library/contextlib.html",
    );
    expect(stdlibUrl("builtins", "print", "function")).toBe(
      "https://docs.python.org/3/library/functions.html#print",
    );
    expect(stdlibUrl("builtins", "str.split", "method")).toBe(
      "https://docs.python.org/3/library/stdtypes.html#str.split",
    );
    expect(stdlibUrl("builtins", "KeyError", "class")).toBe(
      "https://docs.python.org/3/library/exceptions.html#KeyError",
    );
    expect(stdlibUrl("asyncio.events", "get_event_loop", "function")).toBe(
      "https://docs.python.org/3/library/asyncio.html#asyncio.events.get_event_loop",
    );
    expect(stdlibUrl("_codecs", "lookup", "function")).toBe(
      "https://docs.python.org/3/library/codecs.html#_codecs.lookup",
    );
  });
});

describe("scip-python adapter: hovers, signatures, docs", () => {
  it("parses pyright hovers (kind hints, decorators, docstrings)", () => {
    expect(
      parseHover({
        symbol: "",
        documentation: ["```python\n(class) ImportError\n```"],
      }),
    ).toEqual({ hint: "class", body: "ImportError" });
    expect(
      parseHover({
        symbol: "",
        documentation: [
          "```python\n@property\ndef text(\n  self\n) -> str:\n```",
        ],
      }),
    ).toEqual({ hint: "property", body: "def text(\n  self\n) -> str:" });
    expect(
      parseHover({
        symbol: "",
        documentation: [
          "```python\n@contextmanager\ndef stream(\n  x: int\n) -> None:\n```",
          "\n    Streams.\n    ",
        ],
      }),
    ).toEqual({
      hint: "function",
      body: "def stream(\n  x: int\n) -> None:",
      doc: "\n    Streams.\n    ",
    });
    expect(
      parseHover({ symbol: "", documentation: ["(module) httpx._api"] }),
    ).toEqual({ hint: "module", body: "httpx._api" });
    expect(
      parseHover({
        symbol: "",
        documentation: ["```python\nhttpx._config.Timeout\n```"],
      }),
    ).toEqual({ body: "httpx._config.Timeout" });
    expect(parseHover(undefined)).toEqual({});
  });

  it("renders one-line IDE-style signatures", () => {
    expect(
      signatureFromHover(
        "def request(\n  method: str,\n  url: URL | str,\n  *,\n  timeout: TimeoutTypes = DEFAULT\n) -> Response:",
        "request",
        "function",
      ),
    ).toBe(
      "def request(method: str, url: URL | str, *, timeout: TimeoutTypes = DEFAULT) -> Response",
    );
    expect(
      signatureFromHover("class Client(BaseClient):", "Client", "class"),
    ).toBe("class Client(BaseClient)");
    expect(
      signatureFromHover(
        "httpx._config.Timeout",
        "DEFAULT_TIMEOUT_CONFIG",
        "variable",
      ),
    ).toBe("DEFAULT_TIMEOUT_CONFIG: httpx._config.Timeout");
    expect(signatureFromHover("builtins.list", "__all__", "variable")).toBe(
      "__all__: list",
    );
    expect(
      signatureFromHover(
        "headers: list[tuple[bytes, bytes]]",
        "headers",
        "field",
      ),
    ).toBe("headers: list[tuple[bytes, bytes]]");
  });

  it("dedents docstrings, first paragraph first, capped at 12 lines, without pyright's --- separators", () => {
    expect(
      docLines(
        "\n    Sends an HTTP request.\n\n    **Parameters:**\n\n    * **method** - HTTP method.\n    ",
      ),
    ).toEqual([
      "Sends an HTTP request.",
      "",
      "**Parameters:**",
      "",
      "* **method** - HTTP method.",
    ]);
    expect(docLines("---\n\nThe typing module.\n")).toEqual([
      "The typing module.",
    ]);
    const long = Array.from({ length: 30 }, (_, i) => `line ${i}`).join("\n");
    expect(docLines(long)?.length).toBe(12);
    expect(docLines("   \n  ")).toBeUndefined();
    expect(docLines(undefined)).toBeUndefined();
  });
});

describe("scip-python adapter: source helpers", () => {
  it("finds import statements incl. parenthesised continuations", () => {
    const src = [
      "from __future__ import annotations",
      "",
      "from ._types import (",
      "    AuthTypes,",
      "    CookieTypes,",
      ")",
      "import typing",
      "x = typing.cast(int, 1)",
      "from a import (b,",
      "    c)",
      "y = 2",
    ].join("\n");
    expect([...importLines(src)].sort((a, b) => a - b)).toEqual([
      0, 2, 3, 4, 5, 6, 8, 9,
    ]);
  });

  it("resolves relative module symbols against the corpus file set, walking up", () => {
    const known = new Set([
      "httpx/__init__.py",
      "httpx/_client.py",
      "httpx/_models.py",
      "httpx/_transports/__init__.py",
      "httpx/_transports/default.py",
    ]);
    expect(resolveModuleFile("_client", "httpx/_api.py", known)).toBe(
      "httpx/_client.py",
    );
    expect(
      resolveModuleFile("_models", "httpx/_transports/default.py", known),
    ).toBe("httpx/_models.py");
    expect(
      resolveModuleFile("httpx._transports", "tests/test_x.py", known),
    ).toBe("httpx/_transports/__init__.py");
    expect(
      resolveModuleFile("httpx._transports.default", "tests/test_x.py", known),
    ).toBe("httpx/_transports/default.py");
    expect(resolveModuleFile("nope", "httpx/_api.py", known)).toBeUndefined();
  });
});

describe("scip print --json (v0.9.0) snake_case output", () => {
  it("is normalised to the protobuf-JSON names the importer uses, locals stay per document", () => {
    const raw = {
      metadata: {
        tool_info: { name: "scip-python", version: "0.6.6" },
        project_root: "file:///x",
      },
      documents: [
        {
          relative_path: "a.py",
          occurrences: [
            {
              range: [0, 4, 5],
              TypedRange: null,
              symbol: "local 0",
              symbol_roles: 1,
              TypedEnclosingRange: null,
            },
            {
              range: [1, 0, 5],
              symbol: `scip-python python httpx ${SHA} a/hello().`,
              symbol_roles: 1,
              enclosing_range: [1, 0, 2, 10],
            },
            { range: [2, 11, 12], symbol: "local 0", symbol_roles: 8 },
          ],
          symbols: [
            { symbol: "local 0", documentation: ["```python\nint\n```"] },
          ],
        },
        {
          relative_path: "b.py",
          occurrences: [
            { range: [0, 0, 1], symbol: "local 0", symbol_roles: 1 },
            { range: [1, 0, 1], symbol: "local 0", symbol_roles: 8 },
          ],
          symbols: [
            { symbol: "local 0", documentation: ["```python\nstr\n```"] },
          ],
        },
      ],
      external_symbols: [
        {
          symbol: "local 0",
          documentation: ["```python\n(function) def exit() -> None\n```"],
        },
      ],
    };
    const index = normalizeScipPrintJson(raw);
    expect(index.metadata?.toolInfo?.name).toBe("scip-python");
    expect(index.documents?.[0]?.relativePath).toBe("a.py");
    expect(index.documents?.[0]?.occurrences?.[1]).toEqual({
      range: [1, 0, 5],
      symbol: `scip-python python httpx ${SHA} a/hello().`,
      symbolRoles: 1,
      enclosingRange: [1, 0, 2, 10],
    });
    expect(index.externalSymbols?.length).toBe(1);

    const adapter: ScipAdapter = {
      id: "t",
      probe: async () => "t",
      indexer: () => ({ cmd: "true", args: [] }),
      classify: () => ({ where: "corpus" }),
      defaultPositionEncoding: "utf16",
    };
    const sources: Record<string, string> = {
      "a.py": "x = a\ndef hello():\n    return x\n",
      "b.py": "y\ny\n",
    };
    const { records } = importScipIndex(raw as never, {
      adapter,
      files: new Set(["a.py", "b.py"]),
      readSource: (p) => sources[p],
    });
    const a = records.get("a.py");
    const b = records.get("b.py");
    // each document's `local 0` is its own symbol with its own definition line and hover
    expect(a?.symbols.get("local:a.py:0")?.def).toEqual({
      where: "corpus",
      path: "a.py",
      line: 1,
    });
    expect(a?.symbols.get("local:a.py:0")?.signature).toBe("int");
    expect(b?.symbols.get("local:b.py:0")?.def).toEqual({
      where: "corpus",
      path: "b.py",
      line: 1,
    });
    expect(b?.symbols.get("local:b.py:0")?.signature).toBe("str");
    expect(a?.enclosing).toEqual([
      {
        line: 1,
        endLine: 2,
        symbolId: `scip-python python httpx ${SHA} a/hello().`,
      },
    ]);
  });
});
