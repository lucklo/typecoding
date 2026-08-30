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
  CodeIntelMemberKind,
  CodeIntelRole,
  CodeIntelSymbol,
  CodeIntelTier,
  CodeIntelTypeShape,
} from "@monkeytype/schemas/codebases";
import type { LanguageId } from "../languages";

/* ------------------------------ v2 structure ---------------------------- */
/* Build-side twins of the served v2 schemas (spec v2 §1) with SYMBOL IDS
 * (strings) where the served documents carry indices. The join resolves ids
 * to per-file indices (adding referenced type symbols one level deep, see
 * join.ts) or to shared-table indices (shared.ts). */

export type IntelTypeRef = {
  text: string;
  /** symbol id of the HEAD type when resolvable */
  symbol?: string;
  /** nested resolvable types inside `text`, sorted by offset */
  parts?: { text: string; symbol: string; at: [number, number] }[];
};

export type IntelParam = {
  name?: string;
  type?: IntelTypeRef;
  default?: string;
  variadic?: boolean;
  optional?: boolean;
  doc?: string;
};

export type IntelSignature = {
  keyword?: string;
  modifiers?: string[];
  receiver?: IntelParam;
  typeParams?: string[];
  params: IntelParam[];
  returns: IntelParam[];
};

export type IntelMember = {
  name: string;
  kind: CodeIntelMemberKind;
  type?: IntelTypeRef;
  sig?: IntelSignature;
  sigText?: string;
  doc?: string;
  /** symbol id when the member is itself a symbol */
  symbol?: string;
  exported?: boolean;
  static?: boolean;
};

export type IntelTypeInfo = {
  shape: CodeIntelTypeShape;
  underlying?: IntelTypeRef;
  extends?: IntelTypeRef[];
  implements?: IntelTypeRef[];
  typeParams?: string[];
  members: IntelMember[];
  memberTotal?: number;
};

/** A symbol as the extractor knows it: served coordinates of a corpus
 *  definition (fileId/chunkIndex/lineIndex) are filled in by the join; the
 *  v2 structure carries symbol IDS that the join turns into indices. */
export type IntelSymbol = Omit<
  CodeIntelSymbol,
  "def" | "sig" | "type" | "declaredType"
