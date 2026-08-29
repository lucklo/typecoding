// SPDX-License-Identifier: AGPL-3.0-only
/**
 * The `intel` provider: reads the per-file sidecar produced at ingest time
 * (`files/<fileId>.intel.json`) and answers `contextFor` with a synchronous
 * map lookup. No parsing, no heuristics, no network after prepare().
 *
 * Role mapping (sidecar ref role + symbol kind → ElementRole):
 *   def → definition · call → call · field → field · type → type
 *   import → package · local → parameter|local (by kind)
 *   ref → package|field|parameter|type by kind, else member (qualified) / identifier
 */
import type {
  CodeFile,
  CodeFileIntelResolved,
  CodeIntelLine,
  CodeIntelRole,
  CodeIntelSymbol,
} from "@monkeytype/schemas/codebases";
import { getFileIntel } from "../../../../controllers/codebase-controller";
import { isUnresolvedSymbol } from "../shared";
import type { ContextProvider, ProviderMeta, ProviderStats } from "../provider";
import type {
  Candidate,
  ChunkContext,
  ElementContext,
  ElementRole,
  LineContext,
  LineElement,
  LineRequest,
} from "../types";

const TYPE_KINDS = new Set(["type", "struct", "interface", "class", "enum"]);

export function roleOf(
  role: CodeIntelRole,
  sym: CodeIntelSymbol,
  el: LineElement,
): ElementRole {
  switch (role) {
    case "def":
      return "definition";
    case "call":
      return "call";
    case "field":
      return "field";
    case "type":
      return "type";
    case "import":
      return "package";
    case "local":
      return sym.kind === "parameter" ? "parameter" : "local";
    case "ref":
      break;
  }
  switch (sym.kind) {
    case "package":
    case "module":
      return "package";
    case "field":
      return "field";
    case "parameter":
      return "parameter";
    case "type":
    case "struct":
    case "interface":
    case "class":
    case "enum":
      return "type";
    case "function":
    case "method":
      return el.qualifier === undefined ? "identifier" : "member";
    default:
      return el.qualifier === undefined ? "identifier" : "member";
  }
}

export function candidateOf(sym: CodeIntelSymbol): Candidate {
  const c: Candidate = {
    id: sym.id,
    kind: sym.kind,
    name: sym.name,
    signature: sym.signature,
    def: sym.def,
    tier: sym.tier,
    confidence: sym.tier === "precise" ? 1 : (sym.confidence ?? 0.5),
    source: "intel",
  };
  if (sym.qualifiedName !== undefined) c.qualifiedName = sym.qualifiedName;
  if (sym.doc !== undefined && sym.doc.length > 0) c.doc = sym.doc.join("\n");
  if (sym.def.url !== undefined) c.url = sym.def.url;
  if (sym.sig !== undefined) c.sig = sym.sig;
  if (sym.type !== undefined) c.type = sym.type;
  if (sym.declaredType !== undefined) c.declaredType = sym.declaredType;
  if (sym.exported !== undefined) c.exported = sym.exported;
  return c;
}

/** Build a LineContext with no data (also used by the panel before prepare). */
export function emptyLineContext(
  req: LineRequest,
  state: LineContext["state"],
  hasFileData: boolean,
): LineContext {
  return {
    key: req.key,
    chunkIndex: req.chunkIndex,
    lineIndex: req.lineIndex,
    lineText: req.lineText,
    leadIn: req.leadIn,
    elements: req.elements.map((element) => ({
      element,
      candidates: [],
      state,
    })),
    chunk: req.chunk,
    state,
    providerId: "intel",
    hasFileData,
    hasLineData: false,
  };
}

export class IntelProvider implements ContextProvider {
  readonly id = "intel" as const;
  readonly label = "intel";
  private intel: CodeFileIntelResolved | undefined;
  private readonly byKey = new Map<string, CodeIntelLine>();
  private readonly candidates = new Map<number, Candidate | undefined>();
  private readonly pkgCounts = new Map<string, { functions: number; types: number } | null>();
  /** symbol index → the name this file writes it under (v3 §1.1) */
  private readonly aliases = new Map<number, string>();
  private prepareMs = 0;
  private prepareBytes: number | undefined;

