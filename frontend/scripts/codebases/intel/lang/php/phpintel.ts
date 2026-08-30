// SPDX-License-Identifier: AGPL-3.0-only
/**
 * PHP precise-tier adapter (plan v3, PHP row): runs the language-native
 * program `IntelRule.php` under the pinned PHPStan phar and turns its JSONL
 * into `IntelRecords`. The PHP side already emits IntelSymbol-shaped records
 * (structured `sig`, `type` + members, `declaredType`, `doc[]` with per-param
 * docs, `def{where,path,line,pkg,module,version,url}`) keyed by canonical ids;
 * this adapter only
 *  - probes the toolchain (php ≥ 8.3, phpstan phar == tools.lock pin),
 *  - writes the per-run neon (served files as `paths`, cold `tmpDir`) and
 *    runs `phpstan analyse` in the clone,
 *  - converts byte offsets → UTF-16 (line, col), de-duplicates records,
 *  - groups occurrences/enclosing per served file with a global `lookup`.
 *
 * Environment: `INTEL_TOOLS` (shared tools dir; phar at `$INTEL_TOOLS/php/phpstan.phar`,
 * override `INTEL_PHPSTAN`), `INTEL_PHP_BIN` (default `php`), `INTEL_WORK_DIR`
 * (else a temp dir), `INTEL_PHP_DUMP` (replay: use an existing JSONL instead of
 * running PHPStan — the portability leg joins a Linux-made dump on macOS).
 * The recorded `tool` string comes from tools.lock.json only, never from the
 * host (sidecars must be byte-identical across OSes).
 */
import { execFile as execFileCb, execFileSync } from "node:child_process";
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { promisify } from "node:util";
import type { CodeIntelRole } from "@monkeytype/schemas/codebases";
import type {
  IntelEnclosing,
  IntelExtractInput,
  IntelExtractor,
  IntelExtractResult,
  IntelFileRecords,
  IntelOccurrence,
  IntelSymbol,
} from "../../types";
import { intelToolsDir } from "../tools";

const execFile = promisify(execFileCb);
const HERE = dirname(fileURLToPath(import.meta.url));
const RULE = join(HERE, "IntelRule.php");
const NEON = join(HERE, "intel.neon");
const ONE_HOUR_MS = 60 * 60 * 1000;

/* ------------------------------- tools.lock ------------------------------ */

export type PhpToolLock = {
  tool: string;
  version: string;
  pin: string;
  sha256?: string;
  bundles?: Record<string, string>;
  /** provenance of the `bundles` pins (the phar carries no installed.json) */
  bundlesSource?: string;
  linux?: { install: string };
  macos?: { install: string };
  role?: string;
};

export function readToolsLock(): PhpToolLock[] {
  return JSON.parse(
    readFileSync(join(HERE, "tools.lock.json"), "utf8"),
  ) as PhpToolLock[];
}

function lockRow(tool: string): PhpToolLock {
  const row = readToolsLock().find((r) => r.tool === tool);
  if (row === undefined) {
    throw new Error(`phpintel: tools.lock.json has no row for '${tool}'`);
  }
  return row;
}

/** The exact tool string recorded in every sidecar (pins only). */
export function toolString(): string {
  const phpstan = lockRow("phpstan");
  const php = lockRow("php");
  const b = phpstan.bundles ?? {};
  return `phpstan ${phpstan.version} IntelRule (phpstorm-stubs ${b["phpstorm-stubs"] ?? "?"}, phpdoc-parser ${b["phpdoc-parser"] ?? "?"}, php-parser ${b["php-parser"] ?? "?"}) / php ${php.version} / composer ${lockRow("composer").version}`;
}

/* ------------------------------ environment ------------------------------ */

/** v3 (G4): {@link intelToolsDir}, the one rule every language uses. This was
 *  a private copy whose only fallback was a hard-coded relative path with no
 *  existence check, so on a host without the sibling corpus it returned a
 *  directory that does not exist instead of `<repo>/.intel-tools`. */
export function toolsDir(): string {
  return intelToolsDir();
}

function phpBin(): string {
  return process.env["INTEL_PHP_BIN"] ?? "php";
}

function phpstanPhar(): string {
  return process.env["INTEL_PHPSTAN"] ?? join(toolsDir(), "php", "phpstan.phar");
}

