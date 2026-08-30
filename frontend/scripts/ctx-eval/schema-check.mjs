// SPDX-License-Identifier: AGPL-3.0-only
// Conformance suite point 1 (intel v3 brief §5.1): every `files/*.intel.json`
// and the shared doc of one built codebase must parse with the served zod
// schemas AND still carry the v2 fields after parsing (zod strips unknown
// keys, so a passing parse alone proves nothing about `sig`/`type`/`def`).
//
//   node --import tsx scripts/ctx-eval/schema-check.mjs --dir=static/code_sequential/<lang>/<slug> [--out=<json>]
//
// Prints a JSON summary (counts, never adjectives) and exits 1 when any
// document fails to parse or a stub points at an id the shared doc lacks.
import fs from "node:fs";
import path from "node:path";
import {
  CodeFileIntelSchema,
  CodeIntelSharedSchema,
  intelSharedFiles,
} from "@monkeytype/schemas/codebases";

const argv = process.argv.slice(2);
const arg = (n, d) => {
  const a = argv.find((x) => x.startsWith(`--${n}=`));
  return a === undefined ? d : a.slice(n.length + 3);
};
const dir = path.resolve(arg("dir", ""));
if (dir === "" || !fs.existsSync(path.join(dir, "index.json"))) {
  console.error("usage: --dir=<static/code_sequential/<lang>/<slug>>");
  process.exit(2);
}
const index = JSON.parse(fs.readFileSync(path.join(dir, "index.json"), "utf8"));

const counter = () => ({
  symbols: 0,
  stubs: 0,
  sig: 0,
  type: 0,
  members: 0,
  memberRows: 0,
  memberSig: 0,
  memberType: 0,
  memberDoc: 0,
  memberSymbol: 0,
  declaredType: 0,
  doc: 0,
  defUrl: 0,
  defModule: 0,
  defLine: 0,
  exported: 0,
  paramDoc: 0,
  typeRefsResolved: 0,
  typeRefs: 0,
  where: {},
  kinds: {},
});
const count = (c, s) => {
  c.symbols++;
  if (s.shared === true) {
    c.stubs++;
    return;
  }
  c.kinds[s.kind] = (c.kinds[s.kind] ?? 0) + 1;
  c.where[s.def.where] = (c.where[s.def.where] ?? 0) + 1;
  const ref = (r) => {
    if (r === undefined) return;
    c.typeRefs++;
    if (r.symbol !== undefined || r.symbolId !== undefined) c.typeRefsResolved++;
  };
  if (s.sig !== undefined) {
    c.sig++;
    for (const p of s.sig.params) {
      ref(p.type);
      if (p.doc !== undefined) c.paramDoc++;
    }
    for (const p of s.sig.returns) ref(p.type);
  }
  if (s.type !== undefined) {
    c.type++;
    if (s.type.members.length > 0) c.members++;
    for (const m of s.type.members) {
      c.memberRows++;
      if (m.sig !== undefined) c.memberSig++;
      if (m.type !== undefined) c.memberType++;
      if (m.doc !== undefined) c.memberDoc++;
      if (m.symbol !== undefined || m.symbolId !== undefined) c.memberSymbol++;
      ref(m.type);
    }
  }
  if (s.declaredType !== undefined) {
    c.declaredType++;
    ref(s.declaredType);
  }
  if (s.doc !== undefined) c.doc++;
  if (s.def.url !== undefined) c.defUrl++;
  if (s.def.module !== undefined) c.defModule++;
  if (s.def.line !== undefined) c.defLine++;
  if (s.exported !== undefined) c.exported++;
};

const out = {
  dir: path.relative(process.cwd(), dir),
  index: { intel: index.intel, intelShared: index.intelShared },
  files: { parsed: 0, failed: 0, bytes: 0, lines: 0, refs: 0, enclosing: 0, errors: [] },
  shared: { parsed: false, failed: 0, bytes: 0, errors: [], symbols: 0, unresolvedStubs: 0 },
  inline: counter(),
  sharedSymbols: counter(),
};
const stubIds = new Set();
const filesDir = path.join(dir, "files");
for (const f of fs.readdirSync(filesDir).sort()) {
  if (!f.endsWith(".intel.json")) continue;
  const raw = fs.readFileSync(path.join(filesDir, f), "utf8");
  out.files.bytes += Buffer.byteLength(raw);
  const r = CodeFileIntelSchema.safeParse(JSON.parse(raw));
  if (!r.success) {
    out.files.failed++;
    if (out.files.errors.length < 5) out.files.errors.push(`${f}: ${r.error.issues[0]?.path.join(".")} ${r.error.issues[0]?.message}`);
    continue;
  }
  out.files.parsed++;
  const d = r.data;
  out.files.lines += d.lines.length;
  for (const l of d.lines) {
    out.files.refs += l.refs.length;
    if (l.enclosing !== undefined) out.files.enclosing++;
  }
  for (const s of d.symbols) {
    count(out.inline, s);
    if (s.shared === true) stubIds.add(s.id);
  }
}
const sharedNames = intelSharedFiles(index.intelShared);
if (sharedNames.length > 0) {
  // v3 §2: merge every shard, then check the stubs against the union
  const syms = {};
  for (const name of sharedNames) {
    const raw = fs.readFileSync(path.join(dir, name), "utf8");
    out.shared.bytes += Buffer.byteLength(raw);
    const r = CodeIntelSharedSchema.safeParse(JSON.parse(raw));
    if (!r.success) {
      out.shared.failed++;
      out.shared.errors.push(`${name}: ${r.error.issues[0]?.path.join(".")} ${r.error.issues[0]?.message}`);
      continue;
    }
    out.shared.parsed = true;
    Object.assign(syms, r.data.symbols);
  }
  out.shared.shards = sharedNames.length;
  out.shared.symbols = Object.keys(syms).length;
  for (const s of Object.values(syms)) count(out.sharedSymbols, s);
  for (const id of stubIds) if (syms[id] === undefined) out.shared.unresolvedStubs++;
}
const pct = (a, b) => (b === 0 ? 0 : Math.round((1000 * a) / b) / 10);
const fn = (c) => Object.entries(c.kinds).filter(([k]) => k === "function" || k === "method").reduce((n, [, v]) => n + v, 0);
const ty = (c) => Object.entries(c.kinds).filter(([k]) => ["type", "struct", "interface", "class", "enum"].includes(k)).reduce((n, [, v]) => n + v, 0);
out.summary = {
  filesOk: out.files.failed === 0,
  sharedOk: sharedNames.length === 0 || (out.shared.parsed && out.shared.failed === 0 && out.shared.unresolvedStubs === 0),
  inlineSigPctOfFunctions: pct(out.inline.sig, fn(out.inline)),
  sharedSigPctOfFunctions: pct(out.sharedSymbols.sig, fn(out.sharedSymbols)),
  sharedMembersPctOfTypes: pct(out.sharedSymbols.members, ty(out.sharedSymbols)),
  sharedDocPct: pct(out.sharedSymbols.doc, out.sharedSymbols.symbols - out.sharedSymbols.stubs),
  inlineDocPct: pct(out.inline.doc, out.inline.symbols - out.inline.stubs),
};
const outPath = arg("out");
const text = `${JSON.stringify(out, null, 2)}\n`;
if (outPath !== undefined) fs.writeFileSync(outPath, text);
process.stdout.write(text);
process.exit(out.summary.filesOk && out.summary.sharedOk ? 0 : 1);
