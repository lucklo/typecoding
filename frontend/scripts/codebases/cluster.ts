// SPDX-License-Identifier: AGPL-3.0-only
/**
 * Deterministic clustering of a codebase's import graph into bundle
 * CANDIDATES (generate-bundles.ts). Pure functions over the edges produced by
 * import-graph.ts — no I/O, no randomness, sorted iteration everywhere, so a
 * given graph always yields byte-identical candidates.
 *
 * Pipeline: buildClusters (seed + greedy growth + merge/drop) -> rankClusters
 * (relevancy order + buildsOn chaining) -> orderCluster (dependencies-first
 * topological order) -> attachTests (tests directly after their source) ->
 * matchExisting (stable-id hints against committed bundles).
 */
import { type FileEdge } from "./import-graph";
import { type LanguageId } from "./languages";

/** Cluster growth budgets: candidate bundles stay reviewable and typeable. */
const MIN_CLUSTER_FILES = 4;
const MAX_CLUSTER_FILES = 20;
const MIN_CLUSTER_TOKENS = 8_000;
const MAX_CLUSTER_TOKENS = 80_000;
/** Runaway bound on cluster count (not an editorial cap — see buildClusters). */
const MAX_TARGET_CLUSTERS = 150;
/**
 * Once satisfied (>= min budget) a cluster only absorbs STRONGLY connected
 * files: two edges, or an import (3) plus a symbol ref. A single import isn't
 * enough — with a weaker bar every cluster balloons to MAX_CLUSTER_FILES and
 * swallows neighboring subsystems (ripgrep's matcher+printer+regex crates
 * merged into one grab-bag under the old threshold of 1).
 */
const MIN_GROWTH_WEIGHT = 4;
/** Files of core code one cluster should roughly cover (drives the target
 *  alongside TOKENS_PER_CLUSTER — compact codebases with many small files
 *  undershoot badly on a token-only target). */
const FILES_PER_CLUSTER = 12;
/** Clusters overlapping by more than this path-Jaccard are merged. */
const MERGE_JACCARD = 0.6;
/** Clusters smaller than this many files are dropped (no flow to teach). */
const MIN_KEPT_FILES = 3;
/** Tokens of core code one cluster should roughly cover (drives the target). */
const TOKENS_PER_CLUSTER = 60_000;
/** Score bonus for each entrypoint-looking file in a cluster. */
const ENTRYPOINT_BONUS = 10;
/** Minimum inter-cluster edge weight for a `buildsOn` relation. */
const BUILDS_ON_MIN_WEIGHT = 3;

/** Basenames (sans extension) that usually mark a program/module entrypoint. */
const ENTRYPOINT_STEMS = new Set([
  "main",
  "index",
  "app",
  "cli",
  "server",
  "lib",
  "mod",
  "core",
  "program",
]);

function stemOf(path: string): string {
  const base = path.split("/").pop() ?? path;
  const dot = base.lastIndexOf(".");
  return (dot <= 0 ? base : base.slice(0, dot)).toLowerCase();
}

/** Path-heuristic: does this file look like a program/module entrypoint? */
export function isEntrypointPath(path: string): boolean {
  return ENTRYPOINT_STEMS.has(stemOf(path));
}

/** Weighted degree per file (in + out separately), restricted to `files`. */
export function degreeMaps(
  files: string[],
  edges: FileEdge[],
): { inDeg: Map<string, number>; outDeg: Map<string, number> } {
  const set = new Set(files);
  const inDeg = new Map<string, number>();
  const outDeg = new Map<string, number>();
  for (const e of edges) {
    if (!set.has(e.from) || !set.has(e.to)) continue;
    outDeg.set(e.from, (outDeg.get(e.from) ?? 0) + e.weight);
    inDeg.set(e.to, (inDeg.get(e.to) ?? 0) + e.weight);
  }
  return { inDeg, outDeg };
}

/** The top-level module dir a file belongs to (seeding key). Common wrapper
 *  dirs (src/, pkg/, …) descend one level so "src" isn't one giant module. */
const WRAPPER_DIRS = new Set([
  "src",
  "lib",
  "pkg",
  "internal",
  "sources",
  "packages",
  "crates",
  "app",
]);

function topModuleDir(path: string): string {
  const parts = path.split("/");
  if (parts.length < 2) return "";
  const first = parts[0] ?? "";
  if (WRAPPER_DIRS.has(first.toLowerCase()) && parts.length > 2) {
    return `${first}/${parts[1]}`;
  }
  return first;
}

