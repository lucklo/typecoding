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
 *    referenced, % symbols with doc, tier mix, def.where mix, bytes.
 * Returns problems (hard, exit 1) + stats; never throws on a bad sidecar.
 */
import { readdir, readFile, stat } from "node:fs/promises";
import { existsSync } from "node:fs";
import { join } from "node:path";
import {
  CODE_INTEL_MEMBER_CAP,
  CodeFileIntelSchema,
  CodeFileSchema,
  CodeIntelSharedSchema,
  CodebaseIndexSchema,
  CodebaseSpineSchema,
  isCodeIntelSymbolStub,
  type CodeFile,
  type CodeFileIntel,
  type CodeIntelSignature,
  type CodeIntelSymbol,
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
  /** v2: structured records (per-file symbols, stubs excluded) */
  symbolsWithSig: number;
  symbolsWithType: number;
  symbolsWithDeclaredType: number;
  members: number;
  typeRefs: number;
  typeRefsResolved: number;
  sharedStubs: number;
  /** v2 §2: the shared doc */
  sharedSymbols: number;
  sharedBytes: number;
  sharedWithSig: number;
  sharedWithType: number;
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

export function emptyStats(): IntelCheckStats {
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
    symbolsWithSig: 0,
    symbolsWithType: 0,
    symbolsWithDeclaredType: 0,
    members: 0,
    typeRefs: 0,
    typeRefsResolved: 0,
    sharedStubs: 0,
    sharedSymbols: 0,
    sharedBytes: 0,
    sharedWithSig: 0,
    sharedWithType: 0,
  };
}

/** v2 §1 structure checks for one symbol: every `symbol` index inside its
 *  sig/type/declaredType is `< n` (the symbol table it lives in), `parts`
 *  sorted and inside `text`, members capped + sorted (exported first, then
 *  name), memberTotal ≥ members. */
