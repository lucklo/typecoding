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
  CodeIntelMember,
  CodeIntelParam,
  CodeIntelRole,
  CodeIntelSignature,
  CodeIntelSymbol,
  CodeIntelTier,
  CodeIntelTypeInfo,
} from "@monkeytype/schemas/codebases";
import type { LanguageId } from "../languages";

/* v2 (spec v2 §1): the build-side twins of the structured records. Extractors
 * reference other symbols by their canonical id (string); the join turns ids
 * into `symbols[]` indices (per file, or per shared doc) and drops a
 * reference whose id is unknown there — `symbol` is simply absent. */
export type IntelTypeRef = {
  text: string;
  /** id of the HEAD type when resolvable */
  symbol?: string;
  parts?: { text: string; symbol: string; at: [number, number] }[];
};
export type IntelParam = Omit<CodeIntelParam, "type"> & { type?: IntelTypeRef };
export type IntelSignature = Omit<
  CodeIntelSignature,
  "receiver" | "params" | "returns"
> & { receiver?: IntelParam; params: IntelParam[]; returns: IntelParam[] };
export type IntelMember = Omit<CodeIntelMember, "type" | "sig" | "symbol"> & {
  type?: IntelTypeRef;
  sig?: IntelSignature;
  /** id of the member's own symbol when it is one */
  symbol?: string;
};
export type IntelTypeInfo = Omit<
  CodeIntelTypeInfo,
  "underlying" | "extends" | "implements" | "members"
> & {
  underlying?: IntelTypeRef;
  extends?: IntelTypeRef[];
  implements?: IntelTypeRef[];
  members: IntelMember[];
};

/** A symbol as the extractor knows it: served coordinates of a corpus
 *  definition (fileId/chunkIndex/lineIndex) are filled in by the join. */
export type IntelSymbol = Omit<
  CodeIntelSymbol,
  "def" | "sig" | "type" | "declaredType"
> & {
  def: Omit<CodeIntelDef, "fileId" | "chunkIndex" | "lineIndex">;
  sig?: IntelSignature;
  type?: IntelTypeInfo;
  declaredType?: IntelTypeRef;
  /** v2 §2: the full record lives in the codebase's shared doc; every file
   *  that references it gets a `{ id, shared: true }` stub. The extractor
   *  returns the shared records via `IntelExtractResult.shared`. */
  shared?: boolean;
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
   *  returns records keyed by repo-relative path (v1 form) or
   *  `{ records, shared }` (v2 §2: plus the codebase-level shared symbol
   *  table); must be deterministic */
  extract(input: IntelExtractInput): Promise<IntelExtractResult>;
};

/** v2 §2: per-file records plus the shared (stdlib/external) symbol table. */
export type IntelExtractOutput = {
  records: Map<string, IntelFileRecords>;
  /** id → full record of every symbol marked `shared` (must contain every id
   *  a file stubs) */
  shared: Map<string, IntelSymbol>;
};
export type IntelExtractResult =
  | Map<string, IntelFileRecords>
  | IntelExtractOutput;

export function normalizeExtractResult(
  r: IntelExtractResult,
): IntelExtractOutput {
  return r instanceof Map ? { records: r, shared: new Map() } : r;
}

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
