// SPDX-License-Identifier: AGPL-3.0-only
// Java ground truth over LSP with Eclipse jdtls (the oracle named for java in
// the plan-v3 conformance suite), using the base `LspClient`
// (scripts/codebases/intel/lsp.ts): textDocument/hover + textDocument/definition
// per target position, exactly like truth-lsp.mjs does for rust/zig. jdtls is
// NOT part of the extractor — it only scores it.
//
// Why its own script and not a LANGS row in truth-lsp.mjs: jdtls is launched
// through an OSGi launcher jar with a per-OS `config_*` dir and a workspace
// `-data` dir, it imports the project itself (Maven) before it can answer, and
// it answers for library code with `jdt://` URIs rather than files — none of
// which the rust/zig driver models.
//
//   node --import tsx scripts/ctx-eval/truth-java.mjs
//        [--corpus=<static/code_sequential of the build>] [--clones=<dir>]
//        [--lines=…] [--out=…] [--jdtls=<dir>] [--jdk=<home>] [--m2=<dir>]
//        [--workspace=<dir>] [--only-id=<substring>] [--timeout=<s>]
//
// The pinned jdtls + JDK come from lang/java/tools.lock.json via
// `lang/java/deps.sh truth-tool`; --jdtls/--jdk override them.
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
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
const onlyId = arg("only-id", undefined);
const timeoutS = Number(arg("timeout", "900"));

const TOOLS =
  process.env.INTEL_TOOLS ?? "/Users/lukasz/Repos/typecoding-ctx-corpus/tools";
const JDTLS = path.resolve(arg("jdtls", path.join(TOOLS, "java/jdtls")));
const M2 = path.resolve(arg("m2", path.join(TOOLS, "java/m2")));
const jdkRoot = path.join(TOOLS, "java/jdk");
const guessJdk = () => {
  // $INTEL_TOOLS/java/jdk/<version>/<os>-<arch>[/Contents/Home] — the same
  // os-arch naming deps.sh installs under, and it must be the HOST's: the
  // portability leg leaves a linux-aarch64 JDK in the same shared tools dir.
  const osArch = `${os.platform() === "darwin" ? "mac" : "linux"}-${process.arch === "arm64" ? "aarch64" : "x64"}`;
  const versions = fs.existsSync(jdkRoot) ? fs.readdirSync(jdkRoot).sort() : [];
  for (const version of versions) {
    const dir = path.join(jdkRoot, version, osArch);
    for (const home of [path.join(dir, "Contents/Home"), dir]) {
      if (fs.existsSync(path.join(home, "bin/java"))) {
        return home;
      }
    }
  }
  return undefined;
};
const JDK = arg("jdk", guessJdk());
if (JDK === undefined) throw new Error(`no pinned JDK under ${jdkRoot} (run lang/java/deps.sh toolchain)`);
const JAVA = path.join(JDK, "bin/java");

const CONFIG =
  os.platform() === "darwin"
    ? process.arch === "arm64"
      ? "config_mac_arm"
      : "config_mac"
    : process.arch === "arm64"
      ? "config_linux_arm"
      : "config_linux";
const launcher = fs
  .readdirSync(path.join(JDTLS, "plugins"))
  .filter((n) => /^org\.eclipse\.equinox\.launcher_.*\.jar$/.test(n))
  .sort()[0];
if (launcher === undefined) throw new Error(`no equinox launcher in ${JDTLS}/plugins`);
const jdtlsVersion = /_(\d+\.\d+\.\d+)/.exec(launcher)?.[1] ?? "";
const productVersion = (() => {
  const p = path.join(JDTLS, "plugins");
  const core = fs.readdirSync(p).find((n) => n.startsWith("org.eclipse.jdt.ls.core_"));
  return /_(\d+\.\d+\.\d+)\./.exec(core ?? "")?.[1] ?? jdtlsVersion;
})();
const TOOL = `jdtls ${productVersion} (equinox launcher ${jdtlsVersion})`;

/* ------------------------------- hover ---------------------------------- */

/** drop balanced <…> so "Map<Type, X<?>> m" reads as "Map m" */
const stripGenerics = (s) => {
  let out = "", depth = 0;
  for (const ch of s) {
    if (ch === "<") {
      depth++;
    } else if (ch === ">") {
      depth = Math.max(0, depth - 1);
    } else if (depth === 0) {
      out += ch;
    }
  }
  return out.replace(/\s+/g, " ").trim();
};

