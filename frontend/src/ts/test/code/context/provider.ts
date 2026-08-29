// SPDX-License-Identifier: AGPL-3.0-only
import type { CodeFile } from "@monkeytype/schemas/codebases";
import type {
  Candidate,
  ContextProviderId,
  LineContext,
  LineRequest,
} from "./types";

export type ProviderMeta = {
  language: string;
  codebase: string;
  fileId: string;
  /** repo-relative path of the open file */
  path: string;
};

export type ProviderStats = {
  providerId: ContextProviderId;
  /** wall-clock of prepare() */
  prepareMs: number;
  /** serialized size of the data prepare() loaded (sidecar bytes) */
  prepareBytes?: number;
  /** what the sidecar says about itself (absent when there is none) */
  tier?: string;
  tool?: string;
  symbols?: number;
  lineRecords?: number;
};

/**
 * The panel's data interface. Only the `intel` provider exists in the app; the
 * abstraction is kept so the panel can be unit-tested with a double (which
 * lives under __tests__/, never selectable in the UI).
 */
export type ContextProvider = {
  readonly id: ContextProviderId;
  /** panel header, e.g. "intel" */
  readonly label: string;
  /**
   * Heavy work goes here (fetch + index). Called once per opened file, off the
   * keystroke path. Must observe `signal` (file swapped) and must not throw for
   * "no data" — resolve and let contextFor report hasFileData=false instead.
   */
  prepare(file: CodeFile, meta: ProviderMeta, signal: AbortSignal): Promise<void>;
  /**
   * MUST be O(line) and allocation-light when it returns synchronously. A
   * Promise is allowed only when the answer genuinely isn't in memory yet;
   * once cached, return synchronously so re-visits never flicker.
   */
  contextFor(req: LineRequest): LineContext | Promise<LineContext>;
  /**
   * v2 drill-down: the candidate for a symbol-table index (type-ref chips and
   * members carry indices). Sync, memoised per index, O(1) after the first
   * call; undefined when out of range or unresolved.
   */
  symbol?(index: number): Candidate | undefined;
  /** v2 package card: exported function/type counts for a package path */
  packageCounts?(pkg: string): { functions: number; types: number } | undefined;
  /**
   * v3 (intel-spec-v2 §1.1): the name THIS FILE binds a symbol-table index to
   * when it is not the symbol's own name (`import okio.Socket as OkioSocket`).
   * The card shows both, so the learner sees the identifier they typed AND
   * the symbol it really is.
   */
  aliasOf?(index: number): string | undefined;
  stats(): ProviderStats;
  dispose?(): void;
};
