// SPDX-License-Identifier: AGPL-3.0-only
/**
 * Context panel contract. ONE data source: the ingest-time intel sidecar
 * (`files/<fileId>.intel.json`, `CodeFileIntelSchema`). The panel never
 * guesses — a line/segment without sidecar data renders an explicit
 * "no metadata" state.
 */
import type {
  CodeChunkKind,
  CodeIntelDef,
  CodeIntelKind,
  CodeIntelSignature,
  CodeIntelTier,
  CodeIntelTypeInfo,
  CodeIntelTypeRef,
  CodeTokenType,
} from "@monkeytype/schemas/codebases";

/** The only real provider. A test double under __tests__/ may reuse the id. */
export type ContextProviderId = "intel";
export type ContextSource = ContextProviderId;

/**
 * Role of an element of the active line. From the SIDECAR when the line has a
 * record (def/call/field/local/import/type refs + symbol kind); otherwise only
 * the structural roles a segment's own tokenType justifies (keyword / type /
 * literal / identifier) — never a neighbour-based guess.
 */
export type ElementRole =
  | "call"
  | "member" // qualified access without a more specific role (p.field, pkg.Name)
  | "type"
  | "definition"
  | "keyword"
  | "identifier"
  | "literal"
  | "parameter"
  | "local"
  | "field"
  | "package";

/** One element of the active line, anchored to a segment. Identity = `index`. */
export type LineElement = {
  index: number;
  /** anchor: index into CodeLine.segments — the join key with the sidecar */
  segmentIndex: number;
  text: string;
  tokenType: CodeTokenType;
  role: ElementRole;
  /** dotted receiver/package prefix, e.g. "strings" for strings.ToUpper */
  qualifier?: string;
};

export type SymbolKind = CodeIntelKind;

export type Candidate = {
  /** canonical symbol id (dedupe key for "also on this line") */
  id: string;
  kind: SymbolKind;
  name: string;
  /** "strings.ToUpper", "(*Program).releaseTerminal" */
  qualifiedName?: string;
  /** one line, plain text (always present; may equal `name`) */
  signature: string;
  /** doc lines joined with "\n"; first paragraph first */
  doc?: string;
  /** where it is defined (corpus / stdlib / external) */
  def: CodeIntelDef;
  url?: string;
  tier: CodeIntelTier;
  /** 1 for the precise tier; the sidecar's confidence for fallback symbols */
  confidence: number;
  source: ContextSource;
  /** v2: structured signature (function/method/constructor) */
  sig?: CodeIntelSignature;
  /** v2: shape + members (type-like symbols) */
  type?: CodeIntelTypeInfo;
  /** v2: declared type (variable/constant/parameter/field) */
  declaredType?: CodeIntelTypeRef;
  exported?: boolean;
};

export type AsyncState = "ready" | "loading" | "error";

export type ElementContext = {
  element: LineElement;
  /** best first; [] = the sidecar has nothing for this segment */
  candidates: Candidate[];
  /** index (into the provider's symbol table) of `candidates[0]` — the
   *  drill-down's root, so a chip naming the root's own type never pushes a
   *  duplicate frame */
  symbol?: number;
  state: AsyncState;
  error?: string;
};

export type ChunkContext = {
  kind: CodeChunkKind;
  /** enclosing symbol's name when the sidecar knows it ("Title", "Program") */
  name?: string;
  signature?: string;
  /** chunk.docComment (curated) or the enclosing symbol's doc */
  doc?: string;
  source?: ContextSource;
};

export type LineContext = {
  /** `${chunkIndex}:${lineIndex}` — same coordinate system as skippedLineKeys */
  key: string;
  /** index (into the provider's symbol table) of the enclosing symbol */
  enclosingSymbol?: number;
  chunkIndex: number;
  lineIndex: number;
  /** all segments joined (typeable + not) */
  lineText: string;
  /** consecutive comment-only lines immediately above this line (crossing into
   *  the previous chunk); [] if none. Literal file content, not a guess. */
  leadIn: string[];
  /** same order as LineElement.index */
  elements: ElementContext[];
  chunk: ChunkContext;
  state: AsyncState;
  error?: string;
  providerId: ContextProviderId;
  /** false when the file has no sidecar at all */
  hasFileData: boolean;
  /** false when the sidecar has no record for this line */
  hasLineData: boolean;
  /** file-level tier + tool string from the sidecar (when present) */
  tier?: CodeIntelTier;
  tool?: string;
};

/** What the panel hands to the provider: the base split, so every provider
 *  anchors on the same segment indices. */
export type LineRequest = {
  key: string;
  chunkIndex: number;
  lineIndex: number;
  elements: LineElement[];
  leadIn: string[];
  chunk: ChunkContext;
  lineText: string;
};
