// SPDX-License-Identifier: AGPL-3.0-only
/**
 * Bundle-candidate generator.
 *
 * Analyzes a codebase's REAL source (import graph + clustering, see
 * codebases/import-graph.ts and codebases/cluster.ts) and writes
 * curation/<lang>/<slug>/bundles.candidates.json — the machine evidence an
 * editorial pass (deploy/draft-bundles.workflow.js) turns into the committed
 * curation bundles.json. The candidates file is gitignored (regenerable) and
 * byte-deterministic: no timestamps, no randomness, sorted iteration only.
 *
 * Usage (from repo root):
 *   pnpm --filter @monkeytype/frontend generate-bundles <lang> <slug> [<inputDir>]
 *
 * <lang>/<slug> must exist in curation/sources.json. inputDir defaults to
 * <repo>/codebase/<slug> and MUST be a populated clone — unlike the corpus
 * build there is no sample fallback (candidates from sample input would be
 * meaningless).
 */
import { execFileSync } from "node:child_process";
import { existsSync } from "node:fs";
import { mkdir, readFile, stat, writeFile } from "node:fs/promises";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { loadBundles } from "./codebases/bundles";
import {
  analyzeFiles,
  loadAux,
  resolveEdges,
  type FileFacts,
} from "./codebases/import-graph";
import {
  attachTests,
  buildClusters,
  degreeMaps,
  isEntrypointPath,
  matchExisting,
  orderCluster,
  rankClusters,
} from "./codebases/cluster";
import { loadCategories, resolveCategory } from "./codebases/categories";
import { MAX_FILE_BYTES, type LanguageId } from "./codebases/languages";
import {
  isPermissiveLicense,
  loadSources,
  resolveCodebase,
} from "./codebases/sources";
import { walkFiles } from "./codebases/walk";

const scriptDir = dirname(fileURLToPath(import.meta.url));
const frontendDir = resolve(scriptDir, "..");
const repoRoot = resolve(frontendDir, "..");
const SOURCES_PATH = join(repoRoot, "curation", "sources.json");

/** Cap on the evidence edges emitted per cluster (reviewer signal, not data). */
const TOP_EDGES = 30;
/** README excerpt cap — enough context without bloating the candidates file. */
const README_EXCERPT_CHARS = 4000;

/** HEAD sha of the clone (via git; falls back to the pinned catalog sha). */
function readCommit(inputDir: string): string | undefined {
  try {
    return execFileSync("git", ["-C", inputDir, "rev-parse", "HEAD"], {
      encoding: "utf8",
    }).trim();
  } catch {
    return undefined;
  }
}

/** First ~4000 chars of the repo's README (any common name), or "". */
async function readmeExcerpt(inputDir: string): Promise<string> {
  for (const name of [
    "README.md",
    "README.rst",
    "README.markdown",
    "README.txt",
    "README",
    "readme.md",
  ]) {
    const p = join(inputDir, name);
    if (!existsSync(p)) continue;
    try {
      return (await readFile(p, "utf8")).slice(0, README_EXCERPT_CHARS);
    } catch {
      return "";
    }
  }
  return "";
}

function pad2(n: number): string {
  return String(n).padStart(2, "0");
}

/** kebab slug of a cluster's dominant directory, for readable candidate ids. */
function dominantDirSlug(files: string[]): string {
  const counts = new Map<string, number>();
  for (const p of files) {
    const dir = p.split("/").slice(0, -1).join("/");
    counts.set(dir, (counts.get(dir) ?? 0) + 1);
  }
  const dominant = [...counts.entries()].sort(
    (a, b) => b[1] - a[1] || (a[0] < b[0] ? -1 : 1),
  )[0]?.[0];
  const slug = (dominant ?? "")
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, "-")
    .replace(/^-+|-+$/g, "");
  return slug === "" ? "root" : slug.split("-").slice(-3).join("-");
}

