// SPDX-License-Identifier: AGPL-3.0-only
import { beforeEach, describe, expect, it, vi } from "vitest";
import { CodebaseManifest } from "@monkeytype/schemas/codebases";

type ProgressModule = typeof import("../../../src/ts/test/code/progress");

async function loadModule(): Promise<ProgressModule> {
  return import("../../../src/ts/test/code/progress");
}

const MANIFEST: CodebaseManifest = {
  language: "go",
  codebase: "kubernetes",
  repo: "mock",
  commit: "MOCK",
  license: "Apache-2.0",
  totals: { tokens: 30, codeLines: 12, files: 2 },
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
      path: "b.go",
      tokens: 20,
      codeLines: 8,
      chunkCount: 1,
      tokenized: true,
    },
  ],
};

describe("code/progress.ts", () => {
  beforeEach(() => {
    // happy-dom in this repo does not provide localStorage; install a working
    // in-memory polyfill (persists across vi.resetModules within a test, so the
    // "reload" case is exercised). A fresh store per test isolates them.
    const store = new Map<string, string>();
    vi.stubGlobal("localStorage", {
      getItem: (k: string) => (store.has(k) ? store.get(k) : null),
      setItem: (k: string, v: string) => void store.set(k, String(v)),
      removeItem: (k: string) => void store.delete(k),
      clear: () => store.clear(),
      key: (i: number) => [...store.keys()][i] ?? null,
      get length() {
        return store.size;
      },
    });
    // Drop the module-level store cache so each test starts clean.
    vi.resetModules();
  });

  it("initializes totals from the manifest; per-file entries are lazy", async () => {
    const { getProgress } = await loadModule();
    const p = getProgress("go", "kubernetes", MANIFEST);
    expect(p.totalTokens).toBe(30);
    expect(p.totalLines).toBe(12);
    expect(p.typedTokens).toBe(0);
    expect(p.typedLines).toBe(0);
    // The manifest now lists the whole repo (thousands of files), so per-file
    // entries are created lazily on first credit, not pre-seeded.
    expect(Object.keys(p.files)).toEqual([]);
  });

  it("crediting a file twice does not double-count (monotonic)", async () => {
    const { getProgress, creditFile } = await loadModule();
    getProgress("go", "kubernetes", MANIFEST);
    creditFile("go", "kubernetes", "0001_a", {
      tokens: 10,
      lines: 4,
      totalTokens: 10,
      totalLines: 4,
    });
    const p = creditFile("go", "kubernetes", "0001_a", {
      tokens: 10,
      lines: 4,
      totalTokens: 10,
      totalLines: 4,
    });
    expect(p.files["0001_a"]).toEqual({
      tokens: 10,
      lines: 4,
      completed: true,
      chunksCompleted: 0,
      resumeChunkIndex: 0,
      totalTokens: 10,
      totalLines: 4,
    });
    expect(p.typedTokens).toBe(10);
    expect(p.typedLines).toBe(4);
  });

  it("partial then full credit caps and never decreases", async () => {
    const { getProgress, creditFile } = await loadModule();
    getProgress("go", "kubernetes", MANIFEST);
    let p = creditFile("go", "kubernetes", "0002_b", {
      tokens: 5,
      lines: 3,
      totalTokens: 20,
      totalLines: 8,
    });
    expect(p.files["0002_b"]).toEqual({
      tokens: 5,
      lines: 3,
      completed: false,
      chunksCompleted: 0,
      resumeChunkIndex: 0,
      totalTokens: 20,
      totalLines: 8,
    });

    // A smaller subsequent credit must not lower the stored value.
    p = creditFile("go", "kubernetes", "0002_b", {
      tokens: 2,
      lines: 1,
      totalTokens: 20,
      totalLines: 8,
    });
    expect(p.files["0002_b"]?.tokens).toBe(5);
    expect(p.files["0002_b"]?.lines).toBe(3);

    // Over-crediting is capped at the file totals and marks completed.
    p = creditFile("go", "kubernetes", "0002_b", {
      tokens: 999,
      lines: 999,
      totalTokens: 20,
      totalLines: 8,
    });
    expect(p.files["0002_b"]).toEqual({
      tokens: 20,
      lines: 8,
      completed: true,
      chunksCompleted: 0,
      resumeChunkIndex: 0,
      totalTokens: 20,
      totalLines: 8,
    });
  });

  it("codebase totals are the sum across files", async () => {
    const { getProgress, creditFile, tokenPercent, linePercent } =
      await loadModule();
    getProgress("go", "kubernetes", MANIFEST);
    creditFile("go", "kubernetes", "0001_a", {
      tokens: 10,
      lines: 4,
      totalTokens: 10,
      totalLines: 4,
    });
    const p = creditFile("go", "kubernetes", "0002_b", {
      tokens: 6,
      lines: 2,
      totalTokens: 20,
      totalLines: 8,
    });
    expect(p.typedTokens).toBe(16);
    expect(p.typedLines).toBe(6);
    expect(tokenPercent(p)).toBe(53); // round(16/30*100)
    expect(linePercent(p)).toBe(50); // 6/12
  });

  it("completed flag requires both tokens and lines fully credited", async () => {
    const { getProgress, creditFile } = await loadModule();
    getProgress("go", "kubernetes", MANIFEST);
    const p = creditFile("go", "kubernetes", "0001_a", {
      tokens: 10,
      lines: 2, // lines short of total (4)
      totalTokens: 10,
      totalLines: 4,
    });
    expect(p.files["0001_a"]?.completed).toBe(false);
  });

  it("persists across a fresh module load (reload)", async () => {
    const first = await loadModule();
    first.getProgress("go", "kubernetes", MANIFEST);
    first.creditFile("go", "kubernetes", "0001_a", {
      tokens: 10,
      lines: 4,
      totalTokens: 10,
      totalLines: 4,
    });

    // Simulate reload: fresh module (drops in-memory store cache), same LS.
    vi.resetModules();
    const fresh = await loadModule();
    const reloaded = fresh.getProgress("go", "kubernetes", MANIFEST);
    expect(reloaded.files["0001_a"]).toEqual({
      tokens: 10,
      lines: 4,
      completed: true,
      chunksCompleted: 0,
      resumeChunkIndex: 0,
      totalTokens: 10,
      totalLines: 4,
    });
    expect(reloaded.typedTokens).toBe(10);
  });

  it("tracks chunksCompleted (monotonic) + resumeChunkIndex (cursor)", async () => {
    const { getProgress, creditFile, setResume } = await loadModule();
    getProgress("go", "kubernetes", MANIFEST);
    let p = creditFile("go", "kubernetes", "0002_b", {
      tokens: 5,
      lines: 3,
      totalTokens: 20,
      totalLines: 8,
      chunksCompleted: 2,
      resumeChunkIndex: 2,
    });
    expect(p.files["0002_b"]?.chunksCompleted).toBe(2);
    expect(p.files["0002_b"]?.resumeChunkIndex).toBe(2);
    expect(p.position).toEqual({ fileId: "0002_b", chunkIndex: 2 });

    // chunksCompleted never decreases; resumeChunkIndex is a free cursor.
    p = creditFile("go", "kubernetes", "0002_b", {
      tokens: 6,
      lines: 4,
      totalTokens: 20,
      totalLines: 8,
      chunksCompleted: 1,
      resumeChunkIndex: 1,
    });
    expect(p.files["0002_b"]?.chunksCompleted).toBe(2);
    expect(p.files["0002_b"]?.resumeChunkIndex).toBe(1);

    p = setResume("go", "kubernetes", "0002_b", 3);
    expect(p.files["0002_b"]?.resumeChunkIndex).toBe(3);
    expect(p.position).toEqual({ fileId: "0002_b", chunkIndex: 3 });
  });

  it("records history entries", async () => {
    const { recordHistory, getHistory } = await loadModule();
    recordHistory({
      language: "go",
      codebase: "kubernetes",
      fileId: "0001_a",
      chunksCompleted: 1,
      tokens: 10,
      lines: 4,
      accuracy: 98.5,
      seconds: 42,
      timestamp: 1_700_000_000_000,
    });
    const history = getHistory();
    expect(history).toHaveLength(1);
    expect(history[0]?.fileId).toBe("0001_a");
  });

  it("mergeServerHistory dedupes and caps", async () => {
    const { recordHistory, mergeServerHistory, getHistory } =
      await loadModule();
    const entry = {
      language: "go",
      codebase: "kubernetes",
      fileId: "0001_a",
      chunksCompleted: 1,
      tokens: 10,
      lines: 4,
      accuracy: 100,
      seconds: 10,
      timestamp: 1_700_000_000_000,
    };
    recordHistory(entry);
    // same entry from the server is not duplicated; a newer one is appended
    mergeServerHistory([entry, { ...entry, timestamp: 1_700_000_001_000 }]);
    const history = getHistory();
    expect(history).toHaveLength(2);
    expect(history.map((e) => e.timestamp)).toEqual([
      1_700_000_000_000, 1_700_000_001_000,
    ]);
  });

  it("getLocalCodeStats aggregates across all stored codebases", async () => {
    const { getProgress, creditFile, getLocalCodeStats, getAllProgress } =
      await loadModule();
    getProgress("go", "kubernetes", MANIFEST);
    creditFile("go", "kubernetes", "0001_a", {
      tokens: 10,
      lines: 4,
      totalTokens: 10,
      totalLines: 4,
    });

    expect(getAllProgress()).toHaveLength(1);

    const stats = getLocalCodeStats();
    expect(stats.typedTokens).toBe(10);
    expect(stats.typedLines).toBe(4);
    expect(stats.totalTokens).toBe(30);
    expect(stats.totalLines).toBe(12);
    expect(stats.filesCompleted).toBe(1);
    expect(stats.codebases).toHaveLength(1);
    expect(stats.codebases[0]).toMatchObject({
      language: "go",
      codebase: "kubernetes",
      filesCompleted: 1,
    });
  });
});
