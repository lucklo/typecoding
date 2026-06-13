// SPDX-License-Identifier: AGPL-3.0-only
let transition = true;

export function set(val: boolean): void {
  transition = val;
}

export function get(): boolean {
  return transition;
}