function jaccard(a: Set<string>, b: Set<string>): number {
  let inter = 0;
  for (const x of a) if (b.has(x)) inter++;
  const union = a.size + b.size - inter;
  return union === 0 ? 0 : inter / union;
}

/**
 * Grow clusters over the core-file import graph:
 *  - one seed per top-level module dir (highest degree + entrypoint bonus);
 *  - greedy growth by strongest total edge weight into the cluster, within
 *    the file/token budgets;
 *  - hub files (weighted in-degree >= P90) may join multiple clusters, all
 *    other files belong to at most one;
 *  - near-duplicate clusters (Jaccard > 0.6) merged, tiny ones dropped;
 *  - seeding runs in ROUNDS (one cluster per dir per round) so rich module
 *    dirs yield several flows on monorepo-scale projects;
 *  - at most `clamp(3, coreTokens/60k, MAX_TARGET_CLUSTERS)` clusters,
 *    strongest first — the count scales with project size by design.
 *
 * Returns clusters as sorted file lists (ordering is orderCluster's job).
 */
export function buildClusters(
  files: string[],
  edges: FileEdge[],
  estTokens: Map<string, number>,
): string[][] {
  const sorted = [...files].sort();
  const fileSet = new Set(sorted);
  const { inDeg, outDeg } = degreeMaps(sorted, edges);
  const tokensOf = (p: string): number => estTokens.get(p) ?? 0;
  const coreTokens = sorted.reduce((n, p) => n + tokensOf(p), 0);
  // Scales with project size — kubernetes-class cores legitimately decompose
  // into dozens of flows (the sidebar paginates, the schema allows up to 200).
  // MAX_TARGET_CLUSTERS is only a runaway bound, not an editorial cap. Both
  // tokens AND file count drive it: ripgrep's compact ~10-crate core is only
  // ~3 clusters' worth of tokens but plainly more flows than that.
  const target = Math.min(
    MAX_TARGET_CLUSTERS,
    Math.max(
      3,
      Math.round(coreTokens / TOKENS_PER_CLUSTER),
      Math.round(sorted.length / FILES_PER_CLUSTER),
    ),
  );

  // Hubs: files in the top decile of weighted in-degree may be shared — but
  // only when the distribution is genuinely skewed (p90 above the median).
  // With near-uniform degrees "everything is a hub", nothing is ever taken,
  // and repeated seeding rounds would just re-grow the same region.
  const inDegrees = sorted.map((p) => inDeg.get(p) ?? 0).sort((a, b) => a - b);
  const p90 =
    inDegrees[Math.max(0, Math.ceil(inDegrees.length * 0.9) - 1)] ?? 0;
  const p50 =
    inDegrees[Math.max(0, Math.ceil(inDegrees.length * 0.5) - 1)] ?? 0;
  const isHub = (p: string): boolean => p90 > p50 && (inDeg.get(p) ?? 0) >= p90;

  // Adjacency (symmetric weights) for greedy growth.
  const adj = new Map<string, Map<string, number>>();
  const link = (a: string, b: string, w: number): void => {
    let m = adj.get(a);
    if (m === undefined) {
      m = new Map();
      adj.set(a, m);
    }
    m.set(b, (m.get(b) ?? 0) + w);
  };
  for (const e of edges) {
    if (!fileSet.has(e.from) || !fileSet.has(e.to)) continue;
    link(e.from, e.to, e.weight);
    link(e.to, e.from, e.weight);
  }

  const score = (p: string): number =>
    (inDeg.get(p) ?? 0) +
    (outDeg.get(p) ?? 0) +
    (isEntrypointPath(p) ? ENTRYPOINT_BONUS : 0);

  // One seed per top-level module dir; richest (most tokens) dirs first.
  const byDir = new Map<string, string[]>();
  for (const p of sorted) {
    const d = topModuleDir(p);
    const arr = byDir.get(d);
    if (arr === undefined) byDir.set(d, [p]);
    else arr.push(p);
  }
  const dirOrder = [...byDir.keys()].sort((a, b) => {
    const ta = (byDir.get(a) ?? []).reduce((n, p) => n + tokensOf(p), 0);
    const tb = (byDir.get(b) ?? []).reduce((n, p) => n + tokensOf(p), 0);
    return tb - ta || (a < b ? -1 : a > b ? 1 : 0);
  });

  const taken = new Set<string>();
  // Every file seeds at most once across rounds — without this, an un-taken
  // hub file would re-seed its dir forever and the round loop never ends.
  const seeded = new Set<string>();
  // Files already in ANY cluster (hubs included). Seeds must come from OUTSIDE
  // this set: seeding on a shared hub would grow a near-duplicate of an
  // existing cluster that the merge step collapses away — a wasted round.
  const covered = new Set<string>();
  const clusters: Set<string>[] = [];

  // Greedy growth from a seed by strongest total edge weight into the cluster,
  // within the file/token budgets. Marks grown non-hub members as taken.
  const growFrom = (seed: string): Set<string> => {
    const cluster = new Set<string>([seed]);
    if (!isHub(seed)) taken.add(seed);
    let tokens = tokensOf(seed);
    for (;;) {
      if (cluster.size >= MAX_CLUSTER_FILES || tokens >= MAX_CLUSTER_TOKENS) {
        break;
      }
      // strongest connection into the current cluster, ties by path
      let best: string | undefined;
      let bestW = 0;
      const weightTo = new Map<string, number>();
      for (const member of [...cluster].sort()) {
        for (const [n, w] of adj.get(member) ?? []) {
          if (cluster.has(n) || (taken.has(n) && !isHub(n))) continue;
          weightTo.set(n, (weightTo.get(n) ?? 0) + w);
        }
      }
      for (const n of [...weightTo.keys()].sort()) {
        const w = weightTo.get(n) ?? 0;
        if (w > bestW) {
          bestW = w;
          best = n;
        }
      }
      if (best === undefined) break;
      const satisfied =
        cluster.size >= MIN_CLUSTER_FILES && tokens >= MIN_CLUSTER_TOKENS;
      if (satisfied && bestW < MIN_GROWTH_WEIGHT) break;
      cluster.add(best);
      if (!isHub(best)) taken.add(best);
      tokens += tokensOf(best);
    }
    return cluster;
  };

  // MULTIPLE seeding rounds: one cluster per module dir per round. A single
  // pass would strand most of a rich dir (kubernetes's pkg/kubelet is hundreds
  // of files but one cluster caps at MAX_CLUSTER_FILES) — repeated rounds let
  // big dirs yield several flows until the token-derived target is met or no
  // dir can seed a fresh cluster.
  rounds: for (;;) {
    let seededThisRound = false;
    for (const dir of dirOrder) {
      if (clusters.length >= target) break rounds;
      const candidates = (byDir.get(dir) ?? []).filter(
        (p) => !covered.has(p) && !seeded.has(p),
      );
      if (candidates.length === 0) continue;
      const seed = candidates.reduce((best, p) =>
        score(p) > score(best) || (score(p) === score(best) && p < best)
          ? p
          : best,
      );
      seeded.add(seed);
      const cluster = growFrom(seed);
      clusters.push(cluster);
      for (const p of cluster) covered.add(p);
      seededThisRound = true;
    }
    if (!seededThisRound) break;
  }

  // Merge near-duplicates (hub sharing can make two seeds converge).
  let merged = true;
  while (merged) {
    merged = false;
    outer: for (let i = 0; i < clusters.length; i++) {
      for (let j = i + 1; j < clusters.length; j++) {
        const a = clusters[i];
        const b = clusters[j];
        if (a === undefined || b === undefined) continue;
        if (jaccard(a, b) > MERGE_JACCARD) {
          for (const p of b) a.add(p);
          clusters.splice(j, 1);
          merged = true;
          break outer;
        }
      }
    }
  }

  const kept = clusters
    .filter((c) => c.size >= MIN_KEPT_FILES)
    .map((c) => [...c].sort());
  // strongest clusters first; cap at the token-derived target count
  kept.sort((a, b) => {
    const sa = a.reduce((n, p) => n + score(p), 0);
    const sb = b.reduce((n, p) => n + score(p), 0);
    return sb - sa || (a.join() < b.join() ? -1 : a.join() > b.join() ? 1 : 0);
  });
  return kept.slice(0, target);
}

