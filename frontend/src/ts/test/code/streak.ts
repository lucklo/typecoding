// SPDX-License-Identifier: AGPL-3.0-only
/**
 * Session "file streak": consecutive files completed back-to-back in the
 * current sitting. In-memory only (a reload naturally resets it); reset on
 * project switch and after a long idle gap, so it rewards momentum within a
 * session without becoming a long-term obligation.
 *
 * The streak COUNT is what the server is told (it recomputes the multiplier and
 * caps it), so {@link fileStreakMultiplier} here is purely for display and must
 * mirror the backend's curve.
 */

/** A gap longer than this between completions starts a fresh streak. */
const IDLE_RESET_MS = 30 * 60 * 1000;

let streak = 0;
let lastCompletionAt = 0;

/** Record a completed file; returns the new streak length (always >= 1). */
export function bumpFileStreak(now: number): number {
  if (streak > 0 && now - lastCompletionAt <= IDLE_RESET_MS) {
    streak += 1;
  } else {
    streak = 1;
  }
  lastCompletionAt = now;
  return streak;
}

/** Reset the streak (project switch / leaving the trainer). */
export function resetFileStreak(): void {
  streak = 0;
  lastCompletionAt = 0;
}

/** Current streak length without mutating it. */
export function getFileStreak(): number {
  return streak;
}

/**
 * XP multiplier for a streak length: x1.0 at 1, +0.1 per extra file, capped at
 * x2.0 (reached at 11 files). Pure; mirrors the backend formula.
 */
export function fileStreakMultiplier(streakLength: number): number {
  const n = Math.max(1, Math.floor(streakLength));
  return 1 + Math.min((n - 1) * 0.1, 1.0);
}
