// SPDX-License-Identifier: AGPL-3.0-only
/**
 * Extractor registry (spec §3): `INTEL_TOOLS[lang] = { precise?, fallback? }`.
 *
 * v3: every catalog language has a PRECISE row (its `lang/<language>/`
 * source-set adapter) and a FALLBACK row (the tree-sitter tier). A row is
 * added here and nowhere else, e.g.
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
import { ccIntelExtractor } from "./lang/cc";
import { csharpRoslynExtractor } from "./lang/csharp";
import { goIntelExtractor } from "./lang/go";
import { javaIntelExtractor } from "./lang/java";
import { kotlinIntelExtractor } from "./lang/kotlin";
import { phpIntelExtractor } from "./lang/php/phpintel";
import { pythonExtractor } from "./lang/python/index";
import { rustIntelExtractor } from "./lang/rust";
import { swiftIntelExtractor } from "./lang/swift";
import { tsApiExtractor } from "./lang/typescript/adapter";
import { zigIntelExtractor } from "./lang/zig";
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

/* ---------------------- precise tier, by language id --------------------- */
/* One v3 source-set adapter per language, under `lang/<language>/`. Two of
 * them serve two ids each: lang/cc covers c + cpp, lang/typescript covers
 * typescript + javascript. */

// v3 c + cpp: ONE source-set adapter for both languages (lang/cc — libclang
// through the pinned clang python bindings, one TU per compile command +
// synthesised commands; stdlib records from the committed stdlib table).
registerIntelTool("c", "precise", ccIntelExtractor);
registerIntelTool("cpp", "precise", ccIntelExtractor);
// v3 csharp: Roslyn through the csintel program — see lang/csharp/index.ts.
registerIntelTool("csharp", "precise", csharpRoslynExtractor);
// v3 go: the gointel source set (lang/go — go/packages + go/types over the
// clone with deps; fixed GOOS passes; pinned by lang/go/tools.lock.json).
// The round-1 scip-go pipeline stays as the documented repo-level fallback:
// INTEL_GO_ENGINE=scip-go selects it.
registerIntelTool(
  "go",
  "precise",
  process.env["INTEL_GO_ENGINE"] === "scip-go"
    ? scipGoExtractor
    : goIntelExtractor,
);
// v3 java: javaintel — a JavacTask on the pinned Temurin JDK over each Maven
// module with its printed classpath; stdlib/external docs from src.zip and
// -sources.jar (lang/java/index.ts).
registerIntelTool("java", "precise", javaIntelExtractor);
// v3 kotlin: kintel — Kotlin Analysis API (K2) standalone over the locked JVM
// compilations of the clone + dependency -sources.jar KDoc (lang/kotlin/).
registerIntelTool("kotlin", "precise", kotlinIntelExtractor);
// v3 php: PHPStan 2.2.9 + IntelRule.php (lang/php/) — phpstorm-stubs for the
// stdlib, Composer vendor/ for externals, phpdoc-parser for per-param docs.
registerIntelTool("php", "precise", phpIntelExtractor);
// v3 python: the python source set (scip-python occurrences + griffe structure
// + pyright hover for locals + a pinned interpreter) — lang/python/index.ts.
// The round-1 adapters/scip-python.ts is gone with it.
registerIntelTool("python", "precise", pythonExtractor);
// v3 rust: rust-analyzer scip + rustdoc JSON + cargo metadata (lang/rust/).
registerIntelTool("rust", "precise", rustIntelExtractor);
// v3 swift: the Swift toolchain source set (symbol graphs + sourcekit-lsp +
// SwiftPM metadata) — lang/swift/{swiftintel.ts,deps.sh,tools.lock.json}.
registerIntelTool("swift", "precise", swiftIntelExtractor);
// v3 typescript + javascript: the pinned TypeScript compiler API
// (lang/typescript/tsintel.mjs) for both ids — a "javascript" repo is
// JSDoc-typed JS the same compiler reads.
registerIntelTool("typescript", "precise", tsApiExtractor);
registerIntelTool("javascript", "precise", tsApiExtractor);
// v3 zig: the zigintel source set (lang/zig — zls headless per pinned zig +
// tree-sitter-zig at definition sites + build.zig.zon; lang/zig/tools.lock.json).
registerIntelTool("zig", "precise", zigIntelExtractor);

/* ------------------------------ fallback tier ---------------------------- */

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
