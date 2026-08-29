// SPDX-License-Identifier: AGPL-3.0-only
// PHP ground truth over LSP with phpactor (the language's oracle, plan v3 PHP
// row; pinned in scripts/codebases/intel/lang/php/tools.lock.json — the phar
// lives in $INTEL_TOOLS/php/phpactor.phar after `deps.sh toolchain`), using
// the base `LspClient`: textDocument/hover + textDocument/definition per
// identifier target of every php line in lines.json. phpactor indexes the
// clone (with its vendor/) on start and writes `.phpactor.json` into the
// workspace; that clone is shared with every other extractor, so the file is
// snapshotted before the server starts and restored (or removed) after.
// Merges into truth.json.
//
//   node --import tsx scripts/ctx-eval/truth-php.mjs [--lines=…] [--out=…]
//        [--corpus=<dir>] [--clones=<dir>] [--phpactor=<phar>] [--php=<bin>]
import fs from "node:fs";
import path from "node:path";
import { execFileSync } from "node:child_process";
import { fileURLToPath } from "node:url";
import { toolsDir } from "../codebases/intel/lang/php/phpintel.ts";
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
// same resolution as the extractor: $INTEL_TOOLS, else the shared corpus tools
// dir next to the repo — never a host path baked into this file
const TOOLS = toolsDir();
const PHP = arg("php", process.env.INTEL_PHP_BIN ?? "php");
const PHPACTOR = arg("phpactor", path.join(TOOLS, "php", "phpactor.phar"));

const versionOf = () => {
  try {
    return execFileSync(PHP, [PHPACTOR, "--version"], { encoding: "utf8" })
      .trim()
      .split("\n")[0];
  } catch {
    return "phpactor (version unknown)";
  }
};

/** phpactor definition path → where/defPath/pkg (like truth-lsp.mjs classify). */
function classify(defAbs, clone) {
  if (defAbs.startsWith(`${clone}/vendor/`)) {
    const m = /^vendor\/([^/]+\/[^/]+)\/(.*)$/.exec(
      path.relative(clone, defAbs),
    );
    if (m) {
      return { where: "external", defPath: `$VENDOR/${m[1]}/${m[2]}`, pkg: m[1] };
    }
  }
  if (defAbs.startsWith(`${clone}/`)) {
    return { where: "corpus", defPath: path.relative(clone, defAbs) };
  }
  const stub = /phpstorm-stubs\/(.*)$/.exec(defAbs);
  if (stub) {
    return { where: "stdlib", defPath: `$STUBS/${stub[1]}`, pkg: "php" };
  }
  return { where: "other", defPath: defAbs };
}

/**
 * phpactor hover shapes (2026.06.23.0, verified on slim):
 *   "### Ns\\Class\n\n```php\n<?php interface X { … }\n```"        class-like (synopsis)
 *   "### Class $ prop\n\n```php\n<?php protected Ⓘ T $prop;\n```"  property
 *   "### Class::method\n\n```php\n<?php public function m(…): T\n```\n\n<doc>" method
 *   "### function name\n\n```php\n<?php function name(…): T\n```"   function
 *   "variable name: `T`"                                            local / parameter / $this
 * Ⓒ/Ⓘ/Ⓣ/Ⓔ glyphs decorate class names inside the code blocks.
 */
