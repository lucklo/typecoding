// SPDX-License-Identifier: AGPL-3.0-only
/**
 * `build-codebases --check-intel [<lang> <slug>]` — validate served intel
 * sidecars against the files they annotate (spec §2):
 *  - schema parse;
 *  - every ref coordinate exists, the line is typeable, and the segment text
 *    is the symbol's name (or ends with it: qualified names, quoted import
 *    paths);
 *  - `enclosing` / symbol indices in range; ids unique; lines sorted by
 *    (c, l); refs sorted by segmentIndex with no duplicates;
 *  - corpus definitions point at a fileId in the spine (and at a valid
 *    chunk/line of that file when coordinates are present);
 *  - coverage report: % typeable lines with ≥1 ref, % identifier segments
 *    referenced, % symbols with doc, tier mix, def.where mix, bytes;
 *  - v2: every stub resolves in the codebase's shared table; every
 *    `symbol` index inside sig / type / declaredType / members / parts is in
 *    range (per-file) and every `symbolId` inside a shared record names a
 *    known symbol; `parts[].at` inside the text and sorted; members sorted
 *    (exported first, then name), capped, `memberTotal` ≥ members; coverage
 *    of sig / members / resolved type refs.
 * Returns problems (hard, exit 1) + stats; never throws on a bad sidecar.
 */
import { readdir, readFile, stat } from "node:fs/promises";
import { existsSync } from "node:fs";
import { join } from "node:path";
import {
  CODE_INTEL_MEMBER_CAP,
  CodeFileIntelServedSchema,
  CodeFileSchema,
  CodebaseIndexSchema,
  CodebaseSpineSchema,
  CodeIntelSharedSchema,
  type CodeFile,
  type CodeFileIntelServed,
  type CodeIntelMember,
  type CodeIntelShared,
  type CodeIntelSignature,
  type CodeIntelSymbol,
  type CodeIntelTypeInfo,
  type CodeIntelTypeRef,
} from "@monkeytype/schemas/codebases";

export type IntelCheckStats = {
  files: number;
  filesWithIntel: number;
  bytes: number;
  typeableLines: number;
  linesWithRef: number;
  linesWithEnclosing: number;
  identifierSegments: number;
  identifierSegmentsReferenced: number;
  refs: number;
  symbols: number;
  symbolsWithDoc: number;
  tierMix: Record<string, number>;
  whereMix: Record<string, number>;
  roleMix: Record<string, number>;
  kindMix: Record<string, number>;
  /** v2 */
  stubs: number;
  sharedRecords: number;
  sharedBytes: number;
  functionSymbols: number;
  functionSymbolsWithSig: number;
  typeSymbols: number;
  typeSymbolsWithMembers: number;
  varSymbols: number;
  varSymbolsWithDeclaredType: number;
  typeRefs: number;
  typeRefsResolved: number;
  /** transient: ids the sidecars carry (a shared record may point at them) */
  sharedTargets?: Set<string>;
};

export type IntelCheckReport = {
  dir: string;
  problems: string[];
  warnings: string[];
  stats: IntelCheckStats;
};

const IDENT_RE = /^[A-Za-z_$][\w$]*$/;
const IDENT_TYPES = new Set([
  "function",
  "type",
  "variable",
  "constant",
  "plain",
]);

export function emptyIntelCheckStats(): IntelCheckStats {
  return {
    files: 0,
    filesWithIntel: 0,
    bytes: 0,
    typeableLines: 0,
    linesWithRef: 0,
    linesWithEnclosing: 0,
    identifierSegments: 0,
    identifierSegmentsReferenced: 0,
    refs: 0,
    symbols: 0,
    symbolsWithDoc: 0,
    tierMix: {},
    whereMix: {},
    roleMix: {},
    kindMix: {},
    stubs: 0,
    sharedRecords: 0,
    sharedBytes: 0,
    functionSymbols: 0,
    functionSymbolsWithSig: 0,
    typeSymbols: 0,
    typeSymbolsWithMembers: 0,
    varSymbols: 0,
    varSymbolsWithDeclaredType: 0,
    typeRefs: 0,
    typeRefsResolved: 0,
  };
}

/* ------------------------------ v2 structure ---------------------------- */

