// SPDX-License-Identifier: AGPL-3.0-only
import { describe, it, expect, beforeEach } from "vitest";
import { CodeFile } from "@monkeytype/schemas/codebases";
import {
  CODE_IDLE_TIMEOUT_MS,
  CodeEngine,
  caretSegmentOf,
} from "../../../src/ts/test/code/engine";

// Trimmed fixture derived from
// frontend/static/code_sequential/go/kubernetes/files/0001_greeter.json.
// Chunk 0 (import): line0 "package greeter", line1 blank (skipped),
//   line2 "import \"fmt\"".
// Chunk 1 (function): line0 "func Greet() {" with a trailing comment segment
//   (non-typeable), line1 "}".
const FIXTURE: CodeFile = {
  order: 1,
  fileId: "0001_greeter",
  original: { path: "MOCK/greeter.go", repo: "mock", commit: "MOCK" },
  license: "Apache-2.0",
  length: { tokens: 8, codeLines: 4, totalLines: 5 },
  chunks: [
    {
      id: "h",
      kind: "import",
      order: 0,
      tokenCount: 4,
      lineCount: 2,
      lines: [
        {
          typeable: true,
          hasCode: true,
          tokenCount: 2,
          segments: [
            {
              text: "package",
              tokenType: "keyword",
              typeable: true,
              tokens: 1,
            },
            { text: " ", tokenType: "whitespace", typeable: true, tokens: 0 },
            { text: "greeter", tokenType: "plain", typeable: true, tokens: 1 },
          ],
        },
        { typeable: false, hasCode: false, tokenCount: 0, segments: [] },
        {
          typeable: true,
          hasCode: true,
          tokenCount: 2,
          segments: [
            { text: "import", tokenType: "keyword", typeable: true, tokens: 1 },
            { text: " ", tokenType: "whitespace", typeable: true, tokens: 0 },
            { text: '"fmt"', tokenType: "string", typeable: true, tokens: 1 },
          ],
        },
      ],
    },
    {
      id: "f",
      kind: "function",
      order: 1,
      tokenCount: 4,
      lineCount: 2,
      lines: [
        {
          typeable: true,
          hasCode: true,
          tokenCount: 3,
          segments: [
            { text: "func", tokenType: "keyword", typeable: true, tokens: 1 },
            { text: " ", tokenType: "whitespace", typeable: true, tokens: 0 },
            { text: "Greet", tokenType: "function", typeable: true, tokens: 1 },
            { text: "()", tokenType: "punctuation", typeable: true, tokens: 1 },
            { text: " ", tokenType: "whitespace", typeable: true, tokens: 0 },
            { text: "{", tokenType: "punctuation", typeable: true, tokens: 1 },
            // trailing non-typeable bits:
            { text: " ", tokenType: "whitespace", typeable: false, tokens: 0 },
            { text: "// x", tokenType: "comment", typeable: false, tokens: 0 },
          ],
        },
        {
          typeable: true,
          hasCode: true,
          tokenCount: 1,
          segments: [
            { text: "}", tokenType: "punctuation", typeable: true, tokens: 1 },
          ],
        },
      ],
    },
  ],
};

function clone(f: CodeFile): CodeFile {
  return structuredClone(f);
}

// Types a line's chars then submits it with Enter. handleEnter is a no-op
// until every typeable char on the line is correct, so calling it after a
// partial line is harmless — it only advances once the line is complete.
function type(engine: CodeEngine, s: string, now?: number): void {
  for (const ch of s) engine.handleChar(ch, now);
  engine.handleEnter(now);
}

