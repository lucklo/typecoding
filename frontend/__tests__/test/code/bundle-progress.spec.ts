// SPDX-License-Identifier: AGPL-3.0-only
import { describe, expect, it } from "vitest";
import {
  CodeBundle,
  CodebaseManifest,
  CodebaseProgress,
} from "@monkeytype/schemas/codebases";
import {
  buildIsTestById,
  computeBundleProgress,
  firstBundleFile,
  getNextBundleFile,
  nextIncompleteBundle,
} from "../../../src/ts/test/code/bundle-progress";

const MANIFEST: CodebaseManifest = {
  language: "go",
  codebase: "kubernetes",
  repo: "mock",
  commit: "MOCK",
  license: "Apache-2.0",
  totals: { tokens: 65, codeLines: 26, files: 4 },
  files: [
    {
      order: 1,
      fileId: "0001_a",
      path: "a.go",
      tokens: 10,
      codeLines: 4,
      chunkCount: 1,
      tokenized: true,
    },
    {
      order: 2,
      fileId: "0002_b",
      path: "pkg/b.go",
      tokens: 20,
      codeLines: 8,
      chunkCount: 1,
      tokenized: true,
    },
    {
      order: 3,
      fileId: "0003_b_test",
      path: "pkg/b_test.go",
      tokens: 15,
      codeLines: 6,
      chunkCount: 1,
      tokenized: true,
      isTest: true,
    },
    // listed but not yet ingested -> must be invisible to the bundle helpers
    {
      order: 4,
      fileId: "0004_c",
      path: "pkg/c.go",
      tokens: 20,
      codeLines: 8,
      chunkCount: 1,
      tokenized: false,
    },
  ],
};

function bundle(id: string, members: CodeBundle["members"]): CodeBundle {
  return {
    id,
    name: `Bundle ${id}`,
    shortDescription: "short",
    longDescription: "long",
    members,
  };
}

const member = (
  fileId: string,
  path: string,
  tokens: number,
  codeLines: number,
  isTest?: boolean,
): CodeBundle["members"][number] => ({
  fileId,
  path,
  tokens,
  codeLines,
  isTest,
});

function progressWith(files: CodebaseProgress["files"]): CodebaseProgress {
  return {
    language: "go",
    codebase: "kubernetes",
    totalTokens: 65,
    totalLines: 26,
    typedTokens: 0,
    typedLines: 0,
    files,
    completedBundles: [],
  };
}

const completedFile = (
  tokens: number,
  lines: number,
): CodebaseProgress["files"][string] => ({
  tokens,
  lines,
  completed: true,
  chunksCompleted: 1,
  resumeChunkIndex: 0,
  totalTokens: tokens,
  totalLines: lines,
});

const partialFile = (tokens: number): CodebaseProgress["files"][string] => ({
  tokens,
  lines: 0,
  completed: false,
  chunksCompleted: 0,
  resumeChunkIndex: 0,
  totalTokens: 0,
  totalLines: 0,
});

const isTestById = buildIsTestById(MANIFEST);

