// SPDX-License-Identifier: AGPL-3.0-only
// Conformance-suite reports over ONE built codebase's intel sidecars
// (brief §5.1, §5.6, §5.7): schema parse with the real zod loader + presence
// of the v2 fields, coverage by origin, sizes (raw + gzip), and a cost table
// assembled from build logs. Language-agnostic: it reads only served files.
//
//   node --import tsx scripts/ctx-eval/intel-report.mjs --dir=<static/code_sequential/<lang>/<slug>>
//        --out=<results dir> [--cost=<json with wall/rss per step>]
//   → <out>/schema.json, <out>/coverage.json, <out>/sizes.json (+ cost.json when --cost is given)
import fs from "node:fs";
import path from "node:path";
import zlib from "node:zlib";
import {
  CodeFileIntelSchema,
  CodeIntelSharedSchema,
  CodebaseIndexSchema,
  intelSharedFiles,
  isCodeIntelSymbolStub,
} from "@monkeytype/schemas/codebases";

const argv = process.argv.slice(2);
const arg = (n, d) => {
  const a = argv.find((x) => x.startsWith(`--${n}=`));
  return a === undefined ? d : a.slice(n.length + 3);
};
const dir = path.resolve(arg("dir", ""));
const out = path.resolve(arg("out", "."));
const costIn = arg("cost", undefined);
if (!dir) throw new Error("--dir is required");
fs.mkdirSync(out, { recursive: true });

const index = CodebaseIndexSchema.parse(JSON.parse(fs.readFileSync(path.join(dir, "index.json"), "utf8")));
const filesDir = path.join(dir, "files");
const sidecarNames = fs.readdirSync(filesDir).filter((n) => n.endsWith(".intel.json")).sort();
// v3 §2: one document, or a manifest of prefix shards — merge for reporting
const sharedFiles = intelSharedFiles(index.intelShared);
const shared = sharedFiles.length === 0 ? undefined : sharedFiles.reduce((acc, n) => {
  const doc = CodeIntelSharedSchema.parse(JSON.parse(fs.readFileSync(path.join(dir, n), "utf8")));
  return acc === undefined ? doc : { ...acc, symbols: { ...acc.symbols, ...doc.symbols } };
}, undefined);

/* ------------------------------ 1. schema -------------------------------- */
const schema = { files: 0, parsed: 0, failed: [], v2Fields: { sig: 0, type: 0, declaredType: 0, defModule: 0, defUrl: 0, exported: 0, memberSymbol: 0, paramDoc: 0 }, sharedParsed: shared !== undefined, sharedRecords: shared ? Object.keys(shared.symbols).length : 0 };
const countV2 = (s) => {
  if (s.sig) schema.v2Fields.sig++;
  if (s.type) schema.v2Fields.type++;
  if (s.declaredType) schema.v2Fields.declaredType++;
  if (s.def.module) schema.v2Fields.defModule++;
  if (s.def.url) schema.v2Fields.defUrl++;
  if (s.exported !== undefined) schema.v2Fields.exported++;
  for (const m of s.type?.members ?? []) if (m.symbol !== undefined || m.symbolId !== undefined) schema.v2Fields.memberSymbol++;
  for (const p of s.sig?.params ?? []) if (p.doc) schema.v2Fields.paramDoc++;
};

