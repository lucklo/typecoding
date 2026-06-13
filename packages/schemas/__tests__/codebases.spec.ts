// SPDX-License-Identifier: AGPL-3.0-only
import { describe, it, expect } from "vitest";
import {
  aggregateCodeProfileStats,
  CodebaseFileProgress,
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

describe("aggregateCodeProfileStats", () => {
  it("returns zeroed stats for an empty doc", () => {
    expect(aggregateCodeProfileStats({})).toEqual({
      typedTokens: 0,
      typedLines: 0,
      totalTokens: 0,
      totalLines: 0,
      filesCompleted: 0,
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
});
