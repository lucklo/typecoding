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
  CodeFileIntelSchema,
  CodeFileSchema,
  CodebaseIndexSchema,
  CodebaseSpineSchema,
  type CodeFile,
  type CodeFileIntel,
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

function emptyStats(): IntelCheckStats {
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
  };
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
  },
): void {
  const { stats, problems } = ctx;
  const tag = intel.fileId;
  if (intel.fileId !== file.fileId) {
    problems.push(`${tag}: sidecar fileId ${intel.fileId} != ${file.fileId}`);
  }
  bump(stats.tierMix, `file:${intel.tier}`);
  const ids = new Set<string>();
  intel.symbols.forEach((s, i) => {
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
      const sym = intel.symbols[symbolIndex];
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
  try {
    const index = CodebaseIndexSchema.parse(
      JSON.parse(await readFile(join(dir, "index.json"), "utf8")),
    );
    const spine = CodebaseSpineSchema.parse(
      JSON.parse(await readFile(join(dir, index.spine), "utf8")),
    );
    spineIds = new Set(spine.map((e) => e.fileId));
    expectedFiles = index.intel?.files;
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
    `  warnings: ${r.warnings.length}${r.warnings.length > 0 ? `\n    ${r.warnings.slice(0, 20).join("\n    ")}` : ""}`,
    `  problems: ${r.problems.length}${r.problems.length > 0 ? `\n    ${r.problems.slice(0, 50).join("\n    ")}` : ""}`,
  ].join("\n");
}