export function checkSymbolStructure(
  s: CodeIntelSymbol,
  n: number,
  tag: string,
  problems: string[],
  stats: IntelCheckStats,
  counters: { sig: keyof IntelCheckStats; type: keyof IntelCheckStats },
): void {
  const ref = (r: CodeIntelTypeRef, what: string): void => {
    stats.typeRefs++;
    if (r.symbol !== undefined) {
      stats.typeRefsResolved++;
      if (r.symbol >= n) {
        problems.push(`${tag}: ${what} type ref #${r.symbol} out of range`);
      }
    }
    let prev = -1;
    for (const p of r.parts ?? []) {
      if (p.symbol >= n) {
        problems.push(`${tag}: ${what} part #${p.symbol} out of range`);
      }
      if (p.at[0] < prev || p.at[0] > p.at[1] || p.at[1] > r.text.length) {
        problems.push(`${tag}: ${what} parts unsorted or outside text`);
      }
      prev = p.at[0];
      if (r.text.slice(p.at[0], p.at[1]) !== p.text) {
        problems.push(
          `${tag}: ${what} part text ${JSON.stringify(p.text)} != slice`,
        );
      }
    }
  };
  const sig = (g: CodeIntelSignature, what: string): void => {
    if (g.receiver?.type !== undefined) {
      ref(g.receiver.type, `${what} receiver`);
    }
    for (const p of g.params) {
      if (p.type !== undefined) {
        ref(p.type, `${what} param ${p.name ?? "?"}`);
      }
    }
    for (const p of g.returns) {
      if (p.type !== undefined) {
        ref(p.type, `${what} return`);
      }
    }
  };
  const what = `symbol ${s.name}`;
  if (s.sig !== undefined) {
    (stats[counters.sig] as number)++;
    sig(s.sig, what);
  }
  if (s.declaredType !== undefined) {
    stats.symbolsWithDeclaredType++;
    ref(s.declaredType, `${what} declaredType`);
  }
  if (s.type !== undefined) {
    (stats[counters.type] as number)++;
    if (s.type.underlying !== undefined) {
      ref(s.type.underlying, `${what} underlying`);
    }
    for (const r of s.type.extends ?? []) {
      ref(r, `${what} extends`);
    }
    for (const r of s.type.implements ?? []) {
      ref(r, `${what} implements`);
    }
    const ms = s.type.members;
    stats.members += ms.length;
    if (ms.length > CODE_INTEL_MEMBER_CAP) {
      problems.push(`${tag}: ${what} has ${ms.length} members (> cap)`);
    }
    if (s.type.memberTotal !== undefined && s.type.memberTotal < ms.length) {
      problems.push(`${tag}: ${what} memberTotal < members`);
    }
    for (let i = 1; i < ms.length; i++) {
      const a = ms[i - 1];
      const b = ms[i];
      if (a === undefined || b === undefined) {
        continue;
      }
      const ea = a.exported === true ? 1 : 0;
      const eb = b.exported === true ? 1 : 0;
      if (ea < eb || (ea === eb && a.name > b.name)) {
        problems.push(`${tag}: ${what} members not sorted at ${b.name}`);
        break;
      }
    }
    for (const m of ms) {
      if (m.symbol !== undefined && m.symbol >= n) {
        problems.push(
          `${tag}: ${what} member ${m.name} #${m.symbol} out of range`,
        );
      }
      if (m.type !== undefined) {
        ref(m.type, `${what} member ${m.name}`);
      }
      if (m.sig !== undefined) {
        sig(m.sig, `${what} member ${m.name}`);
      }
    }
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
  intel: CodeFileIntel,
  ctx: {
    stats: IntelCheckStats;
    problems: string[];
    warnings: string[];
    /** fileId → CodeFile (lazy) for corpus def coordinate checks */
    loadFile?: (fileId: string) => CodeFile | undefined;
    spineIds?: Set<string>;
    /** v2 §2: ids of the shared doc; every stub must be in it */
    sharedIds?: Set<string>;
    /** v2 §2: id → name of the shared records (segment-name check of stubs) */
    sharedNames?: Map<string, string>;
  },
): void {
  const { stats, problems } = ctx;
  const tag = intel.fileId;
  if (intel.fileId !== file.fileId) {
    problems.push(`${tag}: sidecar fileId ${intel.fileId} != ${file.fileId}`);
  }
  bump(stats.tierMix, `file:${intel.tier}`);
  const ids = new Set<string>();
  const n = intel.symbols.length;
  intel.symbols.forEach((s, i) => {
    stats.symbols++;
    if (ids.has(s.id)) {
      problems.push(`${tag}: duplicate symbol id ${s.id}`);
    }
    ids.add(s.id);
    if (isCodeIntelSymbolStub(s)) {
      stats.sharedStubs++;
      if (ctx.sharedIds !== undefined && !ctx.sharedIds.has(s.id)) {
        problems.push(
          `${tag}: shared stub #${i} ${s.id} not in the shared doc`,
        );
      }
      return;
    }
    checkSymbolStructure(s, n, tag, problems, stats, {
      sig: "symbolsWithSig",
      type: "symbolsWithType",
    });
    if (s.doc !== undefined && s.doc.length > 0) {
      stats.symbolsWithDoc++;
    }
    bump(stats.tierMix, s.tier);
    bump(stats.whereMix, s.def.where);
    bump(stats.kindMix, s.kind);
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
      if (intel.symbols[rec.enclosing] === undefined) {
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
      const entry = intel.symbols[symbolIndex];
      const sym =
        entry === undefined
          ? undefined
          : isCodeIntelSymbolStub(entry)
            ? undefined
            : entry;
      if (entry !== undefined && sym === undefined) {
        // a stub: the name check needs the shared record; the id's last
        // descriptor must still name the segment (checked loosely)
        if (ctx.sharedNames !== undefined) {
          const name = ctx.sharedNames.get(entry.id);
          if (
            name !== undefined &&
            !segmentNamesSymbol(seg?.text ?? "", name)
          ) {
            problems.push(
              `${tag}: line ${rec.c}:${rec.l} segment ${segmentIndex} ${JSON.stringify(seg?.text)} != shared symbol ${JSON.stringify(name)}`,
            );
          }
        }
        referenced.add(`${rec.c}:${rec.l}:${segmentIndex}`);
        continue;
      }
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
    stats: emptyStats(),
  };
  const filesDir = join(dir, "files");
  if (!existsSync(filesDir)) {
    report.problems.push(`${dir}: no files/ directory`);
    return report;
  }
  let spineIds: Set<string> | undefined;
  let expectedFiles: number | undefined;
  let sharedIds: Set<string> | undefined;
  let sharedNames: Map<string, string> | undefined;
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
      const raw = await readFile(join(dir, index.intelShared), "utf8");
      report.stats.sharedBytes = Buffer.byteLength(raw);
      try {
        const shared = CodeIntelSharedSchema.parse(JSON.parse(raw));
        const ids = Object.keys(shared.symbols);
        const sorted = [...ids].sort();
        if (ids.some((id, i) => id !== sorted[i])) {
          report.problems.push(`${index.intelShared}: symbol keys not sorted`);
        }
        sharedIds = new Set(ids);
        sharedNames = new Map();
        for (const id of ids) {
          const rec = shared.symbols[id];
          if (rec === undefined) {
            continue;
          }
          report.stats.sharedSymbols++;
          sharedNames.set(id, rec.name);
          if (rec.id !== id) {
            report.problems.push(
              `${index.intelShared}: key ${id} != record id ${rec.id}`,
            );
          }
          if (rec.def.where === "corpus") {
            report.problems.push(
              `${index.intelShared}: corpus symbol ${id} in the shared doc`,
            );
          }
          checkSymbolStructure(
            rec,
            ids.length,
            index.intelShared,
            report.problems,
            report.stats,
            { sig: "sharedWithSig", type: "sharedWithType" },
          );
        }
      } catch (e) {
        report.problems.push(
          `${index.intelShared}: schema parse failed (${String(e).slice(0, 300)})`,
        );
      }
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
    let intel: CodeFileIntel;
    try {
      intel = CodeFileIntelSchema.parse(
        JSON.parse(await readFile(join(filesDir, n), "utf8")),
      );
    } catch (e) {
      report.problems.push(
        `${n}: schema parse failed (${String(e).slice(0, 300)})`,
      );
      continue;
    }
    checkFileIntel(file, intel, {
      stats: report.stats,
      problems: report.problems,
      warnings: report.warnings,
      loadFile: loadFileSync,
      spineIds,
      ...(sharedIds === undefined ? {} : { sharedIds }),
      ...(sharedNames === undefined ? {} : { sharedNames }),
    });
  }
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
    `  symbols: ${s.symbols} (${pct(s.symbolsWithDoc, s.symbols)} with doc)`,
    `  tier mix: ${mix(s.tierMix)}`,
    `  def.where mix: ${mix(s.whereMix)}`,
    `  role mix: ${mix(s.roleMix)}`,
    `  kind mix: ${mix(s.kindMix)}`,
    `  v2: ${s.symbolsWithSig} with sig, ${s.symbolsWithType} with type (${s.members} members), ${s.symbolsWithDeclaredType} with declaredType; ${pct(s.typeRefsResolved, s.typeRefs)} of ${s.typeRefs} type refs resolved; ${s.sharedStubs} shared stubs`,
    `  shared doc: ${s.sharedSymbols} symbol(s), ${s.sharedBytes} bytes (${s.sharedWithSig} with sig, ${s.sharedWithType} with type)`,
    `  warnings: ${r.warnings.length}${r.warnings.length > 0 ? `\n    ${r.warnings.slice(0, 20).join("\n    ")}` : ""}`,
    `  problems: ${r.problems.length}${r.problems.length > 0 ? `\n    ${r.problems.slice(0, 50).join("\n    ")}` : ""}`,
  ].join("\n");
}
