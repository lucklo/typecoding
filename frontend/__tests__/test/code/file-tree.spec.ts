// SPDX-License-Identifier: AGPL-3.0-only
import { describe, expect, it } from "vitest";
import { CodebaseManifestFile } from "@monkeytype/schemas/codebases";
import {
  buildFileTree,
  TreeDirNode,
  TreeFileNode,
} from "../../../src/ts/test/code/file-tree";

function mf(
  order: number,
  path: string,
  extra: Partial<CodebaseManifestFile> = {},
): CodebaseManifestFile {
  return {
    order,
    fileId: `${String(order).padStart(4, "0")}_x`,
    path,
    tokens: 1,
    codeLines: 1,
    chunkCount: 1,
    tokenized: true,
    ...extra,
  };
}

describe("buildFileTree", () => {
  it("nests directories and attaches files at the leaf", () => {
    const tree = buildFileTree([
      mf(1, "pkg/util/sets/set.go"),
      mf(2, "pkg/util/errors/errors.go"),
    ]);
    expect(tree).toHaveLength(1);
    const pkg = tree[0] as TreeDirNode;
    expect(pkg.type).toBe("dir");
    expect(pkg.name).toBe("pkg");
    expect(pkg.path).toBe("pkg");
    expect(pkg.depth).toBe(0);
    expect(pkg.fileCount).toBe(2);
    const util = pkg.children[0] as TreeDirNode;
    expect(util.name).toBe("util");
    expect(util.depth).toBe(1);
    // errors/ sorts before sets/
    expect((util.children[0] as TreeDirNode).name).toBe("errors");
    expect((util.children[1] as TreeDirNode).name).toBe("sets");
  });

  it("sorts directories before files within a dir", () => {
    const tree = buildFileTree([
      mf(1, "root/zeta.go"),
      mf(2, "root/sub/inner.go"),
    ]);
    const root = tree[0] as TreeDirNode;
    expect(root.children[0]?.type).toBe("dir"); // sub/
    expect(root.children[1]?.type).toBe("file"); // zeta.go
  });

  it("sorts files by manifest order, then name", () => {
    const tree = buildFileTree([
      mf(3, "d/c.go"),
      mf(1, "d/a.go"),
      mf(2, "d/b.go"),
    ]);
    const d = tree[0] as TreeDirNode;
    const names = d.children.map((c) => (c as TreeFileNode).name);
    expect(names).toEqual(["a.go", "b.go", "c.go"]);
  });

  it("handles a single root-level file", () => {
    const tree = buildFileTree([mf(1, "main.go")]);
    expect(tree).toHaveLength(1);
    expect(tree[0]?.type).toBe("file");
    expect((tree[0] as TreeFileNode).name).toBe("main.go");
  });

  it("computes recursive fileCount on directories", () => {
    const tree = buildFileTree([
      mf(1, "a/b/c/one.go"),
      mf(2, "a/b/two.go"),
      mf(3, "a/three.go"),
    ]);
    const a = tree[0] as TreeDirNode;
    expect(a.fileCount).toBe(3);
    const b = a.children.find(
      (n) => n.type === "dir" && n.name === "b",
    ) as TreeDirNode;
    expect(b.fileCount).toBe(2);
  });
});