  async prepare(
    _file: CodeFile,
    meta: ProviderMeta,
    signal: AbortSignal,
  ): Promise<void> {
    const t0 = performance.now();
    const intel = await getFileIntel(meta.language, meta.codebase, meta.fileId);
    if (signal.aborted) return;
    this.intel = intel;
    this.byKey.clear();
    this.candidates.clear();
    this.pkgCounts.clear();
    this.aliases.clear();
    if (intel !== undefined) {
      for (const [index, alias] of intel.aliases ?? []) {
        if (!this.aliases.has(index)) this.aliases.set(index, alias);
      }
      for (const line of intel.lines) this.byKey.set(`${line.c}:${line.l}`, line);
      this.prepareBytes = JSON.stringify(intel).length;
    }
    this.prepareMs = performance.now() - t0;
  }

  contextFor(req: LineRequest): LineContext {
    const intel = this.intel;
    if (intel === undefined) return emptyLineContext(req, "ready", false);
    const rec = this.byKey.get(req.key);
    const ctx = emptyLineContext(req, "ready", true);
    ctx.tier = intel.tier;
    ctx.tool = intel.tool;
    if (rec === undefined) return ctx;
    ctx.hasLineData = true;
    // refs are sorted by segmentIndex and elements by segmentIndex too — a
    // single merge pass, O(line).
    const bySegment = new Map<number, [number, CodeIntelRole]>();
    for (const [seg, symIdx, role] of rec.refs) bySegment.set(seg, [symIdx, role]);
    const elements: ElementContext[] = [];
    for (const element of req.elements) {
      const hit = bySegment.get(element.segmentIndex);
      const cand = hit === undefined ? undefined : this.symbol(hit[0]);
      const sym = hit === undefined ? undefined : intel.symbols[hit[0]];
      if (hit === undefined || sym === undefined || cand === undefined) {
        elements.push({ element, candidates: [], state: "ready" });
        continue;
      }
      const refined: LineElement = { ...element, role: roleOf(hit[1], sym, element) };
      elements.push({ element: refined, candidates: [cand], symbol: hit[0], state: "ready" });
    }
    ctx.elements = elements;
    if (rec.enclosing !== undefined) {
      const sym = intel.symbols[rec.enclosing];
      if (sym !== undefined && !isUnresolvedSymbol(sym)) {
        ctx.enclosingSymbol = rec.enclosing;
        const chunk: ChunkContext = {
          kind: req.chunk.kind,
          name: sym.name,
          signature: sym.signature,
          source: "intel",
        };
        const doc = sym.doc?.join("\n") ?? req.chunk.doc;
        if (doc !== undefined) chunk.doc = doc;
        ctx.chunk = chunk;
      }
    }
    return ctx;
  }

  /** Candidate for a symbol-table index; memoised. Unresolved shared stubs
   *  (no record in the shared doc) yield undefined — "no metadata". */
  symbol(index: number): Candidate | undefined {
    if (this.candidates.has(index)) return this.candidates.get(index);
    const sym = this.intel?.symbols[index];
    const c =
      sym === undefined || isUnresolvedSymbol(sym) ? undefined : candidateOf(sym);
    this.candidates.set(index, c);
    return c;
  }

  /** v3 §1.1: the name this file binds the symbol at `index` to, when it is
   *  not the symbol's own name. */
  aliasOf(index: number): string | undefined {
    return this.aliases.get(index);
  }

  /** Exported functions/types the symbol table (file + materialised shared
   *  records) knows for a package path; undefined when it knows none. */
  packageCounts(pkg: string): { functions: number; types: number } | undefined {
    const cached = this.pkgCounts.get(pkg);
    if (cached !== undefined) return cached ?? undefined;
    let functions = 0;
    let types = 0;
    let any = false;
    for (const s of this.intel?.symbols ?? []) {
      if (s.def.pkg !== pkg || s.kind === "package" || s.kind === "module") continue;
      any = true;
      if (s.exported !== true) continue;
      if (s.kind === "function" || s.kind === "method") functions++;
      else if (TYPE_KINDS.has(s.kind)) types++;
    }
    const out = any ? { functions, types } : undefined;
    this.pkgCounts.set(pkg, out ?? null);
    return out;
  }

  stats(): ProviderStats {
    const s: ProviderStats = { providerId: "intel", prepareMs: this.prepareMs };
    if (this.prepareBytes !== undefined) s.prepareBytes = this.prepareBytes;
    if (this.intel !== undefined) {
      s.tier = this.intel.tier;
      s.tool = this.intel.tool;
      s.symbols = this.intel.symbols.length;
      s.lineRecords = this.intel.lines.length;
    }
    return s;
  }

  dispose(): void {
    this.intel = undefined;
    this.byKey.clear();
    this.candidates.clear();
  }
}

export function createIntelProvider(): ContextProvider {
  return new IntelProvider();
}