/**
 * Order a cluster's files dependencies-FIRST (an edge a->b means a imports b,
 * so b precedes a): Kahn's algorithm over the in-cluster graph, ready set
 * consumed in path order; cycles broken by smallest remaining in-cluster
 * in-degree, then path.
 */
export function orderCluster(files: string[], edges: FileEdge[]): string[] {
  const set = new Set(files);
  // deps[a] = files a imports (must come before a); wants[b] = importers of b
  const deps = new Map<string, Set<string>>();
  const wants = new Map<string, Set<string>>();
  for (const p of files) {
    deps.set(p, new Set());
    wants.set(p, new Set());
  }
  for (const e of edges) {
    if (!set.has(e.from) || !set.has(e.to) || e.from === e.to) continue;
    deps.get(e.from)?.add(e.to);
    wants.get(e.to)?.add(e.from);
  }

  const remaining = new Set([...files].sort());
  const out: string[] = [];
  while (remaining.size > 0) {
    let pick: string | undefined;
    // ready = every dependency already emitted; first in path order
    for (const p of remaining) {
      const d = deps.get(p) ?? new Set();
      let ready = true;
      for (const dep of d) {
        if (remaining.has(dep)) {
          ready = false;
          break;
        }
      }
      if (ready) {
        pick = p;
        break;
      }
    }
    if (pick === undefined) {
      // cycle: break at the node with the fewest unmet dependencies, ties by path
      let bestUnmet = Infinity;
      for (const p of remaining) {
        let unmet = 0;
        for (const dep of deps.get(p) ?? []) {
          if (remaining.has(dep)) unmet++;
        }
        if (unmet < bestUnmet) {
          bestUnmet = unmet;
          pick = p;
        }
      }
    }
    if (pick === undefined) break; // unreachable; satisfies the type checker
    remaining.delete(pick);
    out.push(pick);
  }
  return out;
}