describe("CodeEngine", () => {
  let engine: CodeEngine;
  beforeEach(() => {
    engine = new CodeEngine(clone(FIXTURE));
  });

  it("starts on the first typeable line with the expected stream", () => {
    const s = engine.getState();
    expect(s.activeChunkIndex).toBe(0);
    expect(s.activeLineIndex).toBe(0);
    expect(s.caretCharIndex).toBe(0);
    expect(s.done).toBe(false);
    expect(engine.getActiveLineText()).toBe("package greeter");
  });

  describe("caretSegmentIndex", () => {
    it("is the segment of the next char to type; last segment at EOL; -1 when done", () => {
      expect(engine.getState().caretSegmentIndex).toBe(0); // "package"
      for (const ch of "package") engine.handleChar(ch);
      expect(engine.getState().caretSegmentIndex).toBe(1); // the space
      engine.handleChar(" ");
      expect(engine.getState().caretSegmentIndex).toBe(2); // "greeter"
      for (const ch of "greeter") engine.handleChar(ch);
      expect(engine.getState().caretSegmentIndex).toBe(2); // EOL → last typed segment
      engine.handleEnter();
      expect(engine.getState().caretSegmentIndex).toBe(0); // next line: "import"
      type(engine, 'import "fmt"');
      type(engine, "func Greet() {");
      type(engine, "}");
      const s = engine.getState();
      expect(s.done).toBe(true);
      expect(s.caretSegmentIndex).toBe(-1);
    });
    it("caretSegmentOf helper", () => {
      const chars = [{ segmentIndex: 0 }, { segmentIndex: 0 }, { segmentIndex: 2 }];
      expect(caretSegmentOf(chars, 0)).toBe(0);
      expect(caretSegmentOf(chars, 2)).toBe(2);
      expect(caretSegmentOf(chars, 3)).toBe(2);
      expect(caretSegmentOf([], 0)).toBe(-1);
    });
  });

  it("computes totals (only typeable, token-bearing); skips comment segments", () => {
    const s = engine.getState();
    // tokens: package1+greeter1 + import1+fmt1 + func1+Greet1+()1+{1 + }1 = 9
    expect(s.stats.totalTokens).toBe(9);
    // code lines: 4 (blank line skipped)
    expect(s.stats.totalLines).toBe(4);
  });

  it("active line text excludes non-typeable comment/whitespace segments", () => {
    // advance to chunk1 line0
    type(engine, "package greeter");
    type(engine, 'import "fmt"');
    expect(engine.getState().activeChunkIndex).toBe(1);
    expect(engine.getActiveLineText()).toBe("func Greet() {");
  });

  describe("strict gating", () => {
    it("blocks forward progress on a wrong char", () => {
      engine.handleChar("p");
      engine.handleChar("X"); // wrong for 'a'
      const s = engine.getState();
      expect(s.caretCharIndex).toBe(1);
      expect(s.status["0:0:1"]).toBe("incorrect");
      // further input while incorrect does not advance
      engine.handleChar("a");
      expect(engine.getState().caretCharIndex).toBe(1);
      expect(engine.getState().status["0:0:1"]).toBe("incorrect");
    });

    it("backspace + correct fix unblocks", () => {
      engine.handleChar("p");
      engine.handleChar("X");
      engine.handleBackspace();
      expect(engine.getState().status["0:0:1"]).toBe("untyped");
      engine.handleChar("a");
      const s = engine.getState();
      expect(s.caretCharIndex).toBe(2);
      expect(s.status["0:0:1"]).toBe("correct");
    });

    it("counts every keystroke incl. wrong + blocked toward accuracy", () => {
      engine.handleChar("p"); // correct
      engine.handleChar("X"); // wrong
      engine.handleChar("a"); // blocked (still counts)
      const s = engine.getState();
      expect(s.stats.totalKeystrokes).toBe(3);
      expect(s.stats.correctKeystrokes).toBe(1);
      expect(s.stats.accuracy).toBeCloseTo((1 / 3) * 100);
    });
  });

  describe("skip logic", () => {
    it("skips blank line: chunk0 line0 -> line2 (not line1)", () => {
      type(engine, "package greeter");
      const s = engine.getState();
      expect(s.activeChunkIndex).toBe(0);
      expect(s.activeLineIndex).toBe(2); // blank line index 1 skipped
      expect(engine.getActiveLineText()).toBe('import "fmt"');
    });
  });

  describe("inter-chunk jump", () => {
    it("jumps to next chunk's first typeable line on chunk completion", () => {
      type(engine, "package greeter");
      type(engine, 'import "fmt"');
      const s = engine.getState();
      expect(s.completedChunks).toContain(0);
      expect(s.activeChunkIndex).toBe(1);
      expect(s.activeLineIndex).toBe(0);
    });
  });

  describe("scoring", () => {
    it("increments typedTokens only when a whole token-segment is correct", () => {
      // type "package" -> token credited; partial 'pack' should not credit
      type(engine, "pack");
      expect(engine.getState().stats.typedTokens).toBe(0);
      type(engine, "age");
      expect(engine.getState().stats.typedTokens).toBe(1);
      type(engine, " ");
      expect(engine.getState().stats.typedTokens).toBe(1); // whitespace: 0
      type(engine, "greeter");
      expect(engine.getState().stats.typedTokens).toBe(2);
    });

    it("credits a multi-char punctuation segment as its token count", () => {
      type(engine, "package greeter");
      type(engine, 'import "fmt"');
      // chunk1 line0: func Greet() {
      type(engine, "func Greet"); // 2 tokens
      expect(engine.getState().stats.typedTokens).toBe(4 + 2);
      type(engine, "()"); // "()" segment = 1 token
      expect(engine.getState().stats.typedTokens).toBe(7);
    });

    it("increments typedLines when a hasCode line completes", () => {
      expect(engine.getState().stats.typedLines).toBe(0);
      type(engine, "package greeter");
      expect(engine.getState().stats.typedLines).toBe(1);
    });

    it("backspacing out of a credited token reverses the credit", () => {
      type(engine, "package");
      expect(engine.getState().stats.typedTokens).toBe(1);
      engine.handleBackspace(); // remove final 'e' of package
      expect(engine.getState().stats.typedTokens).toBe(0);
    });
  });

  describe("completion", () => {
    it("marks done after the last typeable line of the last chunk", () => {
      type(engine, "package greeter");
      type(engine, 'import "fmt"');
      type(engine, "func Greet() {");
      expect(engine.getState().done).toBe(false);
      type(engine, "}");
      const s = engine.getState();
      expect(s.done).toBe(true);
      expect(s.completedChunks).toEqual([0, 1]);
      expect(s.stats.typedLines).toBe(4);
      expect(s.stats.typedTokens).toBe(9);
      expect(s.stats.accuracy).toBe(100);
    });

    it("ignores input after done", () => {
      type(engine, "package greeter");
      type(engine, 'import "fmt"');
      type(engine, "func Greet() {");
      type(engine, "}");
      const before = engine.getState().stats.totalKeystrokes;
      engine.handleChar("x");
      expect(engine.getState().stats.totalKeystrokes).toBe(before);
    });
  });

  describe("timing", () => {
    it("uses injected now() for elapsedMs", () => {
      engine.handleChar("p", 1000);
      engine.handleChar("a", 1500);
      expect(engine.getState().stats.elapsedMs).toBe(500);
    });

    it("elapsedMs is 0 before first keystroke", () => {
      expect(engine.getState().stats.elapsedMs).toBe(0);
    });
  });

  describe("idle timer", () => {
    const elapsed = (e: CodeEngine): number => e.getState().stats.elapsedMs;

    it("caps a long gap between keystrokes at the idle timeout", () => {
      engine.handleChar("p", 1000);
      engine.handleChar("a", 61_000); // a full minute away
      expect(elapsed(engine)).toBe(CODE_IDLE_TIMEOUT_MS);
    });

    it("the displayed clock flows, then freezes at the timeout", () => {
      engine.handleChar("p", 1000);
      expect(engine.tick(6000).elapsedMs).toBe(5000);
      expect(engine.tick(11_000).elapsedMs).toBe(CODE_IDLE_TIMEOUT_MS);
      expect(engine.tick(31_000).elapsedMs).toBe(CODE_IDLE_TIMEOUT_MS);
      expect(engine.tick(3_600_000).elapsedMs).toBe(CODE_IDLE_TIMEOUT_MS);
    });

    it("resumes from the frozen value — no jump, no reset", () => {
      engine.handleChar("p", 1000);
      engine.tick(3_600_000); // an hour away
      engine.handleChar("a", 3_600_000);
      expect(elapsed(engine)).toBe(CODE_IDLE_TIMEOUT_MS);
      engine.handleChar("c", 3_600_500);
      expect(elapsed(engine)).toBe(CODE_IDLE_TIMEOUT_MS + 500);
    });

    it("isRunning goes false at the boundary and true again on input", () => {
      engine.handleChar("p", 1000);
      engine.tick(10_999);
      expect(engine.isRunning()).toBe(true);
      engine.tick(11_000);
      expect(engine.isRunning()).toBe(false);
      expect(engine.isPaused()).toBe(true);
      engine.handleChar("a", 25_000);
      expect(engine.isRunning()).toBe(true);
      expect(engine.isPaused()).toBe(false);
    });

    it("Enter/Backspace do not start a stopped clock", () => {
      engine.handleEnter(1000);
      engine.handleBackspace(2000);
      expect(elapsed(engine)).toBe(0);
      expect(engine.isRunning()).toBe(false);
      expect(engine.isPaused()).toBe(false); // never started != paused
    });

    it("Enter/Backspace keep a running clock alive", () => {
      // Without the anchor refresh the 18s span would cap to 10s; the
      // backspace at 9s splits it into two sub-timeout gaps.
      engine.handleChar("p", 0);
      engine.handleBackspace(9000);
      engine.handleChar("p", 18_000);
      expect(elapsed(engine)).toBe(18_000);
    });

    it("pauseClock banks the partial gap and stops accruing", () => {
      engine.handleChar("p", 1000);
      engine.handleChar("a", 2000);
      engine.pauseClock(5000);
      expect(elapsed(engine)).toBe(4000);
      expect(engine.tick(1_000_000).elapsedMs).toBe(4000); // no idle tail
      expect(engine.isPaused()).toBe(true);
      engine.handleChar("c", 1_000_000);
      expect(elapsed(engine)).toBe(4000); // resuming costs nothing
      engine.handleChar("k", 1_000_500);
      expect(elapsed(engine)).toBe(4500);
    });

    it("a finished file's clock cannot be moved", () => {
      type(engine, "package greeter", 1000);
      type(engine, 'import "fmt"', 1000);
      type(engine, "func Greet() {", 1000);
      type(engine, "}", 1000);
      const done = elapsed(engine);
      expect(engine.tick(1_000_000).elapsedMs).toBe(done);
      expect(engine.isRunning()).toBe(false);
      expect(engine.isPaused()).toBe(false); // final, not waiting
    });

    it("an out-of-order now never rewinds the clock", () => {
      engine.handleChar("p", 1000);
      engine.tick(500);
      engine.handleChar("a", 900);
      expect(elapsed(engine)).toBeGreaterThanOrEqual(0);
      expect(elapsed(engine)).toBe(0);
    });
  });

  describe("baseElapsedMs (time carried in from earlier sessions)", () => {
    it("seeds the displayed clock without inflating the session total", () => {
      const e = new CodeEngine(clone(FIXTURE), {
        startChunkIndex: 1,
        baseElapsedMs: 300_000,
      });
      expect(e.getState().stats.elapsedMs).toBe(300_000);
      expect(e.getSessionActiveMs()).toBe(0);
      expect(e.isRunning()).toBe(false);
      // Banked time on screen with more to type: paused, not "not started".
      expect(e.isPaused()).toBe(true);

      e.handleChar("f", 1000);
      e.handleChar("u", 1500);
      expect(e.getState().stats.elapsedMs).toBe(300_500);
      expect(e.getSessionActiveMs()).toBe(500);
    });

    it("a fresh file with no carried time is not paused", () => {
      const e = new CodeEngine(clone(FIXTURE));
      expect(e.isPaused()).toBe(false);
    });
  });

  describe("status map", () => {
    it("exposes untyped entries for the active line", () => {
      const s = engine.getState();
      expect(s.status["0:0:0"]).toBe("untyped");
      expect(s.status["0:0:14"]).toBe("untyped"); // last char of "package greeter"
    });
  });

  describe("resume (startChunkIndex)", () => {
    it("starts at the given chunk with the prefix marked done", () => {
      const e = new CodeEngine(clone(FIXTURE), { startChunkIndex: 1 });
      const s = e.getState();
      expect(s.activeChunkIndex).toBe(1);
      expect(s.activeLineIndex).toBe(0);
      expect(s.caretCharIndex).toBe(0);
      expect(s.done).toBe(false);
      expect(s.completedChunks).toContain(0);
      expect(e.getActiveLineText()).toBe("func Greet() {");
      // The status snapshot exposes only the ACTIVE line (untyped here); the
      // skipped prefix is rendered "done" via completedChunks/activeChunkIndex
      // (asserted above), not via per-char status, so it's intentionally absent.
      expect(s.status["1:0:0"]).toBe("untyped");
      expect(s.status["0:0:0"]).toBeUndefined();
    });

    it("credits the skipped prefix into session stats", () => {
      const e = new CodeEngine(clone(FIXTURE), { startChunkIndex: 1 });
      const s = e.getState();
      expect(s.stats.typedTokens).toBe(4); // chunk 0: package+greeter+import+fmt
      expect(s.stats.typedLines).toBe(2);
    });

    it("does not start the clock until the first live keystroke", () => {
      const e = new CodeEngine(clone(FIXTURE), { startChunkIndex: 1 });
      expect(e.getState().stats.elapsedMs).toBe(0);
      e.handleChar("f", 1000);
      e.handleChar("u", 1400);
      expect(e.getState().stats.elapsedMs).toBe(400);
    });

    it("completes the file from the resume point with cumulative totals", () => {
      const e = new CodeEngine(clone(FIXTURE), { startChunkIndex: 1 });
      type(e, "func Greet() {");
      type(e, "}");
      const s = e.getState();
      expect(s.done).toBe(true);
      expect(s.completedChunks).toEqual([0, 1]);
      expect(s.stats.typedTokens).toBe(9);
      expect(s.stats.typedLines).toBe(4);
    });

    it("treats a target past the last chunk as done", () => {
      const e = new CodeEngine(clone(FIXTURE), { startChunkIndex: 2 });
      expect(e.getState().done).toBe(true);
    });

    it("startChunkIndex 0 is equivalent to no resume", () => {
      const e = new CodeEngine(clone(FIXTURE), { startChunkIndex: 0 });
      expect(e.getState().activeChunkIndex).toBe(0);
      expect(e.getState().stats.typedTokens).toBe(0);
    });

    it("a mid-chunk line cursor lands exactly there", () => {
      // chunk 0 is [ "package greeter", <blank>, 'import "fmt"' ]; resuming at
      // its line 2 must consume ONLY line 0 — the whole point of the line-exact
      // cursor, which used to rewind to the top of the chunk.
      const e = new CodeEngine(clone(FIXTURE), {
        startChunkIndex: 0,
        startLineIndex: 2,
      });
      const s = e.getState();
      expect(s.activeChunkIndex).toBe(0);
      expect(s.activeLineIndex).toBe(2);
      expect(s.lineOrdinal).toBe(1);
      expect(s.done).toBe(false);
      expect(e.getActiveLineText()).toBe('import "fmt"');
      expect(s.stats.typedLines).toBe(1);
      expect(s.stats.typedTokens).toBe(2);
    });

    it("does NOT mark a partially consumed chunk completed", () => {
      // CodeChunkView ranks `completed` above `active`, so a partially typed
      // chunk in completedChunks would render every line "done" and leave the
      // caret with no data-active-line to measure. chunksCompleted is monotonic
      // too, so the inflated count could never be walked back.
      const e = new CodeEngine(clone(FIXTURE), {
        startChunkIndex: 0,
        startLineIndex: 2,
      });
      expect(e.getState().completedChunks).toEqual([]);
    });

    it("records only the chunks whose typeable lines were all consumed", () => {
      const e = new CodeEngine(clone(FIXTURE), {
        startChunkIndex: 1,
        startLineIndex: 1,
      });
      const s = e.getState();
      expect(s.activeChunkIndex).toBe(1);
      expect(s.activeLineIndex).toBe(1);
      expect(s.completedChunks).toEqual([0]);
      expect(s.stats.typedLines).toBe(3);
      // chunk 0 (4) + "func Greet() {" (func, Greet, (), { = 4)
      expect(s.stats.typedTokens).toBe(8);
    });

    it("a cursor on a non-typeable line lands on the next typeable one", () => {
      // Line 1 of chunk 0 is blank. A cursor there (a re-ingest reshuffling the
      // chunk, say) must degrade to the next line down, not to chunk start.
      const e = new CodeEngine(clone(FIXTURE), {
        startChunkIndex: 0,
        startLineIndex: 1,
      });
      const s = e.getState();
      expect(s.activeLineIndex).toBe(2);
      expect(s.stats.typedLines).toBe(1);
    });

    it("startLineIndex 0 is exactly seekToChunk", () => {
      const withLine = new CodeEngine(clone(FIXTURE), {
        startChunkIndex: 1,
        startLineIndex: 0,
      }).getState();
      const withoutLine = new CodeEngine(clone(FIXTURE), {
        startChunkIndex: 1,
      }).getState();
      expect(withLine.activeChunkIndex).toBe(withoutLine.activeChunkIndex);
      expect(withLine.activeLineIndex).toBe(withoutLine.activeLineIndex);
      expect(withLine.completedChunks).toEqual(withoutLine.completedChunks);
      expect(withLine.stats.typedTokens).toBe(withoutLine.stats.typedTokens);
    });

    it("completes the file from a mid-chunk resume with cumulative totals", () => {
      const e = new CodeEngine(clone(FIXTURE), {
        startChunkIndex: 0,
        startLineIndex: 2,
      });
      type(e, 'import "fmt"');
      type(e, "func Greet() {");
      type(e, "}");
      const s = e.getState();
      expect(s.done).toBe(true);
      expect(s.completedChunks).toEqual([0, 1]);
      expect(s.stats.typedTokens).toBe(9);
      expect(s.stats.typedLines).toBe(4);
    });

    it("seekToChunk matches constructing with the option", () => {
      const e = new CodeEngine(clone(FIXTURE));
      e.seekToChunk(1);
      const viaSeek = e.getState();
      const viaCtor = new CodeEngine(clone(FIXTURE), {
        startChunkIndex: 1,
      }).getState();
      expect(viaSeek.activeChunkIndex).toBe(viaCtor.activeChunkIndex);
      expect(viaSeek.stats.typedTokens).toBe(viaCtor.stats.typedTokens);
      expect(viaSeek.completedChunks).toEqual(viaCtor.completedChunks);
    });
  });
});

