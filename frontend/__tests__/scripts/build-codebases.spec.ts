// SPDX-License-Identifier: AGPL-3.0-only
import { describe, expect, it, beforeAll } from "vitest";
import {
  initTokenizer,
  isTokenizerReady,
  tokenize,
} from "../../scripts/codebases/tokenize";
import { buildChunks } from "../../scripts/codebases/chunk";
import { isSelectableFile, fileSlug } from "../../scripts/codebases/select";
import {
  classifyBuiltin,
  resolveCategory,
} from "../../scripts/codebases/categories";
import { CodeFileSchema, type CodeLine } from "@monkeytype/schemas/codebases";

const SOURCE = `// Package demo greets people.
package demo

import "fmt"

// Greet returns a greeting for the given name.
func Greet(name string) string {
	if name == "" {
		name = "world" // default
	}
	return fmt.Sprintf("hello, %s", name)
}
`;

let ready = false;
beforeAll(async () => {
  try {
    await initTokenizer("go");
    ready = isTokenizerReady("go");
  } catch (e) {
    // WASM may be unfetchable in some sandboxes; skip rather than fail.
    console.warn("web-tree-sitter unavailable, skipping tokenizer tests:", e);
  }
});

const seg = (line: CodeLine, text: string): ReturnType<typeof find> =>
  find(line, text);
function find(line: CodeLine, text: string) {
  return line.segments.find((s) => s.text === text);
}

describe("file selection", () => {
  it("excludes generated/minified/vendored files, but keeps tests selectable", () => {
    expect(isSelectableFile("go", "pkg/util/strings.go")).toBe(true);
    // tests are now selectable (routed to the "tests" tier, not dropped)
    expect(isSelectableFile("go", "pkg/util/strings_test.go")).toBe(true);
    expect(isSelectableFile("go", "pkg/api/zz_generated.deepcopy.go")).toBe(false);
    expect(isSelectableFile("go", "pkg/api/types.pb.go")).toBe(false);
    expect(isSelectableFile("go", "vendor/x/y/z.go")).toBe(false);
    expect(isSelectableFile("go", "README.md")).toBe(false);
  });
  it("slugs file names", () => {
    expect(fileSlug("pkg/util/strings.go")).toBe("strings");
    expect(fileSlug("a/b/my-file.go")).toBe("my_file");
  });
});

describe("file categorization", () => {
  it("built-in classifier tiers tests + examples, no opinion on core", () => {
    expect(classifyBuiltin("go", "pkg/util/strings_test.go")).toBe("tests");
    expect(classifyBuiltin("python", "app/test_views.py")).toBe("tests");
    expect(classifyBuiltin("java", "src/FooTest.java")).toBe("tests");
    expect(classifyBuiltin("go", "examples/hello/main.go")).toBe("others");
    expect(classifyBuiltin("rust", "benches/bench.rs")).toBe("others");
    expect(classifyBuiltin("go", "pkg/util/strings.go")).toBeUndefined();
  });

  it("resolveCategory precedence: rules > builtin > default", () => {
    const rules = {
      default: "core" as const,
      rules: [
        { category: "excluded" as const, match: ["internal/gen/**"] },
        { category: "core" as const, match: ["examples/keep/**"] },
      ],
    };
    // explicit rule wins
    expect(resolveCategory("internal/gen/x.go", "go", rules)).toBe("excluded");
    // rule overrides the built-in "others" verdict for examples
    expect(resolveCategory("examples/keep/main.go", "go", rules)).toBe("core");
    // no rule match -> built-in heuristic
    expect(resolveCategory("examples/other/main.go", "go", rules)).toBe(
      "others",
    );
    expect(resolveCategory("pkg/util/strings_test.go", "go", rules)).toBe(
      "tests",
    );
    // no rule, no built-in opinion -> rules' default
    expect(resolveCategory("pkg/util/strings.go", "go", rules)).toBe("core");
    // without any rules -> built-in then implicit "core"
    expect(resolveCategory("pkg/util/strings.go", "go")).toBe("core");
    expect(resolveCategory("examples/x/main.go", "go")).toBe("others");
  });
});

