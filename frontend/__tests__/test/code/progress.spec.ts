// SPDX-License-Identifier: AGPL-3.0-only
import { beforeEach, describe, expect, it, vi } from "vitest";
import {
  CodebaseFileProgress,
  CodebaseManifest,
  CodebaseProgress,
} from "@monkeytype/schemas/codebases";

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

  it("resumeLineIndex rides with resumeChunkIndex as one cursor", async () => {
    const { getProgress, creditFile } = await loadModule();
    getProgress("go", "kubernetes", MANIFEST);
    let p = creditFile("go", "kubernetes", "0002_b", {
      tokens: 5,
      lines: 3,
      totalTokens: 20,
      totalLines: 8,
      resumeChunkIndex: 4,
      resumeLineIndex: 11,
    });
    expect(p.files["0002_b"]?.resumeChunkIndex).toBe(4);
    expect(p.files["0002_b"]?.resumeLineIndex).toBe(11);

    // A chunk supplied WITHOUT a line means "start of that chunk": the line
    // must reset, never survive from the previous chunk — a stale line under a
    // moved-on chunk would make the next seek consume lines never typed.
    p = creditFile("go", "kubernetes", "0002_b", {
      tokens: 6,
      lines: 4,
      totalTokens: 20,
      totalLines: 8,
      resumeChunkIndex: 5,
    });
    expect(p.files["0002_b"]?.resumeChunkIndex).toBe(5);
    expect(p.files["0002_b"]?.resumeLineIndex).toBeUndefined();

    // Neither supplied: a plain credit leaves the whole cursor untouched.
    p = creditFile("go", "kubernetes", "0002_b", {
      tokens: 7,
      lines: 5,
      totalTokens: 20,
      totalLines: 8,
    });
    expect(p.files["0002_b"]?.resumeChunkIndex).toBe(5);

    // 0 is stored ABSENT (it means the same thing and keeps the doc small).
    p = creditFile("go", "kubernetes", "0002_b", {
      tokens: 7,
      lines: 5,
      totalTokens: 20,
      totalLines: 8,
      resumeChunkIndex: 6,
      resumeLineIndex: 0,
    });
    expect(p.files["0002_b"]?.resumeLineIndex).toBeUndefined();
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

// The skip-line feature: finish-event status, the monotonic completed flag,
// retype resets, prune/merge behaviour for skip state. Shares the localStorage
// polyfill + module reset from the beforeEach above via the outer describe's
// scope being re-declared here.
describe("code/progress.ts — line skipping", () => {
  beforeEach(() => {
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
    vi.resetModules();
  });

  it("markFinished records 'skipped' below the 90%-lines threshold", async () => {
    const { getProgress, creditFile, markFinished } = await loadModule();
    getProgress("go", "kubernetes", MANIFEST);
    creditFile("go", "kubernetes", "0001_a", {
      tokens: 5,
      lines: 2,
      totalTokens: 10,
      totalLines: 4,
      skippedLineKeys: ["0:1", "0:3"],
    });
    const { status, progress } = markFinished("go", "kubernetes", "0001_a", {
      typedLines: 2,
      skippedLines: 2, // 50% typed < 90%
      fileChunks: 1,
    });
    expect(status).toBe("skipped");
    const f = progress.files["0001_a"];
    expect(f?.completed).toBe(false);
    expect(f?.skipped).toBe(true);
    expect(f?.skippedLineKeys).toBeUndefined(); // cleared at finish
    expect(f?.resumeChunkIndex).toBe(0); // reopens fresh
  });

  it("markFinished records 'completed' at exactly the 90% threshold", async () => {
    const { getProgress, creditFile, markFinished } = await loadModule();
    getProgress("go", "kubernetes", MANIFEST);
    creditFile("go", "kubernetes", "0001_a", {
      tokens: 9,
      lines: 9,
      totalTokens: 10,
      totalLines: 10,
    });
    const { status, progress } = markFinished("go", "kubernetes", "0001_a", {
      typedLines: 9,
      skippedLines: 1, // exactly 90% typed → completed
      fileChunks: 3,
    });
    expect(status).toBe("completed");
    const f = progress.files["0001_a"];
    expect(f?.completed).toBe(true);
    expect(f?.skipped).toBeUndefined();
    expect(f?.resumeChunkIndex).toBe(3); // reopens at the end
  });

  it("a later creditFile never downgrades a completion-with-skips", async () => {
    const { getProgress, creditFile, markFinished } = await loadModule();
    getProgress("go", "kubernetes", MANIFEST);
    // Completed with skips: credited tokens BELOW the totals, completed=true.
    creditFile("go", "kubernetes", "0001_a", {
      tokens: 8,
      lines: 9,
      totalTokens: 10,
      totalLines: 10,
    });
    markFinished("go", "kubernetes", "0001_a", {
      typedLines: 9,
      skippedLines: 1,
      fileChunks: 1,
    });
    // A subsequent credit (e.g. a practice retype chunk) must keep completed.
    const p = creditFile("go", "kubernetes", "0001_a", {
      tokens: 8,
      lines: 9,
      totalTokens: 10,
      totalLines: 10,
    });
    expect(p.files["0001_a"]?.completed).toBe(true);
  });

  it("a completed finish upgrades a previously skipped file", async () => {
    const { getProgress, creditFile, markFinished } = await loadModule();
    getProgress("go", "kubernetes", MANIFEST);
    creditFile("go", "kubernetes", "0001_a", {
      tokens: 2,
      lines: 1,
      totalTokens: 10,
      totalLines: 4,
    });
    markFinished("go", "kubernetes", "0001_a", {
      typedLines: 1,
      skippedLines: 3,
      fileChunks: 1,
    });
    // Full retype to the end:
    creditFile("go", "kubernetes", "0001_a", {
      tokens: 10,
      lines: 4,
      totalTokens: 10,
      totalLines: 4,
    });
    const { status, progress } = markFinished("go", "kubernetes", "0001_a", {
      typedLines: 4,
      skippedLines: 0,
      fileChunks: 1,
    });
    expect(status).toBe("completed");
    expect(progress.files["0001_a"]?.completed).toBe(true);
    expect(progress.files["0001_a"]?.skipped).toBeUndefined();
  });

  it("resetFileForRetype clears BOTH halves of the cursor", async () => {
    const { getProgress, creditFile, markFinished, resetFileForRetype } =
      await loadModule();
    getProgress("go", "kubernetes", MANIFEST);
    creditFile("go", "kubernetes", "0001_a", {
      tokens: 1,
      lines: 1,
      totalTokens: 10,
      totalLines: 4,
      resumeChunkIndex: 3,
      resumeLineIndex: 12,
    });
    markFinished("go", "kubernetes", "0001_a", {
      typedLines: 1,
      skippedLines: 3,
      fileChunks: 4,
    });
    // A skip-finish resets the chunk to 0. A surviving line index would then
    // seek 12 lines INTO chunk 0 with no restored skips — marking them correct
    // and crediting them on the very retype meant to earn the completion.
    const p = resetFileForRetype("go", "kubernetes", "0001_a");
    expect(p.files["0001_a"]?.resumeChunkIndex).toBe(0);
    expect(p.files["0001_a"]?.resumeLineIndex).toBeUndefined();
  });

  it("resetFileForRetype zeroes the cursor and keys but keeps the flag", async () => {
    const { getProgress, creditFile, markFinished, resetFileForRetype } =
      await loadModule();
    getProgress("go", "kubernetes", MANIFEST);
    creditFile("go", "kubernetes", "0001_a", {
      tokens: 2,
      lines: 1,
      totalTokens: 10,
      totalLines: 4,
      resumeChunkIndex: 1,
      skippedLineKeys: ["0:2"],
    });
    markFinished("go", "kubernetes", "0001_a", {
      typedLines: 1,
      skippedLines: 3,
      fileChunks: 2,
    });
    const p = resetFileForRetype("go", "kubernetes", "0001_a");
    const f = p.files["0001_a"];
    expect(f?.resumeChunkIndex).toBe(0);
    expect(f?.skippedLineKeys).toBeUndefined();
    expect(f?.skipped).toBe(true); // badge persists until a completed finish
  });

  it("pruneUntouched keeps an all-zero skip-finished entry", async () => {
    const { getProgress, creditFile, markFinished } = await loadModule();
    getProgress("go", "kubernetes", MANIFEST);
    // Skip EVERY line: nothing credited, entry is all-zero except the flag.
    creditFile("go", "kubernetes", "0001_a", {
      tokens: 0,
      lines: 0,
      totalTokens: 10,
      totalLines: 4,
    });
    markFinished("go", "kubernetes", "0001_a", {
      typedLines: 0,
      skippedLines: 4,
      fileChunks: 1,
    });
    // getProgress prunes untouched entries on load — the skipped one must stay.
    const p = getProgress("go", "kubernetes", MANIFEST);
    expect(p.files["0001_a"]?.skipped).toBe(true);
  });

  it("mergeServerProgress keeps the resume cursor and skip keys paired", async () => {
    const { getProgress, creditFile, mergeServerProgress } = await loadModule();
    getProgress("go", "kubernetes", MANIFEST);
    // Local: cursor 1 with a skip recorded in chunk 0.
    creditFile("go", "kubernetes", "0001_a", {
      tokens: 2,
      lines: 1,
      totalTokens: 10,
      totalLines: 4,
      resumeChunkIndex: 1,
      skippedLineKeys: ["0:2"],
    });
    // Server: further cursor (2) with its OWN key list.
    const server = getProgress("go", "kubernetes", MANIFEST);
    const merged = mergeServerProgress("go", "kubernetes", {
      ...server,
      files: {
        "0001_a": {
          tokens: 4,
          lines: 2,
          completed: false,
          chunksCompleted: 2,
          resumeChunkIndex: 2,
          totalTokens: 10,
          totalLines: 4,
          skippedLineKeys: ["0:2", "1:1"],
        },
      },
    });
    const f = merged.files["0001_a"];
    // The furthest cursor wins WITH its own keys (not the local shorter list).
    expect(f?.resumeChunkIndex).toBe(2);
    expect(f?.resumeLineIndex).toBeUndefined();
    expect(f?.skippedLineKeys).toEqual(["0:2", "1:1"]);
  });

  it("a further LINE in the same chunk wins the merge with its own keys", async () => {
    const { getProgress, creditFile, mergeServerProgress } = await loadModule();
    getProgress("go", "kubernetes", MANIFEST);
    // Same chunk on both sides — the cursor is a PAIR, so this is NOT a tie.
    creditFile("go", "kubernetes", "0001_a", {
      tokens: 2,
      lines: 1,
      totalTokens: 10,
      totalLines: 4,
      resumeChunkIndex: 2,
      resumeLineIndex: 3,
      skippedLineKeys: ["2:1"],
    });
    const server = getProgress("go", "kubernetes", MANIFEST);
    const merged = mergeServerProgress("go", "kubernetes", {
      ...server,
      files: {
        "0001_a": {
          tokens: 2,
          lines: 1,
          completed: false,
          chunksCompleted: 2,
          resumeChunkIndex: 2,
          resumeLineIndex: 9,
          totalTokens: 10,
          totalLines: 4,
          skippedLineKeys: ["2:7"],
        },
      },
    });
    const f = merged.files["0001_a"];
    expect(f?.resumeChunkIndex).toBe(2);
    expect(f?.resumeLineIndex).toBe(9);
    // The winner's OWN key list — unioning here would resurrect a skip the
    // device that got further had already un-skipped.
    expect(f?.skippedLineKeys).toEqual(["2:7"]);
  });

  it("mergeServerProgress unions keys on a cursor tie and ORs skipped", async () => {
    const { getProgress, creditFile, mergeServerProgress } = await loadModule();
    getProgress("go", "kubernetes", MANIFEST);
    creditFile("go", "kubernetes", "0001_a", {
      tokens: 2,
      lines: 1,
      totalTokens: 10,
      totalLines: 4,
      resumeChunkIndex: 2,
      skippedLineKeys: ["0:1"],
    });
    const server = getProgress("go", "kubernetes", MANIFEST);
    const merged = mergeServerProgress("go", "kubernetes", {
      ...server,
      files: {
        "0001_a": {
          tokens: 2,
          lines: 1,
          completed: false,
          chunksCompleted: 2,
          resumeChunkIndex: 2,
          totalTokens: 10,
          totalLines: 4,
          skipped: true,
          skippedLineKeys: ["1:0"],
        },
      },
    });
    const f = merged.files["0001_a"];
    expect(f?.skippedLineKeys).toEqual(["0:1", "1:0"]); // tie → union
    expect(f?.skipped).toBe(true); // OR'd (neither side completed)
  });

  it("merge drops the skipped flag once either side completed", async () => {
    const { getProgress, creditFile, mergeServerProgress } = await loadModule();
    getProgress("go", "kubernetes", MANIFEST);
    creditFile("go", "kubernetes", "0001_a", {
      tokens: 2,
      lines: 1,
      totalTokens: 10,
      totalLines: 4,
    });
    const server = getProgress("go", "kubernetes", MANIFEST);
    const merged = mergeServerProgress("go", "kubernetes", {
      ...server,
      files: {
        "0001_a": {
          tokens: 10,
          lines: 4,
          completed: true,
          chunksCompleted: 1,
          resumeChunkIndex: 1,
          totalTokens: 10,
          totalLines: 4,
        },
      },
    });
    const f = merged.files["0001_a"];
    expect(f?.completed).toBe(true);
    expect(f?.skipped).toBeUndefined();
  });
});

describe("code/progress.ts — time on file", () => {
  beforeEach(() => {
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
    vi.resetModules();
  });

  it("creditFileTime lazily creates an entry and is monotonic", async () => {
    const { getProgress, creditFileTime } = await loadModule();
    getProgress("go", "kubernetes", MANIFEST);

    let p = creditFileTime("go", "kubernetes", "0001_a", 5_000, 1_700_000_000);
    expect(p.files["0001_a"]?.timeMs).toBe(5_000);
    expect(p.files["0001_a"]?.lastTypedAt).toBe(1_700_000_000);
    // Time is not score, and the codebase-level cursor is not time's business.
    expect(p.files["0001_a"]?.tokens).toBe(0);
    expect(p.typedTokens).toBe(0);
    expect(p.position).toBeUndefined();

    // A stale caller must never lower the stored value.
    p = creditFileTime("go", "kubernetes", "0001_a", 1_000, 1_600_000_000);
    expect(p.files["0001_a"]?.timeMs).toBe(5_000);
    expect(p.files["0001_a"]?.lastTypedAt).toBe(1_700_000_000);

    p = creditFileTime("go", "kubernetes", "0001_a", 9_000, 1_700_000_500);
    expect(p.files["0001_a"]?.timeMs).toBe(9_000);
  });

  it("creditFileTime rounds fractional ms (the schema is .int())", async () => {
    const { getProgress, creditFileTime } = await loadModule();
    getProgress("go", "kubernetes", MANIFEST);
    const p = creditFileTime(
      "go",
      "kubernetes",
      "0001_a",
      1234.56,
      1_700_000_000,
    );
    expect(p.files["0001_a"]?.timeMs).toBe(1235);
  });

  it("creditFileTime creates nothing for a file that accrued nothing", async () => {
    const { getProgress, creditFileTime } = await loadModule();
    getProgress("go", "kubernetes", MANIFEST);
    const p = creditFileTime("go", "kubernetes", "0001_a", 0, 1_700_000_000);
    expect(p.files["0001_a"]).toBeUndefined();
  });

  it("creditFile without timeMs preserves an existing one", async () => {
    const { getProgress, creditFile, creditFileTime } = await loadModule();
    getProgress("go", "kubernetes", MANIFEST);
    creditFileTime("go", "kubernetes", "0001_a", 5_000, 1_700_000_000);
    // creditFile rebuilds the entry from scratch — the regression guard.
    const p = creditFile("go", "kubernetes", "0001_a", {
      tokens: 2,
      lines: 1,
      totalTokens: 10,
      totalLines: 4,
    });
    expect(p.files["0001_a"]?.timeMs).toBe(5_000);
    expect(p.files["0001_a"]?.lastTypedAt).toBe(1_700_000_000);
  });

  it("creditFile merges its own timeMs monotonically", async () => {
    const { getProgress, creditFile } = await loadModule();
    getProgress("go", "kubernetes", MANIFEST);
    creditFile("go", "kubernetes", "0001_a", {
      tokens: 2,
      lines: 1,
      totalTokens: 10,
      totalLines: 4,
      timeMs: 8_000,
      lastTypedAt: 1_700_000_000,
    });
    const p = creditFile("go", "kubernetes", "0001_a", {
      tokens: 3,
      lines: 2,
      totalTokens: 10,
      totalLines: 4,
      timeMs: 3_000,
      lastTypedAt: 1_600_000_000,
    });
    expect(p.files["0001_a"]?.timeMs).toBe(8_000);
    expect(p.files["0001_a"]?.lastTypedAt).toBe(1_700_000_000);
  });

  it("markFinished keeps timeMs and clears lastTypedAt", async () => {
    const { getProgress, creditFile, markFinished } = await loadModule();
    getProgress("go", "kubernetes", MANIFEST);
    creditFile("go", "kubernetes", "0001_a", {
      tokens: 10,
      lines: 4,
      totalTokens: 10,
      totalLines: 4,
      timeMs: 42_000,
      lastTypedAt: 1_700_000_000,
    });
    const { progress } = markFinished("go", "kubernetes", "0001_a", {
      typedLines: 4,
      skippedLines: 0,
      fileChunks: 1,
    });
    expect(progress.files["0001_a"]?.timeMs).toBe(42_000);
    expect(progress.files["0001_a"]?.lastTypedAt).toBeUndefined();
  });

  it("a time-only entry survives a reload (not pruned as untouched)", async () => {
    const first = await loadModule();
    first.getProgress("go", "kubernetes", MANIFEST);
    first.creditFileTime("go", "kubernetes", "0001_a", 7_000, 1_700_000_000);

    vi.resetModules();
    const fresh = await loadModule();
    const reloaded = fresh.getProgress("go", "kubernetes", MANIFEST);
    expect(reloaded.files["0001_a"]?.timeMs).toBe(7_000);
    expect(reloaded.files["0001_a"]?.lastTypedAt).toBe(1_700_000_000);
  });

  it("creditFileTime writes the resume cursor on the same storage write", async () => {
    const { getProgress, creditFileTime } = await loadModule();
    getProgress("go", "kubernetes", MANIFEST);
    let p = creditFileTime("go", "kubernetes", "0001_a", 900, 1000, {
      chunkIndex: 3,
      lineIndex: 7,
      skippedLineKeys: ["2:4"],
    });
    let f = p.files["0001_a"];
    expect(f?.timeMs).toBe(900);
    expect(f?.resumeChunkIndex).toBe(3);
    expect(f?.resumeLineIndex).toBe(7);
    expect(f?.skippedLineKeys).toEqual(["2:4"]);

    // The cursor is NOT monotonic — an un-skip moves it back, and that must
    // persist (its key list shrank with it).
    p = creditFileTime("go", "kubernetes", "0001_a", 900, 1000, {
      chunkIndex: 3,
      lineIndex: 4,
      skippedLineKeys: [],
    });
    f = p.files["0001_a"];
    expect(f?.resumeLineIndex).toBe(4);
    expect(f?.skippedLineKeys).toBeUndefined();

    // No cursor passed → the stored one is untouched (a finished file has none).
    p = creditFileTime("go", "kubernetes", "0001_a", 1500, 2000);
    f = p.files["0001_a"];
    expect(f?.timeMs).toBe(1500);
    expect(f?.resumeChunkIndex).toBe(3);
    expect(f?.resumeLineIndex).toBe(4);
  });

  it("creditFileTime is a no-op when neither the clock nor the cursor moved", async () => {
    const { getProgress, creditFileTime, readProgress } = await loadModule();
    getProgress("go", "kubernetes", MANIFEST);
    const cursor = { chunkIndex: 2, lineIndex: 5, skippedLineKeys: ["1:1"] };
    creditFileTime("go", "kubernetes", "0001_a", 500, 900, cursor);
    const before = JSON.stringify(readProgress("go", "kubernetes"));
    // Same values again: this is the idle-tick path, which must skip the Zod
    // parse + stringify entirely.
    creditFileTime("go", "kubernetes", "0001_a", 400, 800, cursor);
    expect(JSON.stringify(readProgress("go", "kubernetes"))).toBe(before);
  });

  it("mergeServerProgress takes the max of both time fields", async () => {
    const { getProgress, creditFileTime, mergeServerProgress } =
      await loadModule();
    getProgress("go", "kubernetes", MANIFEST);
    creditFileTime("go", "kubernetes", "0001_a", 5_000, 1_700_000_000);
    const local = getProgress("go", "kubernetes", MANIFEST);

    const merged = mergeServerProgress("go", "kubernetes", {
      ...local,
      files: {
        // server ahead on time, behind on recency
        "0001_a": {
          tokens: 0,
          lines: 0,
          completed: false,
          chunksCompleted: 0,
          resumeChunkIndex: 0,
          totalTokens: 10,
          totalLines: 4,
          timeMs: 12_000,
          lastTypedAt: 1_600_000_000,
        },
        // server-only entry is adopted whole
        "0002_b": {
          tokens: 0,
          lines: 0,
          completed: false,
          chunksCompleted: 0,
          resumeChunkIndex: 0,
          totalTokens: 20,
          totalLines: 8,
          timeMs: 3_000,
          lastTypedAt: 1_650_000_000,
        },
      },
    });
    expect(merged.files["0001_a"]?.timeMs).toBe(12_000);
    expect(merged.files["0001_a"]?.lastTypedAt).toBe(1_700_000_000);
    expect(merged.files["0002_b"]?.timeMs).toBe(3_000);
  });

  it("mergeServerProgress adopts the server position only to fill a hole", async () => {
    const { getProgress, mergeServerProgress, creditFile } = await loadModule();
    getProgress("go", "kubernetes", MANIFEST);
    const base = getProgress("go", "kubernetes", MANIFEST);

    // No local position yet -> adopt the server's.
    let merged = mergeServerProgress("go", "kubernetes", {
      ...base,
      position: { fileId: "0002_b", chunkIndex: 3 },
    });
    expect(merged.position).toEqual({ fileId: "0002_b", chunkIndex: 3 });

    // Local now has its own -> keep it.
    creditFile("go", "kubernetes", "0001_a", {
      tokens: 1,
      lines: 1,
      totalTokens: 10,
      totalLines: 4,
      resumeChunkIndex: 0,
    });
    merged = mergeServerProgress("go", "kubernetes", {
      ...base,
      position: { fileId: "0002_b", chunkIndex: 9 },
    });
    expect(merged.position).toEqual({ fileId: "0001_a", chunkIndex: 0 });
  });
});

describe("code/progress.ts — findResumeFileId", () => {
  function entry(
    over: Partial<CodebaseFileProgress> = {},
  ): CodebaseFileProgress {
    return {
      tokens: 0,
      lines: 0,
      completed: false,
      chunksCompleted: 0,
      resumeChunkIndex: 0,
      totalTokens: 10,
      totalLines: 4,
      ...over,
    };
  }

  function progressWith(
    files: Record<string, CodebaseFileProgress>,
    position?: { fileId: string; chunkIndex: number },
  ): CodebaseProgress {
    return {
      language: "go",
      codebase: "kubernetes",
      totalTokens: 30,
      totalLines: 12,
      typedTokens: 0,
      typedLines: 0,
      files,
      completedBundles: [],
      position,
    };
  }

  beforeEach(() => {
    vi.resetModules();
  });

  it("returns undefined with no progress and with no touched files", async () => {
    const { findResumeFileId } = await loadModule();
    expect(findResumeFileId(undefined)).toBeUndefined();
    expect(findResumeFileId(progressWith({}))).toBeUndefined();
  });

  it("picks the most recently typed unfinished file, not manifest order", async () => {
    const { findResumeFileId } = await loadModule();
    const p = progressWith({
      "0001_a": entry({ tokens: 3, lastTypedAt: 1_000 }),
      "0009_z": entry({ tokens: 1, lastTypedAt: 9_000 }),
    });
    expect(findResumeFileId(p)).toBe("0009_z");
  });

  it("ignores completed and skip-finished files however recent", async () => {
    const { findResumeFileId } = await loadModule();
    const p = progressWith({
      "0001_a": entry({ tokens: 3, lastTypedAt: 1_000 }),
      "0002_b": entry({ tokens: 10, completed: true, lastTypedAt: 9_000 }),
      "0003_c": entry({ skipped: true, lastTypedAt: 8_000 }),
    });
    expect(findResumeFileId(p)).toBe("0001_a");
  });

  it("counts time alone, a resume cursor alone, and a skipped line alone", async () => {
    const { findResumeFileId } = await loadModule();
    expect(findResumeFileId(progressWith({ x: entry({ timeMs: 500 }) }))).toBe(
      "x",
    );
    expect(
      findResumeFileId(progressWith({ x: entry({ resumeChunkIndex: 2 }) })),
    ).toBe("x");
    expect(
      findResumeFileId(
        progressWith({ x: entry({ skippedLineKeys: ["0:2"] }) }),
      ),
    ).toBe("x");
  });

  it("legacy data: position breaks the all-zero tie", async () => {
    const { findResumeFileId } = await loadModule();
    // No lastTypedAt anywhere — progress written before the field existed.
    const p = progressWith(
      {
        "0001_a": entry({ tokens: 3, resumeChunkIndex: 1 }),
        "0009_z": entry({ tokens: 1, resumeChunkIndex: 2 }),
      },
      { fileId: "0009_z", chunkIndex: 2 },
    );
    expect(findResumeFileId(p)).toBe("0009_z");
  });

  it("legacy data: a position naming a finished file does not win", async () => {
    const { findResumeFileId } = await loadModule();
    const p = progressWith(
      {
        "0001_a": entry({ tokens: 3, resumeChunkIndex: 1 }),
        "0002_b": entry({ tokens: 10, completed: true }),
      },
      { fileId: "0002_b", chunkIndex: 1 },
    );
    expect(findResumeFileId(p)).toBe("0001_a");
  });

  it("a real lastTypedAt outranks the position cursor", async () => {
    const { findResumeFileId } = await loadModule();
    const p = progressWith(
      {
        "0001_a": entry({ tokens: 3, lastTypedAt: 5_000 }),
        "0009_z": entry({ tokens: 1, resumeChunkIndex: 2 }),
      },
      { fileId: "0009_z", chunkIndex: 2 },
    );
    expect(findResumeFileId(p)).toBe("0001_a");
  });

  it("findResumeProject picks the codebase holding the newest unfinished file", async () => {
    const { findResumeProject } = await loadModule();
    const mk = (
      language: string,
      codebase: string,
      files: Record<string, CodebaseFileProgress>,
    ): CodebaseProgress => ({
      ...progressWith(files),
      language,
      codebase,
    });

    expect(
      findResumeProject([
        mk("go", "kubernetes", { a: entry({ tokens: 1, lastTypedAt: 100 }) }),
        mk("rust", "tokio", { b: entry({ tokens: 1, lastTypedAt: 900 }) }),
      ]),
    ).toEqual({ language: "rust", codebase: "tokio" });

    // Finished files don't count...
    expect(
      findResumeProject([
        mk("go", "kubernetes", { a: entry({ tokens: 1, lastTypedAt: 100 }) }),
        mk("rust", "tokio", {
          b: entry({ tokens: 1, completed: true, lastTypedAt: 900 }),
        }),
      ]),
    ).toEqual({ language: "go", codebase: "kubernetes" });

    // ...and legacy entries carry no cross-project recency: stay put.
    expect(
      findResumeProject([mk("go", "kubernetes", { a: entry({ tokens: 1 }) })]),
    ).toBeUndefined();
  });
});
