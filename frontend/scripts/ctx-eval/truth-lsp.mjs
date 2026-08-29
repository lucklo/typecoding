// SPDX-License-Identifier: AGPL-3.0-only
// Rust + Zig ground truth over LSP, using the base `LspClient`
// (scripts/codebases/intel/lsp.ts): textDocument/hover + textDocument/definition
// per target position. rust-analyzer needs the clone's dependencies fetched
// (cargo fetch --locked) and the rust-src component; zls needs a zig
// toolchain of the matching version (results/env.json tools.zig / --zig).
// Merges into truth.json.
//
//   node --import tsx scripts/ctx-eval/truth-lsp.mjs --only=rust|zig [--lines=…] [--out=…]
//        [--corpus=<dir>] [--clones=<dir>] [--env=<results/env.json>]
//        [--rust-analyzer=<path>] [--zls=<path>] [--zig=<path to zig exe>]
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
const HOME = process.env.HOME ?? "";
const linesPath = arg("lines", path.join(here, "lines.json"));
const outPath = arg("out", path.join(DEFAULT_RESULTS, "truth.json"));
const corpus = path.resolve(arg("corpus", DEFAULT_CORPUS));
const clones = path.resolve(arg("clones", DEFAULT_CLONES));
const only = arg("only", undefined);
const envPath = arg("env", path.join(DEFAULT_RESULTS, "env.json"));
const env = fs.existsSync(envPath)
  ? JSON.parse(fs.readFileSync(envPath, "utf8"))
  : {};
const TOOLS = "/Users/lukasz/Repos/typecoding-ctx-corpus/tools";
const RUST_ANALYZER = arg(
  "rust-analyzer",
  env.tools?.["rust-analyzer"]?.path ?? `${TOOLS}/bin/rust-analyzer`,
);
// pinned layout of lang/zig/deps.sh (zig-<ver>/<os>-<arch>/zig, zls-<ver>/<os>-<arch>/zls) first,
// the round-1 research layout as the fallback
const HOST = `${process.platform}-${process.arch}`;
const ZLS = arg(
  "zls",
  env.tools?.zls?.path ??
    (fs.existsSync(`${TOOLS}/zig/zls-0.16.0/${HOST}/zls`)
      ? `${TOOLS}/zig/zls-0.16.0/${HOST}/zls`
      : `${TOOLS}/zig/zls/zls`),
);
const ZIG = arg(
  "zig",
  env.tools?.zig?.path ??
    (fs.existsSync(`${TOOLS}/zig/zig-0.16.0/${HOST}/zig`)
      ? `${TOOLS}/zig/zig-0.16.0/${HOST}/zig`
      : `${TOOLS}/zig/zig-aarch64-macos-0.16.0/zig`),
);

const versionOf = (cmd, args = ["--version"]) => {
  try {
    return execFileSync(cmd, args, { encoding: "utf8" }).trim().split("\n")[0];
  } catch {
    return `${path.basename(cmd)} (version unknown)`;
  }
};

/* ------------------------- per-language settings ------------------------ */

