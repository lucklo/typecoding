// SPDX-License-Identifier: AGPL-3.0-only
// Kotlin ground truth over LSP with fwcd/kotlin-language-server 1.3.13 — an
// INDEPENDENT (K1, Kotlin 2.1.0 compiler) engine from the kintel extractor
// (K2 Analysis API). JetBrains' kotlin-lsp (the plan's oracle) had no
// downloadable release assets on 2026-08-29 (404 on every tag).
//
// Setup (done here, idempotent): a scratch workspace = `git archive` of the
// clone + a `kls-classpath` script printing the locked jars of
// curation/kotlin/<slug>/intel-modules.json from the $INTEL_TOOLS/kotlin/m2
// mirror, with kotlin-stdlib swapped for the server's own 2.1.0 stdlib (the
// K1 2.1 compiler cannot read 2.3 metadata). Hover = signature block + KDoc.
//
// Origin (`where`) comes from a cascade that never consults the extractor:
//   1. textDocument/definition — a workspace file → `corpus`, a `…!/modules/…`
//      jrt entry → `stdlib`, a `…jar!/…` entry → the jar's coordinate;
//   2. a `package a.b.c` hover → the package's origin in `originIndex()`
//      (the workspace's own package declarations, then `jar tf` over the
//      locked classpath jars); a prefix both sides declare stays unknown;
//   3. a type-declaring hover (`class X`/`interface X`/…) → the simple name in
//      that same jar index (unique coordinate only);
//   4. workspace/symbol — kls's own index — for a corpus declaration kls
//      declines to give a definition for (its kind then fills an unknown one);
//   5. otherwise `where: "other"` — the oracle does not know, and score.mjs
//      can only fall back to signature equality.
// Merges into truth.json.
//
//   node --import tsx scripts/ctx-eval/truth-kotlin.mjs [--lines=…] [--out=…]
//        [--corpus=<dir>] [--clones=<dir>] [--tools=<INTEL_TOOLS>] [--jdk=<home>]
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
const REPO = path.resolve(here, "..", "..", "..");
const TOOLS = arg(
  "tools",
  process.env.INTEL_TOOLS ??
    (fs.existsSync(path.resolve(REPO, "..", "typecoding-ctx-corpus", "tools"))
      ? path.resolve(REPO, "..", "typecoding-ctx-corpus", "tools")
      : path.join(REPO, ".intel-tools")),
);
const KT = path.join(TOOLS, "kotlin");
const KLS = path.join(KT, "kls", "server", "bin", "kotlin-language-server");
const os = process.platform === "darwin" ? "darwin" : "linux";
const arch = process.arch === "arm64" ? "arm64" : "amd64";
const JDK = arg(
  "jdk",
  process.env.INTEL_JDK ??
    (os === "darwin"
      ? path.join(KT, "jdk", `${os}-${arch}`, "jdk-21.0.12.1+1", "Contents", "Home")
      : path.join(KT, "jdk", `${os}-${arch}`, "jdk-21.0.12.1+1")),
);
if (!fs.existsSync(KLS)) {
  console.error(`kotlin-language-server not found at ${KLS} (tools.lock.json row kotlin-language-server: unzip server.zip into ${path.join(KT, "kls")})`);
  process.exit(2);
}
const tool = `kotlin-language-server 1.3.13 (kotlin-compiler 2.1.0) / jdk ${(() => { try { return /JAVA_VERSION="([^"]+)"/.exec(fs.readFileSync(path.join(JDK, "release"), "utf8"))?.[1] ?? "?"; } catch { return "?"; } })()}`;

