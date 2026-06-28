// SPDX-License-Identifier: AGPL-3.0-only

/** Unrounded part/total percentage (0 when total ≤ 0); callers format it. */
export function pctOf(part: number, total: number): number {
  if (total <= 0) return 0;
  return (part / total) * 100;
}

/**
 * Adaptive percentage label: whole codebases have huge denominators (a few typed
 * tokens ≈ 0.001%), while a single file moves in whole percents — so scale the
 * precision to the magnitude instead of a fixed decimal count.
 */
export function fmtPct(p: number): string {
  if (p <= 0) return "0%";
  if (p < 0.001) return "<0.001%";
  if (p < 1) return `${p.toFixed(3)}%`;
  if (p < 10) return `${p.toFixed(1)}%`;
  return `${Math.round(p)}%`;
}

/**
 * Thousands-grouped integer with a FIXED locale: bare toLocaleString() uses the
 * runtime locale, which emits a non-breaking space separator in many locales
 * (e.g. "328 546") — inconsistent width in the monospace sidebar. Pin to en-US
 * so the grouping is always a comma.
 */
export function fmtNum(n: number): string {
  return n.toLocaleString("en-US");
}