// --- Indented-code fixtures -------------------------------------------------
// Whitespace-indented lines whose leading spaces/tabs the engine flattens into
// typeable chars. Used to exercise auto-indent (leading whitespace is satisfied
// automatically when a line becomes active) and Tab's mid-line alignment fills.
const ws = (
  text: string,
): { text: string; tokenType: "whitespace"; typeable: true; tokens: 0 } => ({
  text,
  tokenType: "whitespace",
  typeable: true,
  tokens: 0,
});
function codeLine(segments: CodeFile["chunks"][0]["lines"][0]["segments"]) {
  const tokenCount = segments.reduce((n, s) => n + s.tokens, 0);
  return { typeable: true, hasCode: tokenCount > 0, tokenCount, segments };
}
// A 4-space-indented (Python-style) fixture: leading depths 0, 4, 8, 4.
function spaceIndentFixture(): CodeFile {
  return {
    order: 1,
    fileId: "ind",
    original: { path: "MOCK/x.py", repo: "mock", commit: "MOCK" },
    license: "MIT",
    length: { tokens: 8, codeLines: 4, totalLines: 4 },
    chunks: [
      {
        id: "c",
        kind: "function",
        order: 0,
        tokenCount: 8,
        lineCount: 4,
        lines: [
          codeLine([
            { text: "def", tokenType: "keyword", typeable: true, tokens: 1 },
            ws(" "),
            { text: "f():", tokenType: "function", typeable: true, tokens: 1 },
          ]),
          codeLine([
            ws("    "),
            { text: "return", tokenType: "keyword", typeable: true, tokens: 1 },
            ws(" "),
            { text: "x", tokenType: "plain", typeable: true, tokens: 1 },
          ]),
          codeLine([
            ws("        "),
            { text: "return", tokenType: "keyword", typeable: true, tokens: 1 },
            ws(" "),
            { text: "y", tokenType: "plain", typeable: true, tokens: 1 },
          ]),
          codeLine([
            ws("    "),
            { text: "return", tokenType: "keyword", typeable: true, tokens: 1 },
            ws(" "),
            { text: "z", tokenType: "plain", typeable: true, tokens: 1 },
          ]),
        ],
      },
    ],
  };
}
// Same shape but tab-indented (one \t per level).
function tabIndentFixture(): CodeFile {
  const f = spaceIndentFixture();
  f.chunks[0]!.lines[1]!.segments[0] = ws("\t");
  f.chunks[0]!.lines[2]!.segments[0] = ws("\t\t");
  f.chunks[0]!.lines[3]!.segments[0] = ws("\t");
  return f;
}