async function probe(): Promise<string> {
  const php = phpBin();
  let phpVersion: string;
  try {
    phpVersion = execFileSync(php, ["-r", "echo PHP_VERSION;"], {
      encoding: "utf8",
      timeout: 30_000,
    }).trim();
  } catch (e) {
    throw new Error(
      `phpintel: '${php}' not runnable (${String(e)}) — see lang/php/deps.sh --requirements`,
    );
  }
  const [maj, min] = phpVersion.split(".").map(Number);
  if ((maj ?? 0) < 8 || ((maj ?? 0) === 8 && (min ?? 0) < 3)) {
    throw new Error(`phpintel: php ${phpVersion} < 8.3`);
  }
  const phar = phpstanPhar();
  if (!existsSync(phar)) {
    throw new Error(
      `phpintel: ${phar} missing — run lang/php/deps.sh toolchain (INTEL_TOOLS=${toolsDir()})`,
    );
  }
  const want = lockRow("phpstan").version;
  const out = execFileSync(php, [phar, "--version"], {
    encoding: "utf8",
    timeout: 60_000,
  }).trim();
  if (!out.includes(want)) {
    throw new Error(`phpintel: ${phar} reports '${out}', tools.lock pins ${want}`);
  }
  return toolString();
}

/* --------------------------------- rows ---------------------------------- */

type OccRow = {
  t: "occ";
  f: string;
  p: number;
  n: number;
  s: string;
  r: CodeIntelRole;
};
type EncRow = { t: "enc"; f: string; s: string; l: number; e: number };
type SymRow = { t: "sym" } & Omit<IntelSymbol, "tier"> & {
    def: IntelSymbol["def"];
  };
type ErrRow = {
  t: "err";
  f: string;
  line: number;
  node: string;
  error: string;
  at: string;
};
type Row = OccRow | EncRow | SymRow | ErrRow;

/** Byte offsets of every line start (LF-separated; CRLF sources keep the CR
 *  inside the line, exactly like the tokenizer's `split("\n")`). */
function lineStarts(buf: Buffer): number[] {
  const starts = [0];
  for (let i = 0; i < buf.length; i++) {
    if (buf[i] === 0x0a) starts.push(i + 1);
  }
  return starts;
}

function lineOf(starts: number[], pos: number): number {
  let lo = 0;
  let hi = starts.length - 1;
  while (lo < hi) {
    const mid = (lo + hi + 1) >> 1;
    if ((starts[mid] ?? 0) <= pos) lo = mid;
    else hi = mid - 1;
  }
  return lo;
}

export type PhpDumpStats = {
  rows: number;
  symbols: number;
  duplicateSymbols: number;
  occurrences: number;
  occurrencesDropped: number;
  enclosing: number;
  errors: number;
  files: number;
};

/**
 * JSONL → per-file records + global table. Pure (given the sources), so the
 * Linux-made dump replayed on macOS yields the same records.
 */
