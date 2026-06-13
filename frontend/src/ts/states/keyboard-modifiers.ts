// SPDX-License-Identifier: AGPL-3.0-only
// Tracks which Shift key is currently held. Generic keyboard state (used by the
// keypress-sound feature to bump the octave); not part of the typing engine.

export let leftState = false;
export let rightState = false;

document.addEventListener("keydown", (e: KeyboardEvent) => {
  if (e.code === "ShiftLeft") {
    leftState = true;
    rightState = false;
  } else if (e.code === "ShiftRight") {
    leftState = false;
    rightState = true;
  }
});

document.addEventListener("keyup", (e: KeyboardEvent) => {
  if (e.code === "ShiftLeft" || e.code === "ShiftRight") {
    leftState = false;
    rightState = false;
  }
});

export function reset(): void {
  leftState = false;
  rightState = false;
}
