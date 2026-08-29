// SPDX-License-Identifier: AGPL-3.0-only
// TypeScript ground truth: a small tsserver client (the clone's own
// node_modules/typescript/lib/tsserver.js, so the truth uses the project's
// pinned TypeScript and its installed dependencies) issuing `quickinfo`
// (hover: kind + displayString + documentation) and `definition` per target
// position of every typescript line in lines.json. Merges into truth.json.
//
//   node scripts/ctx-eval/truth-ts.mjs [--lines=<lines.json>] [--out=<truth.json>]
//        [--corpus=<dir>] [--clones=<dir>] [--tsserver=<path to tsserver.js>]
//        [--lang=typescript,javascript]   (v3: the same oracle covers the JS repos;
//        pass the PINNED tsserver, e.g. $INTEL_TOOLS/typescript/node_modules/typescript/lib/tsserver.js,
//        so lib.*.d.ts lines match the extractor's typescript version)
import fs from "node:fs";
import path from "node:path";
import { spawn } from "node:child_process";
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
const corpus = path.resolve(arg("corpus", DEFAULT_CORPUS));
const clones = path.resolve(arg("clones", DEFAULT_CLONES));

/* --------------------------- tsserver client --------------------------- */

class TsServer {
  constructor(tsserverJs, cwd) {
    this.proc = spawn(
      process.execPath,
      [tsserverJs, "--disableAutomaticTypingAcquisition"],
      {
        cwd,
        stdio: ["pipe", "pipe", "pipe"],
      },
    );
    this.seq = 0;
    this.pending = new Map();
    this.buf = "";
    this.proc.stdout.on("data", (d) => this.onData(String(d)));
    this.proc.stderr.on("data", (d) =>
      process.stderr.write(`[tsserver] ${String(d)}`),
    );
    const tsPkg = JSON.parse(
      fs.readFileSync(
        path.join(path.dirname(tsserverJs), "..", "package.json"),
        "utf8",
      ),
    );
    this.version = tsPkg.version;
  }
  onData(s) {
    this.buf += s;
    for (;;) {
      const m = /Content-Length: (\d+)\r?\n\r?\n/.exec(this.buf);
      if (!m) return;
      const start = m.index + m[0].length;
      const len = Number(m[1]);
      if (this.buf.length < start + len) return;
      const body = this.buf.slice(start, start + len);
      this.buf = this.buf.slice(start + len);
      let msg;
      try {
        msg = JSON.parse(body);
      } catch {
        continue;
      }
      if (msg.type === "response" && this.pending.has(msg.request_seq)) {
        const p = this.pending.get(msg.request_seq);
        this.pending.delete(msg.request_seq);
        clearTimeout(p.timer);
        msg.success
          ? p.resolve(msg.body)
          : p.reject(new Error(msg.message ?? "tsserver error"));
      }
    }
  }
  send(command, args) {
    const seq = ++this.seq;
    this.proc.stdin.write(
      `${JSON.stringify({ seq, type: "request", command, arguments: args })}\n`,
    );
    return seq;
  }
  request(command, args, timeoutMs = 120_000) {
    const seq = this.send(command, args);
    return new Promise((resolve, reject) => {
      const timer = setTimeout(() => {
        this.pending.delete(seq);
        reject(new Error(`tsserver ${command} timed out`));
      }, timeoutMs);
      this.pending.set(seq, { resolve, reject, timer });
    });
  }
  open(file) {
    this.send("open", { file });
  }
  close() {
    this.send("exit", {});
    this.proc.stdin.end();
  }
}

/* ---------------------------- classification --------------------------- */

const TS_KIND = {
  function: "function",
  "local function": "function",
  method: "method",
  constructor: "method",
  property: "field",
  getter: "field",
  setter: "field",
  class: "class",
  "local class": "class",
  interface: "interface",
  type: "type",
  "type parameter": "type",
  enum: "enum",
  "enum member": "constant",
  var: "variable",
  "local var": "variable",
  let: "variable",
  const: "constant",
  parameter: "parameter",
  module: "module",
  alias: "unknown",
};

