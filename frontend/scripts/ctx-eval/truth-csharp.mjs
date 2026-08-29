// SPDX-License-Identifier: AGPL-3.0-only
// C# ground truth: Roslyn's own IDE hover (QuickInfoService) + symbol identity per target
// position of every csharp line in lines.json, through the csquickinfo program
// (frontend/scripts/codebases/intel/lang/csharp/csquickinfo, built by `deps.sh truth-tool`).
// One process per codebase (solution load ≈ 3 s); merges into truth.json.
//
//   node scripts/ctx-eval/truth-csharp.mjs [--lines=<lines.json>] [--out=<truth.json>]
//        [--corpus=<dir>] [--clones=<dir>] [--tools=<INTEL_TOOLS dir>]
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { execFileSync } from "node:child_process";
import { fileURLToPath } from "node:url";
import {
  argOf,
  capDoc,
  coverage,
  DEFAULT_CLONES,
  DEFAULT_CORPUS,
  DEFAULT_RESULTS,
  loadLines,
  loadTruth,
  resolveLine,
  saveTruth,
} from "./targets.mjs";

const here = path.dirname(fileURLToPath(import.meta.url));
const argv = process.argv.slice(2);
const arg = (n, d) => argOf(argv, n, d);
const linesPath = arg("lines", path.join(here, "lines.json"));
const outPath = arg("out", path.join(DEFAULT_RESULTS, "truth.json"));
// The csharp codebases are served from THIS worktree's build until the round is
// merged, so default to frontend/static/code_sequential when it has them (the
// shared DEFAULT_CORPUS has no csharp/ yet, and every line would be skipped with
// "no served file at …"); --corpus= still wins.
const localCorpus = path.resolve(here, "..", "..", "static", "code_sequential");
const corpus = path.resolve(
  arg(
    "corpus",
    fs.existsSync(path.join(localCorpus, "csharp"))
      ? localCorpus
      : DEFAULT_CORPUS,
  ),
);
const clones = path.resolve(arg("clones", DEFAULT_CLONES));
// same tools-dir resolution as lang/csharp/{index.ts,deps.sh}: $INTEL_TOOLS, then
// the corpus tools dir next to this checkout, then a cache dir — never a host path
const siblingTools = path.resolve(
  here,
  "../../../..",
  "typecoding-ctx-corpus",
  "tools",
);
const xdgCache = process.env.XDG_CACHE_HOME;
const cacheTools = path.join(
  xdgCache !== undefined && xdgCache !== ""
    ? xdgCache
    : path.join(os.homedir(), ".cache"),
  "typecode-intel",
  "tools",
);
const tools = path.resolve(
  arg(
    "tools",
    process.env.INTEL_TOOLS ??
      (fs.existsSync(siblingTools) ? siblingTools : cacheTools),
  ),
);
const cs = path.join(tools, "csharp");
const dotnet = path.join(cs, "dotnet", "dotnet");
const dll = path.join(cs, "csquickinfo", "bin", "csquickinfo.dll");
if (!fs.existsSync(dll)) {
  console.error(`truth-csharp: ${dll} missing — run lang/csharp/deps.sh truth-tool`);
  process.exit(1);
}
const env = {
  ...process.env,
  DOTNET_ROOT: path.join(cs, "dotnet"),
  PATH: `${path.join(cs, "dotnet")}:${process.env.PATH ?? ""}`,
  NUGET_PACKAGES: path.join(cs, "nuget"),
  DOTNET_CLI_HOME: path.join(cs, "home"),
  DOTNET_CLI_TELEMETRY_OPTOUT: "1",
  DOTNET_NOLOGO: "1",
  DOTNET_CLI_UI_LANGUAGE: "en",
  DOTNET_CLI_USE_MSBUILD_SERVER: "0",
  MSBUILDDISABLENODEREUSE: "1",
};

