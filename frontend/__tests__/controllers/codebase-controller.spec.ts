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
