// Conformance suite point 1 (schema): parse every files/*.intel.json with
// CodeFileIntelSchema and the shared doc with CodeIntelSharedSchema (the real
// loader schemas from packages/schemas), then — because zod strips unknown
// keys — count the v2 fields that SURVIVE the parse, so a passing parse with
// missing fields cannot pass silently.
//
//   node scripts/ctx-eval/suite/schema-check.mjs --dir=<static/code_sequential/<lang>/<slug>> [--schemas=<packages/schemas/dist/codebases.mjs>]
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

const here = path.dirname(fileURLToPath(import.meta.url));

const argv = process.argv.slice(2);
const arg = (n, d) => {
  const a = argv.find((x) => x.startsWith(`--${n}=`));
  return a === undefined ? d : a.slice(n.length + 3);
};
const dir = path.resolve(arg("dir"));
const schemasPath = path.resolve(
  arg("schemas", path.join(here, "../../../../packages/schemas/dist/codebases.mjs")),
);
const { CodeFileIntelSchema, CodeIntelSharedSchema, CodebaseIndexSchema } = await import(schemasPath);

const out = {
  dir,
  files: 0,
  parsed: 0,
  failed: [],
  shared: { present: false, parsed: false, symbols: 0, error: undefined },
  index: { parsed: false, intel: undefined, intelShared: undefined },
  v2AfterParse: {
    symbols: 0,
    stubs: 0,
    withSig: 0,
    withSigParams: 0,
    withParamDoc: 0,
    withReceiver: 0,
    withTypeParams: 0,
    withType: 0,
    withMembers: 0,
    membersTotal: 0,
    memberWithSig: 0,
    memberWithSymbol: 0,
    withExtends: 0,
    withImplements: 0,
    withUnderlying: 0,
    withDeclaredType: 0,
    typeRefWithSymbol: 0,
    typeRefWithParts: 0,
    withDoc: 0,
    defModule: 0,
    defVersion: 0,
    defUrl: 0,
    defFileId: 0,
    exportedFlag: 0,
    lines: 0,
    refs: 0,
    enclosing: 0,
  },
  sharedAfterParse: {
    symbols: 0,
    withSig: 0,
    withType: 0,
    withMembers: 0,
    membersTotal: 0,
    withDoc: 0,
    withParamDoc: 0,
    defUrl: 0,
    memberSymbolIdRefs: 0,
  },
  ok: false,
};

function tally(sym, t) {
  t.symbols++;
  if (sym.shared === true) {
    t.stubs = (t.stubs ?? 0) + 1;
    return;
  }
  const countRef = (r) => {
    if (r === undefined) return;
    if (r.symbol !== undefined || r.symbolId !== undefined) t.typeRefWithSymbol = (t.typeRefWithSymbol ?? 0) + 1;
    if (r.parts !== undefined && r.parts.length > 0) t.typeRefWithParts = (t.typeRefWithParts ?? 0) + 1;
  };
  if (sym.sig !== undefined) {
    t.withSig++;
    if (sym.sig.params.length > 0) t.withSigParams = (t.withSigParams ?? 0) + 1;
    if (sym.sig.params.some((p) => p.doc !== undefined)) t.withParamDoc++;
    if (sym.sig.receiver !== undefined) t.withReceiver = (t.withReceiver ?? 0) + 1;
    if (sym.sig.typeParams !== undefined) t.withTypeParams = (t.withTypeParams ?? 0) + 1;
    for (const p of sym.sig.params) countRef(p.type);
    for (const r of sym.sig.returns) countRef(r.type);
  }
  if (sym.type !== undefined) {
    t.withType++;
    if (sym.type.members.length > 0) t.withMembers++;
    t.membersTotal += sym.type.members.length;
    for (const m of sym.type.members) {
      if (m.sig !== undefined) t.memberWithSig = (t.memberWithSig ?? 0) + 1;
      if (m.symbol !== undefined) t.memberWithSymbol = (t.memberWithSymbol ?? 0) + 1;
      if (m.symbolId !== undefined) t.memberSymbolIdRefs = (t.memberSymbolIdRefs ?? 0) + 1;
      countRef(m.type);
    }
    if (sym.type.extends !== undefined) t.withExtends = (t.withExtends ?? 0) + 1;
    if (sym.type.implements !== undefined) t.withImplements = (t.withImplements ?? 0) + 1;
    if (sym.type.underlying !== undefined) t.withUnderlying = (t.withUnderlying ?? 0) + 1;
  }
  if (sym.declaredType !== undefined) {
    t.withDeclaredType = (t.withDeclaredType ?? 0) + 1;
    countRef(sym.declaredType);
  }
  if (sym.doc !== undefined) t.withDoc++;
  if (sym.def?.module !== undefined) t.defModule = (t.defModule ?? 0) + 1;
  if (sym.def?.version !== undefined) t.defVersion = (t.defVersion ?? 0) + 1;
  if (sym.def?.url !== undefined) t.defUrl++;
  if (sym.def?.fileId !== undefined) t.defFileId = (t.defFileId ?? 0) + 1;
  if (sym.exported !== undefined) t.exportedFlag = (t.exportedFlag ?? 0) + 1;
}

