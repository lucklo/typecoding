// SPDX-License-Identifier: AGPL-3.0-only
// Turn the JSON lines printed by intel-modules.init.gradle into the committed
// lock `curation/kotlin/<slug>/intel-modules.json`: one entry per JVM
// compilation (source roots relative to the clone, project deps as
// compilation ids, libraries as Maven coordinates) + the artifact table
// (coordinates → Maven Central url + sha1 from the Gradle cache path). No
// absolute path survives, so the lock is host-independent.
//
//   node lock-from-gradle.mjs <modules.jsonl> <out.json> [--gradle=<version>]
import fs from "node:fs";
import path from "node:path";

const [, , inPath, outPath, ...rest] = process.argv;
if (!inPath || !outPath) {
  console.error("usage: lock-from-gradle.mjs <modules.jsonl> <out.json> [--gradle=<version>]");
  process.exit(2);
}
const gradleVersion = rest.find((a) => a.startsWith("--gradle="))?.slice(9) ?? "";
const rows = fs
  .readFileSync(inPath, "utf8")
  .split("\n")
  .filter((l) => l.trim() !== "")
  .map((l) => JSON.parse(l));

const artifacts = {};
const compilations = [];
let kotlin = "";
for (const r of rows) {
  if (r.kotlinVersion) kotlin = r.kotlinVersion;
  const id = `${r.project}/${r.compilation}`;
  const libs = new Set();
  const projects = new Set();
  const friends = new Set();
  for (const d of r.deps) {
    if (d.group !== undefined) {
      const coord = `${d.group}:${d.name}:${d.version}`;
      libs.add(coord);
      // Gradle cache layout: …/files-2.1/<group>/<name>/<version>/<sha1>/<file>
      const m = /\/files-2\.1\/[^/]+\/[^/]+\/[^/]+\/([0-9a-f]{40})\/([^/]+)$/.exec(d.file.replace(/\\/g, "/"));
      const g = d.group.replace(/\./g, "/");
      artifacts[coord] ??= {
        url: `https://repo1.maven.org/maven2/${g}/${d.name}/${d.version}/${d.name}-${d.version}.jar`,
        sourcesUrl: `https://repo1.maven.org/maven2/${g}/${d.name}/${d.version}/${d.name}-${d.version}-sources.jar`,
        ...(m ? { sha1: m[1], cachedName: m[2] } : {}),
      };
    } else if (d.project !== undefined) {
      projects.add(`${d.project}/main`);
    } else if (d.other !== undefined) {
      // the project's own main compilation output (test → main)
      if (r.compilation !== "main") friends.add(`${r.project}/main`);
    }
  }
  if (r.compilation !== "main") friends.add(`${r.project}/main`);
  compilations.push({
    id,
    project: r.project,
    compilation: r.compilation,
    platform: r.platform,
    sourceRoots: [...new Set(r.sourceRoots)].sort(),
    friends: [...friends].sort(),
    projects: [...projects].sort(),
    libs: [...libs].sort(),
    ...(r.errors && r.errors.length > 0 ? { errors: r.errors } : {}),
  });
}
compilations.sort((a, b) => (a.id < b.id ? -1 : a.id > b.id ? 1 : 0));
const lock = {
  generator: "intel-modules.init.gradle",
  gradle: gradleVersion,
  kotlin,
  compilations,
  artifacts: Object.fromEntries(Object.keys(artifacts).sort().map((k) => [k, artifacts[k]])),
};
fs.mkdirSync(path.dirname(outPath), { recursive: true });
fs.writeFileSync(outPath, `${JSON.stringify(lock, null, 2)}\n`);
console.log(`${outPath}: ${compilations.length} compilation(s), ${Object.keys(artifacts).length} artifact(s), kotlin ${kotlin}`);
