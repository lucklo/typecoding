// SPDX-License-Identifier: AGPL-3.0-only
/**
 * Materialise a served intel sidecar (spec v2 §2): every `{ id, shared: true }`
 * stub is replaced by its full record from the codebase's shared table, with
 * the record's `symbolId` references resolved to THIS file's `symbols[]`
 * indices. A reference to a symbol the file does not carry is dropped (the
 * chip is simply not drillable) — never guessed. Pure.
 */
import type {
  CodeFileIntel,
  CodeFileIntelServed,
  CodeIntelMember,
  CodeIntelParam,
  CodeIntelShared,
  CodeIntelSignature,
  CodeIntelSymbol,
  CodeIntelTypeInfo,
  CodeIntelTypeRef,
} from "@monkeytype/schemas/codebases";

type Remap = (symbolId: string) => number | undefined;

/** `{symbol?, symbolId?}` → `{symbol?}` (per-file form). */
function resolveRef<T extends { symbol?: number; symbolId?: string }>(
  r: T,
  remap: Remap,
): Omit<T, "symbolId"> {
  const { symbolId, ...rest } = r;
  const out = rest as Omit<T, "symbolId"> & { symbol?: number };
  if (out.symbol === undefined && symbolId !== undefined) {
    const idx = remap(symbolId);
    if (idx !== undefined) out.symbol = idx;
  }
  return out;
}

function typeRef(r: CodeIntelTypeRef, remap: Remap): CodeIntelTypeRef {
  const out = resolveRef(r, remap);
  if (r.parts !== undefined) {
    const parts: NonNullable<CodeIntelTypeRef["parts"]> = [];
    for (const p of r.parts) {
      const rp = resolveRef(p, remap);
      if (rp.symbol !== undefined) parts.push(rp);
    }
    if (parts.length > 0) out.parts = parts;
    else delete out.parts;
  }
  return out;
}

function param(p: CodeIntelParam, remap: Remap): CodeIntelParam {
  if (p.type === undefined) return { ...p };
  return { ...p, type: typeRef(p.type, remap) };
}

function signature(s: CodeIntelSignature, remap: Remap): CodeIntelSignature {
  const out: CodeIntelSignature = {
    ...s,
    params: s.params.map((p) => param(p, remap)),
    returns: s.returns.map((p) => param(p, remap)),
  };
  if (s.receiver !== undefined) out.receiver = param(s.receiver, remap);
  return out;
}

function member(m: CodeIntelMember, remap: Remap): CodeIntelMember {
  const out = resolveRef(m, remap);
  if (m.type !== undefined) out.type = typeRef(m.type, remap);
  if (m.sig !== undefined) out.sig = signature(m.sig, remap);
  return out;
}

function typeInfo(t: CodeIntelTypeInfo, remap: Remap): CodeIntelTypeInfo {
  const out: CodeIntelTypeInfo = {
    ...t,
    members: t.members.map((m) => member(m, remap)),
  };
  if (t.underlying !== undefined) out.underlying = typeRef(t.underlying, remap);
  if (t.extends !== undefined) {
    out.extends = t.extends.map((e) => typeRef(e, remap));
  }
  if (t.implements !== undefined) {
    out.implements = t.implements.map((e) => typeRef(e, remap));
  }
  return out;
}

/** One shared record with its indices remapped into a file's table. */
export function remapSharedSymbol(
  sym: CodeIntelSymbol,
  remap: Remap,
): CodeIntelSymbol {
  const out: CodeIntelSymbol = { ...sym };
  if (sym.declaredType !== undefined) {
    out.declaredType = typeRef(sym.declaredType, remap);
  }
  if (sym.sig !== undefined) out.sig = signature(sym.sig, remap);
  if (sym.type !== undefined) out.type = typeInfo(sym.type, remap);
  return out;
}

export function hasStubs(served: CodeFileIntelServed): boolean {
  return served.symbols.some((s) => "shared" in s);
}

/**
 * Replace every stub. Returns undefined when a stub's record is missing from
 * the shared table (or no table was given while stubs exist): the sidecar is
 * then unusable as a whole — better an explicit "no metadata" than a table
 * with holes the line records still point at.
 */
export function materializeIntel(
  served: CodeFileIntelServed,
  shared: CodeIntelShared | undefined,
): CodeFileIntel | undefined {
  if (!hasStubs(served)) {
    return served as CodeFileIntel;
  }
  if (shared === undefined) return undefined;
  const fileIndex = new Map<string, number>();
  served.symbols.forEach((s, i) => {
    if (!fileIndex.has(s.id)) fileIndex.set(s.id, i);
  });
  const remap: Remap = (id) => fileIndex.get(id);
  const symbols: CodeIntelSymbol[] = [];
  for (const s of served.symbols) {
    if (!("shared" in s)) {
      symbols.push(s);
      continue;
    }
    const full = shared.symbols[s.id];
    if (full === undefined) return undefined;
    symbols.push(remapSharedSymbol(full, remap));
  }
  return { ...served, symbols };
}