// A Go struct: line0 "type T struct {", line1 4-space leading indent + field
// name + an alignment gap + type. gofmt aligns columns with spaces; the `gap`
// arg lets tests vary the mid-line gap (multi-space / tabs / single char).
// Line 1 char stream indices: 0-3 indent, 4-7 "Name", 8.. gap, then "string".
function goStructFixture(gap = "    "): CodeFile {
  return {
    order: 1,
    fileId: "gostruct",
    original: { path: "MOCK/s.go", repo: "mock", commit: "MOCK" },
    license: "MIT",
    length: { tokens: 6, codeLines: 2, totalLines: 2 },
    chunks: [
      {
        id: "c",
        kind: "type",
        order: 0,
        tokenCount: 6,
        lineCount: 2,
        lines: [
          codeLine([
            { text: "type", tokenType: "keyword", typeable: true, tokens: 1 },
            ws(" "),
            { text: "T", tokenType: "type", typeable: true, tokens: 1 },
            ws(" "),
            { text: "struct", tokenType: "keyword", typeable: true, tokens: 1 },
            ws(" "),
            { text: "{", tokenType: "punctuation", typeable: true, tokens: 1 },
          ]),
          codeLine([
            ws("    "),
            { text: "Name", tokenType: "plain", typeable: true, tokens: 1 },
            ws(gap),
            { text: "string", tokenType: "type", typeable: true, tokens: 1 },
          ]),
        ],
      },
    ],
  };
}