function parseHover(md) {
  const clean = (s) => s.replace(/[ⒸⒾⓉⒺ]\s?/g, "").replace(/\s+/g, " ").trim();
  const heading = /^###\s+(.+)$/m.exec(md)?.[1]?.trim() ?? "";
  const code = /```php\n(?:<\?php\s*)?([\s\S]*?)\n?```/.exec(md)?.[1] ?? "";
  const doc = md
    .replace(/^###[^\n]*\n/, "")
    .replace(/```php\n[\s\S]*?```/g, "")
    .trim();
  const varM = /^variable\s+(\w+):\s*`([^`]*)`/.exec(md.trim());
  if (varM) {
    return {
      kind: varM[1] === "this" ? "variable" : "variable",
      signature: `$${varM[1]}: ${clean(varM[2])}`,
      doc: "",
      name: varM[1],
    };
  }
  const first = clean(code.split("\n")[0] ?? "");
  let kind = "unknown";
  if (/\$\s/.test(heading) || /^### .*\$\s*\w+/.test(md)) {
    kind = "field";
  } else if (/^(abstract |final )*(class|interface|trait|enum)\b/.test(first)) {
    kind = /\binterface\b/.test(first)
      ? "interface"
      : /\benum\b/.test(first)
        ? "enum"
        : /\btrait\b/.test(first)
          ? "type"
          : "class";
  } else if (/\bfunction\b/.test(first)) {
    kind = heading.includes("::") || /^(public|protected|private|static|abstract|final)\b/.test(first) ? "method" : "function";
  } else if (/\bconst\b/.test(first)) {
    kind = "constant";
  }
  const signature = kind === "field" ? first.replace(/;$/, "") : first;
  return { kind, signature: signature.slice(0, 400), doc: capDoc(doc), heading };
}

const lines = loadLines(linesPath, "php");
const out = loadTruth(outPath);
const byClone = new Map();
for (const L of lines) {
  (byClone.get(L.codebase) ?? byClone.set(L.codebase, []).get(L.codebase)).push(L);
}
/**
 * phpactor writes a `.phpactor.json` config into the workspace it opens — a
 * side effect on a clone that is shared with every other extractor. Snapshot it
 * before the server starts and put the directory back exactly as it was after.
 */
function keepWorkspaceClean(clone) {
  const cfg = path.join(clone, ".phpactor.json");
  const before = fs.existsSync(cfg) ? fs.readFileSync(cfg) : null;
  return () => {
    const now = fs.existsSync(cfg) ? fs.readFileSync(cfg) : null;
    if (before === null) {
      if (now !== null) fs.rmSync(cfg, { force: true });
    } else if (now === null || !now.equals(before)) {
      fs.writeFileSync(cfg, before);
    }
  };
}

let done = 0;
for (const [slug, Ls] of byClone) {
  const clone = path.join(clones, slug);
  const restoreWorkspace = keepWorkspaceClean(clone);
  process.once("exit", restoreWorkspace); // also on a crash between here and close()
  const client = await LspClient.spawn({
    cmd: PHP,
    args: [PHPACTOR, "language-server"],
    cwd: clone,
    rootUri: fileUri(clone),
    capabilities: {
      textDocument: {
        hover: { contentFormat: ["markdown", "plaintext"] },
        definition: { linkSupport: false },
      },
    },
    stderr: (l) => {
      if (/error|fatal/i.test(l)) process.stderr.write(`[php-lsp] ${l}\n`);
    },
    defaultTimeoutMs: 120_000,
  });
  const tool = versionOf();
  /** a `variable` whose definition line is a function's parameter list is a parameter */
  const refineKind = (parsed, defAbs, defRange) => {
    if (parsed.kind !== "variable" || !defAbs || !defRange) return parsed.kind;
    const decl = fs.readFileSync(defAbs, "utf8").split("\n")[defRange.start.line] ?? "";
    const inParams = new RegExp(`[(,]\\s*[^,()]*\\$${parsed.name}\\b`).test(decl);
    return /\bfunction\b/.test(decl) && inParams ? "parameter" : parsed.kind;
  };
  // phpactor builds its index after initialize; give it a moment
  await new Promise((res) => setTimeout(res, 8000));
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
      openDocument(client, r.abs, "php", fs.readFileSync(r.abs, "utf8"));
      opened.add(r.abs);
    }
    const targets = [];
    for (const t of r.targets) {
      // phpactor answers on the identifier itself: for `$var` segments point past the sigil
      const character = t.text.startsWith("$") ? t.col + 1 : t.col;
      const params = {
        textDocument: { uri: fileUri(r.abs) },
        position: { line: r.srcLine0, character },
      };
      try {
        const hover = await client.request("textDocument/hover", params);
        const md = hoverText(hover);
        let def = await client.request("textDocument/definition", params).catch(() => null);
        if (Array.isArray(def)) def = def[0];
        const defUri = def?.uri ?? def?.targetUri;
        const defRange = def?.range ?? def?.targetSelectionRange ?? def?.targetRange;
        if ((md === "" || md.startsWith("CompoundStatementNode")) && defUri === undefined) {
          targets.push({ ...t, truth: null, error: "no hover, no definition" });
          continue;
        }
        const parsed = parseHover(md);
        const defAbs = defUri ? uriToPath(defUri) : undefined;
        const cls = defAbs ? classify(defAbs, clone) : { where: "other", defPath: "" };
        const kind = refineKind(parsed, defAbs, defRange);
        const truth = {
          where: cls.where,
          defPath: cls.defPath,
          ...(defRange ? { defLine: defRange.start.line + 1 } : {}),
          signature: parsed.signature,
          doc: parsed.doc ?? "",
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
    process.stdout.write(
      `${L.id}: ${targets.length} target(s), ${targets.filter((t) => t.truth).length} resolved\n`,
    );
  }
  await client.close();
  restoreWorkspace();
}
saveTruth(outPath, out);
console.log(`wrote ${outPath} (${done} line(s) processed this run)`);
console.log(JSON.stringify(coverage(out)));
