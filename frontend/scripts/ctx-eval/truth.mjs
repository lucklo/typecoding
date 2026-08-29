// SPDX-License-Identifier: AGPL-3.0-only
// Ground truth for the eval line set (design-runtimeEval §4.2), Go + Python:
// for every identifier-shaped segment of every line in lines.json ask a real
// language service what it is — gopls `definition -json -markdown` (Go; the
// description carries the hover: signature code block + doc) and jedi
// (Python, run inside the venv that has the clone's dependencies installed).
// Independent of any prototype: reads the served files from a corpus dir and
// the clones. TypeScript → truth-ts.mjs, Rust/Zig → truth-lsp.mjs; all four
// merge into the same truth.json (see targets.mjs for the record shape).
//
//   node scripts/ctx-eval/truth.mjs [--lines=<lines.json>] [--out=<truth.json>]
//        [--corpus=<static/code_sequential dir>] [--clones=<dir with <slug>/ clones>]
//        [--env=<results/env.json>] [--only=go|python] [--gopls=<path>]
//        [--gopls-remote=<host:port>]   (default: this script starts its own daemon on 37374)
//        [--python=<jedi venv python>] [--python-env=<venv python whose site-packages jedi inspects>]
import fs from "node:fs";
import path from "node:path";
import { execFileSync, spawn } from "node:child_process";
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
/**
 * The pinned oracle lives in the shared tools dir (`lang/go/deps.sh oracle`),
 * never system-wide: $INTEL_TOOLS ?? <repo>/../typecoding-ctx-corpus/tools,
 * then `go/bin/<os>-<arch>/gopls`. $HOME/go/bin stays as the last resort so an
 * older environment keeps working.
 */
function pinnedGopls() {
  const repoRoot = path.resolve(here, "..", "..", "..");
  const tools =
    process.env.INTEL_TOOLS !== undefined && process.env.INTEL_TOOLS !== ""
      ? path.resolve(process.env.INTEL_TOOLS)
      : path.resolve(repoRoot, "..", "typecoding-ctx-corpus", "tools");
  const os = process.platform === "darwin" ? "darwin" : "linux";
  const arch = process.arch === "arm64" ? "arm64" : "amd64";
  const p = path.join(tools, "go", "bin", `${os}-${arch}`, "gopls");
  return fs.existsSync(p) ? p : undefined;
}
const GOPLS = arg(
  "gopls",
  pinnedGopls() ?? env.tools?.gopls?.path ?? env.gopls ?? `${HOME}/go/bin/gopls`,
);
const PYTHON = arg(
  "python",
  env.jediPython ??
    (env.venvs?.pyenv?.path
      ? path.join(env.venvs.pyenv.path, "bin", "python")
      : undefined),
);
const PYTHON_ENV = arg(
  "python-env",
  env.venvs?.["venv-httpx"]?.path
    ? path.join(env.venvs["venv-httpx"].path, "bin", "python")
    : undefined,
);
const GO_ENV = { ...process.env, GOFLAGS: "-mod=mod", GOTOOLCHAIN: "auto" };

let goroot;
let modcache;
try {
  goroot = execFileSync("go", ["env", "GOROOT"], { encoding: "utf8" }).trim();
  modcache = execFileSync("go", ["env", "GOMODCACHE"], {
    encoding: "utf8",
  }).trim();
} catch {
  /* go missing: Go truth will error per target */
}

/* ------------------------------- gopls -------------------------------- */

let goplsRemote = arg("gopls-remote", undefined);
let daemon;
/** Start one gopls daemon (TCP; `-remote=auto`'s unix socket is not usable here) and reuse it for every call. */
async function ensureGopls() {
  if (goplsRemote !== undefined) return;
  const port = 37374;
  // which oracle answered is part of the evidence: log the resolved binary
  console.log(`oracle: ${GOPLS}`);
  daemon = spawn(GOPLS, [`-listen=localhost:${port}`, "-listen.timeout=10m"], {
    env: GO_ENV,
    stdio: ["ignore", "ignore", "pipe"],
  });
  await new Promise((resolve, reject) => {
    const t = setTimeout(() => resolve(), 5000);
    daemon.stderr.on("data", (d) => {
      if (String(d).includes("listening")) {
        clearTimeout(t);
        resolve();
      }
    });
    daemon.once("exit", (code) => {
      clearTimeout(t);
      reject(new Error(`gopls daemon exited (${String(code)})`));
    });
  });
  goplsRemote = `localhost:${port}`;
}

const GO_KIND = (sig) =>
  sig.startsWith("func (")
    ? "method"
    : sig.startsWith("func ")
      ? "function"
      : sig.startsWith("type ")
        ? "type"
        : sig.startsWith("const ")
          ? "constant"
          : sig.startsWith("var ")
            ? "variable"
            : sig.startsWith("field ")
              ? "field"
              : sig.startsWith("package ")
                ? "package"
                : "unknown";

