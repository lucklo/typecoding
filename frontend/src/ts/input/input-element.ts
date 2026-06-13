// SPDX-License-Identifier: AGPL-3.0-only
// The legacy word-typing input (#wordsInput) no longer exists in the
// code-typing-only product. This module is retained for the dormant legacy
// engine, so it must not throw at import time. The element is resolved lazily
// and falls back to a detached textarea so dormant code paths are inert.
let el = document.querySelector<HTMLTextAreaElement>("#wordsInput");

function ensureEl(): HTMLTextAreaElement {
  el ??= document.createElement("textarea");
  return el;
}

export function getInputElement(): HTMLTextAreaElement {
  return ensureEl();
}

export function setInputElementValue(value: string): void {
  ensureEl().value = ` ${value}`;
}

export function appendToInputElementValue(value: string): void {
  ensureEl().value += value;
}

export function getInputElementValue(): {
  inputValue: string;
  realInputValue: string;
} {
  const value = ensureEl().value;
  return {
    inputValue: value.slice(1),
    realInputValue: value,
  };
}

export function moveInputElementCaretToTheEnd(): void {
  const e = ensureEl();
  e.setSelectionRange(e.value.length, e.value.length);
}

export function replaceInputElementLastValueChar(char: string): void {
  const { inputValue } = getInputElementValue();
  setInputElementValue(inputValue.slice(0, -1) + char);
}

export function isInputElementFocused(): boolean {
  return el !== null && document.activeElement === el;
}

export function focusInputElement(preventScroll = false): void {
  ensureEl().focus({
    preventScroll,
  });
}

export function blurInputElement(): void {
  ensureEl().blur();
}
