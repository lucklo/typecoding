// SPDX-License-Identifier: AGPL-3.0-only
import {
  CodebaseBundlesSchema,
  CodebaseIndex,
  CodebaseIndexSchema,
  CodebaseManifest,
  CodebaseManifestSchema,
  CodebaseSpineSchema,
  CodeBundle,
  CodeFile,
  CodeFileIntelResolved,
  CodeFileIntelSchema,
  CodeFileSchema,
  CodeIntelShared,
  CodeIntelSharedSchema,
  CodebaseProgress,
  CodeCatalog,
  CodeCatalogSchema,
  isFileFinished,
  isTestFile,
} from "@monkeytype/schemas/codebases";
import { envConfig } from "virtual:env-config";

import { materialiseIntel } from "../test/code/context/shared";
import { memoizeAsync } from "../utils/json-data";

//pin implementation
const fetch = window.fetch;

const BASE = "/code_sequential";

function indexUrl(language: string, codebase: string): string {
  return `${BASE}/${language}/${codebase}/index.json`;
}
function spineUrl(language: string, codebase: string, spine: string): string {
  return `${BASE}/${language}/${codebase}/${spine}`;
}
function bundlesUrl(
  language: string,
  codebase: string,
  bundles: string,
): string {
  return `${BASE}/${language}/${codebase}/${bundles}`;
}
function fileUrl(language: string, codebase: string, fileId: string): string {
  return `${BASE}/${language}/${codebase}/files/${fileId}.json`;
}
function fileIntelUrl(
  language: string,
  codebase: string,
  fileId: string,
): string {
  return `${BASE}/${language}/${codebase}/files/${fileId}.intel.json`;
}
function intelSharedUrl(
  language: string,
  codebase: string,
  name: string,
): string {
  return `${BASE}/${language}/${codebase}/${name}`;
}
/**
 * Fetches + parses JSON from a URL. Mirrors utils/json-data.ts (content-type
 * guard, status check).
 */
async function fetchJsonRaw(url: string): Promise<{ data: unknown }> {
  if (!url) throw new Error("No URL");
  // All code JSON is cacheable (CDN-served): the catalog + index.json carry a
  // small browser max-age + near-infinite edge s-maxage, and spine + files are
  // content-hashed/immutable. The CDN absorbs reads; corpus updates are pushed
  // live by purging the CDN cache. So we use the browser HTTP cache normally.
  const res = await fetch(url);
  if (!res.ok) throw new Error(`${res.status} ${res.statusText}`);
  if (!res.headers.get("content-type")?.startsWith("application/json")) {
    throw new Error("Content is not JSON");
  }
  return { data: (await res.json()) as unknown };
}

/**
 * Loads the project-picker catalog (`code_catalog.json`): every catalogued
 * language + codebase with an `available` flag plus whole-codebase totals.
 * The CDN edge-caches `.json` for ~a year, so we bust the cache per build with a
 * `?v=<clientVersion>` query (clientVersion changes every build): each deploy
 * serves a fresh catalog with no CDN purge. Memoized for the page lifetime under
 * a single constant key (the catalog is global, not per-project).
 */
const getCatalog = memoizeAsync<string, [], CodeCatalog>(
  async () => {
    const { data } = await fetchJsonRaw(
      `/code_catalog.json?v=${envConfig.clientVersion}`,
    );
    return CodeCatalogSchema.parse(data);
  },
  () => "catalog",
);

/**
 * Loads + parses the `index.json` bootstrap for a codebase. Memoized separately
 * so getManifest and getBundles share one fetch of the (tiny, revalidated)
 * document instead of each re-requesting it.
 */
const getIndex = memoizeAsync<
  string,
  [language: string, codebase: string],
  CodebaseIndex
>(
  async (language, codebase) => {
    const { data } = await fetchJsonRaw(indexUrl(language, codebase));
    return CodebaseIndexSchema.parse(data);
  },
  (language, codebase) => `${language}/${codebase}`,
);

/**
 * Loads the codebase manifest. The served form is split for cacheability: a
 * tiny, revalidated `index.json` bootstrap that points at a content-hashed,
 * immutable `*.spine.json` (the file list). We fetch both and assemble the
 * in-memory {@link CodebaseManifest} the UI expects. Per-file token/line/chunk
 * counts are NOT in the spine (they live in `files/<id>.json`, read on open),
 * so they are 0 here — completion-% comes from saved progress and crediting
 * reads the opened file's own totals.
 */
const getManifest = memoizeAsync<
  string,
  [language: string, codebase: string],
  CodebaseManifest
>(
  async (language, codebase) => {
    const index = await getIndex(language, codebase);
    const { data: spineData } = await fetchJsonRaw(
      spineUrl(language, codebase, index.spine),
    );
    const spine = CodebaseSpineSchema.parse(spineData);
    return CodebaseManifestSchema.parse({
      language: index.language,
      codebase: index.codebase,
      repo: index.repo,
      commit: index.commit,
      license: index.license,
      totals: index.totals,
      files: spine.map((e) => ({
        order: e.order,
        fileId: e.fileId,
        path: e.path,
        tokens: 0,
        codeLines: 0,
        chunkCount: 0,
        tokenized: true,
        // Prefer the baked flag (present once the corpus is rebuilt); else derive
        // from the path so test-file filtering works on the current corpus too.
        isTest: e.isTest ?? isTestFile(index.language, e.path),
      })),
    });
  },
  (language, codebase) => `${language}/${codebase}`,
);

