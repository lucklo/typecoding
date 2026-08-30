// Conformance suite point 6 (coverage report): over one built codebase dir
// (files/*.intel.json + the shared doc), per origin corpus · stdlib · external:
// % symbols with a structured `sig` (of function-like symbols), % type-like
// symbols with `type.members`, % with doc; unresolved refs; per-param docs.
// Symbols are counted ONCE by id (a stdlib symbol referenced from 300 files is
// one symbol). `--stats=` adds the extractor's identifier resolution numbers.
//
//   node scripts/ctx-eval/suite/coverage.mjs --dir=<static/code_sequential/<lang>/<slug>> [--stats=<frontend/.cache/intel/<lang>/<slug>/stats.json>]
import fs from "node:fs";
import path from "node:path";

const argv = process.argv.slice(2);
const arg = (n, d) => {
  const a = argv.find((x) => x.startsWith(`--${n}=`));
  return a === undefined ? d : a.slice(n.length + 3);
};
const dir = path.resolve(arg("dir"));
const statsPath = arg("stats", undefined);

const idx = JSON.parse(fs.readFileSync(path.join(dir, "index.json"), "utf8"));
// v3 §2: one document, or a manifest of prefix shards — merged for reporting
const sharedNames =
  idx.intelShared === undefined
    ? []
    : typeof idx.intelShared === "string"
      ? [idx.intelShared]
      : idx.intelShared.shards.map((s) => s.file);
const shared = Object.assign(
  {},
  ...sharedNames.map(
    (n) => JSON.parse(fs.readFileSync(path.join(dir, n), "utf8")).symbols ?? {},
  ),
);

const FUNC_KINDS = new Set(["function", "method"]);
const TYPE_KINDS = new Set(["type", "struct", "interface", "class", "enum"]);
const VALUE_KINDS = new Set(["variable", "constant", "parameter", "field"]);

const byId = new Map(); // id → symbol (materialised)
const refsByWhere = { corpus: 0, stdlib: 0, external: 0 };
let refs = 0;
let lines = 0;
let typeableLinesWithRef = 0;
let fileCount = 0;
let sidecarBytes = 0;
for (const n of fs.readdirSync(path.join(dir, "files")).sort()) {
  if (!n.endsWith(".intel.json")) continue;
  fileCount++;
  const p = path.join(dir, "files", n);
  sidecarBytes += fs.statSync(p).size;
  const d = JSON.parse(fs.readFileSync(p, "utf8"));
  const syms = d.symbols.map((s) => (s.shared === true ? shared[s.id] : s));
  for (const s of syms) if (s !== undefined && !byId.has(s.id)) byId.set(s.id, s);
  lines += d.lines.length;
  for (const L of d.lines) {
    if (L.refs.length > 0) typeableLinesWithRef++;
    for (const r of L.refs) {
      refs++;
      const s = syms[r[1]];
      if (s?.def?.where) refsByWhere[s.def.where] = (refsByWhere[s.def.where] ?? 0) + 1;
    }
  }
}

const bucket = () => ({
  symbols: 0,
  functionLike: 0,
  functionLikeWithSig: 0,
  sigOnOtherKinds: 0,
  sigParams: 0,
  sigParamsWithDoc: 0,
  sigParamsTyped: 0,
  sigWithTypedReturn: 0,
  typeParams: 0,
  typeLike: 0,
  typeLikeWithShape: 0,
  typeLikeWithMembers: 0,
  typeLikeWithMemberTotal: 0,
  typeLikeEmptyMemberTotal: 0,
  members: 0,
  membersWithDoc: 0,
  membersWithSig: 0,
  membersDrillable: 0,
  valueLike: 0,
  valueLikeWithDeclaredType: 0,
  withDoc: 0,
  exported: 0,
  exportedWithDoc: 0,
  withUrl: 0,
  withVersion: 0,
  typeRefs: 0,
  typeRefsResolved: 0,
  typeRefParts: 0,
});
const per = { corpus: bucket(), stdlib: bucket(), external: bucket(), all: bucket() };
const kinds = {};
const modules = { stdlib: {}, external: {} };

