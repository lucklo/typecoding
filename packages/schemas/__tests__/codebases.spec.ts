// SPDX-License-Identifier: AGPL-3.0-only
import { describe, it, expect } from "vitest";
import {
  aggregateByLanguage,
  aggregateCodeProfileStats,
  CodebaseFileProgress,
  CodeProfileCodebaseSummary,
  hasFileActivity,
  PartialCodeProgressDoc,
} from "../src/codebases";

function file(
  partial: Partial<CodebaseFileProgress> & {
    tokens: number;
    lines: number;
    completed: boolean;
  },
): CodebaseFileProgress {
  return {
    chunksCompleted: 0,
    resumeChunkIndex: 0,
    totalTokens: partial.tokens,
    totalLines: partial.lines,
    ...partial,
  };
}

describe("hasFileActivity", () => {
  it("is false for an untouched entry", () => {
    expect(
      hasFileActivity(file({ tokens: 0, lines: 0, completed: false })),
    ).toBe(false);
  });

  it("counts a line cursor alone", () => {
    // Typing inside chunk 0 never moves resumeChunkIndex off 0, so without this
    // the entry would be pruned as untouched and the resume point for the first
    // chunk of every file would be lost. A skip costs no active time, so timeMs
    // cannot stand in for it.
    expect(
      hasFileActivity(
        file({ tokens: 0, lines: 0, completed: false, resumeLineIndex: 4 }),
      ),
    ).toBe(true);
  });
});

describe("aggregateCodeProfileStats", () => {
  it("returns zeroed stats for an empty doc", () => {
    expect(aggregateCodeProfileStats({})).toEqual({
      typedTokens: 0,
      typedLines: 0,
      totalTokens: 0,
      totalLines: 0,
      filesCompleted: 0,
      bundlesCompleted: 0,
      codebases: [],
    });
    expect(aggregateCodeProfileStats({ codebases: {} }).codebases).toHaveLength(
      0,
    );
  });

  it("sums totals across codebases and counts completed files", () => {
    const doc: PartialCodeProgressDoc = {
      codebases: {
        "go/kubernetes": {
          language: "go",
          codebase: "kubernetes",
          totalTokens: 1000,
          totalLines: 200,
          typedTokens: 250,
          typedLines: 60,
          completedBundles: [],
          files: {
            a: file({ tokens: 250, lines: 60, completed: true }),
            b: file({ tokens: 0, lines: 0, completed: false }),
          },
        },
        "rust/ripgrep": {
          language: "rust",
          codebase: "ripgrep",
          totalTokens: 500,
          totalLines: 100,
          typedTokens: 100,
          typedLines: 25,
          completedBundles: [],
          files: {
            c: file({ tokens: 100, lines: 25, completed: true }),
          },
        },
      },
      queues: {},
      updatedAt: 0,
    };

    const stats = aggregateCodeProfileStats(doc);

    expect(stats.typedTokens).toBe(350);
    expect(stats.typedLines).toBe(85);
    expect(stats.totalTokens).toBe(1500);
    expect(stats.totalLines).toBe(300);
    expect(stats.filesCompleted).toBe(2); // a + c, not b
    expect(stats.codebases).toHaveLength(2);

    const k8s = stats.codebases.find((c) => c.codebase === "kubernetes");
    expect(k8s).toMatchObject({
      language: "go",
      typedTokens: 250,
      totalTokens: 1000,
      typedLines: 60,
      totalLines: 200,
      filesCompleted: 1,
    });
  });

  it("drops untouched (zeroed) codebases without changing the sums", () => {
    const doc: PartialCodeProgressDoc = {
      codebases: {
        "go/kubernetes": {
          language: "go",
          codebase: "kubernetes",
          totalTokens: 1000,
          totalLines: 200,
          typedTokens: 250,
          typedLines: 60,
          completedBundles: [],
          files: { a: file({ tokens: 250, lines: 60, completed: true }) },
        },
        // A synced snapshot can carry a zeroed placeholder for every catalogued
        // codebase — these must not appear on the profile.
        "rust/ripgrep": {
          language: "rust",
          codebase: "ripgrep",
          totalTokens: 500,
          totalLines: 100,
          typedTokens: 0,
          typedLines: 0,
          completedBundles: [],
          files: {},
        },
      },
      queues: {},
      updatedAt: 0,
    };

    const stats = aggregateCodeProfileStats(doc);

    expect(stats.codebases).toHaveLength(1);
    expect(stats.codebases[0]?.codebase).toBe("kubernetes");
    // Untouched entries contributed 0, so the aggregate sums are unaffected.
    expect(stats.typedTokens).toBe(250);
    expect(stats.typedLines).toBe(60);
    expect(stats.totalTokens).toBe(1000);
    expect(stats.totalLines).toBe(200);
    expect(stats.filesCompleted).toBe(1);
  });

  it("counts completed bundles per codebase and in the totals", () => {
    const doc: PartialCodeProgressDoc = {
      codebases: {
        "go/kubernetes": {
          language: "go",
          codebase: "kubernetes",
          totalTokens: 1000,
          totalLines: 200,
          typedTokens: 250,
          typedLines: 60,
          files: { a: file({ tokens: 250, lines: 60, completed: true }) },
          completedBundles: ["auth-flow", "scheduler"],
        },
        // Docs persisted before the field (never re-parsed) lack it at runtime.
        "rust/ripgrep": {
          language: "rust",
          codebase: "ripgrep",
          totalTokens: 500,
          totalLines: 100,
          typedTokens: 100,
          typedLines: 25,
          files: { c: file({ tokens: 100, lines: 25, completed: true }) },
        } as never,
      },
      queues: {},
      updatedAt: 0,
    };

    const stats = aggregateCodeProfileStats(doc);

    expect(stats.bundlesCompleted).toBe(2);
    const k8s = stats.codebases.find((c) => c.codebase === "kubernetes");
    expect(k8s?.bundlesCompleted).toBe(2);
    expect(k8s?.completedBundleIds).toEqual(["auth-flow", "scheduler"]);
    const rg = stats.codebases.find((c) => c.codebase === "ripgrep");
    expect(rg?.bundlesCompleted).toBe(0);
    expect(rg?.completedBundleIds).toEqual([]);
  });

  it("keeps a bundle-only codebase visible (engaged filter)", () => {
    const doc: PartialCodeProgressDoc = {
      codebases: {
        "go/gin": {
          language: "go",
          codebase: "gin",
          totalTokens: 100,
          totalLines: 20,
          typedTokens: 0,
          typedLines: 0,
          files: {},
          completedBundles: ["routing"],
        },
      },
      queues: {},
      updatedAt: 0,
    };

    expect(aggregateCodeProfileStats(doc).codebases).toHaveLength(1);
  });
});