const LANGS = {
  rust: {
    languageId: "rust",
    spawn: (clone) => ({
      cmd: RUST_ANALYZER,
      args: [],
      cwd: clone,
      rootUri: fileUri(clone),
      // no `size = …, align = …` / `needs Drop` notes in field/variable hovers
      initializationOptions: {
        hover: { memoryLayout: { enable: false }, dropGlue: { enable: false } },
      },
    }),
    /** a `#[derive(Clone)]`d method: rust-analyzer's definition is the derive attribute; the truth is the trait */
    refine(truth, defAbs) {
      if (
        truth.kind !== "method" ||
        defAbs === undefined ||
        truth.defLine === undefined
      )
        return truth;
      const decl =
        fs.readFileSync(defAbs, "utf8").split("\n")[truth.defLine - 1] ?? "";
      const derive = /#\[derive\(([^)]*)\)\]/.exec(decl);
      const name = /\bfn\s+(\w+)/.exec(truth.signature)?.[1] ?? "";
      const trait = derive?.[1]
        .split(",")
        .map((s) => s.trim())
        .find(
          (t) => t.toLowerCase() === name || (t === "Debug" && name === "fmt"),
        );
      if (derive && trait) {
        const { defLine: _drop, ...rest } = truth;
        return {
          ...rest,
          where: "stdlib",
          defPath: `$RUST_SRC/core (derived ${trait}::${name} for ${truth.container?.split(" ")[0] ?? "?"})`,
          pkg: "core",
          derived: true,
        };
      }
      return truth;
    },
    /** rust-analyzer answers hover with stale/empty data until it is quiescent */
    waitReady: true,
    tool: () => versionOf(RUST_ANALYZER),
    classify(defAbs, clone) {
      if (defAbs.startsWith(`${clone}/`))
        return { where: "corpus", defPath: path.relative(clone, defAbs) };
      const lib = /\/lib\/rustlib\/src\/rust\/library\/([^/]+)\/(.*)$/.exec(
        defAbs,
      );
      if (lib)
        return {
          where: "stdlib",
          defPath: `$RUST_SRC/${lib[1]}/${lib[2]}`,
          pkg: lib[1],
        };
      const reg = /\/registry\/src\/[^/]+\/([^/]+?)-(\d[^/]*)\/(.*)$/.exec(
        defAbs,
      );
      if (reg)
        return {
          where: "external",
          defPath: `$CARGO_REGISTRY/${reg[1]}-${reg[2]}/${reg[3]}`,
          pkg: reg[1],
          version: reg[2],
        };
      return { where: "other", defPath: defAbs };
    },
    parseHover(md) {
      // rust-analyzer hover layout:
      //   ```rust\n<crate::module[::Type]>[\nimpl X for Y]\n```   ← container (path-only block)
      //   ```rust\n<signature>\n```
      //   ---\n<doc>   (doc may itself contain ```rust example blocks — never the signature)
      const re = /```rust\n([\s\S]*?)\n```/g;
      const blocks = [];
      let m;
      while ((m = re.exec(md)) !== null)
        blocks.push({ text: m[1], end: m.index + m[0].length });
      const isContainer = (b) =>
        /^[\w:]+(\n\s*(impl|trait|enum|struct|union)\b[^\n]*)?$/.test(
          b.text.trim(),
        );
      let sigBlock;
      let container = "";
      if (blocks.length >= 2 && isContainer(blocks[0])) {
        container = blocks[0].text.trim();
        sigBlock = blocks[1];
      } else {
        sigBlock = blocks[0];
      }
      const sig = (sigBlock?.text ?? "").trim();
      const doc = (sigBlock ? md.slice(sigBlock.end) : md)
        .replace(/^\s*---\s*/, "")
        .replace(/^(`\w+` = `[^`]*`\s*)+---\s*/, "") // generic substitution notes (`P` = `&PathBuf`)
        .trim();
      const s = sig.replace(/\s+/g, " ");
      const containerPath = container.split("\n")[0] ?? "";
      const containerIsType = /::[A-Z]\w*$/.test(containerPath); // …::Config → hover of a member
      const inImpl = /\n\s*(impl|trait)\b/.test(container);
      const kind = /\bfn\b/.test(s)
        ? inImpl || containerIsType
          ? "method"
          : "function"
        : /\bstruct\b/.test(s)
          ? "struct"
          : /\benum\b/.test(s)
            ? "enum"
            : /\btrait\b/.test(s)
              ? "interface"
              : /^(pub(\([^)]*\))? )?type\b/.test(s)
                ? "type"
                : /^(pub(\([^)]*\))? )?[a-z_]\w*: /.test(s) && containerIsType
                  ? "field"
                  : /^let\b/.test(s)
                    ? "variable"
                    : /^(pub(\([^)]*\))? )?(const|static)\b/.test(s)
                      ? "constant"
                      : /^(mut )?[a-z_]\w*: /.test(s)
                        ? "parameter"
                        : /^[A-Z]\w*(\([^)]*\))?( = .*)?$/.test(s) &&
                            containerIsType
                          ? "constant" // enum variant
                          : /\bmod\b|\bcrate\b|^extern crate/.test(s)
                            ? "module"
                            : "unknown";
      return {
        kind,
        signature: s.slice(0, 400),
        doc: capDoc(doc),
        container: container.replace(/\s+/g, " "),
      };
    },
  },
  zig: {
    languageId: "zig",
    spawn: (clone) => ({
      cmd: ZLS,
      args: [],
      cwd: clone,
      rootUri: fileUri(clone),
      initializationOptions: {
        zig_exe_path: ZIG,
        zig_lib_path: path.join(path.dirname(ZIG), "lib"),
      },
    }),
    waitReady: false,
    tool: () => `${versionOf(ZLS)} / zig ${versionOf(ZIG, ["version"])}`,
    classify(defAbs, clone) {
      if (defAbs.startsWith(`${clone}/`))
        return { where: "corpus", defPath: path.relative(clone, defAbs) };
      const lib = /\/lib\/std\/(.*)$/.exec(defAbs);
      if (lib)
        return {
          where: "stdlib",
          defPath: `$ZIG_LIB/std/${lib[1]}`,
          pkg: "std",
        };
      const cache =
        /\/\.cache\/zig\/p\/([^/]+)\/(.*)$/.exec(defAbs) ??
        /\/\.zig-cache\/[^/]*\/p\/([^/]+)\/(.*)$/.exec(defAbs);
      if (cache)
        return {
          where: "external",
          defPath: `$ZIG_CACHE/${cache[1]}/${cache[2]}`,
          pkg: cache[1].replace(/-.*$/, ""),
        };
      return { where: "other", defPath: defAbs };
    },
    parseHover(md) {
      // zls: ```zig\n<decl>\n```\n\n<doc>\n\nGo to [T](file://…) | [U](file://…)   (links stripped)
      const blocks = [...md.matchAll(/```zig\n([\s\S]*?)\n```/g)].map(
        (m) => m[1],
      );
      const sig = (blocks[0] ?? md.split("\n")[0] ?? "").trim();
      const doc = md
        .replace(/```zig\n[\s\S]*?\n```/g, "")
        .replace(/^\s*---\s*/m, "")
        .replace(/^Go to \[[^\n]*$/gm, "")
        .trim();
      const s = sig.replace(/\s+/g, " ");
      const kind = /^(pub )?(inline )?fn\b|\bfn\s*\(/.test(s)
        ? /\bself\s*:/.test(s)
          ? "method"
          : "function"
        : /^(pub )?const \w+ = @import\(/.test(s)
          ? "module" // `const std = @import("std")` — a namespace/file import
          : /\bstruct\b/.test(s)
            ? "struct"
            : /\benum\b/.test(s)
              ? "enum"
              : /\bunion\b|\btype\b/.test(s)
                ? "type"
                : /^@/.test(s)
                  ? "function" // compiler builtin
                  : /^[a-z_]\w*\s*:/.test(s)
                    ? "field" // refined to `parameter` below when declared on a `fn` line
                    : /^(pub )?const\b/.test(s)
                      ? "constant"
                      : /^(pub )?var\b/.test(s)
                        ? "variable"
                        : "unknown";
      return { kind, signature: s.slice(0, 400), doc: capDoc(doc) };
    },
    /** zls hovers params and fields alike (`name: T`); the declaring line tells them apart */
    refine(truth, defAbs) {
      if (
        truth.kind !== "field" ||
        defAbs === undefined ||
        truth.defLine === undefined
      )
        return truth;
      const decl =
        fs.readFileSync(defAbs, "utf8").split("\n")[truth.defLine - 1] ?? "";
      const name = truth.signature.split(":")[0].trim();
      if (/\bfn\b/.test(decl) && new RegExp(`[(,]\\s*${name}\\s*:`).test(decl))
        return { ...truth, kind: "parameter" };
      return truth;
    },
  },
};

/* -------------------------------- main -------------------------------- */

if (only === undefined || LANGS[only] === undefined) {
  console.error("usage: --only=rust|zig");
  process.exit(2);
}
const cfg = LANGS[only];
const lines = loadLines(linesPath, only);
const out = loadTruth(outPath);
const byClone = new Map();
for (const L of lines)
  (byClone.get(L.codebase) ?? byClone.set(L.codebase, []).get(L.codebase)).push(
    L,
  );
let done = 0;
for (const [slug, Ls] of byClone) {
  const clone = path.join(clones, slug);
  let quiescent = false;
  const client = await LspClient.spawn({
    ...cfg.spawn(clone),
    capabilities: {
      textDocument: {
        hover: { contentFormat: ["markdown", "plaintext"] },
        definition: { linkSupport: false },
      },
      experimental: { serverStatusNotification: true },
    },
    stderr: (l) => {
      if (/error|panic/i.test(l)) process.stderr.write(`[${only}-lsp] ${l}\n`);
    },
    onNotification: (m, p) => {
      if (m === "experimental/serverStatus" && p?.quiescent === true)
        quiescent = true;
    },
    defaultTimeoutMs: 180_000,
  });
  const tool = cfg.tool();
  const opened = new Set();
  for (const L of Ls) {
    const r = resolveLine(L, { corpus, clones });
    if (!r.ok) {
      out[L.id] = {
        ...L,
        ...(r.text !== undefined
          ? { text: r.text, sourceLine: r.srcLine0 + 1 }
          : {}),
        error: r.error,
      };
      process.stdout.write(`${L.id}: ERROR ${r.error}\n`);
      continue;
    }
    if (!opened.has(r.abs)) {
      openDocument(
        client,
        r.abs,
        cfg.languageId,
        fs.readFileSync(r.abs, "utf8"),
      );
      opened.add(r.abs);
      if (cfg.waitReady) {
        const t0 = Date.now();
        while (!quiescent && Date.now() - t0 < 300_000)
          await new Promise((res) => setTimeout(res, 500));
        process.stdout.write(
          `[${only}-lsp] ready after ${((Date.now() - t0) / 1000).toFixed(1)}s (quiescent=${quiescent})\n`,
        );
      }
    }
    const targets = [];
    for (const t of r.targets) {
      const params = {
        textDocument: { uri: fileUri(r.abs) },
        position: { line: r.srcLine0, character: t.col },
      };
      try {
        let hover = await client.request("textDocument/hover", params);
        if ((hover === null || hover === undefined) && cfg.waitReady) {
          await new Promise((res) => setTimeout(res, 1500));
          hover = await client.request("textDocument/hover", params);
        }
        const md = hoverText(hover);
        let def = await client
          .request("textDocument/definition", params)
          .catch(() => null);
        if (Array.isArray(def)) def = def[0];
        const defUri = def?.uri ?? def?.targetUri;
        const defRange =
          def?.range ?? def?.targetSelectionRange ?? def?.targetRange;
        if (md === "" && defUri === undefined) {
          targets.push({ ...t, truth: null, error: "no hover, no definition" });
          continue;
        }
        const parsed = cfg.parseHover(md);
        const defAbs = defUri ? uriToPath(defUri) : undefined;
        const cls = defAbs
          ? cfg.classify(defAbs, clone)
          : {
              where: t.text.startsWith("@") ? "stdlib" : "other",
              defPath: t.text.startsWith("@") ? "builtin" : "",
            };
        if (parsed.kind === "module" && cls.pkg === undefined) cls.pkg = t.text;
        let truth = {
          where: cls.where,
          defPath: cls.defPath,
          ...(defRange ? { defLine: defRange.start.line + 1 } : {}),
          signature: parsed.signature,
          doc: parsed.doc,
          kind: parsed.kind,
          ...(parsed.container ? { container: parsed.container } : {}),
          ...(cls.pkg !== undefined ? { pkg: cls.pkg } : {}),
          ...(cls.version !== undefined ? { version: cls.version } : {}),
          by: tool,
        };
        if (cfg.refine) truth = cfg.refine(truth, defAbs);
        targets.push({ ...t, truth });
      } catch (e) {
        targets.push({
          ...t,
          truth: null,
          error: String(e.message).slice(0, 200),
        });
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
