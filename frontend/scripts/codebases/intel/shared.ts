// SPDX-License-Identifier: AGPL-3.0-only
/**
 * The codebase-level shared symbol table (`<hash>.intel-shared.json`, spec v2
 * §2): the full records of every symbol some sidecar wrote as a stub. Type
 * refs / members inside a shared record reference other symbols by
 * `symbolId` (canonical id), never by a file index; the loader resolves them
 * against the file's table when it materialises a stub. Deterministic:
 * records emitted in id order with fixed key order.
 */
import type {
  CodeIntelShared,
  CodeIntelSymbol,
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
