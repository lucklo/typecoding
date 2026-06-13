// SPDX-License-Identifier: AGPL-3.0-only
import { beforeEach, describe, expect, it } from "vitest";
import {
  bumpFileStreak,
  fileStreakMultiplier,
  getFileStreak,
  resetFileStreak,
} from "../../../src/ts/test/code/streak";

const MIN = 60 * 1000;

describe("file streak", () => {
  beforeEach(() => resetFileStreak());

  it("starts at 1 on the first completion", () => {
    expect(bumpFileStreak(1000)).toBe(1);
    expect(getFileStreak()).toBe(1);
  });

  it("increments for back-to-back completions within the idle window", () => {
    bumpFileStreak(0);
    expect(bumpFileStreak(1 * MIN)).toBe(2);
    expect(bumpFileStreak(2 * MIN)).toBe(3);
  });

  it("resets to 1 after a gap longer than the idle window", () => {
    bumpFileStreak(0);
    bumpFileStreak(1 * MIN); // streak now 2
    expect(bumpFileStreak(1 * MIN + 31 * MIN)).toBe(1);
  });

  it("resetFileStreak clears the streak", () => {
    bumpFileStreak(0);
    bumpFileStreak(1 * MIN);
    resetFileStreak();
    expect(getFileStreak()).toBe(0);
    expect(bumpFileStreak(100)).toBe(1);
  });

  it("multiplier: x1 at 1, +0.1 per file, capped at x2", () => {
    expect(fileStreakMultiplier(1)).toBeCloseTo(1.0);
    expect(fileStreakMultiplier(3)).toBeCloseTo(1.2);
    expect(fileStreakMultiplier(11)).toBeCloseTo(2.0);
    expect(fileStreakMultiplier(50)).toBeCloseTo(2.0);
  });
});
