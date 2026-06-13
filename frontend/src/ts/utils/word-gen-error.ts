// SPDX-License-Identifier: AGPL-3.0-only
export class WordGenError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "WordGenError";
  }
}
