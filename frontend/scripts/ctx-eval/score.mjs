// SPDX-License-Identifier: AGPL-3.0-only
// Score a prototype's capture against the ground truth (design-runtimeEval
// §4.4–4.5, adapted to the intel sidecar). Per target (segment with truth):
//   candidate = ctx.elements.find(segmentIndex).candidates.filter(confidence>=0.3)[0]
//   covered   = candidate defined
//   correct   = (a) truth corpus & basename(candidate.def.path) == basename(truth.defPath)
//             | (b) truth stdlib/external & (candidate.url|qualifiedName|def.pkg) contains the
//                   truth package's last segment AND the symbol name
//             | (c) norm(candidate.signature) == norm(truth.signature)
//   kindMatch by table. Aggregates: coverage / precision / recall, also per tag;
//   latency percentiles; sidecar bytes per file; tier mix; doc coverage.
// Merges into <results>/<proto>.json, preserving an existing `manual` block.
//
//   node scripts/ctx-eval/score.mjs --proto=<id> --truth=<truth.json> --capture=<results/<proto>>
//        [--lines=<lines.json>] [--out=<results/<proto>.json>] [--perf=<perf dir>]
import fs from "node:fs";
import path from "node:path";
import { execSync } from "node:child_process";
import { fileURLToPath } from "node:url";

const here = path.dirname(fileURLToPath(import.meta.url));
const argv = process.argv.slice(2);
const arg = (n, d) => {
  const a = argv.find((x) => x.startsWith(`--${n}=`));
  return a === undefined ? d : a.slice(n.length + 3);
};
const proto = arg("proto", "base");
const captureDir = path.resolve(arg("capture", `./results-${proto}`));
const truthPath = arg(
  "truth",
  path.join(path.dirname(captureDir), "truth.json"),
);
const linesPath = arg("lines", path.join(here, "lines.json"));
const outPath = arg(
  "out",
  path.join(path.dirname(captureDir), `${proto}.json`),
);
const perfDir = arg("perf", path.join(captureDir, "perf"));

const lines = JSON.parse(fs.readFileSync(linesPath, "utf8"));
const truth = fs.existsSync(truthPath)
  ? JSON.parse(fs.readFileSync(truthPath, "utf8"))
  : {};
const capture = JSON.parse(
  fs.readFileSync(path.join(captureDir, "capture.json"), "utf8"),
);
const ctxOf = (id) => {
  const p = path.join(captureDir, "ctx", `${id.replace(/[/:]/g, "_")}.json`);
  return fs.existsSync(p) ? JSON.parse(fs.readFileSync(p, "utf8")) : undefined;
};

const norm = (s) =>
  String(s ?? "")
    .replace(/^\s*(func|def|fn|function)\s+/, "")
    .replace(/\(\s*[a-z_]\w*\s+(\*?[A-Z]\w*)\s*\)/, "($1)") // strip receiver names
    .replace(/\s+/g, " ")
    .trim();
const KIND_TABLE = {
  function: ["function"],
  method: ["method", "function"],
  type: ["type", "struct", "interface", "class", "enum"],
  class: ["class", "type", "struct"],
  field: ["field"],
  variable: ["variable", "constant"],
  constant: ["constant", "variable"],
  parameter: ["parameter", "variable"],
  package: ["package", "module"],
  module: ["module", "package"],
  // truth kinds from truth-lsp.mjs (rust/zig) and truth-ts.mjs
  struct: ["struct", "type", "class"],
  interface: ["interface", "type"],
  enum: ["enum", "type"],
  // truth kinds from truth-cc.mjs (clangd): macros are constants (object-like)
  // or functions (function-like); enumerators are constants; unions are structs
  macro: ["constant", "function"],
  enumerator: ["constant"],
  union: ["struct", "type"],
  namespace: ["package", "module"],
  typedef: ["type", "struct", "class", "enum"],
};
const base = (p) =>
  String(p ?? "")
    .split("/")
    .pop();