describe("code/bundle-progress.ts", () => {
  describe("buildIsTestById", () => {
    it("maps only tokenized files, carrying the isTest flag", () => {
      expect(isTestById.get("0001_a")).toBe(false);
      expect(isTestById.get("0003_b_test")).toBe(true);
      // tokenized: false -> absent entirely
      expect(isTestById.has("0004_c")).toBe(false);
    });
  });

  describe("computeBundleProgress", () => {
    it("one completed file advances every bundle containing it", () => {
      const b1 = bundle("core", [
        member("0001_a", "a.go", 10, 4),
        member("0002_b", "pkg/b.go", 20, 8),
      ]);
      const b2 = bundle("also-a", [
        member("0001_a", "a.go", 10, 4),
        member("0004_c", "pkg/c.go", 20, 8),
      ]);
      const progress = progressWith({ "0001_a": completedFile(10, 4) });
      const p1 = computeBundleProgress(b1, progress, isTestById);
      const p2 = computeBundleProgress(b2, progress, isTestById);
      expect(p1.codeFilesCompleted).toBe(1);
      expect(p1.codeFilesTotal).toBe(2);
      expect(p1.completed).toBe(false);
      // b2's other member is orphaned (not tokenized) -> only 0001_a counts and
      // the bundle is complete.
      expect(p2.codeFilesCompleted).toBe(1);
      expect(p2.codeFilesTotal).toBe(1);
      expect(p2.completed).toBe(true);
    });

    it("skips members whose fileId is absent from the manifest map", () => {
      const b = bundle("stale", [
        member("gone_after_reingest", "old.go", 50, 20),
        member("0001_a", "a.go", 10, 4),
      ]);
      const p = computeBundleProgress(
        b,
        progressWith({ "0001_a": completedFile(10, 4) }),
        isTestById,
      );
      expect(p.codeFilesTotal).toBe(1);
      expect(p.tokensTotal).toBe(10);
      expect(p.completed).toBe(true);
    });

    it("counts test members separately and never gates completion on them", () => {
      const b = bundle("with-tests", [
        member("0002_b", "pkg/b.go", 20, 8),
        member("0003_b_test", "pkg/b_test.go", 15, 6, true),
      ]);
      const p = computeBundleProgress(
        b,
        progressWith({ "0002_b": completedFile(20, 8) }),
        isTestById,
      );
      expect(p.codeFilesCompleted).toBe(1);
      expect(p.codeFilesTotal).toBe(1);
      expect(p.testFilesCompleted).toBe(0);
      expect(p.testFilesTotal).toBe(1);
      expect(p.completed).toBe(true); // the untyped test doesn't block it
      expect(p.pct).toBe(100);
    });

    it("falls back to the manifest-derived test flag when the member omits it", () => {
      const b = bundle("flagless", [
        member("0002_b", "pkg/b.go", 20, 8),
        member("0003_b_test", "pkg/b_test.go", 15, 6), // no isTest on the member
      ]);
      const p = computeBundleProgress(b, undefined, isTestById);
      expect(p.testFilesTotal).toBe(1);
      expect(p.codeFilesTotal).toBe(1);
    });

    it("clamps typed tokens per member to the curated member count", () => {
      const b = bundle("clamped", [
        member("0001_a", "a.go", 10, 4),
        member("0002_b", "pkg/b.go", 20, 8),
      ]);
      // 999 credited tokens (e.g. after a corpus refresh grew the file) must not
      // overshoot the member's 10.
      const p = computeBundleProgress(
        b,
        progressWith({ "0001_a": partialFile(999) }),
        isTestById,
      );
      expect(p.tokensTyped).toBe(10);
      expect(p.tokensTotal).toBe(30);
      expect(p.completed).toBe(false);
    });

    it("is not completed when no members are present", () => {
      const b = bundle("all-orphaned", [
        member("gone_1", "x.go", 5, 2),
        member("gone_2", "y.go", 5, 2),
      ]);
      const p = computeBundleProgress(b, undefined, isTestById);
      expect(p.codeFilesTotal).toBe(0);
      expect(p.completed).toBe(false);
    });
  });

  describe("getNextBundleFile", () => {
    const b = bundle("flow", [
      member("0001_a", "a.go", 10, 4),
      member("0002_b", "pkg/b.go", 20, 8),
      member("0003_b_test", "pkg/b_test.go", 15, 6, true),
      member("0004_c", "pkg/c.go", 20, 8), // not tokenized
    ]);

    it("returns the first incomplete non-test member in bundle order", () => {
      expect(getNextBundleFile(b, MANIFEST, undefined, false)?.fileId).toBe(
        "0001_a",
      );
      const progress = progressWith({ "0001_a": completedFile(10, 4) });
      expect(getNextBundleFile(b, MANIFEST, progress, false)?.fileId).toBe(
        "0002_b",
      );
    });

    it("includes test members only when includeTests is set", () => {
      const progress = progressWith({
        "0001_a": completedFile(10, 4),
        "0002_b": completedFile(20, 8),
      });
      // tests excluded and 0004_c not tokenized -> nothing left
      expect(getNextBundleFile(b, MANIFEST, progress, false)).toBeUndefined();
      expect(getNextBundleFile(b, MANIFEST, progress, true)?.fileId).toBe(
        "0003_b_test",
      );
    });
  });

  describe("firstBundleFile", () => {
    it("returns the first openable member regardless of completion", () => {
      const b = bundle("done", [
        member("0001_a", "a.go", 10, 4),
        member("0002_b", "pkg/b.go", 20, 8),
      ]);
      const progress = progressWith({
        "0001_a": completedFile(10, 4),
        "0002_b": completedFile(20, 8),
      });
      expect(firstBundleFile(b, MANIFEST, false)?.fileId).toBe("0001_a");
      expect(getNextBundleFile(b, MANIFEST, progress, false)).toBeUndefined();
    });

    it("skips the avoided file when another member is openable", () => {
      const b = bundle("done", [
        member("0001_a", "a.go", 10, 4),
        member("0002_b", "pkg/b.go", 20, 8),
      ]);
      // Just finished 0001_a and re-selected the bundle: don't loop into it.
      expect(firstBundleFile(b, MANIFEST, false, "0001_a")?.fileId).toBe(
        "0002_b",
      );
    });

    it("falls back to the avoided file when it is the only option", () => {
      const b = bundle("solo", [
        member("0001_a", "a.go", 10, 4),
        member("0003_b_test", "pkg/b_test.go", 15, 6, true),
      ]);
      // Tests are off, so 0001_a is the only openable member — better the
      // same file than a dead end.
      expect(firstBundleFile(b, MANIFEST, false, "0001_a")?.fileId).toBe(
        "0001_a",
      );
    });
  });

  describe("nextIncompleteBundle", () => {
    it("returns the first incomplete bundle in array (relevancy) order", () => {
      const first = bundle("first", [
        member("0001_a", "a.go", 10, 4),
        member("0002_b", "pkg/b.go", 20, 8),
      ]);
      const second = bundle("second", [
        member("0002_b", "pkg/b.go", 20, 8),
        member("0003_b_test", "pkg/b_test.go", 15, 6, true),
      ]);
      const none = progressWith({});
      expect(nextIncompleteBundle([first, second], none, isTestById)?.id).toBe(
        "first",
      );
      const firstDone = progressWith({
        "0001_a": completedFile(10, 4),
        // 0002_b completes BOTH remaining code members of `second`
      });
      expect(
        nextIncompleteBundle([first, second], firstDone, isTestById)?.id,
      ).toBe("first");
      const allDone = progressWith({
        "0001_a": completedFile(10, 4),
        "0002_b": completedFile(20, 8),
      });
      expect(
        nextIncompleteBundle([first, second], allDone, isTestById),
      ).toBeUndefined();
    });

    it("skips bundles with no present code members (untypeable)", () => {
      const orphaned = bundle("orphaned", [
        member("gone_1", "x.go", 5, 2),
        member("gone_2", "y.go", 5, 2),
      ]);
      const real = bundle("real", [
        member("0001_a", "a.go", 10, 4),
        member("0002_b", "pkg/b.go", 20, 8),
      ]);
      expect(
        nextIncompleteBundle([orphaned, real], progressWith({}), isTestById)
          ?.id,
      ).toBe("real");
    });
  });
});