describe("CodeEngine — Tab indentation", () => {
  it("is a no-op on a lone mid-line space (single spaces are typed)", () => {
    const e = new CodeEngine(spaceIndentFixture());
    type(e, "def f():"); // lands on the 4-space line; indent auto-applied
    for (const ch of "return") e.handleChar(ch);
    const before = e.getState();
    expect(before.caretCharIndex).toBe(10); // at the space before "x"
    e.handleTab(); // mid-line: must be ignored
    const after = e.getState();
    expect(after.caretCharIndex).toBe(10);
    expect(after.stats.totalKeystrokes).toBe(before.stats.totalKeystrokes);
  });

  it("does nothing when the caret already sits at the first code char", () => {
    const e = new CodeEngine(spaceIndentFixture());
    // lineIndex 0 has no indentation: caret starts on "def".
    e.handleTab();
    const s = e.getState();
    expect(s.caretCharIndex).toBe(0);
    expect(s.stats.totalKeystrokes).toBe(0);
  });

  // --- mid-line alignment gaps (Go struct column padding etc.) -------------
  it("one Tab fills a multi-space mid-line alignment gap", () => {
    const e = new CodeEngine(goStructFixture("    "));
    type(e, "type T struct {"); // lands on the field line; 4-space indent auto-applied
    for (const ch of "Name") e.handleChar(ch);
    const before = e.getState();
    expect(before.caretCharIndex).toBe(8); // 4 indent + "Name"
    e.handleTab(); // fill the 4-space alignment gap
    const after = e.getState();
    expect(after.caretCharIndex).toBe(12); // jumped to start of "string"
    expect(after.status["0:1:8"]).toBe("correct");
    expect(after.status["0:1:11"]).toBe("correct");
    expect(after.stats.totalKeystrokes - before.stats.totalKeystrokes).toBe(1);
    expect(after.stats.correctKeystrokes - before.stats.correctKeystrokes).toBe(
      1,
    );
  });

  it("one Tab fills a tab-containing mid-line gap", () => {
    const e = new CodeEngine(goStructFixture("\t\t"));
    type(e, "type T struct {");
    for (const ch of "Name") e.handleChar(ch);
    const before = e.getState();
    expect(before.caretCharIndex).toBe(8);
    e.handleTab(); // fill "\t\t"
    const after = e.getState();
    expect(after.caretCharIndex).toBe(10); // start of "string"
    expect(after.status["0:1:8"]).toBe("correct");
    expect(after.status["0:1:9"]).toBe("correct");
    expect(after.stats.totalKeystrokes - before.stats.totalKeystrokes).toBe(1);
  });

  it("leaves a lone single mid-line space to be typed", () => {
    const e = new CodeEngine(goStructFixture(" "));
    type(e, "type T struct {");
    for (const ch of "Name") e.handleChar(ch);
    const before = e.getState();
    expect(before.caretCharIndex).toBe(8);
    e.handleTab(); // single space => no-op
    const after = e.getState();
    expect(after.caretCharIndex).toBe(8);
    expect(after.stats.totalKeystrokes).toBe(before.stats.totalKeystrokes);
  });

  it("fills the remainder of a partly-typed alignment gap as one keystroke", () => {
    const e = new CodeEngine(goStructFixture("    "));
    type(e, "type T struct {");
    for (const ch of "Name") e.handleChar(ch);
    e.handleChar(" "); // type 1 of the 4 gap spaces
    const before = e.getState();
    expect(before.caretCharIndex).toBe(9);
    e.handleTab(); // fill remaining 3
    const after = e.getState();
    expect(after.caretCharIndex).toBe(12);
    expect(after.status["0:1:9"]).toBe("correct");
    expect(after.stats.totalKeystrokes - before.stats.totalKeystrokes).toBe(1);
  });

  it("does not fill a mid-line gap while an incorrect char is outstanding", () => {
    const e = new CodeEngine(goStructFixture("    "));
    type(e, "type T struct {");
    for (const ch of "Name") e.handleChar(ch);
    e.handleChar("z"); // wrong (expected a space) => incorrect at idx 8
    const before = e.getState();
    expect(before.caretCharIndex).toBe(8);
    expect(before.status["0:1:8"]).toBe("incorrect");
    e.handleTab(); // blocked: counts a keystroke, fills nothing
    const after = e.getState();
    expect(after.caretCharIndex).toBe(8);
    expect(after.status["0:1:8"]).toBe("incorrect");
    expect(after.status["0:1:9"]).toBe("untyped");
    expect(after.stats.totalKeystrokes - before.stats.totalKeystrokes).toBe(1);
  });

  it("fills a lone mid-line tab (otherwise un-typeable)", () => {
    const e = new CodeEngine(goStructFixture("\t"));
    type(e, "type T struct {");
    for (const ch of "Name") e.handleChar(ch);
    const before = e.getState();
    expect(before.caretCharIndex).toBe(8);
    e.handleTab(); // single \t => filled
    const after = e.getState();
    expect(after.caretCharIndex).toBe(9); // start of "string"
    expect(after.status["0:1:8"]).toBe("correct");
    expect(after.stats.totalKeystrokes - before.stats.totalKeystrokes).toBe(1);
  });
});

// --- auto-indent on new line -----------------------------------------------
// IDE-style auto-indent: leading indentation is satisfied automatically when a
// line becomes active (first line, after Enter, and on resume), so the caret
// lands on the first code char and the user never types leading whitespace.

// A single chunk whose first typeable line IS indented — exercises the
// constructor's first-line auto-indent path (distinct from the resume path).
function indentedFirstLineFixture(): CodeFile {
  return {
    order: 1,
    fileId: "first",
    original: { path: "MOCK/first.py", repo: "mock", commit: "MOCK" },
    license: "MIT",
    length: { tokens: 2, codeLines: 1, totalLines: 1 },
    chunks: [
      {
        id: "c",
        kind: "other",
        order: 0,
        tokenCount: 2,
        lineCount: 1,
        lines: [
          codeLine([
            ws("    "),
            { text: "return", tokenType: "keyword", typeable: true, tokens: 1 },
            ws(" "),
            { text: "x", tokenType: "plain", typeable: true, tokens: 1 },
          ]),
        ],
      },
    ],
  };
}

// Two chunks where the resume target (chunk 1) line 0 IS indented — exercises
// the seekToChunk landing-line auto-indent and the constructor/seek equivalence.
function indentedResumeFixture(): CodeFile {
  return {
    order: 1,
    fileId: "resume",
    original: { path: "MOCK/r.py", repo: "mock", commit: "MOCK" },
    license: "MIT",
    length: { tokens: 4, codeLines: 2, totalLines: 2 },
    chunks: [
      {
        id: "a",
        kind: "function",
        order: 0,
        tokenCount: 2,
        lineCount: 1,
        lines: [
          codeLine([
            { text: "def", tokenType: "keyword", typeable: true, tokens: 1 },
            ws(" "),
            { text: "a():", tokenType: "function", typeable: true, tokens: 1 },
          ]),
        ],
      },
      {
        id: "b",
        kind: "function",
        order: 1,
        tokenCount: 2,
        lineCount: 1,
        lines: [
          codeLine([
            ws("    "),
            { text: "return", tokenType: "keyword", typeable: true, tokens: 1 },
            ws(" "),
            { text: "b", tokenType: "plain", typeable: true, tokens: 1 },
          ]),
        ],
      },
    ],
  };
}

