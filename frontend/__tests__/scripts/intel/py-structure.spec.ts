// SPDX-License-Identifier: AGPL-3.0-only
import { describe, expect, it } from "vitest";
import {
  baseIdOf,
  buildStructure,
  pyScipId,
  scipNamespaceOf,
  type PyDescribeV2,
} from "../../../scripts/codebases/intel/adapters/py-structure";
import type {
  IntelFileRecords,
  IntelSymbol,
} from "../../../scripts/codebases/intel/types";
import type { ScipPrintIndex } from "../../../scripts/codebases/intel/scip";

const SHA = "b5addb64f0161ff6bfe94c124ef76f6a1fba5254";
const PROJ = `scip-python python httpx ${SHA}`;
const STD = "scip-python python python-stdlib 3.11";
const ENV = {
  stdlibModules: ["ssl", "typing", "builtins", "json"],
  dists: { httpcore: ["httpcore"] },
  versions: { httpcore: "1.0.9" },
  python: "3.13.15",
};

const sym = (
  id: string,
  over: Partial<Omit<IntelSymbol, "def">> & {
    def?: Partial<IntelSymbol["def"]>;
  } = {},
): IntelSymbol => ({
  id,
  kind: "class",
  name:
    id
      .replace(/[#().]+$/, "")
      .split(/[/#.]/)
      .pop() ?? id,
  signature: "",
  tier: "precise",
  ...over,
  def: {
    where: "corpus",
    path: "httpx/_client.py",
    line: 1,
    ...(over.def ?? {}),
  },
});

describe("py-structure: ids", () => {
  it("builds scip-python style ids for second-pass symbols", () => {
    expect(scipNamespaceOf("urllib.parse")).toBe("`urllib.parse`");
    expect(pyScipId(ENV, "ssl", "SSLContext", "class")).toBe(
      `${STD} ssl/SSLContext#`,
    );
    expect(pyScipId(ENV, "builtins", "str.lower", "function")).toBe(
      `${STD} builtins/str#lower().`,
    );
    expect(
      pyScipId(ENV, "httpcore._sync.interfaces", "RequestInterface", "class"),
    ).toBe(
      "scip-python python httpcore 1.0.9 `httpcore._sync.interfaces`/RequestInterface#",
    );
    expect(pyScipId(ENV, "typing", "", "module")).toBe(
      `${STD} typing/__init__:`,
    );
    expect(pyScipId(ENV, "nowhere", "X", "class")).toBeUndefined();
    expect(baseIdOf(`${STD} json/dumps(). as json_dumps`)).toBe(
      `${STD} json/dumps().`,
    );
  });
});

describe("py-structure: buildStructure", () => {
  const CLIENT = `${PROJ} \`httpx._client\`/Client#`;
  const REQUEST = `${PROJ} \`httpx._client\`/Client#request().`;
  const URL = `${PROJ} \`httpx._urls\`/URL#`;
  const STR = `${STD} builtins/str#`;
  const SSL = `${STD} ssl/SSLContext#`;
  const POOL = `${PROJ} \`httpcore._sync.connection_pool\`/ConnectionPool#`;
  const IFACE =
    "scip-python python httpcore 1.0.9 `httpcore._sync.interfaces`/RequestInterface#";

  function fixture(): {
    records: Map<string, IntelFileRecords>;
    index: ScipPrintIndex;
    described: Record<string, PyDescribeV2>;
  } {
    const client = new Map<string, IntelSymbol>([
      [CLIENT, sym(CLIENT, { def: { line: 10 } })],
      [REQUEST, sym(REQUEST, { kind: "method", def: { line: 12 } })],
      [URL, sym(URL, { def: { path: "httpx/_urls.py", line: 3 } })],
      [
        STR,
        sym(STR, {
          def: { where: "stdlib", path: "builtins", pkg: "builtins" },
        }),
      ],
      [
        POOL,
        sym(POOL, {
          def: {
            where: "external",
            path: "httpcore@1.0.9/httpcore/_sync/connection_pool.py",
            pkg: "httpcore._sync.connection_pool",
          },
        }),
      ],
    ]);
    const other = new Map<string, IntelSymbol>([
      [CLIENT, sym(CLIENT, { def: { line: 10 } })],
      [
        POOL,
        sym(POOL, {
          def: {
            where: "external",
            path: "httpcore@1.0.9/httpcore/_sync/connection_pool.py",
            pkg: "httpcore._sync.connection_pool",
          },
        }),
      ],
    ]);
    const records = new Map<string, IntelFileRecords>([
      [
        "httpx/_client.py",
        { path: "httpx/_client.py", symbols: client, occurrences: [] },
      ],
      [
        "httpx/_api.py",
        { path: "httpx/_api.py", symbols: other, occurrences: [] },
      ],
    ]);
    const index: ScipPrintIndex = {
      documents: [
        {
          relativePath: "httpx/_client.py",
          occurrences: [
            // `    def request(self, method: str, url: URL | str) -> str:` (line 11, 0-based)
            { range: [11, 30, 33], symbol: STR, symbolRoles: 8 },
            { range: [11, 40, 43], symbol: URL, symbolRoles: 8 },
            { range: [11, 46, 49], symbol: STR, symbolRoles: 8 },
            { range: [11, 54, 57], symbol: STR, symbolRoles: 8 },
          ],
        },
      ],
    };
    const described: Record<string, PyDescribeV2> = {
      [CLIENT]: {
        kind: "class",
        exported: true,
        type: {
          shape: "class",
          extends: [{ text: "BaseClient", span: [9, 13, 9, 23] }],
          members: [
            {
              name: "request",
              kind: "method",
              exported: true,
              sig: {
                keyword: "def",
                receiver: { name: "self" },
                params: [
                  {
                    name: "method",
                    type: { text: "str", span: [11, 30, 11, 33] },
                  },
                ],
                returns: [],
              },
            },
            { name: "_transport", kind: "field", exported: false },
          ],
          memberTotal: 2,
        },
      },
      [REQUEST]: {
        kind: "method",
        exported: true,
        sig: {
          keyword: "def",
          receiver: { name: "self" },
          params: [
            { name: "method", type: { text: "str", span: [11, 30, 11, 33] } },
            {
              name: "url",
              type: { text: "URL | str", span: [11, 40, 11, 49] },
            },
          ],
          returns: [{ type: { text: "str", span: [11, 54, 11, 57] } }],
        },
      },
      [POOL]: {
        kind: "class",
        exported: true,
        runtime: { module: "httpcore", qualname: "ConnectionPool" },
        type: {
          shape: "class",
          extends: [
            {
              text: "RequestInterface",
              names: [
                {
                  at: [0, 16],
                  module: "httpcore._sync.interfaces",
                  qualname: "RequestInterface",
                  hint: "class",
                },
              ],
            },
          ],
          members: [
            {
              name: "__init__",
              kind: "constructor",
              exported: false,
              sig: {
                keyword: "def",
                receiver: { name: "self" },
                params: [
                  {
                    name: "ssl_context",
                    type: {
                      text: "ssl.SSLContext | None",
                      names: [
                        {
                          at: [0, 3],
                          module: "ssl",
                          qualname: "",
                          hint: "module",
                        },
                        {
                          at: [0, 14],
                          module: "ssl",
                          qualname: "SSLContext",
                          hint: "class",
                        },
                      ],
                    },
                    default: "None",
                    optional: true,
                  },
                ],
                returns: [],
              },
            },
          ],
          memberTotal: 1,
        },
      },
      [STR]: {
        kind: "class",
        exported: true,
        type: {
          shape: "class",
          members: [{ name: "lower", kind: "method", exported: true }],
        },
      },
    };
    return { records, index, described };
  }

  it("resolves corpus annotations through SCIP occurrences, external ones by runtime name, and shares stdlib/external records", () => {
    const { records, index, described } = fixture();
    const secondPass: string[] = [];
    const { shared, stats } = buildStructure({
      records,
      described,
      env: ENV,
      index,
      nameOf: (id) => {
        const m = /`?([\w.]+)`?\/([\w#().]+)$/.exec(id);
        if (m?.[1] === undefined || m[2] === undefined) return undefined;
        return {
          module: m[1],
          qualname: m[2]
            .replace(/[#().]+/g, ".")
            .replace(/\.+$/, "")
            .replace(/\.+/g, "."),
        };
      },
      describeMore: (entries) => {
        const out: Record<string, PyDescribeV2> = {};
        for (const e of entries) {
          secondPass.push(e.id);
          if (e.id === SSL) {
            out[e.id] = {
              kind: "class",
              signature: "class SSLContext(_SSLContext)",
              exported: true,
              type: { shape: "class", members: [] },
            };
          }
          if (e.id === IFACE) {
            out[e.id] = {
              kind: "class",
              signature: "class RequestInterface",
              exported: true,
              type: { shape: "class", members: [] },
            };
          }
        }
        return out;
      },
      makeSymbol: (id, module, qualname, d) =>
        sym(id, {
          kind: "class",
          name: qualname,
          signature: d.signature ?? "",
          def: {
            where: module === "ssl" ? "stdlib" : "external",
            path: module,
            pkg: module,
          },
        }),
      log: () => undefined,
    });
    const client = records.get("httpx/_client.py")?.symbols;
    const req = client?.get(REQUEST);
    expect(
      req?.sig?.params.map((p) => [p.name, p.type?.text, p.type?.symbol]),
    ).toEqual([
      ["method", "str", STR],
      ["url", "URL | str", URL],
    ]);
    expect(req?.sig?.params[1]?.type?.parts).toEqual([
      { text: "str", symbol: STR, at: [6, 9] },
    ]);
    expect(req?.sig?.returns[0]?.type?.symbol).toBe(STR);
    expect(req?.sig?.receiver?.name).toBe("self");
    expect(req?.exported).toBe(true);
    // corpus class: members linked to their SCIP symbols when known
    const cls = client?.get(CLIENT);
    expect(cls?.type?.shape).toBe("class");
    expect(cls?.type?.members.find((m) => m.name === "request")?.symbol).toBe(
      REQUEST,
    );
    expect(
      cls?.type?.members.find((m) => m.name === "_transport")?.symbol,
    ).toBeUndefined();
    expect(cls?.shared).toBeUndefined();
    // external class: extends resolved by runtime name via the second pass; the
    // module identifier is never the head of `ssl.SSLContext | None`
    const pool = client?.get(POOL);
    expect(pool?.shared).toBe(true);
    expect(pool?.type?.extends?.[0]?.symbol).toBe(IFACE);
    const init = pool?.type?.members[0];
    expect(init?.kind).toBe("constructor");
    expect(init?.sig?.params[0]?.type?.symbol).toBe(SSL);
    expect(secondPass.sort()).toEqual([SSL, IFACE].sort());
    expect(stats.secondPass).toBe(2);
    // shared table: stdlib/external with sig/type only, plus the second-pass symbols
    expect([...shared.keys()].sort()).toEqual([POOL, STR, SSL, IFACE].sort());
    // the other file got the same structure on its own copy + the referenced
    // ids it lacked (depth 1): IFACE for ConnectionPool's extends
    const other = records.get("httpx/_api.py")?.symbols;
    expect(other?.get(POOL)?.type?.members.length).toBe(1);
    expect(other?.has(IFACE)).toBe(true);
    expect(other?.has(SSL)).toBe(false); // member-level refs are not cloned
    expect(stats.withSig).toBe(1);
    expect(stats.withType).toBeGreaterThanOrEqual(3);
  });
});