export function recordsFromDump(
  dump: string,
  files: Set<string>,
  readSource: (rel: string) => Buffer | undefined,
  log: (s: string) => void,
): { records: Map<string, IntelFileRecords>; stats: PhpDumpStats } {
  const stats: PhpDumpStats = {
    rows: 0,
    symbols: 0,
    duplicateSymbols: 0,
    occurrences: 0,
    occurrencesDropped: 0,
    enclosing: 0,
    errors: 0,
    files: 0,
  };
  const table = new Map<string, IntelSymbol>();
  const occByFile = new Map<string, Map<string, IntelOccurrence>>();
  const encByFile = new Map<string, IntelEnclosing[]>();
  const starts = new Map<string, { buf: Buffer; starts: number[] }>();
  const errors: string[] = [];
  for (const line of dump.split("\n")) {
    if (line === "") continue;
    stats.rows++;
    const row = JSON.parse(line) as Row;
    if (row.t === "sym") {
      if (table.has(row.id)) {
        stats.duplicateSymbols++;
        continue;
      }
      const { t: _t, ...rest } = row;
      table.set(row.id, { ...rest, tier: "precise" });
      stats.symbols++;
    } else if (row.t === "occ") {
      stats.occurrences++;
      if (!files.has(row.f)) {
        stats.occurrencesDropped++;
        continue;
      }
      let src = starts.get(row.f);
      if (src === undefined) {
        const buf = readSource(row.f);
        if (buf === undefined) {
          stats.occurrencesDropped++;
          continue;
        }
        src = { buf, starts: lineStarts(buf) };
        starts.set(row.f, src);
      }
      if (row.p < 0 || row.p + row.n > src.buf.length) {
        stats.occurrencesDropped++;
        continue;
      }
      const li = lineOf(src.starts, row.p);
      const ls = src.starts[li] ?? 0;
      const col = src.buf.subarray(ls, row.p).toString("utf8").length;
      const length = src.buf.subarray(row.p, row.p + row.n).toString("utf8").length;
      let m = occByFile.get(row.f);
      if (m === undefined) {
        m = new Map<string, IntelOccurrence>();
        occByFile.set(row.f, m);
      }
      const key = `${li}:${col}`;
      const prev = m.get(key);
      // one token, one occurrence: a definition beats a use at the same spot
      if (prev === undefined || (prev.role !== "def" && row.r === "def")) {
        m.set(key, { line: li, col, length, symbolId: row.s, role: row.r });
      }
    } else if (row.t === "enc") {
      stats.enclosing++;
      if (!files.has(row.f)) continue;
      let e = encByFile.get(row.f);
      if (e === undefined) encByFile.set(row.f, (e = []));
      e.push({ line: row.l - 1, endLine: row.e - 1, symbolId: row.s });
    } else if (row.t === "err") {
      stats.errors++;
      if (errors.length < 10) {
        errors.push(`${row.f}:${row.line} ${row.node}: ${row.error} (${row.at})`);
      }
    }
  }
  for (const e of errors) log(`[phpintel] rule error: ${e}`);
  const lookup = (id: string): IntelSymbol | undefined => table.get(id);
  const records = new Map<string, IntelFileRecords>();
  const paths = new Set([...occByFile.keys(), ...encByFile.keys()]);
  for (const path of [...paths].sort()) {
    const occurrences = [...(occByFile.get(path)?.values() ?? [])].sort(
      (a, b) => a.line - b.line || a.col - b.col,
    );
    const enclosing = (encByFile.get(path) ?? [])
      .filter((e) => table.has(e.symbolId))
      .sort((a, b) => a.line - b.line || a.endLine - b.endLine || (a.symbolId < b.symbolId ? -1 : 1));
    const symbols = new Map<string, IntelSymbol>();
    const add = (id: string): boolean => {
      if (symbols.has(id)) return true;
      const s = table.get(id);
      if (s === undefined) return false;
      symbols.set(id, s);
      return true;
    };
    const kept: IntelOccurrence[] = [];
    for (const o of occurrences) {
      if (add(o.symbolId)) kept.push(o);
      else stats.occurrencesDropped++;
    }
    for (const e of enclosing) add(e.symbolId);
    records.set(path, { path, symbols, occurrences: kept, enclosing, lookup });
    stats.files++;
  }
  return { records, stats };
}

/* ------------------------------- extractor ------------------------------- */

function neonList(items: string[]): string {
  return items.map((p) => `        - ${JSON.stringify(p)}`).join("\n");
}

