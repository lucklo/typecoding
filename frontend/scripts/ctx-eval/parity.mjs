// SPDX-License-Identifier: AGPL-3.0-only
// Corpus parity + contiguity gate for the eval files (design-runtimeEval §4.2).
// For every distinct file in lines.json: compare the served
// `chunks[].lines[].segments[].{text,tokenType,typeable}` of a LOCAL copy
// (a corpus dir, or a prototype dev server) against production
// (https://typecode.sh), assert Σ chunk lines == length.totalLines, and check
// that each eval line's text matches lines.json. A prototype whose existing
// fields differ FAILS (its coordinates would not be comparable); sidecars and
// new pointers (startLine, index.intel) are additive and ignored here.
//
//   node scripts/ctx-eval/parity.mjs [--lines=<lines.json>]
//        [--base=http://localhost:31xx | --corpus=<static/code_sequential dir>]
//        [--prod=https://typecode.sh] [--skip-prod] [--out=<json>]
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

const here = path.dirname(fileURLToPath(import.meta.url));
const argv = process.argv.slice(2);
const arg = (n, d) => {
  const a = argv.find((x) => x.startsWith(`--${n}=`));
  return a === undefined ? d : a.slice(n.length + 3);
};
const has = (n) => argv.includes(`--${n}`);
const linesPath = arg("lines", path.join(here, "lines.json"));
const base = arg("base", undefined);
const corpus = path.resolve(arg("corpus", path.resolve(here, "../../static/code_sequential")));
const prod = arg("prod", "https://typecode.sh").replace(/\/$/, "");
const skipProd = has("skip-prod");

const lines = JSON.parse(fs.readFileSync(linesPath, "utf8"));
const files = [...new Map(lines.map((l) => [`${l.language}/${l.codebase}/${l.fileId}`, l])).values()];

async function readLocal(l) {
  const rel = `${l.language}/${l.codebase}/files/${l.fileId}.json`;
  if (base !== undefined) {
    const r = await fetch(`${base.replace(/\/$/, "")}/code_sequential/${rel}`);
    if (!r.ok) throw new Error(`${r.status} for ${rel}`);
    return await r.json();
  }
  return JSON.parse(fs.readFileSync(path.join(corpus, rel), "utf8"));
}
async function readProd(l) {
  const url = `${prod}/code_sequential/${l.language}/${l.codebase}/files/${l.fileId}.json`;
  const r = await fetch(url);
  if (!r.ok) throw new Error(`${r.status} for ${url}`);
  return await r.json();
}
const comparable = (f) =>
  f.chunks.map((c) => c.lines.map((ln) => ln.segments.map((s) => [s.text, s.tokenType, s.typeable])));

const result = { ok: true, prodCompared: !skipProd, files: [], mismatches: [] };
for (const l of files) {
  const id = `${l.language}/${l.codebase}/${l.fileId}`;
  const entry = { id, contiguous: null, prodEqual: null, linesOk: null };
  let local;
  try {
    local = await readLocal(l);
  } catch (e) {
    result.mismatches.push(`${id}: local unreadable (${e.message})`);
    result.files.push(entry);
    continue;
  }
  const served = local.chunks.reduce((n, c) => n + c.lines.length, 0);
  entry.contiguous = served === local.length.totalLines;
  if (!entry.contiguous) result.mismatches.push(`${id}: not contiguous (${served} served lines vs totalLines ${local.length.totalLines})`);
  // eval lines exist + text matches
  entry.linesOk = true;
  for (const ev of lines.filter((x) => `${x.language}/${x.codebase}/${x.fileId}` === id)) {
    const line = local.chunks[ev.chunkIndex]?.lines[ev.lineIndex];
    const text = line?.segments.map((s) => s.text).join("");
    if (text === undefined) {
      entry.linesOk = false;
      result.mismatches.push(`${ev.id}: line does not exist locally`);
    } else if (text.trim() !== ev.text.trim()) {
      entry.linesOk = false;
      result.mismatches.push(`${ev.id}: text ${JSON.stringify(text)} != ${JSON.stringify(ev.text)}`);
    }
  }
  if (!skipProd) {
    try {
      const p = await readProd(l);
      entry.prodEqual = JSON.stringify(comparable(p)) === JSON.stringify(comparable(local));
      if (!entry.prodEqual) result.mismatches.push(`${id}: segments differ from production`);
    } catch (e) {
      entry.prodEqual = null;
      result.mismatches.push(`${id}: prod unreadable (${e.message})`);
    }
  }
  result.files.push(entry);
}
result.ok = result.mismatches.length === 0;
const out = arg("out", undefined);
if (out !== undefined) fs.writeFileSync(out, JSON.stringify(result, null, 2));
console.log(JSON.stringify(result, null, 2));
process.exit(result.ok ? 0 : 1);
