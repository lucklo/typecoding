// Suite §5.1: every sidecar + shared doc parses with the REAL loader schema, and
// the v2 fields the cc extractor claims to emit survive the parse (zod strips
// unknown keys, so a bare parse is not a pass).
import { readdirSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { CodeFileIntelSchema, CodeIntelSharedSchema, intelSharedFiles } from "@monkeytype/schemas/codebases";

const roots = process.argv.slice(2);
const out = { files: 0, sharedDocs: 0, parseFailures: [], present: {}, missing: [] };
const V2 = ["sig", "type", "declaredType", "doc", "def", "qualifiedName", "signature", "kind", "tier"];
const DEEP = {
  "sig.params[].name": (s) => s.sig?.params?.some((p) => p.name !== undefined) === true,
  "sig.params[].type.symbolId": (s) => s.sig?.params?.some((p) => p.type?.symbolId !== undefined) === true,
  "sig.returns[].type": (s) => s.sig?.returns?.some((r) => r.type !== undefined) === true,
  "sig.typeParams": (s) => s.sig?.typeParams !== undefined,
  "sig.receiver": (s) => s.sig?.receiver !== undefined,
  "sig.modifiers": (s) => s.sig?.modifiers !== undefined,
  "type.members[].sig": (s) => s.type?.members?.some((m) => m.sig !== undefined) === true,
  "type.members[].symbolId": (s) => s.type?.members?.some((m) => m.symbolId !== undefined) === true,
  "type.members[].doc": (s) => s.type?.members?.some((m) => m.doc !== undefined) === true,
  "type.extends": (s) => s.type?.extends !== undefined,
  "type.underlying": (s) => s.type?.underlying !== undefined,
  "type.memberTotal": (s) => s.type?.memberTotal !== undefined,
  "declaredType.symbolId|symbol": (s) => s.declaredType?.symbolId !== undefined || s.declaredType?.symbol !== undefined,
  "def.line": (s) => s.def?.line !== undefined,
  "def.fileId": (s) => s.def?.fileId !== undefined,
  "def.url": (s) => s.def?.url !== undefined,
  "def.module|pkg": (s) => s.def?.module !== undefined || s.def?.pkg !== undefined,
  "def.version": (s) => s.def?.version !== undefined,
  "def.chunkIndex+lineIndex": (s) => s.def?.chunkIndex !== undefined && s.def?.lineIndex !== undefined,
};
for (const k of [...V2, ...Object.keys(DEEP)]) out.present[k] = 0;

function account(sym) {
  for (const k of V2) {
    if (sym[k] !== undefined) out.present[k]++;
  }
  for (const [k, fn] of Object.entries(DEEP)) {
    if (fn(sym) === true) out.present[k]++;
  }
}

function readSidecars(root) {
  const dir = join(root, "files");
  for (const f of readdirSync(dir).filter((x) => x.endsWith(".intel.json"))) {
    const r = CodeFileIntelSchema.safeParse(JSON.parse(readFileSync(join(dir, f), "utf8")));
    if (!r.success) {
      out.parseFailures.push(`${root}/${f}: ${r.error.issues[0]?.message}`);
      continue;
    }
    out.files++;
    r.data.symbols.forEach(account);
  }
}

function readShared(root, name) {
  const r = CodeIntelSharedSchema.safeParse(JSON.parse(readFileSync(join(root, name), "utf8")));
  if (!r.success) {
    out.parseFailures.push(`${root}/${name}: ${r.error.issues[0]?.message}`);
    return;
  }
  out.sharedDocs++;
  Object.values(r.data.symbols).forEach(account);
}

for (const root of roots) {
  const idx = JSON.parse(readFileSync(join(root, "index.json"), "utf8"));
  readSidecars(root);
  for (const name of intelSharedFiles(idx.intelShared)) readShared(root, name);
}

out.missing = Object.entries(out.present).filter(([, n]) => n === 0).map(([k]) => k);
out.ok = out.parseFailures.length === 0 && out.missing.length === 0;
console.log(JSON.stringify(out, null, 2));
process.exit(out.ok ? 0 : 1);
