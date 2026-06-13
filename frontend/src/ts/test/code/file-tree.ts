// SPDX-License-Identifier: AGPL-3.0-only
/**
 * Pure helper: build a nested directory tree from the flat, path-bearing
 * manifest file list. The UI (CodeFileTree) renders this as a collapsible IDE
 * explorer. Kept Solid-free so it is unit-testable in isolation.
 */
import { CodebaseManifestFile } from "@monkeytype/schemas/codebases";

export type TreeFileNode = {
  type: "file";
  /** basename, e.g. "set.go" */
  name: string;
  /** full repo-relative path */
  path: string;
  file: CodebaseManifestFile;
};

export type TreeDirNode = {
  type: "dir";
  /** path segment, e.g. "sets" */
  name: string;
  /** path prefix up to and including this dir */
  path: string;
  children: TreeNode[];
  /** recursive count of files beneath this dir (for badges/heuristics) */
  fileCount: number;
  /** 0 for top-level dirs */
  depth: number;
};

export type TreeNode = TreeFileNode | TreeDirNode;

type MutableDir = {
  name: string;
  path: string;
  depth: number;
  dirs: Map<string, MutableDir>;
  files: TreeFileNode[];
};

/**
 * Build the tree: directories first (alphabetical), then files (by manifest
 * `order`, then name). `path` is split on "/"; the manifest is assumed already
 * language-scoped, so no extension filtering is done here.
 */
export function buildFileTree(files: CodebaseManifestFile[]): TreeNode[] {
  const root: MutableDir = {
    name: "",
    path: "",
    depth: -1,
    dirs: new Map(),
    files: [],
  };

  for (const file of files) {
    const parts = file.path.split("/");
    const fileName = parts.pop() ?? file.path;
    let cur = root;
    let prefix = "";
    for (const part of parts) {
      prefix = prefix === "" ? part : `${prefix}/${part}`;
      let next = cur.dirs.get(part);
      if (next === undefined) {
        next = {
          name: part,
          path: prefix,
          depth: cur.depth + 1,
          dirs: new Map(),
          files: [],
        };
        cur.dirs.set(part, next);
      }
      cur = next;
    }
    cur.files.push({ type: "file", name: fileName, path: file.path, file });
  }

  function finalize(dir: MutableDir): { nodes: TreeNode[]; count: number } {
    const dirNodes: TreeDirNode[] = [];
    let count = 0;
    const sortedDirs = [...dir.dirs.values()].sort((a, b) =>
      a.name.localeCompare(b.name),
    );
    for (const d of sortedDirs) {
      const { nodes, count: c } = finalize(d);
      dirNodes.push({
        type: "dir",
        name: d.name,
        path: d.path,
        children: nodes,
        fileCount: c,
        depth: d.depth,
      });
      count += c;
    }
    const fileNodes = [...dir.files].sort(
      (a, b) => a.file.order - b.file.order || a.name.localeCompare(b.name),
    );
    count += fileNodes.length;
    return { nodes: [...dirNodes, ...fileNodes], count };
  }

  return finalize(root).nodes;
}
