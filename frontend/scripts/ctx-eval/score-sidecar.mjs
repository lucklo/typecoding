// SPDX-License-Identifier: AGPL-3.0-only
// Score served intel sidecars DIRECTLY against the ground truth (no browser):
// the same target/candidate/correctness rules as score.mjs, read from
// files/<fileId>.intel.json instead of a capture. Use it during extractor
// development to see precision by tag (and every miss) in seconds; the
// audited number is still score.mjs over capture.mjs.
//
//   node scripts/ctx-eval/score-sidecar.mjs --corpus=<dir with <lang>/<slug>/files>
//        --truth=<truth.json> [--lines=<lines.json>] [--only=<language>] [--misses]
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

const here = path.dirname(fileURLToPath(import.meta.url));
const argv = process.argv.slice(2);
const arg = (n, d) => {
  const a = argv.find((x) => x.startsWith(`--${n}=`));
  return a === undefined ? d : a.slice(n.length + 3);
};
const corpus = path.resolve(
  arg("corpus", path.join(here, "../../static/code_sequential")),
);
const truth = JSON.parse(fs.readFileSync(arg("truth"), "utf8"));
const lines = JSON.parse(
  fs.readFileSync(arg("lines", path.join(here, "lines.json")), "utf8"),
);
const only = arg("only", undefined);
const showMisses = argv.includes("--misses");

/** Every `<hash>.intel-shared.json` of a codebase merged, cached; {} when
 *  absent. v3 §2: a large codebase serves the table as several shards. */
const sharedCache = new Map();
function sharedDocOf(cbDir) {
  if (sharedCache.has(cbDir)) {
    return sharedCache.get(cbDir);
  }
  const out = {};
  try {
    for (const f of fs.readdirSync(cbDir)) {
      if (!f.endsWith(".intel-shared.json")) continue;
      Object.assign(
        out,
        JSON.parse(fs.readFileSync(path.join(cbDir, f), "utf8")).symbols ?? {},
      );
    }
  } catch {
    /* no shared doc */
  }
  sharedCache.set(cbDir, out);
  return out;
}

const norm = (s) =>
  String(s ?? "")
    .replace(/^\s*(func|def|fn|function)\s+/, "")
    .replace(/\(\s*[a-z_]\w*\s+(\*?[A-Z]\w*)\s*\)/, "($1)")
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
  struct: ["struct", "type", "class"],
  interface: ["interface", "type"],
  enum: ["enum", "type"],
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

const cache = new Map();
const load = (p) => {
  if (!cache.has(p)) {
    cache.set(
      p,
      fs.existsSync(p) ? JSON.parse(fs.readFileSync(p, "utf8")) : undefined,
    );
  }
  return cache.get(p);
};

const targets = [];
for (const L of lines) {
  if (only !== undefined && L.language !== only) {
    continue;
  }
  const t = truth[L.id];
  if (t === undefined) {
    continue;
  }
  const dir = path.join(corpus, L.language, L.codebase, "files");
  const intel = load(path.join(dir, `${L.fileId}.intel.json`));
  const shared = sharedDocOf(path.join(corpus, L.language, L.codebase));
  const rec = intel?.lines.find(
    (r) => r.c === L.chunkIndex && r.l === L.lineIndex,
  );
  for (const tg of t.targets ?? []) {
    if (!tg.truth) {
      continue;
    }
    const ref = rec?.refs.find((r) => r[0] === tg.segmentIndex);
    const entry = ref === undefined ? undefined : intel.symbols[ref[1]];
    // v2 §2: a sidecar may carry `{ id, shared: true }` stubs whose full
    // record lives in the codebase's shared doc
    const resolved =
      entry !== undefined && entry.shared === true
        ? shared[entry.id]
        : entry;
    // a stub with no record in any shard, or a record without a def, is "no
    // metadata" — never a crash on `sym.def.url`
    const sym = resolved?.def === undefined ? undefined : resolved;
    const candidate =
      sym === undefined
        ? undefined
        : {
            kind: sym.kind,
            signature: sym.signature,
            def: sym.def,
            url: sym.def.url,
            qualifiedName: sym.qualifiedName,
            role: ref[2],
          };
    const covered = candidate !== undefined;
    let correct = false;
    let why = "";
    if (covered) {
      const tr = tg.truth;
      if (tr.where === "corpus") {
        correct =
          candidate.def?.where === "corpus" &&
          base(candidate.def?.path) === base(tr.defPath);
        why = `def ${candidate.def?.where}:${candidate.def?.path} vs corpus:${tr.defPath}`;
      } else if (tr.where === "stdlib" || tr.where === "external") {
        const pkgSeg = tr.pkg ?? lastSeg(tr.defPath);
        const hay = `${candidate.url ?? ""} ${candidate.qualifiedName ?? ""} ${candidate.def?.pkg ?? ""} ${candidate.def?.path ?? ""}`;
        correct =
          candidate.def?.where !== "corpus" &&
          hay.includes(tg.text) &&
          (pkgSeg === "" || hay.includes(pkgSeg));
        why = `hay [${hay.trim()}] needs [${tg.text}] + [${pkgSeg}] (truth ${tr.where} ${tr.defPath})`;
      }
      if (
        !correct &&
        tr.signature &&
        norm(candidate.signature) === norm(tr.signature)
      ) {
        correct = true;
        why = "signature";
      }
      if (!correct) {
        why += ` | sig [${candidate.signature}] vs [${tr.signature}]`;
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
      role: candidate?.role,
      covered,
      correct,
      kindMatch,
      why,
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
const byTag = {};
for (const tag of [...new Set(targets.flatMap((t) => t.tags))].sort()) {
  byTag[tag] = agg(targets.filter((t) => t.tags.includes(tag)));
}
const byLanguage = {};
for (const lang of [...new Set(targets.map((t) => t.language))].sort()) {
  byLanguage[lang] = agg(targets.filter((t) => t.language === lang));
}
const byWhere = {};
for (const w of [...new Set(targets.map((t) => t.truthWhere))].sort()) {
  byWhere[w] = agg(targets.filter((t) => t.truthWhere === w));
}
const byKind = {};
for (const k of [...new Set(targets.map((t) => t.truthKind))].sort()) {
  byKind[k] = agg(targets.filter((t) => t.truthKind === k));
}
const out = { overall: agg(targets), byLanguage, byTag, byWhere, byKind };
console.log(JSON.stringify(out, null, 2));
if (showMisses) {
  for (const t of targets.filter((t) => !t.correct || !t.kindMatch)) {
    console.log(
      `${t.correct ? "kind-miss" : t.covered ? "WRONG" : "MISSING"} ${t.id} #${t.segmentIndex} [${t.text}] truth=${t.truthWhere}/${t.truthKind} cand=${t.candidateWhere ?? "-"}/${t.candidateKind ?? "-"}/${t.role ?? "-"} ${t.why}`,
    );
  }
}