> & {
  def: Omit<CodeIntelDef, "fileId" | "chunkIndex" | "lineIndex">;
  sig?: IntelSignature;
  type?: IntelTypeInfo;
  declaredType?: IntelTypeRef;
  /** v2 §2: the extractor asks for this record to live in the codebase's
   *  shared doc (every file referencing it gets a `{ id, shared: true }`
   *  stub) regardless of the share policy's own rule. */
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
  /**
   * v3 (intel-spec-v2 §1.1): the name WRITTEN at this position when the file
   * binds the symbol to a name of its own — `import okio.Socket as
   * OkioSocket`, `import numpy as np`, `using Json = System.Text.Json`. The
   * extractor supplies the binding it resolved, never a guess from the source
   * text; the join turns the set of bindings into the sidecar's per-file
   * `aliases` and `--check-intel` then accepts a segment spelled that way.
   * Adapters that do not report bindings may leave it undefined: the join
   * derives what it can from the file's own `import`-role occurrences.
   */
  alias?: string;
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
  /**
   * v3: names this FILE binds to a symbol (symbol id → the alias names), when
   * the extractor knows the import table directly rather than per occurrence.
   * Equivalent to setting `alias` on every occurrence written that way; the
   * join unions both sources.
   */
  aliases?: Map<string, string[]>;
  /**
   * v2: the extractor's WHOLE symbol table (shared by every file's records),
   * so the join can add the type symbols a shown signature / member list
   * points at (one level deep, bounded) even when this file never references
   * them directly. Absent for v1 extractors: ids not in `symbols` stay
   * unresolved (the `symbol` field is simply omitted).
   */
  lookup?: (id: string) => IntelSymbol | undefined;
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

/**
 * v3 (trust finding N5): the record an escape hatch leaves in the artefact it
 * applies to. Written to `<codebase>/intel-build.json` — NOT to `index.json`,
 * whose keys `deploy/reconcile-manifests.cjs` rebuilds from a literal
 * (`version, language, codebase, repo, commit, license, totals, spine` + an
 * optional `bundles`), silently dropping `intel` and `intelShared` on any
 * deploy where a manifest changes.
 */
export type IntelProvenance = {
  /** false when the output must not be published (an override was used) */
  portable: boolean;
  /** the env vars that produced a non-default build, e.g.
   *  ["INTEL_CC_ALLOW_STDLIB_MISMATCH"] */
  overrides: string[];
  /** the ingest host's own identity, when it is not the target the pins name */
  host?: string;
  /** what the pins say the output describes */
  target?: string;
  /** one line a human reads in the check output */
  note: string;
};

export type IntelExtractor = {
  /** "scip-go" | "scip-typescript" | "scip-python" | "rust-analyzer-scip" | "treesitter" */
  id: string;
  tier: CodeIntelTier;
  /** verify tools exist, return the exact version string recorded in `tool`;
   *  throw with a clear message if missing */
  probe(): Promise<string>;
  /**
   * v3 (trust finding N5): what this run's OUTPUT must carry about the machine
   * that produced it, when that is not the default. Called after `probe()`.
   *
   * An adapter with an escape hatch — an env var that lets a build proceed
   * where the pins say it should not — must report it here. `build-codebases`
   * writes a non-portable answer to `<out>/intel-build.json`, a file no deploy
   * step rewrites, and `--check-intel` FAILS a corpus that carries one. The
   * cc override (`INTEL_CC_ALLOW_STDLIB_MISMATCH=1`) used to leave no trace at
   * all: it recorded only the target pin, and the gate passed the result.
   *
   * Return `undefined` (or omit the method) when the build is the ordinary,
   * portable one — nothing is then written, so an artefact stays byte-identical
   * across ingest hosts.
   */
  provenance?():
    | Promise<IntelProvenance | undefined>
    | IntelProvenance
    | undefined;
  /** run once per codebase over the whole clone (deps already installed);
   *  returns records keyed by repo-relative path (v1 form) or
   *  `{ records, shared }` (v2 §2: plus the extractor's own shared symbol
   *  table); must be deterministic */
  extract(input: IntelExtractInput): Promise<IntelExtractResult>;
  /**
   * v3 (plan v3 §"Architecture changes" / intel-per-language-sources §2): how
   * to set the language's toolchain and one clone's dependencies up — a bash
   * script next to the adapter that `ingest-all.sh` runs before `extract()`.
   * DESCRIPTIVE: nothing in the build ever executes it.
   *
   * `toolchain` / `clone` are the argv the adapter wants those two phases
   * invoked with; both default to the convention every v3 adapter follows
   * (`deps.sh toolchain`, `deps.sh clone <abs clone path>`), so an adapter
   * that follows it may give `script` alone.
   */
  deps?: {
    script: string;
    toolchain?: string[];
    clone?: (clonePath: string) => string[];
  };
  /** v3: the oracle for the conformance suite's truth-scored eval lines
   *  (`ctx-eval/truth-<lang>.*`, a path relative to `frontend/scripts/` or an
   *  absolute one) and the language ids it covers — `languages` defaults to
   *  the ids the extractor is registered under. */
  truth?: { script: string; languages?: string[] };
  /**
   * v3: run the language's `deps.sh clone` phase for ONE clone. Optional and
   * separate from the descriptive `deps` above: an adapter provides it only
   * when it wants the caller to be able to prepare a clone in-process (php
   * needs Composer's vendor/ before PHPStan can resolve anything).
   */
  prepareClone?(clone: string, log: (s: string) => void): Promise<void>;
};

/** v2 §2: per-file records plus the extractor's shared (stdlib/external)
 *  symbol table. The join decides what is actually stubbed (share policy +
 *  `IntelSymbol.shared`); `shared` here is informational for extractors
 *  that pre-compute it (scip-python). */
export type IntelExtractOutput = {
  records: Map<string, IntelFileRecords>;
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