const FUNCTION_KINDS = new Set(["function", "method"]);
const TYPE_KINDS = new Set(["type", "struct", "interface", "class", "enum"]);
const VAR_KINDS = new Set(["variable", "constant", "parameter", "field"]);

/** How a structure reference must resolve: per-file (`symbol` < n) or
 *  shared-doc (`symbolId` known). */
export type RefScope =
  | { kind: "file"; symbols: number }
  | { kind: "shared"; known: (id: string) => boolean };

function checkRef(
  r: { symbol?: number; symbolId?: string },
  scope: RefScope,
  where: string,
  problems: string[],
): boolean {
  let resolved = false;
  if (r.symbol !== undefined) {
    if (scope.kind === "file") {
      if (r.symbol >= scope.symbols) {
        problems.push(`${where}: symbol #${r.symbol} out of range`);
      } else {
        resolved = true;
      }
    } else {
      problems.push(`${where}: numeric symbol index in a shared record`);
    }
  }
  if (r.symbolId !== undefined) {
    if (scope.kind === "shared") {
      if (!scope.known(r.symbolId)) {
        problems.push(
          `${where}: symbolId ${JSON.stringify(r.symbolId)} unknown`,
        );
      } else {
        resolved = true;
      }
    } else {
      problems.push(`${where}: symbolId in a per-file record`);
    }
  }
  return resolved;
}

function checkTypeRef(
  r: CodeIntelTypeRef,
  scope: RefScope,
  where: string,
  problems: string[],
  stats: IntelCheckStats,
): void {
  stats.typeRefs++;
  let resolved = checkRef(r, scope, where, problems);
  let prev = -1;
  for (const p of r.parts ?? []) {
    const [s, e] = p.at;
    if (s < 0 || e > r.text.length || s >= e) {
      problems.push(
        `${where}: part ${JSON.stringify(p.text)} at [${s},${e}] outside ${JSON.stringify(r.text)}`,
      );
    } else if (r.text.slice(s, e) !== p.text) {
      problems.push(
        `${where}: part ${JSON.stringify(p.text)} != text slice ${JSON.stringify(r.text.slice(s, e))}`,
      );
    }
    if (s <= prev) {
      problems.push(`${where}: parts not sorted at ${s}`);
    }
    prev = s;
    if (checkRef(p, scope, `${where} part ${p.text}`, problems)) {
      resolved = true;
    }
  }
  if (resolved) {
    stats.typeRefsResolved++;
  }
}

function checkSignature(
  sig: CodeIntelSignature,
  scope: RefScope,
  where: string,
  problems: string[],
  stats: IntelCheckStats,
): void {
  const params = [
    ...(sig.receiver === undefined ? [] : [sig.receiver]),
    ...sig.params,
    ...sig.returns,
  ];
  for (const p of params) {
    if (p.type !== undefined) {
      checkTypeRef(
        p.type,
        scope,
        `${where} ${p.name ?? p.type.text}`,
        problems,
        stats,
      );
    }
  }
}

function memberOrderOk(a: CodeIntelMember, b: CodeIntelMember): boolean {
  const ea = a.exported === true ? 1 : 0;
  const eb = b.exported === true ? 1 : 0;
  if (ea !== eb) {
    return ea > eb;
  }
  return a.name <= b.name;
}

function checkTypeInfo(
  t: CodeIntelTypeInfo,
  scope: RefScope,
  where: string,
  problems: string[],
  stats: IntelCheckStats,
): void {
  if (t.underlying !== undefined) {
    checkTypeRef(t.underlying, scope, `${where} underlying`, problems, stats);
  }
  for (const e of t.extends ?? []) {
    checkTypeRef(e, scope, `${where} extends`, problems, stats);
  }
  for (const e of t.implements ?? []) {
    checkTypeRef(e, scope, `${where} implements`, problems, stats);
  }
  if (t.members.length > CODE_INTEL_MEMBER_CAP) {
    problems.push(
      `${where}: ${t.members.length} members > cap ${CODE_INTEL_MEMBER_CAP}`,
    );
  }
  if (t.memberTotal !== undefined && t.memberTotal < t.members.length) {
    problems.push(
      `${where}: memberTotal ${t.memberTotal} < ${t.members.length} members`,
    );
  }
  t.members.forEach((m, i) => {
    const prev = t.members[i - 1];
    if (prev !== undefined && !memberOrderOk(prev, m)) {
      problems.push(
        `${where}: members not sorted (exported first, then name) at ${m.name}`,
      );
    }
    if (m.sigText !== undefined && m.sigText.length > 200) {
      problems.push(`${where}.${m.name}: sigText > 200`);
    }
    if (m.type !== undefined) {
      checkTypeRef(m.type, scope, `${where}.${m.name}`, problems, stats);
    }
    if (m.sig !== undefined) {
      checkSignature(m.sig, scope, `${where}.${m.name}()`, problems, stats);
    }
    checkRef(m, scope, `${where}.${m.name} symbol`, problems);
  });
}