describe("CodeEngine — auto-indent on new line", () => {
  it("auto-applies leading indentation when advancing onto an indented line", () => {
    const e = new CodeEngine(spaceIndentFixture());
    type(e, "def f():"); // Enter advances onto the 4-space line (lineIndex 1)
    const s = e.getState();
    expect(s.activeLineIndex).toBe(1);
    expect(s.caretCharIndex).toBe(4); // caret past the auto-filled indent
    expect(s.status["0:1:0"]).toBe("correct");
    expect(s.status["0:1:3"]).toBe("correct");
    expect(s.status["0:1:4"]).toBe("untyped"); // first code char is NOT auto-filled
  });

  it("auto-applies one real tab for tab-indented source", () => {
    const e = new CodeEngine(tabIndentFixture());
    type(e, "def f():");
    const s = e.getState();
    expect(s.caretCharIndex).toBe(1); // single \t auto-filled
    expect(s.status["0:1:0"]).toBe("correct");
  });

  it("fills deeper indentation in one step", () => {
    const e = new CodeEngine(spaceIndentFixture());
    type(e, "def f():"); // -> 4-space line
    type(e, "return x"); // (typed without leading spaces) -> 8-space line
    const s = e.getState();
    expect(s.activeLineIndex).toBe(2);
    expect(s.caretCharIndex).toBe(8); // all 8 leading spaces auto-filled at once
    expect(s.status["0:2:7"]).toBe("correct");
  });

  it("is free: auto-indent adds no keystrokes", () => {
    const e = new CodeEngine(spaceIndentFixture());
    type(e, "def f():"); // 8 keystrokes; landing-line indent auto-applied
    const s = e.getState();
    expect(s.stats.totalKeystrokes).toBe(8);
    expect(s.stats.correctKeystrokes).toBe(8);
  });

  it("auto-indents the very first line at construction (free, clock idle)", () => {
    const e = new CodeEngine(indentedFirstLineFixture());
    const s = e.getState();
    expect(s.caretCharIndex).toBe(4); // landed past the 4-space indent
    expect(s.status["0:0:0"]).toBe("correct");
    expect(s.stats.totalKeystrokes).toBe(0); // nothing typed yet
    expect(s.stats.elapsedMs).toBe(0); // construction did not start the clock
  });

  it("you type only the code through to completion", () => {
    const e = new CodeEngine(spaceIndentFixture());
    type(e, "def f():");
    type(e, "return x");
    type(e, "return y");
    type(e, "return z");
    const s = e.getState();
    expect(s.done).toBe(true);
    expect(s.stats.typedLines).toBe(4);
    // keystrokes = sum of trimmed line lengths (no leading whitespace typed)
    expect(s.stats.totalKeystrokes).toBe(8 + 8 + 8 + 8);
    expect(s.stats.accuracy).toBe(100);
  });

  describe("backspace protects auto-indent", () => {
    it("is a no-op on a freshly-entered indented line", () => {
      const e = new CodeEngine(spaceIndentFixture());
      type(e, "def f():"); // on the 4-space line, no code typed yet
      expect(e.getState().caretCharIndex).toBe(4);
      e.handleBackspace();
      const s = e.getState();
      expect(s.caretCharIndex).toBe(4); // did NOT dedent into the indent
      expect(s.status["0:1:3"]).toBe("correct");
    });

    it("clears typed code but stops at the first code char", () => {
      const e = new CodeEngine(spaceIndentFixture());
      type(e, "def f():");
      for (const ch of "ret") e.handleChar(ch); // caret 7
      expect(e.getState().caretCharIndex).toBe(7);
      e.handleBackspace(); // undo 't' -> 6
      e.handleBackspace(); // undo 'e' -> 5
      e.handleBackspace(); // undo 'r' -> 4
      expect(e.getState().caretCharIndex).toBe(4);
      e.handleBackspace(); // nothing above the floor
      expect(e.getState().caretCharIndex).toBe(4); // never enters the indent
      expect(e.getState().status["0:1:3"]).toBe("correct");
    });
  });

  describe("resume landing line", () => {
    it("auto-indents the resume landing line", () => {
      const e = new CodeEngine(indentedResumeFixture(), { startChunkIndex: 1 });
      const s = e.getState();
      expect(s.activeChunkIndex).toBe(1);
      expect(s.caretCharIndex).toBe(4); // landed past the 4-space indent
      expect(s.status["1:0:0"]).toBe("correct");
      expect(s.status["1:0:3"]).toBe("correct");
    });

    it("auto-indents a MID-CHUNK landing line", () => {
      // spaceIndentFixture is one chunk: line 1 is indented 4 spaces.
      const e = new CodeEngine(spaceIndentFixture(), {
        startChunkIndex: 0,
        startLineIndex: 1,
      });
      const s = e.getState();
      expect(s.activeLineIndex).toBe(1);
      expect(s.caretCharIndex).toBe(4); // past the auto-applied indent
      expect(s.status["0:1:3"]).toBe("correct");
      expect(s.status["0:1:4"]).toBe("untyped");
    });

    it("standalone seekToChunk matches the constructor option (indented landing)", () => {
      const viaCtor = new CodeEngine(indentedResumeFixture(), {
        startChunkIndex: 1,
      }).getState();
      const e = new CodeEngine(indentedResumeFixture());
      e.seekToChunk(1);
      const viaSeek = e.getState();
      expect(viaSeek.caretCharIndex).toBe(viaCtor.caretCharIndex);
      expect(viaSeek.status["1:0:0"]).toBe(viaCtor.status["1:0:0"]);
      expect(viaSeek.status["1:0:3"]).toBe(viaCtor.status["1:0:3"]);
    });
  });
});