/* ------------------------------ test matching ----------------------------- */

/** Candidate SOURCE stems for a test file's stem, per naming convention:
 *  foo_test -> foo, test_foo -> foo, FooTest(s) -> Foo, foo.test/.spec -> foo. */
function sourceStemCandidates(stem: string): string[] {
  const out: string[] = [];
  const push = (s: string): void => {
    if (s !== "" && s !== stem && !out.includes(s)) out.push(s);
  };
  for (const suffix of ["_test", "_tests", ".test", ".spec", "test", "tests"]) {
    if (stem.toLowerCase().endsWith(suffix)) {
      push(stem.slice(0, -suffix.length).replace(/[._-]$/, ""));
    }
  }
  if (stem.toLowerCase().startsWith("test_")) push(stem.slice(5));
  return out;
}

/** Segments a parallel test tree adds (tests/foo_test.py <-> src/foo.py). */
const TEST_DIR_SEGMENTS = new Set(["test", "tests", "__tests__"]);

function rawStemOf(path: string): string {
  const base = path.split("/").pop() ?? path;
  const dot = base.lastIndexOf(".");
  return dot <= 0 ? base : base.slice(0, dot);
}

/**
 * Attach test files to an ORDERED core list: each matched test is inserted
 * directly after its source file; unmatched tests are excluded. Matching, in
 * order: same-dir stem match, parallel-tests-dir stem match (path with
 * test/tests/__tests__ segments removed), then a unique global stem match.
 * `_langId` is accepted for future per-language special cases (the stem
 * transforms already cover every catalogued language's convention).
 */
export function attachTests(
  _langId: LanguageId,
  ordered: string[],
  testFiles: string[],
): string[] {
  const byStemDir = new Map<string, string>(); // "<dir>|<stem>" -> core path
  const byStem = new Map<string, string[]>(); // stem -> core paths
  const strippedDir = (p: string): string =>
    p
      .split("/")
      .slice(0, -1)
      .filter((seg) => !TEST_DIR_SEGMENTS.has(seg.toLowerCase()))
      .join("/");
  for (const p of ordered) {
    const stem = rawStemOf(p).toLowerCase();
    byStemDir.set(`${strippedDir(p)}|${stem}`, p);
    const arr = byStem.get(stem);
    if (arr === undefined) byStem.set(stem, [p]);
    else arr.push(p);
  }

  const testsFor = new Map<string, string[]>();
  for (const t of [...testFiles].sort()) {
    const dir = strippedDir(t);
    let source: string | undefined;
    for (const cand of sourceStemCandidates(rawStemOf(t))) {
      const stem = cand.toLowerCase();
      source =
        byStemDir.get(`${dir}|${stem}`) ??
        ((byStem.get(stem)?.length ?? 0) === 1
          ? byStem.get(stem)?.[0]
          : undefined);
      if (source !== undefined) break;
    }
    if (source === undefined) continue; // unmatched — excluded from the bundle
    const arr = testsFor.get(source);
    if (arr === undefined) testsFor.set(source, [t]);
    else arr.push(t);
  }

  const out: string[] = [];
  for (const p of ordered) {
    out.push(p, ...(testsFor.get(p) ?? []));
  }
  return out;
}