/** scratch workspace for one clone: sources at the pinned SHA + kls-classpath */
function workspaceFor(slug, clone) {
  const ws = path.join(KT, "tmp", `kls-ws-${slug}`);
  const lockPath = path.join(REPO, "curation", "kotlin", slug, "intel-modules.json");
  const lock = JSON.parse(fs.readFileSync(lockPath, "utf8"));
  if (!fs.existsSync(path.join(ws, "kls-classpath"))) {
    fs.rmSync(ws, { recursive: true, force: true });
    fs.mkdirSync(ws, { recursive: true });
    execFileSync("bash", ["-c", `git -C "${clone}" archive HEAD | tar -x -C "${ws}"`]);
  }
  const jars = [
    path.join(KT, "kls", "server", "lib", "kotlin-stdlib-2.1.0.jar"),
    path.join(KT, "kls", "server", "lib", "kotlin-stdlib-jdk8-2.1.0.jar"),
    path.join(KT, "kls", "server", "lib", "kotlin-stdlib-jdk7-2.1.0.jar"),
  ];
  for (const coord of Object.keys(lock.artifacts).sort()) {
    const [g, a, v] = coord.split(":");
    if (g === "org.jetbrains.kotlin" && a.startsWith("kotlin-stdlib")) continue;
    jars.push(path.join(KT, "m2", ...g.split("."), a, v, `${a}-${v}.jar`));
  }
  fs.writeFileSync(path.join(ws, "kls-classpath"), `#!/bin/sh\necho '${jars.join(":")}'\n`, { mode: 0o755 });
  return ws;
}

/**
 * Origin index for one clone, built ONLY from the oracle's own inputs — never
 * from kintel: (a) the `package` declaration of every source file of the
 * workspace (→ corpus packages), (b) `jar tf` over each locked classpath jar
 * (→ package prefix + simple class name → coordinate). kotlin-stdlib* and the
 * JDK's own modules are `stdlib`, every other coordinate is `external`.
 */
function originIndex(ws, slug, jdk) {
  const cachePath = path.join(KT, "tmp", `kls-origin-${slug}.json`);
  if (fs.existsSync(cachePath)) return JSON.parse(fs.readFileSync(cachePath, "utf8"));
  const lock = JSON.parse(
    fs.readFileSync(path.join(REPO, "curation", "kotlin", slug, "intel-modules.json"), "utf8"),
  );
  const corpusPackages = new Set();
  const walk = (dir) => {
    for (const e of fs.readdirSync(dir, { withFileTypes: true })) {
      if (e.name === ".git" || e.name === "build") continue;
      const p = path.join(dir, e.name);
      if (e.isDirectory()) {walk(p);}
      else if (e.name.endsWith(".kt") || e.name.endsWith(".java")) {
        const m = /^\s*package\s+([\w.`]+)/m.exec(fs.readFileSync(p, "utf8"));
        if (m) corpusPackages.add(m[1].replace(/`/g, ""));
      }
    }
  };
  walk(ws);
  const byPackage = {}; // "com.github.ajalt.mordant.terminal" -> coord
  const byClass = {}; // "Terminal" -> [coord…]
  const jarTool = path.join(jdk, "bin", "jar");
  for (const coord of Object.keys(lock.artifacts).sort()) {
    const [g, a, v] = coord.split(":");
    const jar = path.join(KT, "m2", ...g.split("."), a, v, `${a}-${v}.jar`);
    if (!fs.existsSync(jar)) continue;
    let listing = "";
    try {
      listing = execFileSync(jarTool, ["tf", jar], { encoding: "utf8", maxBuffer: 64 * 1024 * 1024 });
    } catch {
      continue;
    }
    for (const entry of listing.split("\n")) {
      if (!entry.endsWith(".class")) continue;
      const segs = entry.slice(0, -6).split("/");
      const cls = segs.pop();
      const pkg = segs.join(".");
      if (byPackage[pkg] === undefined) byPackage[pkg] = coord;
      if (cls.includes("$")) continue;
      (byClass[cls] ??= []).push(coord);
    }
  }
  const idx = { corpusPackages: [...corpusPackages].sort(), byPackage, byClass };
  fs.mkdirSync(path.dirname(cachePath), { recursive: true });
  fs.writeFileSync(cachePath, JSON.stringify(idx));
  return idx;
}

const STDLIB_PKG = /^(java|javax|jdk|sun|kotlin)(\.|$)/;
const STDLIB_COORDS = ["org.jetbrains.kotlin:kotlin-stdlib", "org.jetbrains.kotlin:kotlin-test"];
const isStdlibCoord = (coord) => STDLIB_COORDS.some((p) => coord.startsWith(p));

/**
 * classify a fully-qualified package name. Exact declarations win; a package
 * that is only a PREFIX (`com`, `com.github`) is classified only when a single
 * side — the workspace or the classpath — declares anything below it, so that
 * a prefix shared by the corpus and a dependency stays `other` (unknowable).
 */
