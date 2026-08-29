// SPDX-License-Identifier: AGPL-3.0-only
// C + C++ ground truth over LSP with clangd (the oracle of lang/cc — never an
// extractor), using the base `LspClient`: textDocument/hover + definition per
// target position. clangd reads the compile database that `deps.sh clone`
// produced ($INTEL_TOOLS/cc/work/<slug>/build); C files are opened with
// languageId "c", everything else "cpp". Merges into truth.json.
//
//   node --import tsx scripts/ctx-eval/truth-cc.mjs --only=c|cpp [--lines=…] [--out=…]
//        [--corpus=<dir>] [--clones=<dir>] [--clangd=<path>] [--work=<tools/cc/work>]
import fs from "node:fs";
import path from "node:path";
import { execFileSync } from "node:child_process";
import { fileURLToPath } from "node:url";
import {
  LspClient,
  fileUri,
  hoverText,
  openDocument,
  uriToPath,
} from "../codebases/intel/lsp.ts";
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
const corpus = path.resolve(arg("corpus", DEFAULT_CORPUS));
const clones = path.resolve(arg("clones", DEFAULT_CLONES));
const only = arg("only", undefined);
const TOOLS =
  process.env.INTEL_TOOLS ?? "/Users/lukasz/Repos/typecoding-ctx-corpus/tools";
const WORK = arg("work", path.join(TOOLS, "cc", "work"));
const envPath = path.join(TOOLS, "cc", "env.json");
const env = fs.existsSync(envPath)
  ? JSON.parse(fs.readFileSync(envPath, "utf8"))
  : {};
const CLANGD = arg("clangd", env.clangd ?? "clangd");
const SYSROOT = env.sysroot ?? "";
const RESOURCE_DIR = env.resourceDir ?? "";

const versionOf = (cmd) => {
  try {
    return execFileSync(cmd, ["--version"], { encoding: "utf8" })
      .trim()
      .split("\n")[0];
  } catch {
    return `${path.basename(cmd)} (version unknown)`;
  }
};

/** Same placeholders as ccintel.py's Classifier (host paths never reach truth.json). */
function classify(defAbs, clone) {
  if (defAbs.startsWith(`${clone}/`)) {
    return { where: "corpus", defPath: path.relative(clone, defAbs) };
  }
  const roots = [];
  if (RESOURCE_DIR) roots.push([`${RESOURCE_DIR}/include/`, "$CLANG/", "libc"]);
  if (SYSROOT) {
    roots.push([`${SYSROOT}/usr/include/c++/v1/`, "$LIBCXX/", "std"]);
    roots.push([`${SYSROOT}/usr/include/`, "$LIBC/", "libc"]);
    roots.push([`${SYSROOT}/`, "$SDK/", "darwin"]);
  } else {
    for (const d of fs.existsSync("/usr/include/c++")
      ? fs.readdirSync("/usr/include/c++").sort()
      : []) {
      roots.push([`/usr/include/c++/${d}/`, "$LIBCXX/", "std"]);
    }
    for (const a of ["x86_64-linux-gnu", "aarch64-linux-gnu"]) {
      roots.push([`/usr/include/${a}/`, "$LIBC/", "libc"]);
    }
    roots.push(["/usr/include/", "$LIBC/", "libc"]);
  }
  for (const [prefix, ph, pkg] of roots) {
    if (defAbs.startsWith(prefix)) {
      return { where: "stdlib", defPath: ph + defAbs.slice(prefix.length), pkg };
    }
  }
  return { where: "other", defPath: defAbs };
}

// clangd hover markdown (21.x):
//   ### <kind> `name`            kind ∈ function, instance-method, static-method,
//   ---                          constructor, destructor, variable, field, parameter,
//   → `ret`                      macro, class, struct, union, enum, enum-constant,
//   Parameters:                  type-alias, typedef?, namespace, …
//   - `type name`
//   <doc>
//   ---
//   ```cpp
//   // In <scope>
//   <declaration>
//   ```
const KINDS = {
  function: "function",
  "instance-method": "method",
  "static-method": "method",
  "class-method": "method",
  constructor: "method",
  destructor: "method",
  "conversion-function": "method",
  variable: "variable",
  field: "field",
  parameter: "parameter",
  param: "parameter",
  macro: "macro",
  class: "class",
  struct: "struct",
  union: "union",
  enum: "enum",
  "enum-constant": "enumerator",
  "type-alias": "typedef",
  typedef: "typedef",
  namespace: "namespace",
  "namespace-alias": "namespace",
  "template-type-parm": "type",
  "non-type-template-parm": "parameter",
};