// index
try {
  const idx = CodebaseIndexSchema.parse(JSON.parse(fs.readFileSync(path.join(dir, "index.json"), "utf8")));
  out.index = { parsed: true, intel: idx.intel, intelShared: idx.intelShared };
  const sharedNames =
    idx.intelShared === undefined
      ? []
      : typeof idx.intelShared === "string"
        ? [idx.intelShared]
        : idx.intelShared.shards.map((s) => s.file);
  if (sharedNames.length > 0) {
    out.shared.present = true;
    out.shared.shards = sharedNames.length;
    try {
      for (const name of sharedNames) {
        const shared = CodeIntelSharedSchema.parse(JSON.parse(fs.readFileSync(path.join(dir, name), "utf8")));
        out.shared.parsed = true;
        out.shared.symbols += Object.keys(shared.symbols).length;
        for (const sym of Object.values(shared.symbols)) tally(sym, out.sharedAfterParse);
      }
    } catch (e) {
      out.shared.error = String(e.message ?? e).slice(0, 300);
    }
  }
} catch (e) {
  out.index = { parsed: false, error: String(e.message ?? e).slice(0, 300) };
}

const filesDir = path.join(dir, "files");
for (const n of fs.readdirSync(filesDir).sort()) {
  if (!n.endsWith(".intel.json")) continue;
  out.files++;
  let doc;
  try {
    doc = CodeFileIntelSchema.parse(JSON.parse(fs.readFileSync(path.join(filesDir, n), "utf8")));
  } catch (e) {
    out.failed.push(`${n}: ${String(e.message ?? e).slice(0, 200)}`);
    continue;
  }
  out.parsed++;
  const t = out.v2AfterParse;
  for (const sym of doc.symbols) tally(sym, t);
  t.lines += doc.lines.length;
  for (const L of doc.lines) {
    t.refs += L.refs.length;
    if (L.enclosing !== undefined) t.enclosing++;
  }
}

// the v2 fields this extractor claims to emit must be present after parsing
// (file records + shared doc together: with the 'typed' share policy most
// structured symbols live in the shared doc and the file keeps stubs)
const F = out.v2AfterParse;
const S = out.sharedAfterParse;
const both = (k) => (F[k] ?? 0) + (S[k] ?? 0);
const claims = {
  "symbol.sig": both("withSig"),
  "sig.params[].doc": both("withParamDoc"),
  "sig.receiver": both("withReceiver"),
  "sig.typeParams": both("withTypeParams"),
  "symbol.type": both("withType"),
  "type.members": both("withMembers"),
  "type.extends": both("withExtends"),
  "type.implements": both("withImplements"),
  "type.underlying": both("withUnderlying"),
  "member.sig": both("memberWithSig"),
  "member.symbol|symbolId": both("memberWithSymbol") + both("memberSymbolIdRefs"),
  "symbol.declaredType": both("withDeclaredType"),
  "typeRef.symbol|symbolId": both("typeRefWithSymbol"),
  "typeRef.parts": both("typeRefWithParts"),
  "symbol.doc": both("withDoc"),
  "def.module": both("defModule"),
  "def.version": both("defVersion"),
  "def.url": both("defUrl"),
  "def.fileId (corpus)": both("defFileId"),
  "symbol.exported": both("exportedFlag"),
  "stubs (shared: true)": F.stubs ?? 0,
  "shared.symbols": out.shared.symbols,
};
out.claims = claims;
out.claimsMissing = Object.entries(claims).filter(([, v]) => v === 0).map(([k]) => k);
out.ok =
  out.failed.length === 0 &&
  out.parsed === out.files &&
  out.index.parsed === true &&
  (!out.shared.present || out.shared.parsed) &&
  out.claimsMissing.length === 0;
console.log(JSON.stringify(out, null, 2));
process.exit(out.ok ? 0 : 1);
