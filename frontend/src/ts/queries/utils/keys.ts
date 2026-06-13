// SPDX-License-Identifier: AGPL-3.0-only
export function baseKey(
  key: string,
  options?: { isUserSpecific?: true },
): unknown[] {
  return options?.isUserSpecific ? ["user", key] : [key];
}
