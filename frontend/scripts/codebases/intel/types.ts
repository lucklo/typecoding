// SPDX-License-Identifier: AGPL-3.0-only
/**
 * Build-side intermediate for the intel sidecar (spec §2).
 *
 * Every extractor (SCIP importer, LSP-driven, tree-sitter fallback) produces
 * `IntelFileRecords` keyed by repo-relative path; `join.ts` turns them into the
 * served `files/<fileId>.intel.json` using the SAME chunk coordinates the build
 * just produced. Extractors never see chunks; the join never sees the indexer.
 *
 * Coordinates: `line` is a 0-based source line, `col`/`length` are UTF-16 code
 * units (web-tree-sitter / JS-string units — the tokenizer's own unit, see
 * tokenize.ts header). Indexers that report UTF-8 byte or UTF-32 columns must
 * convert before emitting (scip.ts does this per document).
 */
import type {
  CodeIntelDef,
  CodeIntelRole,
  CodeIntelSymbol,
  CodeIntelTier,
} from "@monkeytype/schemas/codebases";
import type { LanguageId } from "../languages";

/** A symbol as the extractor knows it: served coordinates of a corpus
 *  definition (fileId/chunkIndex/lineIndex) are filled in by the join. */
export type IntelSymbol = Omit<CodeIntelSymbol, "def"> & {
  def: Omit<CodeIntelDef, "fileId" | "chunkIndex" | "lineIndex">;
};

export type IntelOccurrence = {
  /** 0-based source line */
  line: number;
  /** 0-based UTF-16 column of the identifier start */
  col: number;
  /** identifier length in UTF-16 units */
  length: number;
  /** key into `symbols` */
  symbolId: string;
  role: CodeIntelRole;
};

/** A definition's full extent, used to resolve `enclosing` per line. */
export type IntelEnclosing = {
  /** 0-based first source line of the definition body (incl. signature) */
  line: number;
  /** 0-based last source line (inclusive) */
  endLine: number;
  symbolId: string;
};

export type IntelFileRecords = {
  /** repo-relative POSIX path */
  path: string;
  symbols: Map<string, IntelSymbol>;
  occurrences: IntelOccurrence[];
  enclosing?: IntelEnclosing[];
};

export type IntelExtractInput = {
  /** the clone (dependencies already installed) */
  inputDir: string;
  language: LanguageId;
  slug: string;
  /** repo-relative paths of every file that WILL be served (Pass 1 output) */
  files: string[];
  log: (s: string) => void;
};

export type IntelExtractor = {
  /** "scip-go" | "scip-typescript" | "scip-python" | "rust-analyzer-scip" | "treesitter" */
  id: string;
  tier: CodeIntelTier;
  /** verify tools exist, return the exact version string recorded in `tool`;
   *  throw with a clear message if missing */
  probe(): Promise<string>;
  /** run once per codebase over the whole clone (deps already installed);
   *  returns records keyed by repo-relative path; must be deterministic */
  extract(input: IntelExtractInput): Promise<Map<string, IntelFileRecords>>;
};

export type IntelMode = "precise" | "fallback" | "auto" | "off";

export const INTEL_MODES: readonly IntelMode[] = [
  "precise",
  "fallback",
  "auto",
  "off",
];

export function parseIntelMode(raw: string | undefined): IntelMode {
  if (raw === undefined) return "off";
  if ((INTEL_MODES as readonly string[]).includes(raw)) return raw as IntelMode;
  throw new Error(
    `unknown --intel mode '${raw}' (expected ${INTEL_MODES.join("|")})`,
  );
}

/** Per-language extractor table (spec §3). `precise` runs a real indexer over
 *  the clone; `fallback` is the tree-sitter tier. Both optional so a
 *  prototype can register only the tier it builds. */
export type IntelTools = Partial<
  Record<LanguageId, { precise?: IntelExtractor; fallback?: IntelExtractor }>
>;
