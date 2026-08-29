// SPDX-License-Identifier: AGPL-3.0-only
// Rust + Zig + Swift ground truth over LSP, using the base `LspClient`
// (scripts/codebases/intel/lsp.ts): textDocument/hover + textDocument/definition
// per target position. rust-analyzer needs the clone's dependencies fetched
// (cargo fetch --locked) and the rust-src component; zls needs a zig
// toolchain of the matching version (results/env.json tools.zig / --zig).
// Merges into truth.json.
//
// Swift: sourcekit-lsp from the pinned toolchain over a clone that `deps.sh
// clone` already built; hover carries the declaration + doc, definition the
// location (stdlib definitions land in a per-machine generated interface —
// only the module name is kept), and one extra `textDocument/symbolInfo`
// request supplies the authoritative LSP kind. It is an independent oracle for
// the sidecar: the sidecar's signatures/docs/definitions come from
// swift-symbolgraph-extract, not from sourcekit-lsp.
//
//   node --import tsx scripts/ctx-eval/truth-lsp.mjs --only=rust|zig|swift [--lines=…] [--out=…]
//        [--corpus=<dir>] [--clones=<dir>] [--env=<results/env.json>]
//        [--rust-analyzer=<path>] [--zls=<path>] [--zig=<path to zig exe>]
//        [--sourcekit-lsp=<path>] [--swift=<path to swift exe>]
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
const swiftBin = () => {
  const fromEnv = process.env.SWIFT_TOOLCHAIN_BIN;
  if (fromEnv) return fromEnv;
  const envFile = `${TOOLS}/swift/toolchain.env`;
  if (fs.existsSync(envFile)) {
    const m = /^SWIFT_TOOLCHAIN_BIN=(.*)$/m.exec(fs.readFileSync(envFile, "utf8"));
    if (m) return m[1];
  }
  return path.dirname(
    execFileSync("xcrun", ["--find", "swift"], { encoding: "utf8" }).trim(),
  );
};
const SOURCEKIT_LSP = arg("sourcekit-lsp", path.join(swiftBin(), "sourcekit-lsp"));
const SWIFT = arg("swift", path.join(swiftBin(), "swift"));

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
  swift: {
    languageId: "swift",
    spawn: (clone) => ({
      cmd: SOURCEKIT_LSP,
      args: [],
      cwd: clone,
      rootUri: fileUri(clone),
      // the clone is already built by deps.sh; no background index build
      initializationOptions: { backgroundIndexing: false },
    }),
    waitReady: false,
    // the LSP kind is authoritative (hover text cannot tell a method from a
    // free function); symbolInfo is a sourcekit-lsp extension
    extraRequest: "textDocument/symbolInfo",
    fallbackLocation: (info) => {
      const best = (Array.isArray(info) ? info : []).find(
        (x) => x?.bestLocalDeclaration?.uri,
      )?.bestLocalDeclaration;
      return best === undefined ? undefined : { uri: best.uri, range: best.range };
    },
    tool: () => `sourcekit-lsp ${versionOf(SWIFT).replace(/^Apple /, "")}`,
    classify(defAbs, clone) {
      if (defAbs.startsWith(`${clone}/`) && !defAbs.includes("/.build/")) {
        return { where: "corpus", defPath: path.relative(clone, defAbs) };
      }
      const co = /\/\.build\/(?:index-build\/)?checkouts\/([^/]+)\/(.*)$/.exec(defAbs);
      if (co) {
        return {
          where: "external",
          defPath: `$CHECKOUTS/${co[1]}/${co[2]}`,
          pkg: co[1],
        };
      }
      // stdlib/SDK: a per-machine temp generated interface — keep the module
      const gi = /\/GeneratedInterfaces\/[^/]+\/([^/]+)\.swiftinterface$/.exec(defAbs);
      if (gi) {
        return {
          where: "stdlib",
          defPath: `$TOOLCHAIN/${gi[1]}.swiftinterface`,
          pkg: gi[1].split(".")[0],
        };
      }
      const sdk = /\/(?:SDKs|Toolchains)\/(.*)$/.exec(defAbs);
      if (sdk) {
        return { where: "stdlib", defPath: `$SDK/${sdk[1]}` };
      }
      return { where: "other", defPath: defAbs };
    },
    parseHover(md, info, ctx) {
      // sourcekit-lsp: ```swift\n<declaration>\n```\n\n<doc>
      const blocks = [...md.matchAll(/```swift\n([\s\S]*?)\n?```/g)].map((m) => m[1]);
      const sig = (blocks[0] ?? "").trim().replace(/\s+/g, " ");
      const doc = md
        .replace(/```swift\n[\s\S]*?```/g, "")
        .replace(/^## Multiple results\s*/m, "")
        .replace(/^\s*---\s*$/gm, "")
        .trim();
      // LSP SymbolKind → the contract's kinds
      const byLsp = {
        5: "class",
        6: "method",
        7: "field",
        8: "field",
        9: "method",
        10: "enum",
        11: "interface",
        12: "function",
        13: "variable",
        14: "constant",
        22: "constant",
        23: "struct",
        26: "type",
      };
      const lspKind = Array.isArray(info) ? info.find((x) => x?.kind)?.kind : undefined;
      // a module has neither hover nor USR nor LSP kind; the import line says it
      // an identifier ON an import line is the module being imported
      const isImport = /^\s*(?:@\w+\s+)?(?:\w+\s+)?import\s/.test(ctx?.line ?? "");
      const kind = isImport
        ? "module"
        : byLsp[lspKind] ??
        (/\bstruct\b/.test(sig)
          ? "struct"
          : /\b(class|actor)\b/.test(sig)
            ? "class"
            : /\benum\b/.test(sig)
              ? "enum"
              : /\bprotocol\b/.test(sig)
                ? "interface"
                : /\b(typealias|associatedtype)\b/.test(sig)
                  ? "type"
                  : /\bfunc\b|\binit\b|\bsubscript\b/.test(sig)
                    ? "function"
                    : /^\s*(let|var)\b/.test(sig)
                      ? "variable"
                      : "unknown");
      return { kind, signature: sig.slice(0, 400), doc: capDoc(doc) };
    },
    /** a local `let`/`var` declared on a `func` line is a parameter */
    refine(truth, defAbs) {
      if (truth.kind !== "variable" || defAbs === undefined || truth.defLine === undefined) {
        return truth;
      }
      const decl = fs.readFileSync(defAbs, "utf8").split("\n")[truth.defLine - 1] ?? "";
      const name = /^\s*(?:let|var)\s+([A-Za-z_]\w*)/.exec(truth.signature)?.[1];
      if (
        name &&
        /\bfunc\b|\binit\b|\bsubscript\b/.test(decl) &&
        new RegExp(`[(,]\\s*(?:\\w+\\s+)?${name}\\s*:`).test(decl)
      ) {
        return { ...truth, kind: "parameter" };
      }
      return truth;
    },
  },
};

/* -------------------------------- main -------------------------------- */

if (only === undefined || LANGS[only] === undefined) {
  console.error("usage: --only=rust|zig|swift");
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
        // a language may need one more request for what hover cannot give
        // (Swift: the authoritative LSP kind and a fallback location)
        const extra =
          cfg.extraRequest === undefined
            ? undefined
            : await client.request(cfg.extraRequest, params).catch(() => undefined);
        const defUri = def?.uri ?? def?.targetUri;
        const defRange =
          def?.range ?? def?.targetSelectionRange ?? def?.targetRange;
        // sourcekit-lsp answers `symbolInfo` for symbols it will not hover
        // (extension members of an internally imported module): its
        // `bestLocalDeclaration` is still a definition location
        const fb = cfg.fallbackLocation?.(extra);
        const uri2 = defUri ?? fb?.uri;
        const range2 = defRange ?? fb?.range;
        if (md === "" && uri2 === undefined) {
          targets.push({ ...t, truth: null, error: "no hover, no definition" });
          continue;
        }
        const parsed = cfg.parseHover(md, extra, { text: t.text, line: r.text });
        const defAbs = uri2 ? uriToPath(uri2) : undefined;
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
          ...(range2 ? { defLine: range2.start.line + 1 } : {}),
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
