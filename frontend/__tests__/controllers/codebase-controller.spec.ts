// SPDX-License-Identifier: AGPL-3.0-only
import { describe, it, expect, beforeEach, afterEach, vi } from "vitest";
import {
  CodebaseManifest,
  CodeFile,
  CodebaseProgress,
} from "@monkeytype/schemas/codebases";

const manifest: CodebaseManifest = {
  language: "go",
  codebase: "kubernetes",
  repo: "github.com/kubernetes/kubernetes",
  commit: "MOCK",
  license: "Apache-2.0",
  totals: { tokens: 31, codeLines: 8, files: 2 },
  files: [
    {
      order: 2,
      fileId: "0002_second",
      path: "MOCK/second.go",
      tokens: 10,
      codeLines: 3,
      chunkCount: 1,
      tokenized: true,
    },
    {
      order: 1,
      fileId: "0001_greeter",
      path: "MOCK/greeter.go",
      tokens: 21,
      codeLines: 5,
      chunkCount: 2,
      difficulty: 0.1,
      tokenized: true,
    },
  ],
};

// Served form: tiny bootstrap index.json + a content-hashed spine.
const index = {
  version: 1,
  language: "go",
  codebase: "kubernetes",
  repo: "github.com/kubernetes/kubernetes",
  commit: "MOCK",
  license: "Apache-2.0",
  totals: { tokens: 31, codeLines: 8, files: 2 },
  spine: "abc123.spine.json",
};
const spine = [
  { order: 2, fileId: "0002_second", path: "MOCK/second.go" },
  { order: 1, fileId: "0001_greeter", path: "MOCK/greeter.go" },
];

const file: CodeFile = {
  order: 1,
  fileId: "0001_greeter",
  original: { path: "MOCK/greeter.go", repo: "k8s", commit: "MOCK" },
  license: "Apache-2.0",
  length: { tokens: 21, codeLines: 5, totalLines: 8 },
  chunks: [
    {
      id: "c0",
      kind: "function",
      order: 0,
      tokenCount: 5,
      lineCount: 1,
      lines: [
        {
          typeable: true,
          hasCode: true,
          tokenCount: 5,
          segments: [
            { text: "func", tokenType: "keyword", typeable: true, tokens: 1 },
          ],
        },
      ],
    },
  ],
};

function jsonResponse(body: unknown): Response {
  return new Response(JSON.stringify(body), {
    status: 200,
    headers: { "content-type": "application/json" },
  });
}
function notFound(): Response {
  return new Response("not found", { status: 404 });
}

async function loadController(): Promise<
  typeof import("../../src/ts/controllers/codebase-controller")
> {
  vi.resetModules();
  return import("../../src/ts/controllers/codebase-controller");
}

