// SPDX-License-Identifier: AGPL-3.0-only
// Seed the hand-authored v2 fixtures (frontend/__tests__/fixtures/intel/v2/)
// into the gitignored dev corpus: the per-file sidecars replace the round-1
// ones for go/bubbletea 0026_tty and python/httpx 0008_default + 0005_api,
// the shared docs are written content-hashed as `<hash>.intel-shared.json`
// and `index.json` gets the `intelShared` pointer (the loader reads it in
// DEV too). Re-run after a rebuild of those codebases.
//
//   node scripts/ctx-eval/seed-v2-intel.mjs [--corpus=<static/code_sequential dir>]
import crypto from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

const here = path.dirname(fileURLToPath(import.meta.url));
const frontend = path.resolve(here, "../..");
const arg = (name, dflt) => {
  const a = process.argv.find((x) => x.startsWith(`--${name}=`));
  return a === undefined ? dflt : a.slice(name.length + 3);
};
const corpus = path.resolve(arg("corpus", path.join(frontend, "static", "code_sequential")));
const fixtures = path.join(frontend, "__tests__", "fixtures", "intel", "v2");
const PLAN = [
  { lang: "go", cb: "bubbletea", files: ["0026_tty"], shared: "bubbletea.intel-shared.json" },
  { lang: "python", cb: "httpx", files: ["0008_default", "0005_api"], shared: "httpx.intel-shared.json" },
];
for (const p of PLAN) {
  const dir = path.join(corpus, p.lang, p.cb);
  if (!fs.existsSync(path.join(dir, "index.json"))) {
    console.warn(`skip ${p.lang}/${p.cb}: no corpus at ${dir}`);
    continue;
  }
  for (const f of p.files) {
    const src = path.join(fixtures, `${f}.intel.json`);
    if (!fs.existsSync(path.join(dir, "files", `${f}.json`))) {
      console.warn(`skip ${f}: not served in ${dir}`);
      continue;
    }
    fs.copyFileSync(src, path.join(dir, "files", `${f}.intel.json`));
  }
  const shared = fs.readFileSync(path.join(fixtures, p.shared));
  const hash = crypto.createHash("sha256").update(shared).digest("hex").slice(0, 16);
  const name = `${hash}.intel-shared.json`;
  for (const old of fs.readdirSync(dir).filter((n) => n.endsWith(".intel-shared.json") && n !== name)) {
    fs.unlinkSync(path.join(dir, old));
  }
  fs.writeFileSync(path.join(dir, name), shared);
  const index = JSON.parse(fs.readFileSync(path.join(dir, "index.json"), "utf8"));
  index.intelShared = name;
  fs.writeFileSync(path.join(dir, "index.json"), `${JSON.stringify(index)}\n`);
  console.log(`${p.lang}/${p.cb}: ${p.files.join(", ")} + ${name} (${shared.length} B)`);
}
