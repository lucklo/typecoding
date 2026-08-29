// SPDX-License-Identifier: AGPL-3.0-only
/**
 * Extractor registry (spec §3): `INTEL_TOOLS[lang] = { precise?, fallback? }`.
 *
 * The BASE registers nothing — each prototype adds its row here, e.g.
 *
 *   import { createScipExtractor } from "./scip";
 *   import { scipGoAdapter } from "./adapters/scip-go";
 *   registerIntelTool("go", "precise", createScipExtractor(scipGoAdapter));
 *
 *   import { treesitterExtractor } from "./treesitter";
 *   registerIntelTool("go", "fallback", treesitterExtractor);
 *
 * `selectExtractor` implements the --intel modes: `precise`/`fallback` demand
 * that tier (and throw when missing), `auto` prefers precise if its probe()
 * succeeds and falls back (loudly) otherwise. build-codebases records the
 * chosen tier in index.intel.tier and the probe string in every sidecar.
 */
import type { LanguageId } from "../languages";
import { scipGoExtractor } from "./adapters/scip-go";
import { scipPythonExtractor } from "./adapters/scip-python";
import { createTreesitterExtractor } from "./treesitter";
import type { IntelExtractor, IntelMode, IntelTools } from "./types";

export const INTEL_TOOLS: IntelTools = {};

export function registerIntelTool(
  language: LanguageId,
  tier: "precise" | "fallback",
  extractor: IntelExtractor,
): void {
  const row = INTEL_TOOLS[language] ?? {};
  row[tier] = extractor;
  INTEL_TOOLS[language] = row;
}

// P-go: scip-go over the clone + GOROOT/src + GOMODCACHE (adapters/scip-go.ts)
registerIntelTool("go", "precise", scipGoExtractor);
// P-py: scip-python (precise) for Python — see adapters/scip-python.ts.
registerIntelTool("python", "precise", scipPythonExtractor);

// P-fb (v3): the tree-sitter fallback tier for EVERY catalog language, so a
// failed or unbuilt precise tier can never ship an empty sidecar. Go, Python
// and Zig keep their hand-tuned branches in treesitter.ts; the other ten
// grammars are driven by treesitter-profiles.ts. `auto` picks this tier
// whenever no precise extractor is registered (or its probe fails).
const FALLBACK_LANGUAGES: readonly LanguageId[] = [
  "c",
  "cpp",
  "csharp",
  "go",
  "java",
  "javascript",
  "kotlin",
  "php",
  "python",
  "rust",
  "swift",
  "typescript",
  "zig",
];
for (const lang of FALLBACK_LANGUAGES) {
  registerIntelTool(lang, "fallback", createTreesitterExtractor(lang));
}

export type SelectedExtractor = {
  extractor: IntelExtractor;
  /** exact tool string from probe() */
  tool: string;
};

/**
 * Pick + probe the extractor for a language under `mode`. Returns undefined
 * only for `off`. Throws with a clear message when the requested tier is not
 * registered or its tools are missing (auto: only when NEITHER tier works).
 */
export async function selectExtractor(
  language: LanguageId,
  mode: IntelMode,
  log: (s: string) => void,
): Promise<SelectedExtractor | undefined> {
  if (mode === "off") {
    return undefined;
  }
  const row = INTEL_TOOLS[language] ?? {};
  const tryTier = async (
    tier: "precise" | "fallback",
  ): Promise<SelectedExtractor | Error> => {
    const extractor = row[tier];
    if (extractor === undefined) {
      return new Error(
        `no ${tier} intel extractor registered for '${language}'`,
      );
    }
    try {
      const tool = await extractor.probe();
      return { extractor, tool };
    } catch (e) {
      return e instanceof Error ? e : new Error(String(e));
    }
  };
  if (mode === "precise" || mode === "fallback") {
    const r = await tryTier(mode);
    if (r instanceof Error) {
      throw r;
    }
    return r;
  }
  const precise = await tryTier("precise");
  if (!(precise instanceof Error)) {
    return precise;
  }
  log(
    `intel: precise tier unavailable for ${language} (${precise.message}) — trying fallback`,
  );
  const fallback = await tryTier("fallback");
  if (fallback instanceof Error) {
    throw new Error(
      `intel=auto: no usable extractor for '${language}' (precise: ${precise.message}; fallback: ${fallback.message})`,
    );
  }
  return fallback;
}

export type { IntelExtractor, IntelMode, IntelTools } from "./types";