describe("CodebaseController", () => {
  let fetchMock: ReturnType<typeof vi.fn>;

  beforeEach(() => {
    fetchMock = vi.fn();
    vi.stubGlobal("fetch", fetchMock);
  });
  afterEach(() => {
    vi.unstubAllGlobals();
  });

  describe("getManifest", () => {
    it("fetches the bootstrap then the spine and assembles the manifest", async () => {
      fetchMock.mockResolvedValueOnce(jsonResponse(index));
      fetchMock.mockResolvedValueOnce(jsonResponse(spine));
      const { getManifest } = await loadController();

      const result = await getManifest("go", "kubernetes");

      expect(fetchMock).toHaveBeenNthCalledWith(
        1,
        "/code_sequential/go/kubernetes/index.json",
      );
      expect(fetchMock).toHaveBeenNthCalledWith(
        2,
        "/code_sequential/go/kubernetes/abc123.spine.json",
      );
      expect(result.codebase).toBe("kubernetes");
      expect(result.files).toHaveLength(2);
      expect(result.files.find((f) => f.order === 1)?.path).toBe(
        "MOCK/greeter.go",
      );
    });

    it("derives isTest from the path when the spine omits it", async () => {
      const spineWithTest = [
        { order: 1, fileId: "0001_greeter", path: "MOCK/greeter.go" },
        { order: 2, fileId: "0002_greeter_test", path: "MOCK/greeter_test.go" },
      ];
      fetchMock.mockResolvedValueOnce(jsonResponse(index));
      fetchMock.mockResolvedValueOnce(jsonResponse(spineWithTest));
      const { getManifest } = await loadController();

      const result = await getManifest("go", "kubernetes");

      expect(result.files.find((f) => f.order === 1)?.isTest).toBeFalsy();
      expect(result.files.find((f) => f.order === 2)?.isTest).toBe(true);
    });

    it("respects a baked isTest flag over the path heuristic", async () => {
      // greeter.go is not a test by path, but the build baked isTest: true.
      const spineBaked = [
        {
          order: 1,
          fileId: "0001_greeter",
          path: "MOCK/greeter.go",
          isTest: true,
        },
      ];
      fetchMock.mockResolvedValueOnce(jsonResponse(index));
      fetchMock.mockResolvedValueOnce(jsonResponse(spineBaked));
      const { getManifest } = await loadController();

      const result = await getManifest("go", "kubernetes");

      expect(result.files.find((f) => f.order === 1)?.isTest).toBe(true);
    });

    it("memoizes by language/codebase", async () => {
      fetchMock.mockResolvedValueOnce(jsonResponse(index));
      fetchMock.mockResolvedValueOnce(jsonResponse(spine));
      const { getManifest } = await loadController();

      await getManifest("go", "kubernetes");
      await getManifest("go", "kubernetes");

      // one bootstrap + one spine fetch, then served from cache
      expect(fetchMock).toHaveBeenCalledTimes(2);
    });

    it("throws on non-200", async () => {
      fetchMock.mockResolvedValueOnce(notFound());
      const { getManifest } = await loadController();

      await expect(getManifest("go", "kubernetes")).rejects.toThrow("404");
    });

    it("rejects invalid manifest", async () => {
      fetchMock.mockResolvedValueOnce(jsonResponse({ language: "go" }));
      const { getManifest } = await loadController();

      await expect(getManifest("go", "kubernetes")).rejects.toThrow();
    });
  });

  describe("getFile", () => {
    it("fetches and validates a file (dev: no integrity check)", async () => {
      fetchMock.mockResolvedValueOnce(jsonResponse(file));
      const { getFile } = await loadController();

      const result = await getFile("go", "kubernetes", "0001_greeter");

      expect(fetchMock).toHaveBeenCalledWith(
        "/code_sequential/go/kubernetes/files/0001_greeter.json",
      );
      expect(result.fileId).toBe("0001_greeter");
      // _hashes.json not requested in dev env
      expect(fetchMock).toHaveBeenCalledTimes(1);
    });
  });

  describe("getFileIntel — v2 shared table and v3 shards", () => {
    const sym = (id: string, name: string, extra = {}) => ({
      id,
      kind: "class",
      name,
      signature: `class ${name}`,
      def: { where: "external", path: "p" },
      tier: "precise",
      ...extra,
    });
    // three shards of a prefix partition: ids "a…", "m…", "z…"
    const shardDoc = (from: string, index: number, symbols: unknown[]) => ({
      version: 1,
      language: "go",
      codebase: "kubernetes",
      commit: "MOCK",
      tool: "t",
      symbols: Object.fromEntries(
        (symbols as { id: string }[]).map((x) => [x.id, x]),
      ),
      shard: { index, of: 3, from, to: from },
    });
    const manifestIndex = {
      ...index,
      intel: { tool: "t", tier: "precise", files: 1 },
      intelShared: {
        version: 1,
        shards: [
          { from: "a1", file: "sa.intel-shared.json", symbols: 1 },
          { from: "m1", file: "sm.intel-shared.json", symbols: 1 },
          { from: "z1", file: "sz.intel-shared.json", symbols: 1 },
        ],
      },
    };
    // the sidecar stubs `m1`; `m1`'s declaredType points at `z1`, which lives
    // in ANOTHER shard — the loader must go back for it
    const sidecar = {
      version: 1,
      fileId: "0001_greeter",
      language: "go",
      codebase: "kubernetes",
      commit: "MOCK",
      tool: "t",
      tier: "precise",
      symbols: [{ id: "m1", shared: true }],
      lines: [],
    };
    const routes = (): Record<string, unknown> => ({
      "/code_sequential/go/kubernetes/index.json": manifestIndex,
      "/code_sequential/go/kubernetes/files/0001_greeter.intel.json": sidecar,
      "/code_sequential/go/kubernetes/sa.intel-shared.json": shardDoc("a1", 0, [
        sym("a1", "A"),
      ]),
      "/code_sequential/go/kubernetes/sm.intel-shared.json": shardDoc("m1", 1, [
        sym("m1", "M", { declaredType: { text: "Z", symbolId: "z1" } }),
      ]),
      "/code_sequential/go/kubernetes/sz.intel-shared.json": shardDoc("z1", 2, [
        sym("z1", "Z"),
      ]),
    });

    it("fetches ONLY the shards a sidecar needs, transitively", async () => {
      const table = routes();
      fetchMock.mockImplementation((url: string) =>
        Promise.resolve(
          table[url] === undefined ? notFound() : jsonResponse(table[url]),
        ),
      );
      const { getFileIntel } = await loadController();

      const out = await getFileIntel("go", "kubernetes", "0001_greeter");

      expect(out?.symbols.map((s) => s.id)).toEqual(["m1", "z1"]);
      expect(out?.symbols[0]?.declaredType?.symbol).toBe(1);
      const urls = fetchMock.mock.calls.map((c) => c[0] as string);
      // the shard holding `m1`, then the one holding its type ref — never `sa`
      expect(urls).toContain("/code_sequential/go/kubernetes/sm.intel-shared.json");
      expect(urls).toContain("/code_sequential/go/kubernetes/sz.intel-shared.json");
      expect(urls).not.toContain(
        "/code_sequential/go/kubernetes/sa.intel-shared.json",
      );
    });

    it("still fetches ONE document when the codebase is not sharded", async () => {
      const table = routes();
      table["/code_sequential/go/kubernetes/index.json"] = {
        ...index,
        intel: { tool: "t", tier: "precise", files: 1 },
        intelShared: "sm.intel-shared.json",
      };
      table["/code_sequential/go/kubernetes/sm.intel-shared.json"] = {
        ...(shardDoc("m1", 1, [sym("m1", "M")]) as Record<string, unknown>),
        shard: undefined,
      };
      fetchMock.mockImplementation((url: string) =>
        Promise.resolve(
          table[url] === undefined ? notFound() : jsonResponse(table[url]),
        ),
      );
      const { getFileIntel } = await loadController();

      const out = await getFileIntel("go", "kubernetes", "0001_greeter");

      expect(out?.symbols.map((s) => s.id)).toEqual(["m1"]);
      const shardFetches = fetchMock.mock.calls.filter((c) =>
        String(c[0]).endsWith(".intel-shared.json"),
      );
      expect(shardFetches).toHaveLength(1);
    });

    it("a stub no shard holds stays an unresolved placeholder, never a guess", async () => {
      const table = routes();
      table["/code_sequential/go/kubernetes/files/0001_greeter.intel.json"] = {
        ...sidecar,
        symbols: [{ id: "m9", shared: true }],
      };
      fetchMock.mockImplementation((url: string) =>
        Promise.resolve(
          table[url] === undefined ? notFound() : jsonResponse(table[url]),
        ),
      );
      const { getFileIntel } = await loadController();

      const out = await getFileIntel("go", "kubernetes", "0001_greeter");

      expect(out?.symbols).toHaveLength(1);
      expect(out?.symbols[0]?.name).toBe("");
      expect(out?.symbols[0]?.kind).toBe("unknown");
    });
  });

  describe("getNextFile", () => {
    it("returns the first file (by order) when no progress", async () => {
      const { getNextFile } = await loadController();
      expect(getNextFile(manifest)?.fileId).toBe("0001_greeter");
    });

    it("returns the next not-completed file in order", async () => {
      const { getNextFile } = await loadController();
      const progress: CodebaseProgress = {
        language: "go",
        codebase: "kubernetes",
        totalTokens: 31,
        totalLines: 8,
        typedTokens: 21,
        typedLines: 5,
        completedBundles: [],
        files: {
          "0001_greeter": {
            tokens: 21,
            lines: 5,
            completed: true,
            chunksCompleted: 2,
            resumeChunkIndex: 2,
            totalTokens: 21,
            totalLines: 5,
          },
        },
      };
      expect(getNextFile(manifest, progress)?.fileId).toBe("0002_second");
    });

    it("returns undefined when all files completed", async () => {
      const { getNextFile } = await loadController();
      const progress: CodebaseProgress = {
        language: "go",
        codebase: "kubernetes",
        totalTokens: 31,
        totalLines: 8,
        typedTokens: 31,
        typedLines: 8,
        completedBundles: [],
        files: {
          "0001_greeter": {
            tokens: 21,
            lines: 5,
            completed: true,
            chunksCompleted: 2,
            resumeChunkIndex: 2,
            totalTokens: 21,
            totalLines: 5,
          },
          "0002_second": {
            tokens: 10,
            lines: 3,
            completed: true,
            chunksCompleted: 1,
            resumeChunkIndex: 1,
            totalTokens: 10,
            totalLines: 3,
          },
        },
      };
      expect(getNextFile(manifest, progress)).toBeUndefined();
    });

    describe("test-file filtering", () => {
      const manifestWithTest: CodebaseManifest = {
        ...manifest,
        files: [
          {
            order: 1,
            fileId: "0001_greeter",
            path: "MOCK/greeter.go",
            tokens: 21,
            codeLines: 5,
            chunkCount: 2,
            tokenized: true,
            isTest: false,
          },
          {
            order: 2,
            fileId: "0002_greeter_test",
            path: "MOCK/greeter_test.go",
            tokens: 10,
            codeLines: 3,
            chunkCount: 1,
            tokenized: true,
            isTest: true,
          },
        ],
      };
      const greeterDone: CodebaseProgress = {
        language: "go",
        codebase: "kubernetes",
        totalTokens: 31,
        totalLines: 8,
        typedTokens: 21,
        typedLines: 5,
        completedBundles: [],
        files: {
          "0001_greeter": {
            tokens: 21,
            lines: 5,
            completed: true,
            chunksCompleted: 2,
            resumeChunkIndex: 2,
            totalTokens: 21,
            totalLines: 5,
          },
        },
      };

      it("skips test files by default (no auto-proposal)", async () => {
        const { getNextFile } = await loadController();
        // first pick (no progress) is the non-test file
        expect(getNextFile(manifestWithTest)?.fileId).toBe("0001_greeter");
        // once the only non-test file is done, nothing remains to propose
        expect(getNextFile(manifestWithTest, greeterDone)).toBeUndefined();
      });

      it("includes test files when includeTests is true", async () => {
        const { getNextFile } = await loadController();
        expect(getNextFile(manifestWithTest, greeterDone, true)?.fileId).toBe(
          "0002_greeter_test",
        );
      });
    });
  });
});