/* -------------------------------- ranking --------------------------------- */

export type RankedCluster = {
  files: string[];
  score: number;
  /** indexes (into the returned array) of earlier clusters this builds on */
  buildsOn: number[];
};

/**
 * Order clusters by relevancy: the cluster holding the strongest entrypoint
 * first, then greedily the cluster sharing the most edge weight with the
 * union of everything placed before it (ties by score, then first file).
 * That shared-weight relation is also recorded as `buildsOn`.
 */
export function rankClusters(
  clusters: string[][],
  edges: FileEdge[],
): RankedCluster[] {
  const all = [...new Set(clusters.flat())];
  const { inDeg, outDeg } = degreeMaps(all, edges);
  const centrality = (p: string): number =>
    (inDeg.get(p) ?? 0) + (outDeg.get(p) ?? 0);
  const scoreOf = (files: string[]): number =>
    Math.round(
      files.reduce(
        (n, p) =>
          n + centrality(p) + (isEntrypointPath(p) ? ENTRYPOINT_BONUS : 0),
        0,
      ) * 1000,
    ) / 1000;

  /** total edge weight between a cluster and a set of already-placed files */
  const linkWeight = (files: string[], placed: Set<string>): number => {
    const set = new Set(files);
    let w = 0;
    for (const e of edges) {
      if (
        (set.has(e.from) && placed.has(e.to) && !set.has(e.to)) ||
        (set.has(e.to) && placed.has(e.from) && !set.has(e.from))
      ) {
        w += e.weight;
      }
    }
    return w;
  };

  const scored = clusters.map((files, i) => ({
    files,
    score: scoreOf(files),
    index: i,
  }));

  // first: the cluster containing the highest-centrality entrypoint file
  const entrypoints = all
    .filter(isEntrypointPath)
    .sort((a, b) => centrality(b) - centrality(a) || (a < b ? -1 : 1));
  const topEntry = entrypoints[0];
  let firstIdx = scored.findIndex(
    (c) => topEntry !== undefined && c.files.includes(topEntry),
  );
  if (firstIdx === -1) {
    firstIdx = scored.reduce(
      (best, c, i) => (c.score > (scored[best]?.score ?? 0) ? i : best),
      0,
    );
  }

  const remaining = [...scored];
  const first = remaining.splice(firstIdx, 1)[0];
  if (first === undefined) return [];
  const placedOrder = [first];
  const placedFiles = new Set(first.files);

  while (remaining.length > 0) {
    let pickAt = 0;
    let bestKey: [number, number, string] | undefined;
    for (let i = 0; i < remaining.length; i++) {
      const c = remaining[i];
      if (c === undefined) continue;
      const key: [number, number, string] = [
        linkWeight(c.files, placedFiles),
        c.score,
        c.files[0] ?? "",
      ];
      if (
        bestKey === undefined ||
        key[0] > bestKey[0] ||
        (key[0] === bestKey[0] &&
          (key[1] > bestKey[1] ||
            (key[1] === bestKey[1] && key[2] < bestKey[2])))
      ) {
        bestKey = key;
        pickAt = i;
      }
    }
    const picked = remaining.splice(pickAt, 1)[0];
    if (picked === undefined) break;
    placedOrder.push(picked);
    for (const p of picked.files) placedFiles.add(p);
  }

  // buildsOn: earlier placed clusters this one shares real edge weight with
  return placedOrder.map((c, i) => {
    const buildsOn: number[] = [];
    for (let j = 0; j < i; j++) {
      const earlier = placedOrder[j];
      if (earlier === undefined) continue;
      const w = linkWeight(c.files, new Set(earlier.files));
      if (w >= BUILDS_ON_MIN_WEIGHT) buildsOn.push(j);
    }
    return { files: c.files, score: c.score, buildsOn };
  });
}

/**
 * Stable-id hint: the committed bundle whose member paths overlap this
 * candidate's files with Jaccard >= 0.5 (best overlap wins, ties by id).
 */
export function matchExisting(
  files: string[],
  existing: Array<{ id: string; files: string[] }>,
): string | undefined {
  const set = new Set(files);
  let bestId: string | undefined;
  let bestJ = 0;
  // id-sorted + strict `>` means an overlap tie resolves to the smaller id
  for (const b of [...existing].sort((a, z) => (a.id < z.id ? -1 : 1))) {
    const j = jaccard(set, new Set(b.files));
    if (j >= 0.5 && j > bestJ) {
      bestJ = j;
      bestId = b.id;
    }
  }
  return bestId;
}
