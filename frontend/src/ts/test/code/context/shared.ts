// SPDX-License-Identifier: AGPL-3.0-only
/**
 * v2 shared symbol table merge (intel-spec-v2 §2). A served sidecar may hold
 * stubs `{ id, shared: true }` whose full record lives in the codebase's
 * shared doc; records in the shared doc reference other symbols by `symbolId`
 * (per-file indices are meaningless there). `materialiseIntel` turns a served
 * sidecar into a resolved one:
 *  - every stub is replaced by its shared record (deep-cloned);
 *  - every `symbolId` reference (type refs, parts, members) is resolved to a
 *    per-file `symbol` index — appending the referenced shared symbol to the
 *    file's table when the file did not already carry it, transitively, so a
 *    drill-down can reach `io.ReadWriteCloser` from `term.File` even though
 *    the file never names it;
 *  - a stub whose id is in no shared doc becomes an UNRESOLVED placeholder
 *    (`isUnresolvedSymbol`) that the provider treats as "no metadata" — never
 *    a guess. The panel never sees a stub.
 * Pure and deterministic (append order = first reference order).
 */
import {
  type CodeFileIntel,
  type CodeFileIntelResolved,
  type CodeIntelMember,
  type CodeIntelShared,
  type CodeIntelSignature,
  type CodeIntelSymbol,
  type CodeIntelTypeInfo,
  type CodeIntelTypeRef,
  isCodeIntelSymbolStub,
} from "@monkeytype/schemas/codebases";

export type MaterialiseResult = {
  intel: CodeFileIntelResolved;
  /** stub ids with no record in the shared doc (placeholders emitted) */
  unresolvedStubs: string[];
  /** `symbolId` references that resolved to nothing (left without `symbol`) */
  unresolvedRefs: string[];
  /** shared symbols appended to the file table because a ref needed them */
  appended: string[];
};

/** Placeholder for a stub with no shared record. */
export function unresolvedSymbol(
  id: string,
  tier: CodeIntelSymbol["tier"],
): CodeIntelSymbol {
  return {
    id,
    kind: "unknown",
    name: "",
    signature: "",
    def: { where: "external", path: "" },
    tier,
  };
}

export function isUnresolvedSymbol(sym: CodeIntelSymbol): boolean {
  return sym.kind === "unknown" && sym.name === "" && sym.signature === "";
}

function clone<T>(v: T): T {
  return structuredClone(v);
}

export function materialiseIntel(
  intel: CodeFileIntel,
  shared: CodeIntelShared | undefined,
): MaterialiseResult {
  const symbols: CodeIntelSymbol[] = [];
  const byId = new Map<string, number>();
  const unresolvedStubs: string[] = [];
  const unresolvedRefs: string[] = [];
  const appended: string[] = [];

  intel.symbols.forEach((entry, i) => {
    let sym: CodeIntelSymbol;
    if (isCodeIntelSymbolStub(entry)) {
      const rec = shared?.symbols[entry.id];
      if (rec === undefined) {
        unresolvedStubs.push(entry.id);
        sym = unresolvedSymbol(entry.id, intel.tier);
      } else {
        sym = clone(rec);
      }
    } else {
      sym = clone(entry);
    }
    symbols.push(sym);
    if (!byId.has(sym.id)) byId.set(sym.id, i);
  });

  const indexOf = (id: string): number | undefined => {
    const hit = byId.get(id);
    if (hit !== undefined) return hit;
    const rec = shared?.symbols[id];
    if (rec === undefined) return undefined;
    const idx = symbols.length;
    symbols.push(clone(rec));
    byId.set(id, idx);
    appended.push(id);
    return idx;
  };

  const ref = (r: CodeIntelTypeRef | undefined): void => {
    if (r === undefined) return;
    if (r.symbol === undefined && r.symbolId !== undefined) {
      const idx = indexOf(r.symbolId);
      if (idx === undefined) unresolvedRefs.push(r.symbolId);
      else r.symbol = idx;
    }
    if (r.parts !== undefined) {
      for (const p of r.parts) {
        if (p.symbol === undefined && p.symbolId !== undefined) {
          const idx = indexOf(p.symbolId);
          if (idx === undefined) unresolvedRefs.push(p.symbolId);
          else p.symbol = idx;
        }
      }
    }
  };
  const sig = (s: CodeIntelSignature | undefined): void => {
    if (s === undefined) return;
    ref(s.receiver?.type);
    for (const p of s.params) ref(p.type);
    for (const p of s.returns) ref(p.type);
  };
  const member = (m: CodeIntelMember): void => {
    ref(m.type);
    sig(m.sig);
    if (m.symbol === undefined && m.symbolId !== undefined) {
      const idx = indexOf(m.symbolId);
      if (idx === undefined) unresolvedRefs.push(m.symbolId);
      else m.symbol = idx;
    }
  };
  const type = (t: CodeIntelTypeInfo | undefined): void => {
    if (t === undefined) return;
    ref(t.underlying);
    for (const e of t.extends ?? []) ref(e);
    for (const e of t.implements ?? []) ref(e);
    for (const m of t.members) member(m);
  };

  // The table grows while we walk it: Array iteration is live (by index), so
  // appended shared symbols get their own refs resolved too.
  for (const s of symbols) {
    sig(s.sig);
    type(s.type);
    ref(s.declaredType);
  }

  return {
    intel: { ...intel, symbols },
    unresolvedStubs,
    unresolvedRefs,
    appended,
  };
}