function summary(
  partial: Partial<CodeProfileCodebaseSummary> & {
    language: string;
    codebase: string;
  },
): CodeProfileCodebaseSummary {
  return {
    typedTokens: 0,
    totalTokens: 0,
    typedLines: 0,
    totalLines: 0,
    filesCompleted: 0,
    bundlesCompleted: 0,
    completedBundleIds: [],
    ...partial,
  };
}

describe("aggregateByLanguage", () => {
  it("returns an empty array for no codebases", () => {
    expect(aggregateByLanguage([])).toEqual([]);
  });

  it("sums codebases of the same language and nests them as projects", () => {
    const langs = aggregateByLanguage([
      summary({
        language: "python",
        codebase: "fastapi",
        typedTokens: 100,
        totalTokens: 1000,
        typedLines: 20,
        totalLines: 200,
        filesCompleted: 2,
      }),
      summary({
        language: "python",
        codebase: "flask",
        typedTokens: 50,
        totalTokens: 500,
        typedLines: 10,
        totalLines: 100,
        filesCompleted: 1,
      }),
    ]);

    expect(langs).toHaveLength(1);
    const python = langs[0];
    expect(python?.language).toBe("python");
    expect(python?.typedTokens).toBe(150);
    expect(python?.totalTokens).toBe(1500);
    expect(python?.typedLines).toBe(30);
    expect(python?.totalLines).toBe(300);
    expect(python?.filesCompleted).toBe(3);
    // projects nested and sorted by typedTokens desc
    expect(python?.codebases.map((c) => c.codebase)).toEqual([
      "fastapi",
      "flask",
    ]);
  });

  it("sorts languages by typed tokens desc, tie-breaking on typed lines", () => {
    const langs = aggregateByLanguage([
      summary({ language: "go", codebase: "kubernetes", typedTokens: 10 }),
      summary({ language: "rust", codebase: "tokio", typedTokens: 300 }),
      summary({
        language: "ts",
        codebase: "a",
        typedTokens: 10,
        typedLines: 5,
      }),
    ]);

    // rust (300) first; go and ts both 10 tokens, ts wins the tie (5 lines > 0)
    expect(langs.map((l) => l.language)).toEqual(["rust", "ts", "go"]);
  });
});