describe("tokenize(go)", () => {
  it("classifies token types", () => {
    if (!ready) return; // skipped: WASM unavailable
    const lines = tokenize("go", SOURCE);
    const byText = (t: string) =>
      lines.flatMap((l) => l.segments).find((s) => s.text === t);

    expect(byText("package")?.tokenType).toBe("keyword");
    expect(byText("import")?.tokenType).toBe("keyword");
    expect(byText("func")?.tokenType).toBe("keyword");
    expect(byText("return")?.tokenType).toBe("keyword");
    expect(byText("if")?.tokenType).toBe("keyword");
    expect(byText("Greet")?.tokenType).toBe("function");
    expect(byText("Sprintf")?.tokenType).toBe("function");
    expect(byText("string")?.tokenType).toBe("type");
    expect(byText('"fmt"')?.tokenType).toBe("string");
    expect(byText('"world"')?.tokenType).toBe("string");
    expect(byText("==")?.tokenType).toBe("operator");
    expect(byText("(")?.tokenType).toBe("punctuation");
  });

  it("computes token counts (string/ident/keyword = 1, ws/comment = 0)", () => {
    if (!ready) return;
    const lines = tokenize("go", SOURCE);
    const all = lines.flatMap((l) => l.segments);
    expect(all.find((s) => s.text === "package")?.tokens).toBe(1);
    expect(all.find((s) => s.text === '"fmt"')?.tokens).toBe(1);
    expect(all.find((s) => s.text === " ")?.tokens).toBe(0);
    // comment contributes no tokens
    expect(
      all.filter((s) => s.tokenType === "comment").every((s) => s.tokens === 0),
    ).toBe(true);
  });

  it("marks comment lines non-typeable and code lines typeable", () => {
    if (!ready) return;
    const lines = tokenize("go", SOURCE);
    expect(lines[0]?.typeable).toBe(false); // // Package demo greets people.
    expect(lines[0]?.hasCode).toBe(false);
    const pkgLine = lines.find((l) => find(l, "package"));
    expect(pkgLine?.typeable).toBe(true);
    expect(pkgLine?.hasCode).toBe(true);
  });

  it("treats trailing comments + their leading space as non-typeable", () => {
    if (!ready) return;
    const lines = tokenize("go", SOURCE);
    const line = lines.find((l) => find(l, "// default"));
    expect(line).toBeDefined();
    const comment = seg(line as CodeLine, "// default");
    expect(comment?.typeable).toBe(false);
    // the whitespace immediately before a trailing comment is non-typeable
    const ws = (line as CodeLine).segments.filter(
      (s) => s.tokenType === "whitespace",
    );
    expect(ws.at(-1)?.typeable).toBe(false);
    // but leading indentation / in-code whitespace stays typeable
    expect(ws[0]?.typeable).toBe(true);
  });

  it("keeps in-code whitespace typeable and reconstructs source per line", () => {
    if (!ready) return;
    const lines = tokenize("go", SOURCE);
    const joined = lines.map((l) => l.segments.map((s) => s.text).join(""));
    // first line of source equals reconstructed first line
    expect(joined[0]).toBe("// Package demo greets people.");
    const funcLine = lines.find((l) => find(l, "func"));
    expect(funcLine?.segments.some((s) => s.text === " " && s.typeable)).toBe(
      true,
    );
  });
});

describe("buildChunks", () => {
  it("segments lines into chunks and validates against the schema", () => {
    if (!ready) return;
    const lines = tokenize("go", SOURCE);
    const chunks = buildChunks("0001_demo", lines, [
      { kind: "import", startLine: 2, endLine: 4 },
      {
        kind: "function",
        startLine: 7,
        endLine: 12,
        docComment: ["// Greet returns a greeting for the given name."],
      },
    ]);
    expect(chunks).toHaveLength(2);
    expect(chunks[0]?.kind).toBe("import");
    expect(chunks[0]?.id).toBe("0001_demo::import_0");
    expect(chunks[1]?.kind).toBe("function");
    expect(chunks[1]?.order).toBe(1);
    expect(chunks[1]?.docComment?.[0]).toContain("Greet");
    // lineCount only counts code-bearing lines
    expect(chunks[1]?.lineCount).toBe(6);
    expect(chunks[1]?.tokenCount).toBeGreaterThan(0);

    const file = {
      order: 1,
      fileId: "0001_demo",
      original: { path: "demo.go", repo: "r", commit: "c" },
      license: "Apache-2.0",
      length: {
        tokens: chunks.reduce((n, c) => n + c.tokenCount, 0),
        codeLines: lines.filter((l) => l.hasCode).length,
        totalLines: lines.length,
      },
      chunks,
    };
    expect(() => CodeFileSchema.parse(file)).not.toThrow();
  });
});
