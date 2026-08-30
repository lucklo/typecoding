// Deterministically pick 10 eval lines per fallback-only language from the
// built sidecars: lines whose refs cover the tag vocabulary (call/method/
// field/type/stdlib/ext/local/def/import/xfile). No oracle truth is attached —
// this round has no LSP oracle for these eight languages.
import fs from "node:fs";
import path from "node:path";
const CORPUS = process.argv[3] ?? "static/code_sequential";
const PILOTS = [["c","mimalloc"],["cpp","fmt"],["csharp","serilog"],["java","gson"],
  ["javascript","preact"],["kotlin","clikt"],["php","slim"],["swift","swift-algorithms"]];
const TAGS = ["call","method","field","type","stdlib","ext","local","def","import","xfile"];
const out = [];
for (const [lang, slug] of PILOTS) {
  const dir = path.join(CORPUS, lang, slug);
  // v3 §2: the table may be served as several prefix shards
  const shared = Object.assign(
    {},
    ...fs
      .readdirSync(dir)
      .filter((f) => f.endsWith(".intel-shared.json"))
      .sort()
      .map((f) => JSON.parse(fs.readFileSync(path.join(dir, f), "utf8")).symbols ?? {}),
  );
  const cands = [];
  for (const f of fs.readdirSync(path.join(dir, "files")).filter((x) => x.endsWith(".intel.json")).sort()) {
    const intel = JSON.parse(fs.readFileSync(path.join(dir, "files", f), "utf8"));
    const fileId = f.replace(".intel.json", "");
    const file = JSON.parse(fs.readFileSync(path.join(dir, "files", `${fileId}.json`), "utf8"));
    const sym = (i) => { const e = intel.symbols[i]; return e === undefined ? undefined : (e.shared === true ? shared[e.id] : e); };
    for (const rec of intel.lines) {
      const tags = new Set();
      const refs = rec.refs ?? [];
      if (refs.length < 1) continue;
      for (const [, si, role] of refs) {
        const s = sym(si);
        if (s === undefined) continue;
        if (role === "call") tags.add("call");
        if (role === "field") tags.add("field");
        if (role === "type") tags.add("type");
        if (role === "local") tags.add("local");
        if (role === "def") tags.add("def");
        if (role === "import") tags.add("import");
        if (s.kind === "method") tags.add("method");
        if (s.def?.where === "stdlib") tags.add("stdlib");
        if (s.def?.where === "external") tags.add("ext");
        if (s.def?.where === "corpus" && s.def.fileId !== undefined && s.def.fileId !== fileId) tags.add("xfile");
      }
      const line = file.chunks?.[rec.c]?.lines?.[rec.l];
      const text = line === undefined ? "" : line.segments.map((s) => s.text).join("");
      if (text.trim().length < 12) continue;
      cands.push({ id: `${lang}/${slug}/${fileId}/${rec.c}:${rec.l}`, language: lang, codebase: slug,
        fileId, chunkIndex: rec.c, lineIndex: rec.l, text, tags: TAGS.filter((t) => tags.has(t)), refs: refs.length });
    }
  }
  // Two-phase, deterministic. Phase A walks the tag vocabulary in order and, for
  // every tag that is REACHABLE in this pilot at all, forces one line carrying
  // it into the set -- so "tag-covering" is a per-language claim, not a union
  // over the eight languages (the round-1 greedy pass left c at 6/10 because a
  // rich line always out-scored the only line holding a rare tag). Phase B fills
  // the remaining slots the old way: most newly-covered tags, then ref count.
  const covered = new Set();
  const picked = [];
  cands.sort((a, b) => (a.id < b.id ? -1 : 1));
  const take = (i) => {
    const c = cands.splice(i, 1)[0];
    for (const t of c.tags) covered.add(t);
    picked.push({ ...c, canonicalShot: picked.length === 0 });
  };
  for (const tag of TAGS) {
    if (covered.has(tag) || picked.length >= 10) continue;
    let best = -1, bestGain = -1;
    for (let i = 0; i < cands.length; i++) {
      const c = cands[i];
      if (!c.tags.includes(tag)) continue;
      // prefer a line that ALSO fills other holes, then a denser line
      const gain = c.tags.filter((t) => !covered.has(t)).length * 100 + Math.min(c.refs, 12);
      if (gain > bestGain) { bestGain = gain; best = i; }
    }
    if (best >= 0) take(best); // no candidate => the tag is unreachable in this pilot
  }
  while (picked.length < 10 && cands.length > 0) {
    let best = -1, bestGain = -1;
    for (let i = 0; i < cands.length; i++) {
      const c = cands[i];
      const gain = c.tags.filter((t) => !covered.has(t)).length * 100 + Math.min(c.refs, 12);
      if (gain > bestGain) { bestGain = gain; best = i; }
    }
    take(best);
  }
  picked.sort((a, b) => (a.id < b.id ? -1 : 1));
  picked.forEach((p, i) => { p.canonicalShot = i === 0; });
  for (const p of picked) { delete p.refs; out.push(p); }
}
fs.writeFileSync(
  process.argv[2] ?? "scripts/ctx-eval/lines-fallback.json",
  `${JSON.stringify(out, null, 2)}\n`,
);
console.log(`${out.length} lines`, out.slice(0, 2).map((l) => `${l.id} [${l.tags.join(",")}]`).join(" | "));