function parseHover(md) {
  const head = /^###\s+([\w-]+)\s+`([^`]+)`/m.exec(md);
  const kindWord = head?.[1] ?? "";
  const kind = KINDS[kindWord] ?? "unknown";
  const blocks = [...md.matchAll(/```(?:cpp|c|objective-c|objective-cpp)?\n([\s\S]*?)\n```/g)].map(
    (m) => m[1],
  );
  const decl = (blocks[blocks.length - 1] ?? "")
    .split("\n")
    .filter((l) => !/^\s*\/\/ In\b/.test(l))
    .join(" ")
    .replace(/\s+/g, " ")
    .trim();
  const scope = /\/\/ In (.+)$/m.exec(blocks[blocks.length - 1] ?? "")?.[1]?.trim();
  // doc = everything between the parameter list / type lines and the code block
  let doc = md
    .replace(/^###[^\n]*\n/m, "")
    .replace(/```[\s\S]*?```/g, "")
    .replace(/^---\s*$/gm, "")
    .replace(/^→ `[^`]*`\s*$/gm, "")
    .replace(/^(Type|Value|Offset|Size|Align|Passed as|provided by)[^\n]*$/gim, "")
    .replace(/^Parameters:\s*$/gm, "")
    .replace(/^- `[^`]*`\s*$/gm, "")
    .replace(/^In [^\n]*$/gm, "")
    .trim();
  return {
    kind,
    signature: decl.slice(0, 400),
    doc: capDoc(doc),
    ...(scope ? { container: scope } : {}),
  };
}

if (only !== "c" && only !== "cpp") {
  console.error("usage: --only=c|cpp");
  process.exit(2);
}
const lines = loadLines(linesPath, only);
const out = loadTruth(outPath);
const byClone = new Map();
for (const L of lines) {
  (byClone.get(L.codebase) ?? byClone.set(L.codebase, []).get(L.codebase)).push(L);
}
let done = 0;
const tool = `${versionOf(CLANGD)} (hover + definition)`;
for (const [slug, Ls] of byClone) {
  const clone = path.join(clones, slug);
  const ccDir = path.join(WORK, slug, "build");
  if (!fs.existsSync(path.join(ccDir, "compile_commands.json"))) {
    console.error(`no compile database at ${ccDir} — run lang/cc/deps.sh clone ${clone}`);
    process.exit(1);
  }
  const client = await LspClient.spawn({
    cmd: CLANGD,
    args: [
      `--compile-commands-dir=${ccDir}`,
      "--background-index=false",
      "--log=error",
      "-j=2",
      "--pch-storage=memory",
    ],
    cwd: clone,
    rootUri: fileUri(clone),
    capabilities: {
      textDocument: {
        hover: { contentFormat: ["markdown", "plaintext"] },
        definition: { linkSupport: false },
      },
    },
    stderr: (l) => {
      if (/error/i.test(l)) process.stderr.write(`[clangd] ${l}\n`);
    },
    defaultTimeoutMs: 120_000,
  });
  const opened = new Set();
  for (const L of Ls) {
    const r = resolveLine(L, { corpus, clones });
    if (!r.ok) {
      out[L.id] = {
        ...L,
        ...(r.text !== undefined ? { text: r.text, sourceLine: r.srcLine0 + 1 } : {}),
        error: r.error,
      };
      process.stdout.write(`${L.id}: ERROR ${r.error}\n`);
      continue;
    }
    if (!opened.has(r.abs)) {
      openDocument(
        client,
        r.abs,
        r.abs.endsWith(".c") ? "c" : "cpp",
        fs.readFileSync(r.abs, "utf8"),
      );
      opened.add(r.abs);
      // first hover of a file builds the preamble (60 ms – 2 s); nothing to wait for
    }
    const targets = [];
    for (const t of r.targets) {
      const params = {
        textDocument: { uri: fileUri(r.abs) },
        position: { line: r.srcLine0, character: t.col },
      };
      try {
        const hover = await client.request("textDocument/hover", params);
        const md = hoverText(hover);
        let def = await client.request("textDocument/definition", params).catch(() => null);
        if (Array.isArray(def)) def = def[0];
        const defUri = def?.uri ?? def?.targetUri;
        const defRange = def?.range ?? def?.targetSelectionRange ?? def?.targetRange;
        if (md === "" && defUri === undefined) {
          targets.push({ ...t, truth: null, error: "no hover, no definition" });
          continue;
        }
        const parsed = parseHover(md);
        const defAbs = defUri ? uriToPath(defUri) : undefined;
        const cls = defAbs ? classify(defAbs, clone) : { where: "other", defPath: "" };
        // a macro/type in an inactive `#if` region or a builtin: no definition → skip
        const truth = {
          where: cls.where,
          defPath: cls.defPath,
          ...(defRange ? { defLine: defRange.start.line + 1 } : {}),
          signature: parsed.signature,
          doc: parsed.doc,
          kind: parsed.kind,
          ...(parsed.container ? { container: parsed.container } : {}),
          ...(cls.pkg !== undefined ? { pkg: cls.pkg } : {}),
          by: tool,
        };
        targets.push({ ...t, truth });
      } catch (e) {
        targets.push({ ...t, truth: null, error: String(e.message).slice(0, 200) });
      }
    }
    out[L.id] = { ...L, text: r.text, sourceLine: r.srcLine0 + 1, targets };
    done++;
    process.stdout.write(
      `${L.id}: ${targets.length} target(s), ${targets.filter((t) => t.truth).length} resolved\n`,
    );
  }
  await client.close();
}
saveTruth(outPath, out);
console.log(`wrote ${outPath} (${done} line(s) processed this run)`);
console.log(JSON.stringify(coverage(out)));