/* ------------------------------ 6. coverage ------------------------------ */
const FN = new Set(["function", "method"]);
const TY = new Set(["type", "struct", "interface", "class", "enum"]);
const VAR = new Set(["variable", "constant", "parameter", "field"]);
const origins = { corpus: 0, stdlib: 0, external: 0 };
/** a package/module is a directory: it has no declaration line to jump to */
const DIRLIKE = new Set(["package", "module"]);
const mk = () => ({ symbols: 0, functions: 0, functionsWithSig: 0, types: 0, typesWithMembers: 0, typesWithType: 0, vars: 0, varsWithDeclaredType: 0, withDoc: 0, members: 0, membersWithDoc: 0, membersWithSymbol: 0, typeRefs: 0, typeRefsResolved: 0, paramDocs: 0, params: 0, fileBacked: 0, fileBackedWithLine: 0, paramsUnnamed: 0 });
const byOrigin = { corpus: mk(), stdlib: mk(), external: mk(), all: mk() };
const seen = new Set();
let unresolvedRefs = 0;
// `countUnresolved` is true for exactly one of the two accumulator passes below,
// so `unresolvedRefs` stays a per-symbol total instead of being counted twice.
const walkRefs = (s, acc, resolvable, countUnresolved) => {
  const ref = (r) => {
    if (!r) return;
    acc.typeRefs++;
    const ok = (r.symbol !== undefined) || (r.symbolId !== undefined && resolvable(r.symbolId));
    if (ok) acc.typeRefsResolved++;
    else if (countUnresolved && /[A-Za-z]/.test(r.text) && !/^(\.\.\.)?(\*|\[\]|map\[|chan |<-chan |chan<- |func\(|\[\d*\])*(bool|byte|rune|string|error|any|u?int(8|16|32|64)?|uintptr|float(32|64)|complex(64|128)|struct\{\}|interface\{\}|comparable)$/.test(r.text)) unresolvedRefs++;
  };
  const sig = (g) => {
    if (!g) return;
    ref(g.receiver?.type);
    for (const p of g.params) { acc.params++; if (p.doc) acc.paramDocs++; if (!p.name) acc.paramsUnnamed++; ref(p.type); }
    for (const p of g.returns) ref(p.type);
  };
  ref(s.declaredType);
  sig(s.sig);
  if (s.type) {
    ref(s.type.underlying);
    for (const e of s.type.extends ?? []) ref(e);
    for (const e of s.type.implements ?? []) ref(e);
    for (const m of s.type.members) { acc.members++; if (m.doc) acc.membersWithDoc++; if (m.symbol !== undefined || m.symbolId !== undefined) acc.membersWithSymbol++; ref(m.type); sig(m.sig); }
  }
};
const tally = (s, resolvable) => {
  if (seen.has(s.id)) return;
  seen.add(s.id);
  const o = s.def.where;
  origins[o] = (origins[o] ?? 0) + 1;
  const accs = [byOrigin[o] ?? byOrigin.all, byOrigin.all];
  for (const [i, acc] of accs.entries()) {
    acc.symbols++;
    if (FN.has(s.kind)) { acc.functions++; if (s.sig) acc.functionsWithSig++; }
    if (TY.has(s.kind)) { acc.types++; if (s.type) acc.typesWithType++; if (s.type && s.type.members.length > 0) acc.typesWithMembers++; }
    if (VAR.has(s.kind)) { acc.vars++; if (s.declaredType) acc.varsWithDeclaredType++; }
    if (s.doc && s.doc.length > 0) acc.withDoc++;
    if (!DIRLIKE.has(s.kind)) { acc.fileBacked++; if (s.def.line !== undefined) acc.fileBackedWithLine++; }
    walkRefs(s, acc, resolvable, i === 0);
  }
};

/* -------------------------------- sizes ---------------------------------- */
const gz = (buf) => zlib.gzipSync(buf, { level: 6 }).length;
let sidecarBytes = 0, sidecarGz = 0, plainBytes = 0, stubs = 0, inline = 0, lines = 0, refs = 0;
const perFile = [];
for (const n of sidecarNames) {
  schema.files++;
  const raw = fs.readFileSync(path.join(filesDir, n));
  let doc;
  try {
    doc = CodeFileIntelSchema.parse(JSON.parse(raw.toString("utf8")));
    schema.parsed++;
  } catch (e) {
    schema.failed.push(`${n}: ${String(e).slice(0, 200)}`);
    continue;
  }
  const plain = fs.statSync(path.join(filesDir, n.replace(/\.intel\.json$/, ".json"))).size;
  sidecarBytes += raw.length; sidecarGz += gz(raw); plainBytes += plain;
  perFile.push({ file: n, bytes: raw.length, gzip: gz(raw), plainBytes: plain, symbols: doc.symbols.length, lines: doc.lines.length });
  lines += doc.lines.length;
  for (const l of doc.lines) refs += l.refs.length;
  const fileIds = new Set(doc.symbols.map((s) => s.id));
  const resolvable = (id) => fileIds.has(id) || (shared?.symbols[id] !== undefined);
  for (const s of doc.symbols) {
    if (isCodeIntelSymbolStub(s)) { stubs++; const rec = shared?.symbols[s.id]; if (rec) { countV2(rec); tally(rec, resolvable); } continue; }
    inline++; countV2(s); tally(s, resolvable);
  }
}
if (shared) for (const s of Object.values(shared.symbols)) { if (!seen.has(s.id)) { countV2(s); tally(s, (id) => shared.symbols[id] !== undefined); } }
const sharedRaw = Buffer.concat(sharedFiles.map((n) => fs.readFileSync(path.join(dir, n))));
const pct = (n, d) => (d === 0 ? null : Math.round((1000 * n) / d) / 10);
const coverage = {
  codebase: `${index.language}/${index.codebase}`, commit: index.commit, tool: index.intel?.tool, tier: index.intel?.tier,
  sidecars: schema.files, servedFiles: index.totals.files, lineRecords: lines, refs,
  symbolsDistinct: seen.size, symbolsInlineEntries: inline, symbolsStubEntries: stubs, origins,
  byOrigin: Object.fromEntries(Object.entries(byOrigin).map(([k, a]) => [k, {
    symbols: a.symbols,
    sigPct: pct(a.functionsWithSig, a.functions), functions: a.functions,
    membersPct: pct(a.typesWithMembers, a.types), typeInfoPct: pct(a.typesWithType, a.types), types: a.types,
    declaredTypePct: pct(a.varsWithDeclaredType, a.vars), vars: a.vars,
    docPct: pct(a.withDoc, a.symbols),
    members: a.members, membersWithDocPct: pct(a.membersWithDoc, a.members), membersDrillablePct: pct(a.membersWithSymbol, a.members),
    typeRefs: a.typeRefs, typeRefsResolvedPct: pct(a.typeRefsResolved, a.typeRefs),
    params: a.params, paramDocs: a.paramDocs, paramsUnnamed: a.paramsUnnamed,
    // "can the panel jump to the declaration?" — package/module symbols are
    // directories and are excluded from the denominator
    fileBacked: a.fileBacked, defLinePct: pct(a.fileBackedWithLine, a.fileBacked), defLineMissing: a.fileBacked - a.fileBackedWithLine,
  }])),
  unresolvedNamedTypeRefs: unresolvedRefs,
  perParamDocs: byOrigin.all.paramDocs,
};
const sizes = {
  sidecarBytes, sidecarGzipBytes: sidecarGz, sidecars: schema.files, bytesPerSidecar: Math.round(sidecarBytes / Math.max(1, schema.files)),
  sharedBytes: sharedRaw.length, sharedGzipBytes: sharedRaw.length ? gz(sharedRaw) : 0, sharedRecords: schema.sharedRecords,
  plainBytes, sidecarToPlainRatio: Math.round((100 * sidecarBytes) / Math.max(1, plainBytes)) / 100,
  gzipRatio: Math.round((100 * sidecarBytes) / Math.max(1, sidecarGz)) / 100,
  perFile: perFile.sort((a, b) => b.bytes - a.bytes),
};
fs.writeFileSync(path.join(out, "schema.json"), `${JSON.stringify(schema, null, 1)}\n`);
fs.writeFileSync(path.join(out, "coverage.json"), `${JSON.stringify(coverage, null, 1)}\n`);
fs.writeFileSync(path.join(out, "sizes.json"), `${JSON.stringify(sizes, null, 1)}\n`);
if (costIn) {
  const cost = JSON.parse(fs.readFileSync(costIn, "utf8"));
  cost.sidecarBytes = sidecarBytes; cost.sidecarGzipBytes = sidecarGz; cost.sharedBytes = sharedRaw.length; cost.sharedGzipBytes = sizes.sharedGzipBytes;
  cost.bytesPerFile = sizes.bytesPerSidecar; cost.gzipRatio = sizes.gzipRatio;
  fs.writeFileSync(path.join(out, "cost.json"), `${JSON.stringify(cost, null, 1)}\n`);
}
console.log(JSON.stringify({ schema: { files: schema.files, parsed: schema.parsed, failed: schema.failed.length, v2: schema.v2Fields }, coverage: { ...coverage, byOrigin: undefined }, byOrigin: coverage.byOrigin, sizes: { ...sizes, perFile: undefined } }, null, 1));
