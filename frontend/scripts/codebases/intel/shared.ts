// SPDX-License-Identifier: AGPL-3.0-only
/**
 * The codebase-level shared symbol table (`<hash>.intel-shared.json`, spec v2
 * §2): the full records of every symbol some sidecar wrote as a stub. Type
 * refs / members inside a shared record reference other symbols by
 * `symbolId` (canonical id), never by a file index; the loader resolves them
 * against the file's table when it materialises a stub. Deterministic:
 * records emitted in id order with fixed key order.
 */
import {
  CODE_INTEL_SHARED_MAX_BYTES,
  type CodeIntelShared,
  type CodeIntelSymbol,
} from "@monkeytype/schemas/codebases";
import {
  finalizeSymbol,
  servedStructure,
  type CorpusIndex,
  type JoinMeta,
} from "./join";
import type { IntelSymbol } from "./types";

export function buildSharedDoc(
  meta: JoinMeta,
  shared: Map<string, IntelSymbol>,
  corpus: CorpusIndex,
  /** every id some sidecar carries (a shared record may point at those);
   *  a reference to anything else is dropped — it could never resolve */
  known: ReadonlySet<string>,
): CodeIntelShared {
  const resolvable = (id: string): boolean => shared.has(id) || known.has(id);
  const symbols: Record<string, CodeIntelSymbol> = {};
  for (const id of [...shared.keys()].sort()) {
    const src = shared.get(id);
    if (src === undefined) {
      continue;
    }
    symbols[id] = {
      ...finalizeSymbol(src, corpus),
      ...servedStructure(src, (ref) => (resolvable(ref) ? ref : undefined)),
    };
  }
  return {
    version: 1,
    language: meta.language,
    codebase: meta.codebase,
    commit: meta.commit,
    tool: meta.tool,
    symbols,
  };
}

/**
 * v3 (intel-spec-v2 §2): split one shared document into content-sized SHARDS.
 *
 * Shards partition the SORTED symbol ids into contiguous ranges — a prefix
 * partition of the id space, so ids that share a package/scheme prefix stay
 * together and a file's stubs usually need one or two of them. Splitting on
 * size rather than on a fixed bucket count keeps every shard under `maxBytes`
 * whatever the codebase looks like (python/sqlalchemy 73 MB, kotlin/okhttp
 * 30 MB, go/caddy 15 MB were single documents before this).
 *
 * Deterministic: the input order is `buildSharedDoc`'s id order and the cut
 * points are a pure function of the per-record serialized sizes. A single
 * record larger than `maxBytes` gets a shard of its own rather than being
 * split (a shard is always a whole number of records).
 *
 * The budget subtracts BOTH the envelope and the `shard` descriptor the shard
 * will carry, and the cut is balanced across the shards it needs, so the
 * biggest single request is ~`total / shards` rather than the cap.
 *
 * Returns ONE element (with no `shard` field, byte-identical to the input) when
 * the whole document fits — an unsharded codebase must not change.
 */
export function shardSharedDoc(
  doc: CodeIntelShared,
  maxBytes: number = CODE_INTEL_SHARED_MAX_BYTES,
): CodeIntelShared[] {
  const ids = Object.keys(doc.symbols);
  const meta = {
    version: doc.version,
    language: doc.language,
    codebase: doc.codebase,
    commit: doc.commit,
    tool: doc.tool,
  };
  // `{"version":…,"symbols":{}}`, without the shard descriptor: an UNSHARDED
  // document does not carry one and must stay byte-identical.
  const envelope = Buffer.byteLength(JSON.stringify({ ...meta, symbols: {} }));
  let total = envelope;
  const sizes = new Map<string, number>();
  for (const id of ids) {
    // `"<id>":<record>,`
    const n =
      Buffer.byteLength(JSON.stringify(id)) +
      1 +
      Buffer.byteLength(JSON.stringify(doc.symbols[id])) +
      1;
    sizes.set(id, n);
    total += n;
  }
  if (total <= maxBytes || ids.length <= 1) {
    return [doc];
  }
  // A SHARD additionally carries `,"shard":{"index":N,"of":N,"from":…,"to":…}`,
  // which the first cut of this function budgeted for in a comment but not in
  // the arithmetic — python/sqlalchemy's first shard came out 8,388,908 B, 300 B
  // OVER the cap. Reserve the largest descriptor this document could produce
  // (both bounds are ids of the document) so the budget holds wherever the cut
  // lands, without a second pass.
  const longestId = ids.reduce(
    (m, id) => Math.max(m, Buffer.byteLength(JSON.stringify(id))),
    0,
  );
  const descriptor =
    Buffer.byteLength(`,"shard":{"index":,"of":,"from":,"to":}`) +
    2 * String(ids.length).length +
    2 * longestId;
  /** bytes of RECORDS one shard may hold */
  const budget = Math.max(1, maxBytes - envelope - descriptor);
  const recordBytes = total - envelope;
  /** greedy prefix fill: cut before the record that would pass `target` */
  const cut = (target: number): string[][] => {
    const out: string[][] = [];
    let current: string[] = [];
    let bytes = 0;
    for (const id of ids) {
      const n = sizes.get(id) ?? 0;
      if (current.length > 0 && bytes + n > target) {
        out.push(current);
        current = [];
        bytes = 0;
      }
      current.push(id);
      bytes += n;
    }
    if (current.length > 0) {
      out.push(current);
    }
    return out;
  };
  // Filling every shard to the brim leaves the last one holding the remainder:
  // kotlin/clikt cut 8,380,009 B + 37,386 B, so the first line a learner opens
  // still costs one ~8 MB request for a 37 KB saving. Cut to the SMALLEST
  // per-shard target that still needs no more shards than the brim-full cut —
  // same shard count, same prefix-partition shape, same determinism (the cut
  // points remain a pure function of the record sizes), but the biggest
  // request drops to ~total/shards. `cut(t).length` is monotone
  // non-increasing in `t`, so the smallest feasible target is a binary search
  // and `t = budget` is always feasible.
  let groups = cut(budget);
  const want = groups.length;
  if (want > 1) {
    let lo = Math.max(1, Math.ceil(recordBytes / want));
    let hi = budget;
    while (lo <= hi) {
      const mid = Math.floor((lo + hi) / 2);
      const attempt = cut(mid);
      if (attempt.length <= want) {
        groups = attempt;
        hi = mid - 1;
      } else {
        lo = mid + 1;
      }
    }
  }
  return groups.map((group, index) => {
    const symbols: Record<string, CodeIntelSymbol> = {};
    for (const id of group) {
      const rec = doc.symbols[id];
      if (rec !== undefined) {
        symbols[id] = rec;
      }
    }
    return {
      ...meta,
      symbols,
      shard: {
        index,
        of: groups.length,
        from: group[0] ?? "",
        to: group[group.length - 1] ?? "",
      },
    };
  });
}