/** v2 checks + coverage for ONE full symbol record. */
export function checkSymbolStructure(
  sym: CodeIntelSymbol,
  scope: RefScope,
  where: string,
  problems: string[],
  stats: IntelCheckStats,
): void {
  if (FUNCTION_KINDS.has(sym.kind)) {
    stats.functionSymbols++;
    if (sym.sig !== undefined) {
      stats.functionSymbolsWithSig++;
    }
  } else if (TYPE_KINDS.has(sym.kind)) {
    stats.typeSymbols++;
    if (sym.type !== undefined && sym.type.members.length > 0) {
      stats.typeSymbolsWithMembers++;
    }
  } else if (VAR_KINDS.has(sym.kind)) {
    stats.varSymbols++;
    if (sym.declaredType !== undefined) {
      stats.varSymbolsWithDeclaredType++;
    }
  }
  if (sym.declaredType !== undefined) {
    checkTypeRef(
      sym.declaredType,
      scope,
      `${where} declaredType`,
      problems,
      stats,
    );
  }
  if (sym.sig !== undefined) {
    checkSignature(sym.sig, scope, `${where} sig`, problems, stats);
  }
  if (sym.type !== undefined) {
    checkTypeInfo(sym.type, scope, `${where} type`, problems, stats);
  }
}

/** Validate the shared table itself (records reference by symbolId). */
export function checkSharedDoc(
  shared: CodeIntelShared,
  ctx: { stats: IntelCheckStats; problems: string[]; tag: string },
): void {
  const ids = Object.keys(shared.symbols);
  const sorted = [...ids].sort();
  if (ids.some((id, i) => id !== sorted[i])) {
    ctx.problems.push(`${ctx.tag}: shared records not sorted by id`);
  }
  const known = new Set(ids);
  for (const id of ids) {
    const sym = shared.symbols[id];
    if (sym === undefined) {
      continue;
    }
    if (sym.id !== id) {
      ctx.problems.push(`${ctx.tag}: shared record ${id} has id ${sym.id}`);
    }
    ctx.stats.sharedRecords++;
    // a symbolId may name a symbol that only lives inline in some file; it
    // is "known" when it is a shared record or is referenced by a sidecar
    // (the per-file check registers those) — here: shared records only,
    // reported as a warning-free soft check via `sharedTargets`
    checkSymbolStructure(
      sym,
      {
        kind: "shared",
        known: (ref) =>
          known.has(ref) || ctx.stats.sharedTargets?.has(ref) === true,
      },
      `${ctx.tag} ${sym.name}`,
      ctx.problems,
      ctx.stats,
    );
  }
}

function bump(rec: Record<string, number>, key: string): void {
  rec[key] = (rec[key] ?? 0) + 1;
}

/** Does the served segment text name this symbol? Exact match, or a
 *  qualified/quoted form that ends with the name (`"errors"`, `pkg.Name`). */