/** Roslyn kinds → CodeIntelKind, the same table the extractor uses (so kindMatch is meaningful). */
function kindOf(r) {
  switch (r.roslynKind) {
    case "NamedType":
      return { Class: "class", Struct: "struct", Interface: "interface", Enum: "enum" }[r.typeKind] ?? "type";
    case "Method":
      return r.methodKind === "LocalFunction" ? "function" : "method";
    case "Property":
    case "Event":
      return "field";
    case "Field":
      return r.isConst ? "constant" : "field";
    case "Local":
      return r.isConst ? "constant" : "variable";
    case "Parameter":
      return "parameter";
    case "RangeVariable":
      return "variable";
    case "Namespace":
      return "package";
    case "TypeParameter":
    case "ArrayType":
      return "type";
    default:
      return "unknown";
  }
}

const truth = loadTruth(outPath);
const lines = loadLines(linesPath, "csharp");
const byCodebase = new Map();
for (const L of lines) {
  const r = resolveLine(L, { corpus, clones });
  if (!r.ok) {
    console.error(`skip ${L.id}: ${r.error}`);
    truth[L.id] = { ...L, text: r.text, sourceLine: r.srcLine0 + 1, targets: [], error: r.error };
    continue;
  }
  let g = byCodebase.get(L.codebase);
  if (g === undefined) byCodebase.set(L.codebase, (g = []));
  g.push({ L, r });
}

for (const [codebase, entries] of byCodebase) {
  const clone = path.join(clones, codebase);
  const queries = [];
  for (const { r } of entries) {
    for (const t of r.targets) {
      queries.push({ file: r.file.original.path, line: r.srcLine0, col: t.col });
    }
  }
  const qPath = path.join(os.tmpdir(), `csquickinfo-${codebase}-${process.pid}.json`);
  fs.writeFileSync(qPath, JSON.stringify(queries));
  console.error(`truth-csharp: ${codebase}: ${queries.length} target(s) in ${entries.length} line(s)`);
  const t0 = Date.now();
  const out = execFileSync(dotnet, [dll, clone, qPath], {
    env,
    cwd: clone,
    encoding: "utf8",
    maxBuffer: 64 * 1024 * 1024,
    timeout: 20 * 60 * 1000,
    stdio: ["ignore", "pipe", "inherit"],
  });
  fs.unlinkSync(qPath);
  const answers = JSON.parse(out);
  const key = (q) => `${q.file}:${q.line}:${q.col}`;
  const byKey = new Map(answers.map((a) => [key(a), a]));
  console.error(`truth-csharp: ${codebase}: ${answers.length} answer(s) in ${((Date.now() - t0) / 1000).toFixed(1)}s`);
  for (const { L, r } of entries) {
    const targets = r.targets.map((t) => {
      const a = byKey.get(`${r.file.original.path}:${r.srcLine0}:${t.col}`);
      const base = { segmentIndex: t.segmentIndex, text: t.text, col: t.col };
      if (a === undefined || a.error !== undefined) {
        return { ...base, truth: null, error: a?.error ?? "no answer" };
      }
      if (a.symbol === undefined && a.description === undefined) {
        return { ...base, truth: null, error: "quickinfo: no symbol" };
      }
      const signature = (a.description ?? "").replace(/\s+/g, " ").trim();
      const doc = capDoc([a.doc, a.returnsDoc].filter(Boolean).join("\n\n"));
      const pkg = a.where === "corpus" ? undefined : (a.ns ?? undefined);
      return {
        ...base,
        truth: {
          where: a.where,
          defPath: a.defPath ?? "",
          ...(a.defLine === undefined ? {} : { defLine: a.defLine }),
          signature,
          doc,
          kind: kindOf(a),
          ...(pkg === undefined ? {} : { pkg }),
          ...(a.symbol === undefined ? {} : { symbol: a.symbol }),
          by: "roslyn-quickinfo",
        },
      };
    });
    truth[L.id] = { ...L, text: r.text, sourceLine: r.srcLine0 + 1, targets };
  }
}

saveTruth(outPath, truth);
const cov = coverage(truth);
console.log(JSON.stringify({ out: outPath, coverage: cov.csharp ?? cov }, null, 2));
