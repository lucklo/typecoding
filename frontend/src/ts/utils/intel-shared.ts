// SPDX-License-Identifier: AGPL-3.0-only
/**
 * Intel sidecar v2 §2: merging the per-codebase shared symbol document into a
 * per-file sidecar. Pure (no fetch) so the loader and the tests share it.
 */
import {
  isCodeIntelSymbolStub,
  type CodeFileIntel,
  type CodeFileIntelResolved,
  type CodeIntelMember,
  type CodeIntelParam,
  type CodeIntelShared,
  type CodeIntelSignature,
  type CodeIntelSymbol,
  type CodeIntelTypeRef,
} from "@monkeytype/schemas/codebases";

/**
 * Materialise the shared-doc stubs of a sidecar (v2 §2): every
 * `{ id, shared: true }` entry is replaced by the shared record, and the
 * indices INSIDE shared records (type refs, members — which index the shared
 * doc's sorted key order) are remapped to per-file indices, appending the
 * referenced shared symbols transitively. A stub whose id the shared doc does
 * not know becomes an explicit `unknown` symbol (never a guess). Pure.
 */
export function resolveIntelShared(
  intel: CodeFileIntel,
  shared: CodeIntelShared | undefined,
): CodeFileIntelResolved {
  const sharedIds = shared === undefined ? [] : Object.keys(shared.symbols);
  const symbols: CodeIntelSymbol[] = [];
  /** [file index, id] of every stub still to be filled from the shared doc */
  const pendingShared: [number, string][] = [];
  const fileIndexById = new Map<string, number>();
  const missing = (id: string): CodeIntelSymbol => ({
    id,
    kind: "unknown",
    name:
      id
        .split(/[/#.]/)
        .filter((p) => p !== "")
        .pop() ?? id,
    signature: "",
    def: { where: "external", path: "" },
    tier: "precise",
  });
  // pass 1: keep the file's own order; stubs become placeholders
  intel.symbols.forEach((e, i) => {
    fileIndexById.set(e.id, i);
    symbols.push(isCodeIntelSymbolStub(e) ? missing(e.id) : e);
  });
  const indexOfShared = (sharedIdx: number): number | undefined => {
    const id = sharedIds[sharedIdx];
    if (id === undefined) return undefined;
    const known = fileIndexById.get(id);
    if (known !== undefined) return known;
    const idx = symbols.length;
    fileIndexById.set(id, idx);
    symbols.push(missing(id)); // placeholder, filled below
    pendingShared.push([idx, id]);
    return idx;
  };
  const remapRef = (r: CodeIntelTypeRef): CodeIntelTypeRef => {
    const out: CodeIntelTypeRef = { text: r.text };
    const head = r.symbol === undefined ? undefined : indexOfShared(r.symbol);
    if (head !== undefined) out.symbol = head;
    if (r.parts !== undefined) {
      const parts: NonNullable<CodeIntelTypeRef["parts"]> = [];
      for (const p of r.parts) {
        const idx = indexOfShared(p.symbol);
        if (idx !== undefined) parts.push({ ...p, symbol: idx });
      }
      if (parts.length > 0) out.parts = parts;
    }
    return out;
  };
  const remapParam = (p: CodeIntelParam): CodeIntelParam =>
    p.type === undefined ? p : { ...p, type: remapRef(p.type) };
  const remapSig = (s: CodeIntelSignature): CodeIntelSignature => ({
    ...s,
    ...(s.receiver === undefined ? {} : { receiver: remapParam(s.receiver) }),
    params: s.params.map(remapParam),
    returns: s.returns.map(remapParam),
  });
  const remapMember = (m: CodeIntelMember): CodeIntelMember => {
    const out: CodeIntelMember = { ...m };
    if (m.type !== undefined) out.type = remapRef(m.type);
    if (m.sig !== undefined) out.sig = remapSig(m.sig);
    if (m.symbol !== undefined) {
      const idx = indexOfShared(m.symbol);
      if (idx === undefined) delete out.symbol;
      else out.symbol = idx;
    }
    return out;
  };
  const remapSymbol = (s: CodeIntelSymbol): CodeIntelSymbol => {
    const out: CodeIntelSymbol = { ...s };
    if (s.sig !== undefined) out.sig = remapSig(s.sig);
    if (s.type !== undefined) {
      out.type = {
        ...s.type,
        ...(s.type.underlying === undefined
          ? {}
          : { underlying: remapRef(s.type.underlying) }),
        ...(s.type.extends === undefined
          ? {}
          : { extends: s.type.extends.map(remapRef) }),
        ...(s.type.implements === undefined
          ? {}
          : { implements: s.type.implements.map(remapRef) }),
        members: s.type.members.map(remapMember),
      };
    }
    if (s.declaredType !== undefined) {
      out.declaredType = remapRef(s.declaredType);
    }
    return out;
  };
  intel.symbols.forEach((e, i) => {
    if (isCodeIntelSymbolStub(e)) pendingShared.push([i, e.id]);
  });
  // pass 2: fill stubs (and whatever they reference) until the closure is done
  // (a for-of over an array that grows during the walk visits the appended
  // entries too — that is the transitive closure)
  for (const [idx, id] of pendingShared) {
    const rec = shared?.symbols[id];
    if (rec !== undefined) symbols[idx] = remapSymbol(rec);
  }
  return { ...intel, symbols };
}