/**
 * Loads the curated bundles for a codebase: index.json's optional `bundles`
 * pointer names a content-hashed `*.bundles.json` (immutable, like the spine).
 * Bundles are an OPTIONAL layer — an absent pointer, a fetch failure or a parse
 * failure all resolve to [] silently, and the UI simply renders no bundle
 * affordances. Memoized like getManifest.
 */
const getBundles = memoizeAsync<
  string,
  [language: string, codebase: string],
  CodeBundle[]
>(
  async (language, codebase) => {
    try {
      const index = await getIndex(language, codebase);
      if (index.bundles === undefined) return [];
      const { data } = await fetchJsonRaw(
        bundlesUrl(language, codebase, index.bundles),
      );
      return CodebaseBundlesSchema.parse(data).bundles;
    } catch {
      return [];
    }
  },
  (language, codebase) => `${language}/${codebase}`,
);

const getFile = memoizeAsync<
  string,
  [language: string, codebase: string, fileId: string],
  CodeFile
>(
  async (language, codebase, fileId) => {
    const { data } = await fetchJsonRaw(fileUrl(language, codebase, fileId));
    return CodeFileSchema.parse(data);
  },
  (language, codebase, fileId) => `${language}/${codebase}/${fileId}`,
);

/**
 * Loads the per-file intel sidecar (`files/<fileId>.intel.json`) for the
 * context panel. An OPTIONAL layer like bundles: gated on `index.intel`
 * (absent → no request), and a 404 / fetch failure / parse failure all resolve
 * to `undefined` silently — the panel renders its "no metadata" state. In DEV
 * the index gate is skipped so a hand-authored sidecar can be served without
 * an index pointer (the sample corpus has none). Memoized like getFile.
 */
/**
 * v2 shared per-codebase symbol table (`index.intelShared` →
 * `<hash>.intel-shared.json`). Memoized per codebase; `undefined` silently
 * when the index has no pointer, or on 404/parse failure.
 */
const getIntelShared = memoizeAsync<
  string,
  [language: string, codebase: string],
  CodeIntelShared | undefined
>(
  async (language, codebase) => {
    try {
      const index = await getIndex(language, codebase);
      if (index.intelShared === undefined) return undefined;
      const { data } = await fetchJsonRaw(
        intelSharedUrl(language, codebase, index.intelShared),
      );
      return CodeIntelSharedSchema.parse(data);
    } catch {
      return undefined;
    }
  },
  (language, codebase) => `${language}/${codebase}`,
);

/**
 * Per-file intel sidecar, with every shared stub materialised (see
 * test/code/context/shared.ts). Memoized; `undefined` silently on 404/parse
 * failure. Gated on `index.intel` in production; in DEV a hand-authored
 * sidecar is served without an index pointer.
 */
const getFileIntel = memoizeAsync<
  string,
  [language: string, codebase: string, fileId: string],
  CodeFileIntelResolved | undefined
>(
  async (language, codebase, fileId) => {
    try {
      if (!import.meta.env.DEV) {
        const index = await getIndex(language, codebase);
        if (index.intel === undefined) return undefined;
      }
      const { data } = await fetchJsonRaw(
        fileIntelUrl(language, codebase, fileId),
      );
      const intel = CodeFileIntelSchema.parse(data);
      const shared = await getIntelShared(language, codebase);
      return materialiseIntel(intel, shared).intel;
    } catch {
      return undefined;
    }
  },
  (language, codebase, fileId) => `${language}/${codebase}/${fileId}`,
);

/**
 * The next unfinished, openable file in manifest order (logical progression),
 * or the first openable file if there is no progress. Files without a published
 * tokenized json (`tokenized === false`) are skipped — they appear in the tree
 * for navigation but cannot be typed yet. Test files are skipped too unless
 * `includeTests` is set (the `codeIncludeTestFiles` preference), so the default
 * sequence never auto-proposes tests. Finished = completed OR skip-finished:
 * a skip-finished file is never auto-served again (reopening it for the
 * upgrade retype is a manual act). Undefined if no openable file remains.
 */
function getNextFile(
  manifest: CodebaseManifest,
  progress?: CodebaseProgress,
  includeTests = false,
): CodebaseManifest["files"][number] | undefined {
  const ordered = [...manifest.files]
    .filter((f) => f.tokenized && (includeTests || f.isTest !== true))
    .sort((a, b) => a.order - b.order);
  if (ordered.length === 0) return undefined;
  if (progress === undefined) return ordered[0];
  return ordered.find((f) => !isFileFinished(progress.files[f.fileId]));
}

export {
  getCatalog,
  getManifest,
  getBundles,
  getFile,
  getFileIntel,
  getIntelShared,
  getNextFile,
};