function add(b, s) {
  b.symbols++;
  const fn = FUNC_KINDS.has(s.kind);
  if (fn) {
    b.functionLike++;
    if (s.sig !== undefined) b.functionLikeWithSig++;
  } else if (s.sig !== undefined) {
    b.sigOnOtherKinds++;
  }
  const countRef = (r) => {
    if (r === undefined) return;
    b.typeRefs++;
    if (r.symbol !== undefined || r.symbolId !== undefined) b.typeRefsResolved++;
    b.typeRefParts += r.parts?.length ?? 0;
  };
  if (s.sig !== undefined) {
    for (const p of s.sig.params) {
      b.sigParams++;
      if (p.doc !== undefined) b.sigParamsWithDoc++;
      if (p.type !== undefined) b.sigParamsTyped++;
      countRef(p.type);
    }
    if (s.sig.returns.some((r) => r.type !== undefined)) b.sigWithTypedReturn++;
    for (const r of s.sig.returns) countRef(r.type);
  }
  if (TYPE_KINDS.has(s.kind) && typeof s.signature === "string" && s.signature.startsWith("type parameter ")) {
    b.typeParams++; // a type parameter has no shape/members by nature
  } else if (TYPE_KINDS.has(s.kind)) {
    b.typeLike++;
    if (s.type !== undefined) {
      b.typeLikeWithShape++;
      if (s.type.members.length > 0) b.typeLikeWithMembers++;
      else if ((s.type.memberTotal ?? 0) > 0) b.typeLikeWithMemberTotal++; // light record (level>1): count only
      else b.typeLikeEmptyMemberTotal++;
      for (const m of s.type.members) {
        b.members++;
        if (m.doc !== undefined) b.membersWithDoc++;
        if (m.sig !== undefined) b.membersWithSig++;
        if (m.symbol !== undefined || m.symbolId !== undefined) b.membersDrillable++;
        countRef(m.type);
      }
      for (const r of s.type.extends ?? []) countRef(r);
      for (const r of s.type.implements ?? []) countRef(r);
      countRef(s.type.underlying);
    }
  }
  if (VALUE_KINDS.has(s.kind)) {
    b.valueLike++;
    if (s.declaredType !== undefined) b.valueLikeWithDeclaredType++;
    countRef(s.declaredType);
  }
  if (s.doc !== undefined && s.doc.length > 0) b.withDoc++;
  if (s.exported === true) {
    b.exported++;
    if (s.doc !== undefined && s.doc.length > 0) b.exportedWithDoc++;
  }
  if (s.def?.url !== undefined) b.withUrl++;
  if (s.def?.version !== undefined) b.withVersion++;
}

for (const s of byId.values()) {
  const w = s.def?.where ?? "corpus";
  add(per[w] ?? per.corpus, s);
  add(per.all, s);
  kinds[s.kind] = (kinds[s.kind] ?? 0) + 1;
  if ((w === "stdlib" || w === "external") && s.def.module !== undefined) {
    const k = `${s.def.module}${s.def.version ? `@${s.def.version}` : ""}`;
    modules[w][k] = (modules[w][k] ?? 0) + 1;
  }
}

const pct = (a, b) => (b === 0 ? null : Number(((100 * a) / b).toFixed(1)));
const summary = {};
for (const [w, b] of Object.entries(per)) {
  summary[w] = {
    symbols: b.symbols,
    sigPct: pct(b.functionLikeWithSig, b.functionLike),
    functionLike: b.functionLike,
    sigOnOtherKinds: b.sigOnOtherKinds,
    membersPct: pct(b.typeLikeWithMembers, b.typeLike),
    membersPctInclCountOnly: pct(b.typeLikeWithMembers + b.typeLikeWithMemberTotal, b.typeLike),
    shapePct: pct(b.typeLikeWithShape, b.typeLike),
    typeLike: b.typeLike,
    typeParams: b.typeParams,
    typeLikeEmpty: b.typeLikeEmptyMemberTotal,
    docPct: pct(b.withDoc, b.symbols),
    exported: b.exported,
    exportedDocPct: pct(b.exportedWithDoc, b.exported),
    declaredTypePct: pct(b.valueLikeWithDeclaredType, b.valueLike),
    paramDocs: b.sigParamsWithDoc,
    paramDocPct: pct(b.sigParamsWithDoc, b.sigParams),
    paramsTypedPct: pct(b.sigParamsTyped, b.sigParams),
    returnTypedPct: pct(b.sigWithTypedReturn, b.functionLikeWithSig + b.sigOnOtherKinds),
    members: b.members,
    memberDocPct: pct(b.membersWithDoc, b.members),
    memberDrillablePct: pct(b.membersDrillable, b.members),
    typeRefResolvedPct: pct(b.typeRefsResolved, b.typeRefs),
    typeRefs: b.typeRefs,
    typeRefParts: b.typeRefParts,
    urlPct: pct(b.withUrl, b.symbols),
  };
}
const out = {
  dir,
  files: fileCount,
  sidecarBytes,
  uniqueSymbols: byId.size,
  refs,
  refsByWhere,
  lineRecords: lines,
  linesWithRef: typeableLinesWithRef,
  kinds,
  perOrigin: summary,
  topModules: {
    stdlib: Object.entries(modules.stdlib).sort((a, b) => b[1] - a[1]).slice(0, 12),
    external: Object.entries(modules.external).sort((a, b) => b[1] - a[1]).slice(0, 12),
  },
};
if (statsPath !== undefined) {
  const st = JSON.parse(fs.readFileSync(statsPath, "utf8"));
  out.extractor = {
    identifiers: st.identifiers,
    resolved: st.resolved,
    unresolvedRefs: st.unresolved,
    resolvedPct: pct(st.resolved, st.identifiers),
    unresolvedTop: st.unresolvedTop,
    programs: st.programs,
    programFiles: st.programFiles,
    filesWithoutProgram: st.filesWithoutProgram,
    fullTypes: st.fullTypes,
    lightTypes: st.lightTypes,
    leaks: st.leaks,
  };
}
console.log(JSON.stringify(out, null, 2));
