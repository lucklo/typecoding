// SPDX-License-Identifier: AGPL-3.0-only
let slowTimer = false;

export function set(): void {
  if (slowTimer) return;
  slowTimer = true;
  console.error("Slow timer, disabling animations");
}

export function clear(): void {
  slowTimer = false;
}

export function get(): boolean {
  return slowTimer;
}