function goDefinition(abs, line, col, cwd) {
  try {
    const raw = execFileSync(
      GOPLS,
      [
        `-remote=${goplsRemote}`,
        "definition",
        "-json",
        "-markdown",
        `${abs}:${line}:${col}`,
      ],
      { cwd, encoding: "utf8", timeout: 120_000, env: GO_ENV },
    );
    const j = JSON.parse(raw);
    const defAbs = decodeURIComponent(
      String(j.span?.uri ?? "").replace("file://", ""),
    );
    let where = defAbs.startsWith(`${cwd}/`)
      ? "corpus"
      : goroot && defAbs.startsWith(goroot)
        ? "stdlib"
        : modcache && defAbs.startsWith(modcache)
          ? "external"
          : "other";
    const desc = String(j.description ?? "");
    const rawSig = (/```go\n([\s\S]*?)\n```/.exec(desc) ?? [])[1] ?? "";
    // gopls annotates struct/field hovers with `// size=…, offset=…` and keeps body comments
    const sig = rawSig
      .replace(/\/\/[^\n]*/g, "")
      .replace(/\s+/g, " ")
      .trim();
    const pkgLink =
      /\[`([^`]*)` on pkg\.go\.dev\]\(https:\/\/pkg\.go\.dev\/([^)]+)\)/.exec(
        desc,
      );
    const doc = desc
      .replace(/```go\n[\s\S]*?\n```/, "")
      .replace(/\n\n---\n\n\[`[^`]*` on pkg\.go\.dev\]\([^)]*\)\s*$/, "")
      .replace(/^\s*---\s*/, "")
      .replace(/\]\(file:\/\/[^)]*\)/g, "]") // gopls' file:// links to local declarations
      .trim();
    let kind = GO_KIND(sig);
    let defPath;
    let pkg;
    let defLine = j.span?.start?.line;
    if (kind === "package" && pkgLink) {
      // gopls jumps to the import spec; the truth wants the package itself
      const importPath = pkgLink[2];
      const std = !importPath.split("/")[0].includes(".");
      where = std ? "stdlib" : "external";
      defPath = std ? `$GOROOT/src/${importPath}` : `$GOMODCACHE/${importPath}`;
      pkg = sig.replace(/^package\s+/, "").trim();
      defLine = undefined;
    } else if (where === "corpus") {
      defPath = path.relative(cwd, defAbs);
      // gopls hovers parameters as `var x T`; a declaration on a `func` line is a parameter
      if (kind === "variable" && defLine !== undefined) {
        const declLine =
          fs.readFileSync(defAbs, "utf8").split("\n")[defLine - 1] ?? "";
        if (
          /\bfunc\b/.test(declLine) &&
          new RegExp(
            `[(,]\\s*(\\w+,\\s*)*${sig.replace(/^var (\w+).*$/, "$1")}\\b`,
          ).test(declLine)
        )
          kind = "parameter";
      }
    } else if (where === "stdlib") {
      defPath = defAbs.replace(goroot, "$GOROOT");
      pkg = path
        .dirname(path.relative(path.join(goroot, "src"), defAbs))
        .split("/")
        .pop();
    } else if (where === "external") {
      defPath = defAbs.replace(modcache, "$GOMODCACHE");
      pkg = path
        .dirname(path.relative(modcache, defAbs))
        .split("/")
        .pop()
        .replace(/@v[^/]*$/, "");
    } else {
      defPath = defAbs;
    }
    if (kind === "unknown" && desc === "")
      return { truth: null, error: "empty description" };
    return {
      truth: {
        where,
        defPath,
        ...(defLine !== undefined ? { defLine } : {}),
        signature: sig.slice(0, 400),
        doc: capDoc(doc),
        kind,
        ...(pkg !== undefined ? { pkg } : {}),
        by: "gopls",
      },
    };
  } catch (e) {
    return {
      truth: null,
      error: String(e.stderr ?? e.message)
        .trim()
        .slice(0, 200),
    };
  }
}

/* -------------------------------- jedi -------------------------------- */

function pyDefinition(abs, line, col, cwd) {
  if (PYTHON === undefined) {
    return {
      truth: null,
      note: "no jedi python (results/env.json venvs.pyenv / --python) — fill by hand",
    };
  }
  try {
    const args = [
      path.join(here, "truth-python.py"),
      cwd,
      abs,
      String(line),
      String(col),
    ];
    if (PYTHON_ENV !== undefined) args.push(PYTHON_ENV);
    const raw = execFileSync(PYTHON, args, {
      cwd,
      encoding: "utf8",
      timeout: 120_000,
    });
    const j = JSON.parse(raw);
    if (j.error) return { truth: null, error: j.error };
    return { truth: { ...j, doc: capDoc(j.doc), by: "jedi" } };
  } catch (e) {
    return {
      truth: null,
      error: String(e.stderr ?? e.message)
        .trim()
        .slice(0, 200),
    };
  }
}

/* -------------------------------- main -------------------------------- */

const lines = loadLines(linesPath, only).filter(
  (l) => l.language === "go" || l.language === "python",
);
const out = loadTruth(outPath);
if (lines.some((l) => l.language === "go")) await ensureGopls();
let done = 0;
for (const L of lines) {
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
  const targets = r.targets.map((t) => {
    if (L.language === "go") {
      const byteCol = 1 + Buffer.byteLength(r.text.slice(0, t.col)); // gopls: 1-based line, 1-based byte column
      return { ...t, ...goDefinition(r.abs, r.srcLine0 + 1, byteCol, r.clone) };
    }
    return { ...t, ...pyDefinition(r.abs, r.srcLine0 + 1, t.col, r.clone) };
  });
  out[L.id] = { ...L, text: r.text, sourceLine: r.srcLine0 + 1, targets };
  done++;
  process.stdout.write(
    `${L.id}: ${targets.length} target(s), ${targets.filter((t) => t.truth).length} resolved\n`,
  );
}
saveTruth(outPath, out);
if (daemon) daemon.kill();
console.log(`wrote ${outPath} (${done} line(s) processed this run)`);
console.log(JSON.stringify(coverage(out)));