export const phpIntelExtractor: IntelExtractor = {
  id: "phpstan-intel",
  tier: "precise",
  probe,
  deps: { script: join(HERE, "deps.sh") },
  truth: { script: "ctx-eval/truth-php.mjs", languages: ["php"] },
  // PHPStan resolves nothing until Composer's vendor/ is there, so php also
  // offers the executable form of `deps.sh clone` (types.ts `prepareClone`).
  async prepareClone(clone, log) {
    log(`[phpintel] deps.sh clone ${clone}`);
    await execFile("bash", [join(HERE, "deps.sh"), "clone", clone], {
      timeout: ONE_HOUR_MS,
      maxBuffer: 64 * 1024 * 1024,
      env: { ...process.env, INTEL_TOOLS: toolsDir() },
    });
  },
  async extract(input: IntelExtractInput): Promise<IntelExtractResult> {
    const files = new Set(input.files);
    const work =
      process.env["INTEL_WORK_DIR"] !== undefined &&
      process.env["INTEL_WORK_DIR"] !== ""
        ? resolve(process.env["INTEL_WORK_DIR"], input.language, input.slug)
        : mkdtempSync(join(tmpdir(), "intel-php-"));
    mkdirSync(work, { recursive: true });
    const dumpPath = process.env["INTEL_PHP_DUMP"] ?? join(work, "intel.jsonl");
    if (process.env["INTEL_PHP_DUMP"] === undefined) {
      const php = phpBin();
      const phar = phpstanPhar();
      const commit = execFileSync("git", ["rev-parse", "HEAD"], {
        cwd: input.inputDir,
        encoding: "utf8",
      }).trim();
      const tmp = join(work, "tmp");
      rmSync(tmp, { recursive: true, force: true }); // cold result cache
      mkdirSync(tmp, { recursive: true });
      rmSync(dumpPath, { force: true });
      const runNeon = join(work, "run.neon");
      const phpFiles = input.files.filter((f) => f.endsWith(".php"));
      writeFileSync(
        runNeon,
        `# generated by phpintel.ts — do not edit\nincludes:\n    - ${JSON.stringify(NEON)}\nparameters:\n    tmpDir: ${JSON.stringify(tmp)}\n    paths:\n${neonList(phpFiles.map((f) => join(input.inputDir, f)))}\n`,
      );
      const phpLock = lockRow("php");
      const args = [
        phar,
        "analyse",
        "-c",
        runNeon,
        "--autoload-file",
        RULE,
        "--no-progress",
        "--error-format=raw",
        "--memory-limit=4G",
      ];
      input.log(
        `[phpintel] ${php} ${args.join(" ")} (cwd ${input.inputDir}, ${phpFiles.length} file(s))`,
      );
      const t0 = Date.now();
      let stdout = "";
      let stderr = "";
      try {
        const r = await execFile(php, args, {
          cwd: input.inputDir,
          env: {
            ...process.env,
            INTEL_DUMP: dumpPath,
            INTEL_ROOT: input.inputDir,
            INTEL_COMMIT: commit,
            INTEL_PHP: phpLock.version,
          },
          timeout: ONE_HOUR_MS,
          maxBuffer: 512 * 1024 * 1024,
        });
        stdout = r.stdout;
        stderr = r.stderr;
      } catch (e) {
        // PHPStan exits 1 when it reports errors; only internal errors are fatal
        const err = e as { stdout?: string; stderr?: string; message?: string };
        stdout = err.stdout ?? "";
        stderr = err.stderr ?? "";
        if (!existsSync(dumpPath)) {
          throw new Error(`[phpintel] phpstan failed: ${err.message ?? ""}\n${stdout}\n${stderr}`);
        }
      }
      const internal = `${stdout}\n${stderr}`
        .split("\n")
        .filter((l) => /Internal error|Result is incomplete|Fatal error/.test(l));
      if (internal.length > 0) {
        throw new Error(`[phpintel] phpstan internal error(s):\n${internal.slice(0, 10).join("\n")}`);
      }
      input.log(`[phpintel] phpstan finished in ${((Date.now() - t0) / 1000).toFixed(1)}s`);
    } else {
      input.log(`[phpintel] replaying ${dumpPath}`);
    }
    if (!existsSync(dumpPath)) {
      throw new Error(`[phpintel] no dump at ${dumpPath}`);
    }
    const sources = new Map<string, Buffer>();
    const readSource = (rel: string): Buffer | undefined => {
      let b = sources.get(rel);
      if (b === undefined) {
        const p = join(input.inputDir, rel);
        if (!existsSync(p)) return undefined;
        b = readFileSync(p);
        sources.set(rel, b);
      }
      return b;
    };
    const { records, stats } = recordsFromDump(
      readFileSync(dumpPath, "utf8"),
      files,
      readSource,
      input.log,
    );
    input.log(
      `[phpintel] ${stats.rows} row(s): ${stats.symbols} symbol(s) (${stats.duplicateSymbols} dup), ${stats.occurrences} occurrence(s) (${stats.occurrencesDropped} dropped), ${stats.enclosing} enclosing, ${stats.errors} rule error(s), ${stats.files} file(s)`,
    );
    return { records, shared: new Map() };
  },
};