describe("CodeEngine — line skipping", () => {
  let engine: CodeEngine;
  beforeEach(() => {
    engine = new CodeEngine(clone(FIXTURE));
  });

  it("skips the active line: advances, marks it, counts its tokens as skipped", () => {
    engine.handleSkipLine();
    const s = engine.getState();
    expect(s.activeChunkIndex).toBe(0);
    expect(s.activeLineIndex).toBe(2); // blank line 1 still auto-skipped
    expect(s.skippedLineKeys["0:0"]).toBe(true);
    expect(s.stats.skippedLines).toBe(1);
    expect(s.stats.skippedTokens).toBe(2); // package + greeter
    expect(s.stats.typedLines).toBe(0);
    expect(s.stats.typedTokens).toBe(0);
  });

  it("costs no keystrokes/accuracy and does not start the clock", () => {
    engine.handleSkipLine(5000);
    const s = engine.getState();
    expect(s.stats.totalKeystrokes).toBe(0);
    expect(s.stats.accuracy).toBe(100);
    expect(s.stats.elapsedMs).toBe(0);
    expect(engine.isRunning()).toBe(false);
  });

  it("keeps token credit for segments fully typed before the skip", () => {
    for (const ch of "package") engine.handleChar(ch);
    engine.handleSkipLine();
    const s = engine.getState();
    expect(s.stats.typedTokens).toBe(1); // "package" stays earned
    expect(s.stats.skippedTokens).toBe(1); // only "greeter" was dodged
    expect(s.stats.typedLines).toBe(0); // the line itself was not typed
  });

  it("records chunk completion when skipping the chunk's last typeable line", () => {
    type(engine, "package greeter");
    engine.handleSkipLine(); // skips 'import "fmt"', last typeable in chunk 0
    const s = engine.getState();
    expect(s.completedChunks).toContain(0);
    expect(s.activeChunkIndex).toBe(1);
  });

  it("degrades to a plain Enter on an already fully-typed line", () => {
    for (const ch of "package greeter") engine.handleChar(ch);
    engine.handleSkipLine(); // line fully correct -> no penalty
    const s = engine.getState();
    expect(s.stats.typedLines).toBe(1);
    expect(s.stats.skippedLines).toBe(0);
    expect(s.skippedLineKeys["0:0"]).toBeUndefined();
  });

  it("finishes the file when the last line is skipped", () => {
    type(engine, "package greeter");
    type(engine, 'import "fmt"');
    type(engine, "func Greet() {");
    engine.handleSkipLine(); // skips "}"
    const s = engine.getState();
    expect(s.done).toBe(true);
    expect(s.stats.skippedLines).toBe(1);
    expect(s.stats.typedLines).toBe(3);
    // done: backspace can no longer un-skip
    engine.handleBackspace();
    expect(engine.getState().done).toBe(true);
    expect(engine.getState().stats.skippedLines).toBe(1);
  });

  describe("backspace un-skip", () => {
    it("reverses a skip: caret returns to the line start, counters restored", () => {
      engine.handleSkipLine();
      engine.handleBackspace();
      const s = engine.getState();
      expect(s.activeChunkIndex).toBe(0);
      expect(s.activeLineIndex).toBe(0);
      expect(s.caretCharIndex).toBe(0);
      expect(s.skippedLineKeys["0:0"]).toBeUndefined();
      expect(s.stats.skippedLines).toBe(0);
      expect(s.stats.skippedTokens).toBe(0);
      // the line is typeable again
      type(engine, "package greeter");
      expect(engine.getState().stats.typedLines).toBe(1);
    });

    it("wipes pre-skip typing and reverses its token credit", () => {
      for (const ch of "package") engine.handleChar(ch);
      engine.handleSkipLine();
      expect(engine.getState().stats.typedTokens).toBe(1);
      engine.handleBackspace();
      const s = engine.getState();
      expect(s.caretCharIndex).toBe(0); // full line reset, not resume-at-'g'
      expect(s.stats.typedTokens).toBe(0);
      expect(s.stats.skippedTokens).toBe(0);
      expect(s.status["0:0:0"]).toBe("untyped");
    });

    it("undoes typed chars on the new line first, then un-skips", () => {
      engine.handleSkipLine(); // skip "package greeter"
      engine.handleChar("i");
      engine.handleBackspace(); // undoes 'i'
      expect(engine.getState().activeLineIndex).toBe(2);
      engine.handleBackspace(); // now un-skips line 0
      expect(engine.getState().activeLineIndex).toBe(0);
    });

    it("unwinds consecutive skips one per backspace, reopening the chunk", () => {
      engine.handleSkipLine(); // 0:0
      engine.handleSkipLine(); // 0:2 (last in chunk 0)
      expect(engine.getState().completedChunks).toContain(0);
      expect(engine.getState().activeChunkIndex).toBe(1);
      engine.handleBackspace(); // un-skip 0:2
      let s = engine.getState();
      expect(s.completedChunks).not.toContain(0);
      expect(s.activeChunkIndex).toBe(0);
      expect(s.activeLineIndex).toBe(2);
      expect(s.stats.skippedLines).toBe(1);
      engine.handleBackspace(); // un-skip 0:0
      s = engine.getState();
      expect(s.activeLineIndex).toBe(0);
      expect(s.stats.skippedLines).toBe(0);
    });

    it("does not cross into a previous line that was TYPED (not skipped)", () => {
      type(engine, "package greeter");
      engine.handleBackspace(); // nothing typed on 'import' line, prev was typed
      const s = engine.getState();
      expect(s.activeLineIndex).toBe(2); // stayed put
      expect(s.stats.typedLines).toBe(1);
    });

    it("lands the caret past the auto-indent of the un-skipped line", () => {
      const e = new CodeEngine(spaceIndentFixture());
      type(e, "def f():"); // onto the 4-space line
      e.handleSkipLine();
      e.handleBackspace();
      const s = e.getState();
      expect(s.activeLineIndex).toBe(1);
      expect(s.caretCharIndex).toBe(4); // indent re-applied, caret on code
      expect(s.status["0:1:0"]).toBe("correct");
    });
  });

  describe("restored skips (resume)", () => {
    it("re-applies persisted skips during seek without crediting them", () => {
      const e = new CodeEngine(clone(FIXTURE), {
        startChunkIndex: 1,
        skippedLineKeys: ["0:0"],
      });
      const s = e.getState();
      expect(s.activeChunkIndex).toBe(1);
      expect(s.skippedLineKeys["0:0"]).toBe(true);
      expect(s.stats.skippedLines).toBe(1);
      expect(s.stats.skippedTokens).toBe(2);
      // only the non-skipped prefix line ('import "fmt"') was credited
      expect(s.stats.typedTokens).toBe(2);
      expect(s.stats.typedLines).toBe(1);
      expect(s.completedChunks).toContain(0);
    });

    it("completing the rest keeps restored-skip stats (no laundering)", () => {
      const e = new CodeEngine(clone(FIXTURE), {
        startChunkIndex: 1,
        skippedLineKeys: ["0:0"],
      });
      type(e, "func Greet() {");
      type(e, "}");
      const s = e.getState();
      expect(s.done).toBe(true);
      expect(s.stats.typedLines).toBe(3);
      expect(s.stats.skippedLines).toBe(1);
      expect(s.stats.typedTokens).toBe(7); // 9 total - 2 skipped
    });

    it("re-applies a skip from EARLIER IN the resume chunk", () => {
      // The line-exact cursor makes this reachable: with the old
      // chunkIndex-only filter this key was dropped as "stale" and the seek then
      // marked the line correct and credited it — laundering skipped content.
      const e = new CodeEngine(clone(FIXTURE), {
        startChunkIndex: 0,
        startLineIndex: 2,
        skippedLineKeys: ["0:0"],
      });
      const s = e.getState();
      expect(s.activeLineIndex).toBe(2);
      expect(s.stats.typedTokens).toBe(0);
      expect(s.stats.typedLines).toBe(0);
      expect(s.stats.skippedLines).toBe(1);
      expect(s.stats.skippedTokens).toBe(2);
      expect(s.completedChunks).toEqual([]);
    });

    it("ignores stale keys at/after the resume chunk", () => {
      const e = new CodeEngine(clone(FIXTURE), {
        startChunkIndex: 1,
        skippedLineKeys: ["1:0"],
      });
      const s = e.getState();
      expect(s.stats.skippedLines).toBe(0);
      expect(s.skippedLineKeys["1:0"]).toBeUndefined();
    });
  });
});