function whereOfPackage(idx, pkg) {
  const last = pkg.split(".").pop() ?? "";
  const dir = pkg.replace(/\./g, "/");
  if (idx.corpusPackages.includes(pkg)) return { where: "corpus", defPath: `${dir}/`, pkg: last };
  if (STDLIB_PKG.test(pkg)) return { where: "stdlib", defPath: `$STDLIB/${dir}`, pkg: last };
  const jarCoord =
    idx.byPackage[pkg] ??
    (() => {
      const under = Object.keys(idx.byPackage).sort().filter((p) => p.startsWith(`${pkg}.`));
      return under.length > 0 ? idx.byPackage[under[0]] : undefined;
    })();
  const corpusUnder = idx.corpusPackages.some((p) => p.startsWith(`${pkg}.`));
  if (jarCoord === undefined) return corpusUnder ? { where: "corpus", defPath: `${dir}/`, pkg: last } : undefined;
  if (corpusUnder) return undefined; // prefix claimed by both sides
  return isStdlibCoord(jarCoord)
    ? { where: "stdlib", defPath: `$STDLIB/${dir}`, pkg: last }
    : { where: "external", defPath: `${jarCoord}/${dir}`, pkg: last };
}

/** classify a simple class name against the index (unique-coordinate hits only) */
function whereOfClass(idx, name) {
  const coords = [...new Set(idx.byClass[name] ?? [])];
  if (coords.length === 0) return undefined;
  const std = coords.filter(isStdlibCoord);
  if (std.length > 0) return { where: "stdlib", defPath: `$STDLIB/${name}`, pkg: "kotlin" };
  if (coords.length > 1) return undefined; // ambiguous → leave to the fallbacks
  const coord = coords[0];
  const pkg =
    Object.entries(idx.byPackage).find(([, c]) => c === coord && idx.byClass[name] !== undefined)?.[0] ?? "";
  return { where: "external", defPath: `${coord}/${name}`, pkg: coord.split(":")[1] ?? pkg.split(".").pop() ?? "" };
}

/** LSP SymbolKind → our kind */
const LSP_KIND = {
  5: "class", 6: "method", 7: "field", 8: "field", 9: "method", 10: "enum",
  11: "interface", 12: "function", 13: "variable", 14: "constant", 23: "type", 26: "type",
};

/**
 * Origin from a `textDocument/definition` answer: a workspace file → `corpus`
 * (with the defining source line, so `kindOf` can tell a field from a local),
 * a `…!/modules/<jdk module>/…` jrt entry → `stdlib`, a `…<jar>.jar!/…` entry →
 * that jar's origin, anything else outside the workspace → unknown.
 */
function fromDefinition(ws, defUri, defRange) {
  const jrt = /!\/modules\/([\w.]+)\/(.*)$/.exec(defUri);
  if (jrt !== null) {
    const inner = jrt[2];
    const cls = { where: "stdlib", defPath: `$JDK/${jrt[1]}/${inner}`, pkg: inner.split("/").slice(-2, -1)[0] ?? jrt[1] };
    return { cls };
  }
  if (defUri.startsWith("file://")) {
    const abs = uriToPath(defUri);
    if (!abs.startsWith(`${ws}/`)) {
      return { cls: { where: "other", defPath: abs } };
    }
    const cls = { where: "corpus", defPath: path.relative(ws, abs) };
    const defLineText = defRange ? fs.readFileSync(abs, "utf8").split("\n")[defRange.start.line] : undefined;
    return { cls, defLineText };
  }
  // kls:file:///…/x.jar!/pkg/Cls.class
  const m = /([^/]+)\.jar!\/(.*)$/.exec(defUri);
  const jar = m?.[1] ?? "";
  const inner = m?.[2] ?? "";
  const pkg = inner.split("/").slice(-2, -1)[0] ?? "";
  const cls = jar.startsWith("kotlin-stdlib")
    ? { where: "stdlib", defPath: `$STDLIB/${inner}`, pkg }
    : { where: "external", defPath: `${jar}/${inner}`, pkg };
  return { cls };
}

/**
 * Origin with NO definition — kls carries no library sources and answers
 * nothing for many members. Cascade, still oracle-side only:
 *  1. a `package a.b.c` hover → the package's origin in the index;
 *  2. a type-declaring hover (`class X` / `interface X` / …) → the simple name
 *     in the classpath jar index;
 *  3. `workspace/symbol` — kls's own index — for a corpus declaration;
 *  4. the referenced text itself as a class name in the jar index;
 *  5. the stdlib shape of the hover, else unknown (`other`).
 */