async function main(): Promise<void> {
  const langId = process.argv[2] as LanguageId | undefined;
  const slug = process.argv[3];
  if (langId === undefined || slug === undefined) {
    throw new Error("usage: generate-bundles <lang> <slug> [<inputDir>]");
  }
  const sources = await loadSources(SOURCES_PATH);
  const codebase = resolveCodebase(sources, langId, slug);

  // Same license gate as the corpus build: candidates name real file paths,
  // so never analyze a source that could not be ingested anyway.
  if (!isPermissiveLicense(codebase.license, sources.allowedLicenses)) {
    throw new Error(
      `refusing to analyze ${codebase.repo}: license '${codebase.license}' is ` +
        `not on the permissive allowlist (${sources.allowedLicenses.join(", ")})`,
    );
  }

  const curationDir = join(repoRoot, "curation", langId, slug);
  const inputDir = resolve(process.argv[4] ?? join(repoRoot, "codebase", slug));
  if (!existsSync(inputDir)) {
    throw new Error(
      [
        `generate-bundles needs a populated clone at ${inputDir}.`,
        `To fetch ${codebase.repo}:`,
        `  mkdir -p ${dirname(inputDir)}`,
        `  git clone --depth 1 --revision ${codebase.commit ?? "<commit>"} \\`,
        `    ${codebase.url} ${inputDir}`,
        "Then re-run this script.",
      ].join("\n"),
    );
  }
  const commit = readCommit(inputDir) ?? codebase.commit ?? "HEAD";

  // Same selection + categorization as the corpus build: candidates only ever
  // reference files that would actually be ingested (core + tests tiers).
  const rules = await loadCategories(curationDir);
  const core: string[] = [];
  const tests: string[] = [];
  for (const rel of await walkFiles(inputDir, langId)) {
    const cat = resolveCategory(rel, langId, rules);
    if (cat === "others" || cat === "excluded") continue;
    const { size } = await stat(join(inputDir, rel));
    if (size > MAX_FILE_BYTES) continue; // the build skips these too
    (cat === "tests" ? tests : core).push(rel);
  }
  if (core.length < 3) {
    throw new Error(
      `only ${core.length} core file(s) for ${langId}/${slug} — nothing to bundle`,
    );
  }

  const facts = await analyzeFiles(langId, [...core, ...tests], async (rel) =>
    readFile(join(inputDir, rel), "utf8"),
  );
  const aux = await loadAux(langId, inputDir);
  // Edges + clusters over CORE only; tests re-attach by naming convention.
  const coreFacts = new Map<string, FileFacts>();
  for (const p of core) {
    const f = facts.get(p);
    if (f !== undefined) coreFacts.set(p, f);
  }
  const edges = resolveEdges(langId, coreFacts, aux);
  const estTokens = new Map<string, number>();
  for (const [p, f] of coreFacts) estTokens.set(p, f.estTokens);

  const clusters = buildClusters([...coreFacts.keys()], edges, estTokens);
  const ranked = rankClusters(clusters, edges);
  const { inDeg, outDeg } = degreeMaps([...coreFacts.keys()], edges);
  const existing = await loadBundles(curationDir);
  const existingFiles = (existing?.bundles ?? []).map((b) => ({
    id: b.id,
    files: b.files,
  }));

  const candidateIds: string[] = [];
  const outClusters = ranked.map((cluster, i) => {
    const ordered = attachTests(
      langId,
      orderCluster(cluster.files, edges),
      tests,
    );
    const candidateId = `cand-${pad2(i + 1)}-${dominantDirSlug(cluster.files)}`;
    candidateIds[i] = candidateId;
    const inCluster = new Set(cluster.files);
    const topEdges = edges
      .filter((e) => inCluster.has(e.from) && inCluster.has(e.to))
      .sort(
        (a, b) =>
          b.weight - a.weight ||
          (a.from < b.from ? -1 : a.from > b.from ? 1 : a.to < b.to ? -1 : 1),
      )
      .slice(0, TOP_EDGES);
    const dirs = [
      ...new Set(ordered.map((p) => p.split("/").slice(0, -1).join("/"))),
    ].sort();
    const existingId = matchExisting(ordered, existingFiles);
    return {
      candidateId,
      ...(existingId === undefined ? {} : { existingId }),
      score: cluster.score,
      // buildsOn indexes resolved to candidate ids for reviewer readability
      buildsOn: cluster.buildsOn.map(
        (j) => candidateIds[j] ?? `cand-${pad2(j + 1)}`,
      ),
      files: ordered.map((p) => {
        const f = facts.get(p);
        return {
          path: p,
          isTest: !coreFacts.has(p),
          estTokens: f?.estTokens ?? 0,
          lines: f?.lines ?? 0,
          inDeg: Math.round(inDeg.get(p) ?? 0),
          outDeg: Math.round(outDeg.get(p) ?? 0),
          entrypoint: isEntrypointPath(p),
        };
      }),
      evidence: { dirs, topEdges },
    };
  });

  const doc = {
    version: 1,
    language: langId,
    codebase: slug,
    commit,
    coreFileCount: core.length,
    readmeExcerpt: await readmeExcerpt(inputDir),
    clusters: outClusters,
  };
  await mkdir(curationDir, { recursive: true });
  const outPath = join(curationDir, "bundles.candidates.json");
  await writeFile(outPath, `${JSON.stringify(doc, null, 2)}\n`);

  console.log(
    `Wrote ${outClusters.length} cluster candidate(s) over ${core.length} core / ` +
      `${tests.length} test files (${edges.length} edges) to ${outPath} @ ${commit}`,
  );
}

main().catch((e: unknown) => {
  console.error(e);
  process.exit(1);
});