const NOT_A_PARAM_LIST = /\b(for|if|while|switch|synchronized|return|assert)\s*$/;

/**
 * Is `name` inside a still-open "(" that belongs to a declaration's parameter
 * list? A `for (Map.Entry<…> entry : …)` variable also sits inside parentheses,
 * so the keyword in front of the open paren decides.
 */
const insideParens = (lineText, name) => {
  const i = new RegExp(`\\b${name.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")}\\b`).exec(lineText)?.index;
  if (i === undefined) return false;
  const head = lineText.slice(0, i);
  let depth = 0, open = -1;
  for (let k = 0; k < head.length; k++) {
    if (head[k] === "(") {
      if (depth === 0) {
        open = k;
      }
      depth++;
    } else if (head[k] === ")") {
      depth--;
    }
  }
  if (depth <= 0 || open < 0) return false;
  return !NOT_A_PARAM_LIST.test(head.slice(0, open));
};

const DECL_KEYWORD = /\b(interface|enum|record|class)\b/;

/** "com.google.gson.Gson" (the type jdtls prints above a member) → "com.google.gson" */
const packageOfContainer = (container) =>
  container === "" ? undefined : (/^([a-z][\w.]*)\./.exec(container)?.[1] ?? undefined);

/**
 * jdtls hover markdown:
 *   ```java\n<declaration>\n```   (one java block)
 *   ---\n<javadoc as markdown>
 * The declaration is rendered per element kind, and that rendering is the only
 * kind signal jdtls gives (its hover has no SymbolKind), so the shapes are read
 * back here — all of them observed on the gson eval lines:
 *   local/parameter  "TypeAdapter<?> cached - com.google.gson.Gson.getAdapter(TypeToken<T>)"
 *   method/ctor      "Set<String> com.google.gson.internal.LinkedTreeMap.keySet()"
 *   field            "Map<Type, InstanceCreator<?>> instanceCreators"
 *   enum constant    "LENIENT"
 *   type             "java.util.Objects", "com.google.gson.TypeAdapter<?>"
 *   package          "com.google.errorprone"
 * A type is reported as the generic `type` unless its declaring line is in the
 * clone, where class/interface/enum/record is read off the source.
 */