async function withoutDefinition(client, idx, ws, signature, text) {
  const pkgHover = /^package\s+([\w.]+)$/.exec(signature);
  if (pkgHover !== null) {
    const cls = whereOfPackage(idx, pkgHover[1]);
    if (cls !== undefined) {
      return { cls };
    }
  }
  const decl = /\b(?:class|interface|object|typealias|enum class|annotation class)\s+([A-Za-z_]\w*)/.exec(signature);
  const byDecl = decl === null ? undefined : whereOfClass(idx, decl[1]);
  if (byDecl !== undefined) {
    return { cls: byDecl };
  }
  const hit = await workspaceSymbol(client, ws, text);
  if (hit !== undefined) {
    const abs = uriToPath(hit.location?.uri ?? hit.uri);
    const r = hit.location?.range;
    return {
      cls: { where: "corpus", defPath: path.relative(ws, abs) },
      wsSymbolKind: LSP_KIND[hit.kind],
      defLineText: r ? fs.readFileSync(abs, "utf8").split("\n")[r.start.line] : undefined,
    };
  }
  const byText = /^[A-Z]\w*/.test(text) ? whereOfClass(idx, text) : undefined;
  if (byText !== undefined) {
    return { cls: byText };
  }
  const stdlibShape =
    /^(companion )?object$|^class (Any|String|Int|Boolean|Long|Char|Unit|Nothing)\b|\bkotlin\./.test(signature) ||
    /^(inline )?fun <[KVT]/.test(signature);
  return { cls: stdlibShape ? { where: "stdlib", defPath: "$STDLIB", pkg: "kotlin" } : { where: "other", defPath: "" } };
}

/** kls answers `null` while a file is still being analysed — ask twice */
async function definitionOf(client, params) {
  const once = async () => {
    const d = await client.request("textDocument/definition", params).catch(() => null);
    return Array.isArray(d) ? d[0] : d;
  };
  const first = await once();
  if (first !== null && first !== undefined) {
    return first;
  }
  await new Promise((res) => setTimeout(res, 800));
  return await once();
}

/** kls's own symbol index: an exact-name declaration inside the workspace */
async function workspaceSymbol(client, ws, text) {
  const hits = await client.request("workspace/symbol", { query: text }).catch(() => null);
  return (Array.isArray(hits) ? hits : []).find((h) => {
    const u = h.location?.uri ?? h.uri ?? "";
    return h.name === text && u.startsWith("file://") && uriToPath(u).startsWith(`${ws}/`);
  });
}

/** kls hover: ```kotlin\n<signature or type>\n```\n---\n<doc> */
function parseHover(md) {
  const m = /```kotlin\n([\s\S]*?)\n```/.exec(md);
  const sig = (m?.[1] ?? "").trim().replace(/\s+/g, " ");
  const doc = md.replace(/```kotlin\n[\s\S]*?\n```/, "").replace(/^\s*---\s*/, "").trim();
  return { signature: sig.slice(0, 400), doc: capDoc(doc) };
}