function classify(defFile, clone) {
  const rel = defFile.startsWith(`${clone}/`)
    ? path.relative(clone, defFile)
    : undefined;
  if (rel !== undefined && !rel.startsWith("node_modules/")) {
    return { where: "corpus", defPath: rel };
  }
  const nm = defFile.indexOf("/node_modules/");
  const inNm = nm >= 0 ? defFile.slice(nm + "/node_modules/".length) : defFile;
  if (inNm.startsWith("typescript/lib/")) {
    // lib.dom.d.ts / lib.es2020.*.d.ts: the language's own globals (TS "stdlib")
    return {
      where: "stdlib",
      defPath: `$TSLIB/${inNm.slice("typescript/lib/".length)}`,
      pkg: "",
    };
  }
  if (inNm.startsWith("@types/node/")) {
    return { where: "stdlib", defPath: `$NODE_MODULES/${inNm}`, pkg: "node" };
  }
  if (nm >= 0) {
    const pkg = inNm.startsWith("@")
      ? inNm.split("/").slice(0, 2).join("/")
      : inNm.split("/")[0];
    return { where: "external", defPath: `$NODE_MODULES/${inNm}`, pkg };
  }
  return { where: "other", defPath: defFile };
}

function parseQuickinfo(qi) {
  let display = String(qi.displayString ?? "");
  let kindStr = String(qi.kind ?? "");
  // "(alias) function compose(...)\nimport compose" → the aliased declaration
  const alias = /^\(alias\)\s+([\s\S]*?)\nimport\s+[\s\S]*$/.exec(display);
  if (alias) display = alias[1];
  if (kindStr === "alias") {
    const head =
      /^(const|let|var|function|class|interface|type|enum|namespace|module)\b/.exec(
        display.replace(/^\((\w+)\)\s*/, ""),
      );
    const paren = /^\((\w+(?: \w+)?)\)/.exec(display);
    kindStr = paren ? paren[1] : head ? head[1] : "alias";
  }
  const paren = /^\((\w+(?: \w+)?)\)\s*/.exec(display);
  if (paren) {
    kindStr =
      paren[1] === "method" ||
      paren[1] === "property" ||
      paren[1] === "parameter" ||
      paren[1] === "local var" ||
      paren[1] === "local function" ||
      paren[1] === "getter"
        ? paren[1]
        : kindStr;
    display = display.slice(paren[0].length);
  }
  const kind = TS_KIND[kindStr] ?? "unknown";
  return {
    kind,
    kindStr,
    signature: display.replace(/\s+/g, " ").trim().slice(0, 400),
    doc: capDoc(qi.documentation ?? ""),
  };
}

/* -------------------------------- main -------------------------------- */

const langs = arg("lang", "typescript,javascript").split(",");
const lines = langs.flatMap((lg) => loadLines(linesPath, lg));
const out = loadTruth(outPath);
const byClone = new Map();
for (const L of lines) {
  (byClone.get(L.codebase) ?? byClone.set(L.codebase, []).get(L.codebase)).push(
    L,
  );
}
let done = 0;
for (const [slug, Ls] of byClone) {
  const clone = path.join(clones, slug);
  const tsserverJs = arg(
    "tsserver",
    path.join(clone, "node_modules", "typescript", "lib", "tsserver.js"),
  );
  if (!fs.existsSync(tsserverJs)) {
    for (const L of Ls) {
      out[L.id] = {
        ...L,
        error: `no tsserver at ${tsserverJs} (install the clone's dependencies)`,
      };
    }
    continue;
  }
  const ts = new TsServer(tsserverJs, clone);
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
      ts.open(r.abs);
      opened.add(r.abs);
    }
    const targets = [];
    for (const t of r.targets) {
      const pos = { file: r.abs, line: r.srcLine0 + 1, offset: t.col + 1 }; // tsserver: 1-based line + 1-based UTF-16 offset
      try {
        const qi = await ts.request("quickinfo", pos);
        const defs = await ts.request("definition", pos).catch(() => []);
        const d = Array.isArray(defs) && defs.length > 0 ? defs[0] : undefined;
        const q = parseQuickinfo(qi);
        const cls = d
          ? classify(d.file, clone)
          : { where: "other", defPath: "" };
        if (q.kind === "module" && cls.pkg === undefined) cls.pkg = t.text;
        targets.push({
          ...t,
          truth: {
            where: cls.where,
            defPath: cls.defPath,
            defLine: d?.start?.line,
            signature: q.signature,
            doc: q.doc,
            kind: q.kind,
            tsKind: q.kindStr,
            ...(cls.pkg !== undefined ? { pkg: cls.pkg } : {}),
            by: `tsserver ${ts.version}`,
          },
        });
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
  ts.close();
}
saveTruth(outPath, out);
console.log(`wrote ${outPath} (${done} line(s) processed this run)`);
console.log(JSON.stringify(coverage(out)));