const lastSeg = (p) =>
  String(p ?? "")
    .replace(/\$GOROOT\/src\//, "")
    .split("/")
    .filter(Boolean)
    .slice(-2)[0] ?? "";

const targets = []; // {id, tags, segmentIndex, text, truth, candidate, covered, correct, kindMatch}
for (const L of lines) {
  const t = truth[L.id];
  const cap = ctxOf(L.id);
  const elements = cap?.ctx?.elements ?? [];
  for (const tg of t?.targets ?? []) {
    if (!tg.truth) continue;
    const el = elements.find((e) => e.element.segmentIndex === tg.segmentIndex);
    const candidate = (el?.candidates ?? []).filter(
      (c) => (c.confidence ?? 0) >= 0.3,
    )[0];
    const covered = candidate !== undefined;
    let correct = false;
    if (covered) {
      const tr = tg.truth;
      if (tr.where === "corpus") {
        correct =
          candidate.def?.where === "corpus" &&
          base(candidate.def?.path) === base(tr.defPath);
      } else if (tr.where === "stdlib" || tr.where === "external") {
        const pkgSeg = tr.pkg ?? lastSeg(tr.defPath); // truth.pkg is set by every truth script (last path segment of the package/module/crate)
        const hay = `${candidate.url ?? ""} ${candidate.qualifiedName ?? ""} ${candidate.def?.pkg ?? ""} ${candidate.def?.path ?? ""}`;
        correct =
          candidate.def?.where !== "corpus" &&
          hay.includes(tg.text) &&
          (pkgSeg === "" || hay.includes(pkgSeg));
      }
      if (
        !correct &&
        tr.signature &&
        norm(candidate.signature) === norm(tr.signature)
      ) {
        correct = true;
      }
    }
    const kindMatch =
      covered && (KIND_TABLE[tg.truth.kind] ?? []).includes(candidate.kind);
    targets.push({
      id: L.id,
      tags: L.tags,
      language: L.language,
      segmentIndex: tg.segmentIndex,
      text: tg.text,
      truthWhere: tg.truth.where,
      truthKind: tg.truth.kind,
      candidateKind: candidate?.kind,
      candidateWhere: candidate?.def?.where,
      covered,
      correct,
      kindMatch,
    });
  }
}
const ratio = (n, d) => (d === 0 ? null : Math.round((n / d) * 1000) / 1000);
const agg = (ts) => ({
  targets: ts.length,
  coverage: ratio(ts.filter((t) => t.covered).length, ts.length),
  precision: ratio(
    ts.filter((t) => t.correct).length,
    ts.filter((t) => t.covered).length,
  ),
  recall: ratio(ts.filter((t) => t.correct).length, ts.length),
  kindMatch: ratio(
    ts.filter((t) => t.kindMatch).length,
    ts.filter((t) => t.covered).length,
  ),
});
const tags = [...new Set(lines.flatMap((l) => l.tags))].sort();
const byTag = Object.fromEntries(
  tags.map((tag) => [tag, agg(targets.filter((t) => t.tags.includes(tag)))]),
);
const byLanguage = Object.fromEntries(
  [...new Set(lines.map((l) => l.language))].map((lg) => [
    lg,
    agg(targets.filter((t) => t.language === lg)),
  ]),
);
const pct = (xs, p) => {
  const a = xs.filter((x) => typeof x === "number").sort((x, y) => x - y);
  if (a.length === 0) return null;
  return a[Math.min(a.length - 1, Math.floor((p / 100) * a.length))];
};
const cold = capture.lines.map((l) => l.cold);
const warm = capture.lines.map((l) => l.warm);
const byFile = {};
for (const l of capture.lines) {
  const L = lines.find((x) => x.id === l.id);
  if (!L) continue;
  const key = `${L.language}/${L.codebase}/${L.fileId}`;
  byFile[key] ??= {
    prepareBytes: l.prepareBytes ?? null,
    tier: l.tier ?? null,
    tool: l.tool ?? null,
  };
}
// doc coverage + tier mix from the captured ctx dumps (candidates seen)
let cands = 0,
  withDoc = 0;
const tierMix = {};
for (const L of lines) {
  const cap = ctxOf(L.id);
  for (const e of cap?.ctx?.elements ?? []) {
    for (const c of e.candidates ?? []) {
      cands++;
      if (c.doc) withDoc++;
      tierMix[c.tier ?? "?"] = (tierMix[c.tier ?? "?"] ?? 0) + 1;
    }
  }
}
let checkPassed = null,
  p95 = null,
  profileReport = null;
if (fs.existsSync(path.join(perfDir, "check.txt"))) {
  const txt = fs.readFileSync(path.join(perfDir, "check.txt"), "utf8");
  checkPassed =
    !/FAIL|"ok":\s*false/i.test(txt) && !/error/i.test(txt.slice(-300));
  const m = /"avgMs":\s*([\d.]+)/.exec(txt);
  p95 = m ? Number(m[1]) : null;
}
const rep = fs.existsSync(perfDir)
  ? fs.readdirSync(perfDir).find((f) => /profile.*\.(md|txt|json)$/.test(f))
  : undefined;
if (rep) profileReport = path.join(perfDir, rep);
let branch = null,
  commit = null;
try {
  branch = execSync("git rev-parse --abbrev-ref HEAD", {
    cwd: here,
    encoding: "utf8",
  }).trim();
  commit = execSync("git rev-parse HEAD", {
    cwd: here,
    encoding: "utf8",
  }).trim();
} catch {
  /* not a git checkout */
}

const prev = fs.existsSync(outPath)
  ? JSON.parse(fs.readFileSync(outPath, "utf8"))
  : {};
const result = {
  proto,
  branch,
  commit,
  port: Number((capture.base.match(/:(\d+)/) ?? [])[1] ?? 0),
  capturedAt: capture.capturedAt,
  parity: prev.parity ?? { ok: null, mismatches: [] },
  lines: {
    total: lines.length,
    captured: capture.lines.length,
    landed: capture.lines.filter((l) => l.landed).length,
    timeouts: capture.lines.filter((l) => l.timeout).length,
  },
  coverage: {
    all: agg(targets).coverage,
    byTag: Object.fromEntries(tags.map((t) => [t, byTag[t].coverage])),
    languages: Object.fromEntries(
      Object.entries(byLanguage).map(([k, v]) => [k, v.coverage]),
    ),
  },
  correctness: {
    precision: agg(targets).precision,
    recall: agg(targets).recall,
    kindMatch: agg(targets).kindMatch,
    byTag,
    byLanguage,
  },
  latencyMs: {
    coldP50: pct(cold, 50),
    coldP95: pct(cold, 95),
    warmP50: pct(warm, 50),
    warmP95: pct(warm, 95),
    prepareMs: pct(
      capture.lines.map((l) => l.prepareMs),
      50,
    ),
    timeouts: capture.lines.filter((l) => l.timeout).length,
  },
  sidecar: {
    byFile,
    bytesPerFileP50: pct(
      Object.values(byFile).map((f) => f.prepareBytes),
      50,
    ),
    tierMix,
    docCoverage: ratio(withDoc, cands),
    candidates: cands,
  },
  keystroke: {
    checkPassed,
    p95Ms: p95,
    baseOffP95Ms: prev.keystroke?.baseOffP95Ms ?? null,
    deltaP95Ms:
      typeof prev.keystroke?.baseOffP95Ms === "number" &&
      typeof p95 === "number"
        ? Math.round((p95 - prev.keystroke.baseOffP95Ms) * 100) / 100
        : null,
    profileReport,
  },
  payload: capture.payload,
  errors: capture.errors,
  shots: capture.lines
    .filter((l) => l.shots)
    .map((l) => ({ id: l.id, ...l.shots })),
  targets,
  manual: prev.manual ?? {
    shippingChanges: [],
    buildTimeCost: "",
    languagesSupported: [],
    limitations: [],
    timeSpentH: 0,
    blockedOn: [],
  },
};
fs.writeFileSync(outPath, JSON.stringify(result, null, 2));
const a = agg(targets);
console.log(
  `${proto}: ${targets.length} target(s) with truth — coverage ${a.coverage} precision ${a.precision} recall ${a.recall} kindMatch ${a.kindMatch}; cold p50 ${result.latencyMs.coldP50}ms; sidecar p50 ${result.sidecar.bytesPerFileP50} B/file; doc coverage ${result.sidecar.docCoverage}`,
);
console.log(`wrote ${outPath}`);