export function segmentNamesSymbol(text: string, name: string): boolean {
  if (name.length === 0) {
    return false;
  }
  if (text === name) {
    return true;
  }
  const unquoted = text.replace(/^["'`]+|["'`]+$/g, "");
  if (unquoted === name) {
    return true;
  }
  // qualifier segment in front of a qualified type: `tea.`, `(tea.`, `[]key.`
  if (/^[^\w$]*([\w$]+)\.$/.exec(text)?.[1] === name) {
    return true;
  }
  if (unquoted.endsWith(name)) {
    const before = unquoted[unquoted.length - name.length - 1];
    return before === undefined || !/[\w$]/.test(before);
  }
  return false;
}

/** Validate ONE sidecar against its file. Pure; used by the unit tests. */
export function checkFileIntel(
  file: CodeFile,
  intel: CodeFileIntelServed,
  ctx: {
    stats: IntelCheckStats;
    problems: string[];
    warnings: string[];
    /** fileId → CodeFile (lazy) for corpus def coordinate checks */
    loadFile?: (fileId: string) => CodeFile | undefined;
    spineIds?: Set<string>;
    /** v2: the codebase's shared table (stubs resolve here) */
    shared?: CodeIntelShared;
  },
): void {
  const { stats, problems } = ctx;
  const tag = intel.fileId;
  if (intel.fileId !== file.fileId) {
    problems.push(`${tag}: sidecar fileId ${intel.fileId} != ${file.fileId}`);
  }
  bump(stats.tierMix, `file:${intel.tier}`);
  const ids = new Set<string>();
  // v2: stubs are materialised from the shared table for the name checks
  const symbols: (CodeIntelSymbol | undefined)[] = intel.symbols.map((s, i) => {
    if (!("shared" in s)) {
      return s;
    }
    stats.stubs++;
    const full = ctx.shared?.symbols[s.id];
    if (full === undefined) {
      problems.push(
        `${tag}: stub #${i} ${s.id} has no record in the shared table${ctx.shared === undefined ? " (no shared table)" : ""}`,
      );
    }
    return full;
  });
  const fileIds = new Set(intel.symbols.map((s) => s.id));
  for (const id of fileIds) {
    stats.sharedTargets?.add(id);
  }
  symbols.forEach((s, i) => {
    if (s === undefined) {
      return;
    }
    const entry = intel.symbols[i];
    if (entry === undefined || "shared" in entry) {
      return; // shared records are checked once, in checkSharedDoc
    }
    checkSymbolStructure(
      s,
      { kind: "file", symbols: intel.symbols.length },
      `${tag}: symbol #${i} ${s.name}`,
      problems,
      stats,
    );
  });
  symbols.forEach((s, i) => {
    if (s === undefined) {
      return;
    }
    stats.symbols++;
    if (s.doc !== undefined && s.doc.length > 0) {
      stats.symbolsWithDoc++;
    }
    bump(stats.tierMix, s.tier);
    bump(stats.whereMix, s.def.where);
    bump(stats.kindMix, s.kind);
    if (ids.has(s.id)) {
      problems.push(`${tag}: duplicate symbol id ${s.id}`);
    }
    ids.add(s.id);
    if (s.tier === "fallback" && s.confidence === undefined) {
      ctx.warnings.push(
        `${tag}: fallback symbol #${i} ${s.name} has no confidence`,
      );
    }
    if (s.def.where === "corpus") {
      if (s.def.fileId !== undefined) {
        if (ctx.spineIds !== undefined && !ctx.spineIds.has(s.def.fileId)) {
          problems.push(
            `${tag}: symbol ${s.name} def.fileId ${s.def.fileId} not in spine`,
          );
        } else if (s.def.chunkIndex !== undefined && ctx.loadFile) {
          const defFile =
            s.def.fileId === file.fileId ? file : ctx.loadFile(s.def.fileId);
          const chunk = defFile?.chunks[s.def.chunkIndex];
          const line =
            s.def.lineIndex === undefined
              ? undefined
              : chunk?.lines[s.def.lineIndex];
          if (
            defFile !== undefined &&
            (chunk === undefined || line === undefined)
          ) {
            problems.push(
              `${tag}: symbol ${s.name} def coordinates ${s.def.fileId}@${s.def.chunkIndex}:${s.def.lineIndex} do not exist`,
            );
          }
        }
      } else {
        ctx.warnings.push(
          `${tag}: corpus symbol ${s.name} has no fileId (${s.def.path})`,
        );
      }
    }
  });

  let prevKey = -1;
  const referenced = new Set<string>();
  for (const rec of intel.lines) {
    const key = rec.c * 1_000_000 + rec.l;
    if (key <= prevKey) {
      problems.push(`${tag}: lines not sorted/unique at ${rec.c}:${rec.l}`);
    }
    prevKey = key;
    const chunk = file.chunks[rec.c];
    const line = chunk?.lines[rec.l];
    if (chunk === undefined || line === undefined) {
      problems.push(`${tag}: line ${rec.c}:${rec.l} does not exist`);
      continue;
    }
    if (!line.typeable) {
      problems.push(`${tag}: line ${rec.c}:${rec.l} is not typeable`);
    }
    if (rec.enclosing !== undefined) {
      stats.linesWithEnclosing++;
      if (symbols[rec.enclosing] === undefined) {
        problems.push(
          `${tag}: line ${rec.c}:${rec.l} enclosing #${rec.enclosing} out of range`,
        );
      }
    }
    if (rec.refs.length > 0) {
      stats.linesWithRef++;
    }
    let prevSeg = -1;
    for (const [segmentIndex, symbolIndex, role] of rec.refs) {
      stats.refs++;
      bump(stats.roleMix, role);
      if (segmentIndex <= prevSeg) {
        problems.push(
          `${tag}: line ${rec.c}:${rec.l} refs not sorted/unique at segment ${segmentIndex}`,
        );
      }
      prevSeg = segmentIndex;
      const seg = line.segments[segmentIndex];
      const sym = symbols[symbolIndex];
      if (seg === undefined) {
        problems.push(
          `${tag}: line ${rec.c}:${rec.l} segment ${segmentIndex} does not exist`,
        );
        continue;
      }
      if (sym === undefined) {
        problems.push(
          `${tag}: line ${rec.c}:${rec.l} symbol #${symbolIndex} out of range`,
        );
        continue;
      }
      if (!segmentNamesSymbol(seg.text, sym.name)) {
        problems.push(
          `${tag}: line ${rec.c}:${rec.l} segment ${segmentIndex} ${JSON.stringify(seg.text)} != symbol ${JSON.stringify(sym.name)}`,
        );
      }
      referenced.add(`${rec.c}:${rec.l}:${segmentIndex}`);
    }
  }

  // Coverage denominators from the FILE (what a learner could ask about).
  file.chunks.forEach((chunk, c) => {
    chunk.lines.forEach((line, l) => {
      if (!line.typeable) {
        return;
      }
      stats.typeableLines++;
      line.segments.forEach((seg, s) => {
        if (!seg.typeable || !IDENT_TYPES.has(seg.tokenType)) {
          return;
        }
        if (!IDENT_RE.test(seg.text)) {
          return;
        }
        stats.identifierSegments++;
        if (referenced.has(`${c}:${l}:${s}`)) {
          stats.identifierSegmentsReferenced++;
        }
      });
    });
  });
}

/** Check every sidecar under one codebase output dir. */
export async function checkIntelDir(dir: string): Promise<IntelCheckReport> {
  const report: IntelCheckReport = {
    dir,
    problems: [],
    warnings: [],
    stats: emptyIntelCheckStats(),
  };
  const filesDir = join(dir, "files");
  if (!existsSync(filesDir)) {
    report.problems.push(`${dir}: no files/ directory`);
    return report;
  }
  let spineIds: Set<string> | undefined;
  let expectedFiles: number | undefined;
  let shared: CodeIntelShared | undefined;
  const stats = report.stats;
  stats.sharedTargets = new Set();
  try {
    const index = CodebaseIndexSchema.parse(
      JSON.parse(await readFile(join(dir, "index.json"), "utf8")),
    );
    const spine = CodebaseSpineSchema.parse(
      JSON.parse(await readFile(join(dir, index.spine), "utf8")),
    );
    spineIds = new Set(spine.map((e) => e.fileId));
    expectedFiles = index.intel?.files;
    if (index.intelShared !== undefined) {
      const p = join(dir, index.intelShared);
      shared = CodeIntelSharedSchema.parse(
        JSON.parse(await readFile(p, "utf8")),
      );
      report.stats.sharedBytes = (await stat(p)).size;
    }
  } catch (e) {
    report.warnings.push(`${dir}: index/spine unreadable (${String(e)})`);
  }
  const fileCache = new Map<string, CodeFile | undefined>();
  const loadFileSync = (fileId: string): CodeFile | undefined =>
    fileCache.get(fileId);
  const names = (await readdir(filesDir)).sort();
  const intelNames = names.filter((n) => n.endsWith(".intel.json"));
  for (const n of names) {
    if (!n.endsWith(".json") || n.endsWith(".intel.json")) {
      continue;
    }
    report.stats.files++;
  }
  // Pre-load every file (cheap relative to the sidecars) so cross-file def
  // coordinate checks are synchronous.
  for (const n of names) {
    if (!n.endsWith(".json") || n.endsWith(".intel.json")) {
      continue;
    }
    try {
      const f = CodeFileSchema.parse(
        JSON.parse(await readFile(join(filesDir, n), "utf8")),
      );
      fileCache.set(f.fileId, f);
    } catch (e) {
      report.problems.push(`${n}: file unreadable (${String(e)})`);
    }
  }
  for (const n of intelNames) {
    const fileId = n.slice(0, -".intel.json".length);
    const file = fileCache.get(fileId);
    if (file === undefined) {
      report.problems.push(
        `${n}: sidecar without a served file ${fileId}.json`,
      );
      continue;
    }
    report.stats.filesWithIntel++;
    report.stats.bytes += (await stat(join(filesDir, n))).size;
    let intel: CodeFileIntelServed;
    try {
      intel = CodeFileIntelServedSchema.parse(
        JSON.parse(await readFile(join(filesDir, n), "utf8")),
      );
    } catch (e) {
      report.problems.push(
        `${n}: schema parse failed (${String(e).slice(0, 300)})`,
      );
      continue;
    }
    checkFileIntel(file, intel, {
      stats,
      problems: report.problems,
      warnings: report.warnings,
      loadFile: loadFileSync,
      spineIds,
      shared,
    });
  }
  if (shared !== undefined) {
    checkSharedDoc(shared, {
      stats,
      problems: report.problems,
      tag: "intel-shared",
    });
  } else if (report.stats.stubs > 0) {
    report.problems.push(
      `${dir}: ${report.stats.stubs} stub(s) but index.intelShared is absent`,
    );
  }
  delete stats.sharedTargets;
  if (
    expectedFiles !== undefined &&
    expectedFiles !== report.stats.filesWithIntel
  ) {
    report.problems.push(
      `${dir}: index.intel.files=${expectedFiles} but ${report.stats.filesWithIntel} sidecar(s) on disk`,
    );
  }
  return report;
}

function pct(n: number, d: number): string {
  return d === 0 ? "n/a" : `${((100 * n) / d).toFixed(1)}%`;
}

export function formatIntelReport(r: IntelCheckReport): string {
  const s = r.stats;
  const mix = (m: Record<string, number>): string =>
    Object.entries(m)
      .sort((a, b) => b[1] - a[1] || (a[0] < b[0] ? -1 : 1))
      .map(([k, v]) => `${k}=${v}`)
      .join(" ") || "-";
  return [
    `intel check: ${r.dir}`,
    `  files: ${s.filesWithIntel}/${s.files} with sidecar, ${s.bytes} bytes total (${s.filesWithIntel === 0 ? 0 : Math.round(s.bytes / s.filesWithIntel)} B/file)`,
    `  lines: ${pct(s.linesWithRef, s.typeableLines)} of ${s.typeableLines} typeable lines have ≥1 ref; ${pct(s.linesWithEnclosing, s.typeableLines)} have an enclosing symbol`,
    `  identifiers: ${pct(s.identifierSegmentsReferenced, s.identifierSegments)} of ${s.identifierSegments} identifier segments referenced (${s.refs} refs)`,
    `  symbols: ${s.symbols} (${pct(s.symbolsWithDoc, s.symbols)} with doc); ${s.stubs} stub(s) → shared table ${s.sharedRecords} record(s), ${s.sharedBytes} bytes`,
    `  v2: functions with sig ${pct(s.functionSymbolsWithSig, s.functionSymbols)} of ${s.functionSymbols}; types with members ${pct(s.typeSymbolsWithMembers, s.typeSymbols)} of ${s.typeSymbols}; variables/fields/params with declared type ${pct(s.varSymbolsWithDeclaredType, s.varSymbols)} of ${s.varSymbols}; type refs resolved ${pct(s.typeRefsResolved, s.typeRefs)} of ${s.typeRefs}`,
    `  tier mix: ${mix(s.tierMix)}`,
    `  def.where mix: ${mix(s.whereMix)}`,
    `  role mix: ${mix(s.roleMix)}`,
    `  kind mix: ${mix(s.kindMix)}`,
    `  warnings: ${r.warnings.length}${r.warnings.length > 0 ? `\n    ${r.warnings.slice(0, 20).join("\n    ")}` : ""}`,
    `  problems: ${r.problems.length}${r.problems.length > 0 ? `\n    ${r.problems.slice(0, 50).join("\n    ")}` : ""}`,
  ].join("\n");
}
