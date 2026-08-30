// SPDX-License-Identifier: AGPL-3.0-only
import { describe, expect, it } from "vitest";
import { CodeFile } from "@monkeytype/schemas/codebases";
import {
  chunkStartLines,
  locateSourceLine,
  sourceLineOf,
} from "../../../../src/ts/test/code/context/lines";
import errorsFile from "../../../fixtures/intel/0002_errors.json";

const FILE = errorsFile as unknown as CodeFile;

describe("context/lines", () => {
  it("reconstructs start lines cumulatively for contiguous files", () => {
    // chunks: 1,2,3,3,4 lines → starts 1,2,4,7,10
    expect(chunkStartLines(FILE)).toEqual([1, 2, 4, 7, 10]);
    expect(sourceLineOf(FILE, 3, 0)).toBe(7); // var ErrNotFound
    expect(sourceLineOf(FILE, 4, 1)).toBe(11); // return errors.Is
    expect(sourceLineOf(FILE, 4, 9)).toBeUndefined();
    expect(locateSourceLine(FILE, 10)).toEqual({ chunkIndex: 4, lineIndex: 0 });
    expect(locateSourceLine(FILE, 99)).toBeUndefined();
  });
  it("prefers chunk.startLine when present (curated gaps)", () => {
    const curated: CodeFile = {
      ...FILE,
      chunks: FILE.chunks.map((c, i) =>
        i === 1 ? { ...c, startLine: 17 } : { ...c },
      ),
    };
    expect(chunkStartLines(curated)).toEqual([1, 17, 19, 22, 25]);
    expect(locateSourceLine(curated, 5)).toBeUndefined();
    expect(locateSourceLine(curated, 18)).toEqual({ chunkIndex: 1, lineIndex: 1 });
  });
});