function parseHover(md, text, defAbs, defLine) {
  const block = /```java\n([\s\S]*?)\n```/.exec(md ?? "");
  const raw = (block?.[1] ?? "").trim();
  const rows = raw.split("\n").map((l) => l.trim()).filter(Boolean);
  const decl = rows.length > 0 ? rows[rows.length - 1] : "";
  const container = rows.length > 1 ? rows.slice(0, -1).join(" ") : "";
  const doc = capDoc(
    (md ?? "")
      .replace(/```java\n[\s\S]*?\n```/g, "")
      .replace(/^\s*-{3,}\s*$/gm, "")
      .trim(),
  );
  const flat = stripGenerics(decl);
  const declLineText =
    defAbs !== undefined && defLine !== undefined && fs.existsSync(defAbs)
      ? (fs.readFileSync(defAbs, "utf8").split("\n")[defLine - 1] ?? "")
      : "";
  let kind;
  const localOrParam = /^(.+?)\s+(\w+)\s+-\s+[\w.$]+\.[\w$]+\(/.exec(decl);
  if (localOrParam) {
    kind = insideParens(declLineText, localOrParam[2]) ? "parameter" : "variable";
  } else if (decl.includes("(")) {
    kind = "method";
  } else if (/^[A-Z][A-Z0-9_]*$/.test(flat)) {
    kind = "constant";
  } else if (/^[a-z][\w$]*(\.[a-z][\w$]*)*$/.test(flat)) {
    kind = "package";
  } else if (/^([\w$]+\.)*[A-Z][\w$]*$/.test(flat)) {
    kind = DECL_KEYWORD.exec(declLineText)?.[1] ?? "type";
    if (kind === "record") kind = "class";
  } else if (/\s/.test(flat)) {
    kind = "field";
  } else {
    kind = "variable";
  }
  return { signature: decl, container, doc, kind };
}

/* ------------------------------ classify -------------------------------- */

/** `jdt://contents/gson-2.13.1.jar/com.google.gson/Gson.class?=…` */
const JDT_RE = /^jdt:\/\/contents\/([^/]+)\/([^/]+)\/([^/?]+)/;

function classify(defUri, defAbs, clone) {
  if (defAbs !== undefined && defAbs.startsWith(`${clone}/`)) {
    return { where: "corpus", defPath: path.relative(clone, defAbs) };
  }
  const jdt = JDT_RE.exec(defUri ?? "");
  if (jdt) {
    const [, jar, pkg, cls] = jdt;
    const file = `${cls.replace(/\.class$/, ".java")}`;
    if (jar.endsWith(".jmod") || jar === "java.base" || /^(java|javax|jdk|sun|com\.sun)\./.test(pkg)) {
      return { where: "stdlib", defPath: `$JDK/${pkg.replace(/\./g, "/")}/${file}`, pkg };
    }
    const gav = /^(.*)-(\d[^-]*(?:-[A-Za-z]\w*)?)\.jar$/.exec(jar);
    return {
      where: "external",
      defPath: `$DEPS/${jar}/${pkg.replace(/\./g, "/")}/${file}`,
      pkg,
      ...(gav ? { version: gav[2] } : {}),
    };
  }
  if (defAbs !== undefined) {
    const inM2 = [defAbs.startsWith(`${M2}/`), /[/\\]\.m2[/\\]/.test(defAbs)].some(Boolean);
    const jdkSrc = /\/(src\.zip|jdk[^/]*\/.*\/src)\//.test(defAbs) || defAbs.startsWith(`${JDK}/`);
    const pkgOf = (p) => {
      const m = /(?:^|\/)(java|javax|jdk|com|org|net|io)\/(.*)\/[^/]+\.java$/.exec(p);
      return m ? `${m[1]}.${m[2]}`.replace(/\//g, ".") : undefined;
    };
    if (jdkSrc) {
      return { where: "stdlib", defPath: `$JDK/${path.basename(defAbs)}`, pkg: pkgOf(defAbs) };
    }
    if (inM2) {
      return { where: "external", defPath: `$DEPS/${path.basename(defAbs)}`, pkg: pkgOf(defAbs) };
    }
    return { where: "other", defPath: defAbs };
  }
  return { where: "other", defPath: "" };
}

/* -------------------------------- run ----------------------------------- */

const lines = loadLines(linesPath, "java").filter(
  (l) => onlyId === undefined || l.id.includes(onlyId),
);
if (lines.length === 0) throw new Error("no java lines in lines.json");
const out = loadTruth(outPath);
const byClone = new Map();
for (const L of lines) {
  (byClone.get(L.codebase) ?? byClone.set(L.codebase, []).get(L.codebase)).push(L);
}

let processed = 0;
for (const [slug, Ls] of byClone) {
  const clone = path.join(clones, slug);
  const workspace = path.resolve(
    arg("workspace", path.join(TOOLS, "java/jdtls-ws", slug)),
  );
  fs.mkdirSync(workspace, { recursive: true });
  let ready = false;
  const client = await LspClient.spawn({
    cmd: JAVA,
    args: [
      "-Declipse.application=org.eclipse.jdt.ls.core.id1",
      "-Dosgi.bundles.defaultStartLevel=4",
      "-Declipse.product=org.eclipse.jdt.ls.core.product",
      "-Dlog.level=ERROR",
      `-Dmaven.repo.local=${M2}`,
      "-Xmx3G",
      "--add-modules=ALL-SYSTEM",
      "--add-opens",
      "java.base/java.util=ALL-UNNAMED",
      "--add-opens",
      "java.base/java.lang=ALL-UNNAMED",
      "-jar",
      path.join(JDTLS, "plugins", launcher),
      "-configuration",
      path.join(JDTLS, CONFIG),
      "-data",
      workspace,
    ],
    cwd: clone,
    rootUri: fileUri(clone),
    initializationOptions: {
      workspaceFolders: [fileUri(clone)],
      settings: {
        java: {
          autobuild: { enabled: false },
          maven: { downloadSources: true, updateSnapshots: false },
          import: { maven: { enabled: true }, gradle: { enabled: false } },
          configuration: { maven: { globalSettings: null, userSettings: null } },
          errors: { incompleteClasspath: { severity: "ignore" } },
          signatureHelp: { enabled: false },
          contentProvider: { preferred: "fernflower" },
        },
      },
      extendedClientCapabilities: {
        classFileContentsSupport: true,
        overrideMethodsPromptSupport: false,
        advancedOrganizeImportsSupport: false,
      },
    },
    capabilities: {
      textDocument: {
        hover: { contentFormat: ["markdown", "plaintext"] },
        definition: { linkSupport: false },
      },
    },
    stderr: (l) => {
      if (/error|exception/i.test(l)) process.stderr.write(`[jdtls] ${l}\n`);
    },
    onNotification: (m, p) => {
      if (m === "language/status" && (p?.type === "ServiceReady" || p?.type === "Started")) {
        ready = true;
      }
    },
    defaultTimeoutMs: 300_000,
  });

  // jdtls answers with an empty classpath until it has imported the project
  const t0 = Date.now();
  while (!ready && (Date.now() - t0) / 1000 < timeoutS) {
    await new Promise((r) => setTimeout(r, 1000));
  }
  process.stdout.write(
    `[jdtls] ${slug}: project imported after ${((Date.now() - t0) / 1000).toFixed(1)}s (ready=${ready})\n`,
  );

  const opened = new Set();
  for (const L of Ls) {
    const r = resolveLine(L, { corpus, clones });
    if (!r.ok) {
      out[L.id] = { ...L, error: r.error };
      process.stdout.write(`${L.id}: ERROR ${r.error}\n`);
      continue;
    }
    if (!opened.has(r.abs)) {
      openDocument(client, r.abs, "java", fs.readFileSync(r.abs, "utf8"));
      opened.add(r.abs);
      await new Promise((res) => setTimeout(res, 1500));
    }
    const targets = [];
    for (const t of r.targets) {
      const params = {
        textDocument: { uri: fileUri(r.abs) },
        position: { line: r.srcLine0, character: t.col },
      };
      try {
        let hover = await client.request("textDocument/hover", params);
        let md = hoverText(hover);
        if (md === "") {
          await new Promise((res) => setTimeout(res, 2000));
          hover = await client.request("textDocument/hover", params);
          md = hoverText(hover);
        }
        let def = await client
          .request("textDocument/definition", params)
          .catch(() => null);
        if (Array.isArray(def)) def = def[0];
        const defUri = def?.uri ?? def?.targetUri;
        const defRange = def?.range ?? def?.targetSelectionRange ?? def?.targetRange;
        if (md === "" && defUri === undefined) {
          targets.push({ ...t, truth: null, error: "no hover, no definition" });
          continue;
        }
        const defAbs = defUri?.startsWith("file:") ? uriToPath(defUri) : undefined;
        const cls = classify(defUri, defAbs, clone);
        const parsed = parseHover(
          md,
          t.text,
          defAbs,
          defRange ? defRange.start.line + 1 : undefined,
        );
        cls.pkg ??= packageOfContainer(parsed.container);
        targets.push({
          ...t,
          truth: {
            where: cls.where,
            defPath: cls.defPath,
            ...(defRange && defAbs ? { defLine: defRange.start.line + 1 } : {}),
            signature: parsed.signature,
            doc: parsed.doc,
            kind: parsed.kind,
            ...(parsed.container ? { container: parsed.container } : {}),
            ...(cls.pkg !== undefined ? { pkg: cls.pkg } : {}),
            ...(cls.version !== undefined ? { version: cls.version } : {}),
            by: TOOL,
          },
        });
      } catch (e) {
        targets.push({ ...t, truth: null, error: String(e.message).slice(0, 200) });
      }
    }
    out[L.id] = { ...L, text: r.text, sourceLine: r.srcLine0 + 1, targets };
    processed++;
    process.stdout.write(
      `${L.id}: ${targets.length} target(s), ${targets.filter((x) => x.truth).length} resolved\n`,
    );
  }
  await client.close();
}
saveTruth(outPath, out);
console.log(`wrote ${outPath} (${processed} line(s) processed this run)`);
console.log(JSON.stringify(coverage(out).java ?? {}));