describe("CodeEngine — getResumeCursor", () => {
  it("reports the live (chunk, line) pair and moves with the caret", () => {
    const e = new CodeEngine(clone(FIXTURE));
    expect(e.getResumeCursor()).toEqual({
      chunkIndex: 0,
      lineIndex: 0,
      skippedLineKeys: [],
    });
    type(e, "package greeter");
    expect(e.getResumeCursor()).toEqual({
      chunkIndex: 0,
      lineIndex: 2,
      skippedLineKeys: [],
    });
  });

  it("carries the skip keys that must travel with the cursor", () => {
    const e = new CodeEngine(clone(FIXTURE));
    e.handleSkipLine();
    expect(e.getResumeCursor()).toEqual({
      chunkIndex: 0,
      lineIndex: 2,
      skippedLineKeys: ["0:0"],
    });
    e.handleBackspace(); // un-skip
    expect(e.getResumeCursor()).toEqual({
      chunkIndex: 0,
      lineIndex: 0,
      skippedLineKeys: [],
    });
  });

  it("is undefined once the file is done (a finished file never resumes)", () => {
    const e = new CodeEngine(clone(FIXTURE));
    type(e, "package greeter");
    type(e, 'import "fmt"');
    type(e, "func Greet() {");
    type(e, "}");
    expect(e.getState().done).toBe(true);
    expect(e.getResumeCursor()).toBeUndefined();
  });
});

describe("CodeEngine — keystroke outcomes (typing sounds)", () => {
  let engine: CodeEngine;
  beforeEach(() => {
    engine = new CodeEngine(clone(FIXTURE));
  });

  it("returns correct for an accepted char", () => {
    expect(engine.handleChar("p")).toBe("correct");
  });

  it("returns incorrect for a wrong char", () => {
    engine.handleChar("p");
    expect(engine.handleChar("X")).toBe("incorrect");
  });

  it("returns incorrect while blocked on an outstanding error", () => {
    engine.handleChar("p");
    engine.handleChar("X");
    // even the would-be-right char errors until the mistake is backspaced
    expect(engine.handleChar("a")).toBe("incorrect");
  });

  it("returns incorrect for Enter on an unfinished line", () => {
    engine.handleChar("p");
    expect(engine.handleEnter()).toBe("incorrect");
  });

  it("returns correct for Enter on a finished line", () => {
    for (const ch of "package greeter") engine.handleChar(ch);
    expect(engine.handleEnter()).toBe("correct");
  });

  it("returns incorrect for Tab on a code char", () => {
    expect(engine.handleTab()).toBe("incorrect");
  });

  it("returns ignored for Tab on a lone single space", () => {
    for (const ch of "package") engine.handleChar(ch);
    // caret sits on the single space before "greeter" — typed by hand, no fill
    expect(engine.handleTab()).toBe("ignored");
  });

  it("returns correct for backspace, with or without something to undo", () => {
    expect(engine.handleBackspace()).toBe("correct"); // nothing to undo
    engine.handleChar("p");
    expect(engine.handleBackspace()).toBe("correct"); // undoes the 'p'
  });

  it("returns ignored for every handler once the file is done", () => {
    type(engine, "package greeter");
    type(engine, 'import "fmt"');
    type(engine, "func Greet() {");
    type(engine, "}");
    expect(engine.getState().done).toBe(true);
    expect(engine.handleChar("x")).toBe("ignored");
    expect(engine.handleEnter()).toBe("ignored");
    expect(engine.handleTab()).toBe("ignored");
    expect(engine.handleBackspace()).toBe("ignored");
  });
});

describe("CodeEngine — lineOrdinal (flat typeable-line axis)", () => {
  it("advances by exactly 1 per Enter, across chunk boundaries and skipped blanks", () => {
    const e = new CodeEngine(clone(FIXTURE));
    expect(e.getState().lineOrdinal).toBe(0);
    type(e, "package greeter");
    expect(e.getState().lineOrdinal).toBe(1); // skipped the blank line, still +1
    type(e, 'import "fmt"');
    // chunk 0 -> chunk 1: activeLineIndex resets to 0, the ordinal does not
    const s = e.getState();
    expect(s.activeChunkIndex).toBe(1);
    expect(s.activeLineIndex).toBe(0);
    expect(s.lineOrdinal).toBe(2);
  });

  it("moves ±1 for skip and backspace-unskip", () => {
    const e = new CodeEngine(clone(FIXTURE));
    e.handleSkipLine();
    expect(e.getState().lineOrdinal).toBe(1);
    e.handleBackspace(); // un-skip
    expect(e.getState().lineOrdinal).toBe(0);
  });
});

describe("CodeEngine — Tab outcome edge cases", () => {
  it("returns incorrect for Tab while blocked on an outstanding error", () => {
    const e = new CodeEngine(clone(FIXTURE));
    for (const ch of "package") e.handleChar(ch);
    e.handleChar("X"); // wrong for the space
    expect(e.handleTab()).toBe("incorrect");
  });

  it("returns correct for a Tab that fills a multi-char alignment gap", () => {
    // Synthetic line with a 2-space mid-line gap: "a  b"
    const file = clone(FIXTURE);
    file.chunks = [
      {
        ...file.chunks[0]!,
        lines: [
          {
            typeable: true,
            hasCode: true,
            tokenCount: 2,
            segments: [
              { text: "a", tokenType: "plain", typeable: true, tokens: 1 },
              {
                text: "  ",
                tokenType: "whitespace",
                typeable: true,
                tokens: 0,
              },
              { text: "b", tokenType: "plain", typeable: true, tokens: 1 },
            ],
          },
        ],
      },
    ];
    const e = new CodeEngine(file);
    e.handleChar("a");
    expect(e.handleTab()).toBe("correct");
    expect(e.getState().caretCharIndex).toBe(3); // gap filled, caret on "b"
  });
});
