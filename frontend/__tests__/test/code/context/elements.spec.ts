// SPDX-License-Identifier: AGPL-3.0-only
import { describe, expect, it } from "vitest";
import { CodeFile, CodeLine } from "@monkeytype/schemas/codebases";
import {
  chunkContextOf,
  leadInComments,
  lineTextOf,
  splitLineElements,
  stripCommentMarker,
} from "../../../../src/ts/test/code/context/elements";
import errorsFile from "../../../fixtures/intel/0002_errors.json";

const FILE = errorsFile as unknown as CodeFile;

/** Build a line from [text, tokenType] pairs (everything typeable). */
function line(
  pairs: [string, CodeLine["segments"][number]["tokenType"]][],
): CodeLine {
  const segments = pairs.map(([text, tokenType]) => ({
    text,
    tokenType,
    typeable: tokenType !== "comment",
    tokens: tokenType === "whitespace" || tokenType === "comment" ? 0 : 1,
  }));
  return { typeable: true, hasCode: true, tokenCount: 1, segments };
}

describe("splitLineElements", () => {
  it("anchors identifier-shaped segments and keeps structural roles only", () => {
    // tty.go: if err := p.releaseTerminal(true); err != nil {
    const l = line([
      ["\t", "whitespace"],
      ["if", "keyword"],
      [" ", "whitespace"],
      ["err", "variable"],
      [" ", "whitespace"],
      [":=", "operator"],
      [" ", "whitespace"],
      ["p", "variable"],
      [".", "punctuation"],
      ["releaseTerminal", "function"],
      ["(", "punctuation"],
      ["true", "constant"],
      [");", "punctuation"],
      [" ", "whitespace"],
      ["err", "variable"],
      [" ", "whitespace"],
      ["!=", "operator"],
      [" ", "whitespace"],
      ["nil", "constant"],
      [" ", "whitespace"],
      ["{", "punctuation"],
    ]);
    const els = splitLineElements(l);
    expect(els.map((e) => [e.text, e.role, e.segmentIndex])).toEqual([
      ["if", "keyword", 1],
      ["err", "identifier", 3],
      ["p", "identifier", 7],
      ["releaseTerminal", "identifier", 9],
      ["true", "identifier", 11],
      ["err", "identifier", 14],
      ["nil", "identifier", 18],
    ]);
    // no neighbour-based guessing: releaseTerminal is NOT "call" here — the
    // sidecar decides. Only the structural qualifier is recorded.
    expect(els[3]?.qualifier).toBe("p");
    expect(els[2]?.qualifier).toBeUndefined();
    expect(els.map((e) => e.index)).toEqual([0, 1, 2, 3, 4, 5, 6]);
  });

  it("collects dotted qualifier chains and types/literals", () => {
    const l = line([
      ["return", "keyword"],
      [" ", "whitespace"],
      ["strings", "variable"],
      [".", "punctuation"],
      ["ToUpper", "function"],
      ["(", "punctuation"],
      ["s", "variable"],
      ["[:", "punctuation"],
      ["1", "number"],
      ["])", "punctuation"],
      [" ", "whitespace"],
      ["x", "type"],
      [" ", "whitespace"],
      ['"lit"', "string"],
    ]);
    const els = splitLineElements(l);
    expect(els.map((e) => [e.text, e.role])).toEqual([
      ["return", "keyword"],
      ["strings", "identifier"],
      ["ToUpper", "identifier"],
      ["s", "identifier"],
      ["1", "literal"],
      ["x", "type"],
      ['"lit"', "literal"],
    ]);
    expect(els[2]?.qualifier).toBe("strings");
    const chain = line([
      ["a", "variable"],
      [".", "punctuation"],
      ["b", "function"],
      [".", "punctuation"],
      ["c", "function"],
    ]);
    expect(splitLineElements(chain)[2]?.qualifier).toBe("a.b");
  });

  it("skips comments, operators, punctuation and non-identifier plain runs", () => {
    const l = line([
      ["x", "plain"],
      ["+", "operator"],
      ["42abc", "plain"],
      ["  ", "whitespace"],
      ["// c", "comment"],
    ]);
    expect(splitLineElements(l).map((e) => e.text)).toEqual(["x"]);
  });
});

describe("leadInComments", () => {
  it("collects the doc comment above a chunk's first line across the chunk boundary", () => {
    // 0002_errors: chunk 4 line 0 = `func IsNotFound(...)`, doc in chunk 3 line 2
    expect(leadInComments(FILE, 4, 0)).toEqual([
      "IsNotFound reports whether err is ErrNotFound.",
    ]);
    expect(leadInComments(FILE, 3, 0)).toEqual([
      "ErrNotFound is returned when a lookup misses.",
    ]);
  });
  it("stops at a blank or typeable line", () => {
    expect(leadInComments(FILE, 4, 1)).toEqual([]);
    expect(leadInComments(FILE, 2, 0)).toEqual([]);
  });
  it("strips comment markers", () => {
    expect(stripCommentMarker("// x")).toBe("x");
    expect(stripCommentMarker("# x")).toBe("x");
    expect(stripCommentMarker("/* x */")).toBe("x");
    expect(stripCommentMarker(" * x")).toBe("x");
  });
});

describe("chunkContextOf / lineTextOf", () => {
  it("reports the chunk kind only (no inferred name) and curated docComment", () => {
    expect(chunkContextOf(FILE, 4)).toEqual({ kind: "function" });
    const curated: CodeFile = {
      ...FILE,
      chunks: [
        {
          ...FILE.chunks[4]!,
          docComment: ["// New creates a Set.", "// NOTE: x"],
        },
      ],
    };
    expect(chunkContextOf(curated, 0)).toEqual({
      kind: "function",
      doc: "New creates a Set.\nNOTE: x",
    });
    expect(chunkContextOf(FILE, 99)).toEqual({ kind: "other" });
  });
  it("joins every segment", () => {
    expect(lineTextOf(FILE.chunks[4]!.lines[1]!)).toBe(
      "\treturn errors.Is(err, ErrNotFound)",
    );
  });
});

describe("splitLineElements: @-prefixed identifiers", () => {
  it("lists Zig builtins (and Python decorators) as identifier elements", () => {
    // http.zig: const std = @import("std");
    const l = line([
      ["const", "keyword"],
      [" ", "whitespace"],
      ["std", "variable"],
      [" ", "whitespace"],
      ["=", "operator"],
      [" ", "whitespace"],
      ["@import", "function"],
      ["(", "punctuation"],
      ['"std"', "string"],
      [");", "punctuation"],
    ]);
    const els = splitLineElements(l);
    expect(els.map((e) => [e.text, e.role, e.segmentIndex])).toEqual([
      ["const", "keyword", 0],
      ["std", "identifier", 2],
      ["@import", "identifier", 6],
      ['"std"', "literal", 8],
    ]);
    // a lone `@` or `@@x` is still not an identifier
    const bad = line([
      ["@", "punctuation"],
      ["@@x", "function"],
    ]);
    expect(splitLineElements(bad)).toEqual([]);
  });
});