/** kind from the hover text (+ the defining source line when known) */
function kindOf(sig, defLine) {
  const s = sig;
  const indented = defLine !== undefined && /^\s+/.test(defLine);
  if (/^(public |private |protected |internal )?(open |abstract |final |override |inline |suspend |operator |infix |tailrec |external )*fun\b/.test(s)) {
    const ext = /\bfun\s+(<[^>]*>\s*)?[\w.<>?*, ]+\.\w+\s*\(/.test(s);
    const member = /\b(override|open|abstract)\b/.test(s) || indented || ext;
    return member ? "method" : "function";
  }
  if (/^(.*\b)?(data |enum |sealed |annotation |inner |value |abstract |open |final )*class\b/.test(s)) return "class";
  if (/\binterface\b/.test(s)) return "interface";
  if (/^(companion )?object\b/.test(s)) return "type";
  if (/\btypealias\b/.test(s)) return "type";
  if (/^(public |private |protected |internal )?(const |lateinit |override |open )*(val|var)\b/.test(s)) return indented || /\boverride\b/.test(s) ? "field" : "variable";
  if (/^package\b/.test(s)) return "package";
  if (/^(vararg )?[a-z_]\w*: /.test(s)) return "parameter";
  // a bare type: the hover of a property/variable/parameter reference
  if (defLine !== undefined) {
    if (/^\s*(private |internal |protected |public |override |open |lateinit |const )*(val|var)\b/.test(defLine)) return indented ? "field" : "variable";
    if (/^\s*(fun|class|object|interface)\b/.test(defLine)) return "parameter";
    return "parameter";
  }
  return "unknown";
}

const lines = loadLines(linesPath, "kotlin");
const out = loadTruth(outPath);
const byClone = new Map();
for (const L of lines) (byClone.get(L.codebase) ?? byClone.set(L.codebase, []).get(L.codebase)).push(L);
let done = 0;
for (const [slug, Ls] of byClone) {
  const clone = path.join(clones, slug);
  const ws = workspaceFor(slug, clone);
  const idx = originIndex(ws, slug, JDK);
  const client = await LspClient.spawn({
    cmd: KLS,
    args: [],
    cwd: ws,
    rootUri: fileUri(ws),
    env: { JAVA_HOME: JDK },
    capabilities: {
      textDocument: {
        hover: { contentFormat: ["markdown", "plaintext"] },
        definition: { linkSupport: false },
      },
    },
    stderr: (l) => {
      if (/SEVERE|Found classpath|ERROR/i.test(l)) process.stderr.write(`[kls] ${l.slice(0, 160)}\n`);
    },
    defaultTimeoutMs: 300_000,
  });
  client.notify("workspace/didChangeConfiguration", {
    settings: { kotlin: { externalSources: { useKlsScheme: true, autoConvertToKotlin: false } } },
  });
  const opened = new Set();
  for (const L of Ls) {
    const r = resolveLine(L, { corpus, clones });
    if (!r.ok) {
      out[L.id] = { ...L, ...(r.text !== undefined ? { text: r.text, sourceLine: r.srcLine0 + 1 } : {}), error: r.error };
      process.stdout.write(`${L.id}: ERROR ${r.error}\n`);
      continue;
    }
    const wsAbs = path.join(ws, path.relative(clone, r.abs));
    if (!opened.has(wsAbs)) {
      openDocument(client, wsAbs, "kotlin", fs.readFileSync(wsAbs, "utf8"));
      opened.add(wsAbs);
      await new Promise((res) => setTimeout(res, 1500));
    }
    const targets = [];
    for (const t of r.targets) {
      const params = { textDocument: { uri: fileUri(wsAbs) }, position: { line: r.srcLine0, character: t.col } };
      try {
        let hover = await client.request("textDocument/hover", params).catch(() => null);
        if (hover === null || hover === undefined) {
          await new Promise((res) => setTimeout(res, 1000));
          hover = await client.request("textDocument/hover", params).catch(() => null);
        }
        const md = hoverText(hover);
        const def = await definitionOf(client, params);
        const defUri = def?.uri ?? def?.targetUri;
        const defRange = def?.range ?? def?.targetSelectionRange ?? def?.targetRange;
        if (md === "" && defUri === undefined) {
          targets.push({ ...t, truth: null, error: "no hover, no definition" });
          continue;
        }
        const parsed = parseHover(md);
        const c =
          defUri !== undefined
            ? fromDefinition(ws, defUri, defRange)
            : await withoutDefinition(client, idx, ws, parsed.signature, t.text);
        const { cls, defLineText, wsSymbolKind } = c;
        const hoverKind = kindOf(parsed.signature, defLineText);
        const kind = hoverKind === "unknown" && wsSymbolKind !== undefined ? wsSymbolKind : hoverKind;
        const truth = {
          where: cls.where,
          defPath: cls.defPath,
          ...(defRange && cls.where === "corpus" ? { defLine: defRange.start.line + 1 } : {}),
          signature: parsed.signature,
          doc: parsed.doc,
          kind,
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
    process.stdout.write(`${L.id}: ${targets.length} target(s), ${targets.filter((t) => t.truth).length} resolved\n`);
  }
  await client.close();
}
saveTruth(outPath, out);
console.log(`${done} line(s) → ${outPath}`);
console.log(JSON.stringify(coverage(out).kotlin ?? {}, null, 0));
process.exit(0);
