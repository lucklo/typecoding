// SPDX-License-Identifier: AGPL-3.0-only
import { beforeEach, describe, expect, it, vi } from "vitest";
import {
  CodebaseManifest,
  CodebaseProgress,
} from "@monkeytype/schemas/codebases";

type QueueModule = typeof import("../../../src/ts/test/code/queue");

async function loadModule(): Promise<QueueModule> {
  return import("../../../src/ts/test/code/queue");
}

const MANIFEST: CodebaseManifest = {
  language: "go",
  codebase: "kubernetes",
  repo: "mock",
  commit: "MOCK",
  license: "Apache-2.0",
  totals: { tokens: 35, codeLines: 14, files: 3 },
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
    // not yet tokenized -> must be skipped by auto-fill
    {
      order: 3,
      fileId: "0003_c",
      path: "pkg/c.go",
      tokens: 5,
      codeLines: 2,
      chunkCount: 1,
      tokenized: false,
    },
  ],
};

function progressWithCompleted(fileId: string): CodebaseProgress {
  return {
    language: "go",
    codebase: "kubernetes",
    totalTokens: 35,
    totalLines: 14,
    typedTokens: 0,
    typedLines: 0,
    completedBundles: [],
    files: {
      [fileId]: {
        tokens: 10,
        lines: 4,
        completed: true,
        chunksCompleted: 1,
        resumeChunkIndex: 0,
        totalTokens: 10,
        totalLines: 4,
      },
    },
  };
}

describe("code/queue.ts", () => {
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

  it("starts empty", async () => {
    const { getQueue } = await loadModule();
    expect(getQueue("go", "kubernetes").fileIds).toEqual([]);
  });

  it("enqueue appends and dedups", async () => {
    const { enqueue, getQueue } = await loadModule();
    enqueue("go", "kubernetes", "0001_a");
    enqueue("go", "kubernetes", "0002_b");
    enqueue("go", "kubernetes", "0001_a"); // dup ignored
    expect(getQueue("go", "kubernetes").fileIds).toEqual(["0001_a", "0002_b"]);
  });

  it("enqueue skips already-completed files", async () => {
    const { enqueue, getQueue } = await loadModule();
    enqueue("go", "kubernetes", "0001_a", progressWithCompleted("0001_a"));
    expect(getQueue("go", "kubernetes").fileIds).toEqual([]);
  });

  it("dequeue returns the head and shrinks", async () => {
    const { enqueue, dequeue } = await loadModule();
    enqueue("go", "kubernetes", "0001_a");
    enqueue("go", "kubernetes", "0002_b");
    const { fileId, queue } = dequeue("go", "kubernetes");
    expect(fileId).toBe("0001_a");
    expect(queue.fileIds).toEqual(["0002_b"]);
  });

  it("removeFromQueue removes a specific file", async () => {
    const { enqueue, removeFromQueue } = await loadModule();
    enqueue("go", "kubernetes", "0001_a");
    enqueue("go", "kubernetes", "0002_b");
    expect(removeFromQueue("go", "kubernetes", "0001_a").fileIds).toEqual([
      "0002_b",
    ]);
  });

  it("ensureQueueHasNext fills with the first tokenized incomplete file when empty", async () => {
    const { ensureQueueHasNext } = await loadModule();
    const q = ensureQueueHasNext("go", "kubernetes", MANIFEST);
    expect(q.fileIds).toEqual(["0001_a"]);
  });

  it("ensureQueueHasNext respects progress and skips non-tokenized files", async () => {
    const { ensureQueueHasNext } = await loadModule();
    // 0001_a complete -> next openable is 0002_b (0003_c is tokenized:false)
    const q = ensureQueueHasNext(
      "go",
      "kubernetes",
      MANIFEST,
      progressWithCompleted("0001_a"),
    );
    expect(q.fileIds).toEqual(["0002_b"]);
  });

  it("ensureQueueHasNext does not append when the queue is non-empty", async () => {
    const { enqueue, ensureQueueHasNext } = await loadModule();
    enqueue("go", "kubernetes", "0002_b");
    expect(ensureQueueHasNext("go", "kubernetes", MANIFEST).fileIds).toEqual([
      "0002_b",
    ]);
  });

  it("ensureQueueHasNext enqueues the preferred file over manifest order", async () => {
    const { ensureQueueHasNext } = await loadModule();
    const preferred = MANIFEST.files[1]; // 0002_b (0001_a would win by order)
    const q = ensureQueueHasNext(
      "go",
      "kubernetes",
      MANIFEST,
      undefined,
      false,
      preferred,
    );
    expect(q.fileIds).toEqual(["0002_b"]);
  });

  it("ensureQueueHasNext ignores a completed preferred file", async () => {
    const { ensureQueueHasNext } = await loadModule();
    const preferred = MANIFEST.files[0]; // 0001_a, completed below
    const q = ensureQueueHasNext(
      "go",
      "kubernetes",
      MANIFEST,
      progressWithCompleted("0001_a"),
      false,
      preferred,
    );
    // falls back to the next openable file
    expect(q.fileIds).toEqual(["0002_b"]);
  });

  it("ensureQueueHasNext ignores preferred when the queue is non-empty", async () => {
    const { enqueue, ensureQueueHasNext } = await loadModule();
    enqueue("go", "kubernetes", "0001_a");
    const q = ensureQueueHasNext(
      "go",
      "kubernetes",
      MANIFEST,
      undefined,
      false,
      MANIFEST.files[1],
    );
    expect(q.fileIds).toEqual(["0001_a"]);
  });

  it("queues are isolated per language×codebase", async () => {
    const { enqueue, getQueue } = await loadModule();
    enqueue("go", "kubernetes", "0001_a");
    enqueue("go", "moby", "0009_z");
    expect(getQueue("go", "kubernetes").fileIds).toEqual(["0001_a"]);
    expect(getQueue("go", "moby").fileIds).toEqual(["0009_z"]);
  });
});
