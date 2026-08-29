// SPDX-License-Identifier: AGPL-3.0-only
// Copy the hand-authored sample sidecars (frontend/__tests__/fixtures/intel/)
// into the gitignored dev corpus so the context panel has data for the
// go/bubbletea SAMPLE files without any indexer. Re-run after `dev-data`
// (which rm -rf's files/). The loader serves them in DEV without an
// index.intel pointer (codebase-controller.ts getFileIntel).
//
//   node scripts/ctx-eval/seed-sample-intel.mjs [--corpus=<static/code_sequential dir>]
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

const here = path.dirname(fileURLToPath(import.meta.url));
const frontend = path.resolve(here, "../..");
const arg = (name, dflt) => {
  const a = process.argv.find((x) => x.startsWith(`--${name}=`));
  return a === undefined ? dflt : a.slice(name.length + 3);
};
const corpus = path.resolve(
  arg("corpus", path.join(frontend, "static", "code_sequential")),
);
const fixtures = path.join(frontend, "__tests__", "fixtures", "intel");
const target = path.join(corpus, "go", "bubbletea", "files");
if (!fs.existsSync(target)) {
  console.error(`no sample corpus at ${target} — run \`pnpm dev-data\` first`);
  process.exit(1);
}
let n = 0;
for (const name of fs.readdirSync(fixtures)) {
  if (!name.endsWith(".intel.json")) continue;
  const fileId = name.slice(0, -".intel.json".length);
  const served = path.join(target, `${fileId}.json`);
  if (!fs.existsSync(served)) {
    console.warn(`skip ${name}: no served ${fileId}.json in the sample corpus`);
    continue;
  }
  const doc = JSON.parse(fs.readFileSync(path.join(fixtures, name), "utf8"));
  const file = JSON.parse(fs.readFileSync(served, "utf8"));
  // Sanity: every ref must point at a segment whose text names the symbol.
  for (const line of doc.lines) {
    const l = file.chunks[line.c]?.lines[line.l];
    if (!l) throw new Error(`${name}: line ${line.c}:${line.l} missing in sample`);
    for (const [seg, symIdx] of line.refs) {
      const text = l.segments[seg]?.text;
      const sym = doc.symbols[symIdx];
      if (text === undefined || sym === undefined) {
        throw new Error(`${name}: bad ref ${line.c}:${line.l}:${seg}`);
      }
      const ok = text === sym.name || text.replace(/^"|"$/g, "") === sym.name;
      if (!ok) throw new Error(`${name}: segment ${JSON.stringify(text)} != ${sym.name}`);
    }
  }
  fs.copyFileSync(path.join(fixtures, name), path.join(target, name));
  n++;
}
console.log(`seeded ${n} sample sidecar(s) into ${target}`);
