// SPDX-License-Identifier: AGPL-3.0-only
/**
 * C# precise-tier extractor (plan v3 source set): ONE engine — Roslyn
 * (`Microsoft.CodeAnalysis` 5.9 through `MSBuildWorkspace`) driven by the
 * language-native program `csintel/` (this directory). It binds every
 * identifier of every served document with the compiler's semantic model and
 * emits the intel v2 records directly (structured signatures, XML docs with
 * per-parameter docs, type shapes + members incl. inherited ones, declared
 * types, origin from the reference-assembly / NuGet path), so this adapter
 * only runs it and re-keys its output per file for the shared join.
 *
 *   symbol ids  = XML doc-comment ids (`T:Serilog.Log`, `M:…Exchange``1(``0@,``0)`)
 *                 — stable across builds, machines and OSes; locals =
 *                 `local:<path>#<name>@<line>:<col>` (declaration position)
 *   stdlib      = Microsoft.NETCore.App.Ref (version = ref pack) / NuGet ref
 *                 packs (netstandard.library, …) → learn.microsoft.com urls;
 *                 no source line (reference assemblies carry none — a known,
 *                 documented gap)
 *   external    = `$NUGET_PACKAGES/<id>/<version>/…` → nuget.org urls
 *   one TFM per project (net10.0 preferred, else highest netN.0, else
 *                 netstandard): `#if` regions of other TFMs are unresolved
 *
 * Environment (all optional; defaults match lang/csharp/deps.sh):
 *   INTEL_TOOLS       shared tools dir holding csharp/{dotnet,nuget,home,csintel};
 *                     when unset it is resolved by `intelToolsDir()` — the ONE
 *                     rule, whose shell half `lang/tools-dir.sh` this language's
 *                     `deps.sh` now sources: the sibling corpus tools dir
 *                     (`<repo>/../typecoding-ctx-corpus/tools`) if it exists,
 *                     else the tools dir next to the corpus `<repo>/codebase`
 *                     points at, else `<repo>/.intel-tools`. It is NOT
 *                     `$XDG_CACHE_HOME/typecode-intel/tools` any more: this file
 *                     stopped using that at 96bcc9c51 while `deps.sh` kept it,
 *                     and the two halves then disagreed on any host without the
 *                     sibling corpus (trust finding N3)
 *   INTEL_WORK_DIR    where csintel writes symbols.json/files.json (else tmp)
 *   INTEL_CS_RAW      reuse a previous csintel output dir instead of running
 *                     it (portability leg: Linux output → macOS join)
 *   INTEL_CS_SKIP_DEPS=1  do not run `deps.sh clone` (restore) first
 *   INTEL_CS_KEEP_CLONE=1 keep what the restore wrote into the (shared) clone —
 *                     by default `deps.sh clean` puts the clone back the way it
 *                     was found (curated packages.lock.json copies + obj/)
 */
import { execFile as execFileCb, execFileSync } from "node:child_process";
import { createHash } from "node:crypto";
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { promisify } from "node:util";
import type {
  CodeIntelRole,
} from "@monkeytype/schemas/codebases";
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
const ONE_HOUR_MS = 60 * 60 * 1000;

/* ------------------------------ tools.lock ------------------------------ */

export type ToolLockRow = {
  tool: string;
  version: string;
  pin: string;
  sha256?: string;
  linux?: { install: string };
  macos?: { install: string };
};

export function readToolsLock(): ToolLockRow[] {
  return JSON.parse(
    readFileSync(join(HERE, "tools.lock.json"), "utf8"),
  ) as ToolLockRow[];
}

function lockRow(tool: string): ToolLockRow {
  const row = readToolsLock().find((r) => r.tool === tool);
  if (row === undefined) {
    throw new Error(`csintel: tools.lock.json has no row for '${tool}'`);
  }
  return row;
}

/* ------------------------------ environment ----------------------------- */

/** Shared tools dir — {@link intelToolsDir}, the one rule every language uses.
 *  No host path is baked in: on a machine that is not this one an unset
 *  `INTEL_TOOLS` must not send a 650 MB SDK install to somebody else's home
 *  directory. v3 (G4): this used to be a private copy whose third candidate
 *  was `$XDG_CACHE_HOME/typecode-intel/tools`, i.e. a directory `deps.sh`
 *  never installs into. `deps.sh` resolves the same candidates in the same
 *  order — keep them in sync. */
export function toolsDir(): string {
  return intelToolsDir();
}

export function csharpToolsDir(): string {
  return join(toolsDir(), "csharp");
}

/** `libicu` is an OPTIONAL requirement (deps.sh --requirements): csintel itself
 *  is built `InvariantGlobalization=true` and never loads ICU, but the SDK host
 *  that `probe()` and `deps.sh clone` run does — without the switch it aborts
 *  with "Couldn't find a valid ICU package". deps.sh probes ldconfig; this is
 *  the same probe for the invocations the adapter makes itself. */
let icuMissingCache: boolean | undefined;
function icuMissing(): boolean {
  if (icuMissingCache !== undefined) {
    return icuMissingCache;
  }
  icuMissingCache = false;
  if (process.platform === "linux") {
    try {
      const out = execFileSync(
        "sh",
        ["-c", "ldconfig -p 2>/dev/null || true"],
        {
          encoding: "utf8",
          timeout: 10_000,
        },
      );
      icuMissingCache = out.length > 0 && !out.includes("libicu");
    } catch {
      icuMissingCache = false;
    }
  }
  return icuMissingCache;
}

/** Environment for every dotnet invocation: pinned SDK, private NuGet cache
 *  and CLI home, English + invariant output, no build servers / telemetry. */
export function dotnetEnv(): NodeJS.ProcessEnv {
  const cs = csharpToolsDir();
  const dotnetRoot = join(cs, "dotnet");
  return {
    ...process.env,
    ...(icuMissing() ? { DOTNET_SYSTEM_GLOBALIZATION_INVARIANT: "1" } : {}),
    DOTNET_ROOT: dotnetRoot,
    PATH: `${dotnetRoot}:${process.env["PATH"] ?? ""}`,
    NUGET_PACKAGES: join(cs, "nuget"),
    DOTNET_CLI_HOME: join(cs, "home"),
    DOTNET_CLI_TELEMETRY_OPTOUT: "1",
    DOTNET_NOLOGO: "1",
    DOTNET_CLI_UI_LANGUAGE: "en",
    DOTNET_SKIP_FIRST_TIME_EXPERIENCE: "1",
    DOTNET_CLI_USE_MSBUILD_SERVER: "0",
    MSBUILDDISABLENODEREUSE: "1",
    DOTNET_GENERATE_ASPNET_CERTIFICATE: "false",
    MSBUILDTERMINALLOGGER: "off",
  };
}

function dotnetBin(): string {
  return join(csharpToolsDir(), "dotnet", "dotnet");
}

/** sha256 of the csintel sources (what deps.sh toolchain records next to the
 *  built dll), so a stale binary is a probe() failure, not a silent drift. */
export function csintelSourceHash(): string {
  const dir = join(HERE, "csintel");
  const h = createHash("sha256");
  for (const f of readdirSync(dir).sort()) {
    if (f.endsWith(".cs") || f.endsWith(".csproj")) {
      h.update(f);
      h.update(readFileSync(join(dir, f)));
    }
  }
  return h.digest("hex");
}

/** Highest version directory by NUMERIC order. A plain string sort picks
 *  `9.0.14` over `10.0.11` and that string goes into every sidecar's `tool`
 *  field, so the emitted bytes would depend on which ref packs the host
 *  happens to have installed. Release beats prerelease at the same number. */
export function highestVersion(versions: string[]): string | undefined {
  const key = (v: string): [number[], number, string] => {
    const [core = "", ...pre] = v.split("-");
    return [
      core.split(".").map((p) => (/^\d+$/.test(p) ? Number(p) : -1)),
      pre.length === 0 ? 1 : 0,
      v,
    ];
  };
  return [...versions].sort((a, b) => {
    const [an, ar, as_] = key(a);
    const [bn, br, bs] = key(b);
    for (let i = 0; i < Math.max(an.length, bn.length); i++) {
      const d = (an[i] ?? -1) - (bn[i] ?? -1);
      if (d !== 0) {
        return d;
      }
    }
    return ar !== br ? ar - br : as_ < bs ? -1 : as_ > bs ? 1 : 0;
  })[versions.length - 1];
}

export async function probeCsharp(): Promise<string> {
  const cs = csharpToolsDir();
  const sdk = lockRow("dotnet-sdk");
  const roslyn = lockRow("roslyn");
  const csintel = lockRow("csintel");
  const bin = dotnetBin();
  if (!existsSync(bin)) {
    throw new Error(
      `csintel: no .NET SDK at ${bin} — run frontend/scripts/codebases/intel/lang/csharp/deps.sh toolchain`,
    );
  }
  const { stdout } = await execFile(bin, ["--version"], {
    env: dotnetEnv(),
    timeout: 60_000,
  });
  const version = stdout.trim();
  if (version !== sdk.version) {
    throw new Error(
      `csintel: .NET SDK ${version} at ${bin} != pinned ${sdk.version} (tools.lock.json)`,
    );
  }
  const dll = join(cs, "csintel", "bin", "csintel.dll");
  if (!existsSync(dll)) {
    throw new Error(`csintel: ${dll} missing — run deps.sh toolchain`);
  }
  const hashFile = join(cs, "csintel", "bin", "source.sha256");
  const built = existsSync(hashFile) ? readFileSync(hashFile, "utf8").trim() : "";
  if (built !== csintelSourceHash()) {
    throw new Error(
      `csintel: built binary is stale (source hash mismatch) — run deps.sh toolchain`,
    );
  }
  const packs = join(cs, "dotnet", "packs", "Microsoft.NETCore.App.Ref");
  const refVersions = existsSync(packs) ? readdirSync(packs) : [];
  const refPack = highestVersion(refVersions) ?? "?";
  return `csintel ${csintel.version} / roslyn ${roslyn.version} / dotnet-sdk ${sdk.version} / Microsoft.NETCore.App.Ref ${refPack}`;
}

/** Dependency setup for one clone (`deps.sh clone <dir>`): restore with the
 *  pinned SDK into the private NuGet cache; locked-mode when the curated
 *  packages.lock.json set exists. Idempotent, seconds when warm. */
export function csharpDeps(inputDir: string, log: (s: string) => void): void {
  const t0 = Date.now();
  const out = execFileSync("bash", [join(HERE, "deps.sh"), "clone", inputDir], {
    env: dotnetEnv(),
    encoding: "utf8",
    timeout: 30 * 60 * 1000,
    maxBuffer: 64 * 1024 * 1024,
  });
  const lines = out.trim().split("\n");
  log(
    `[csintel] deps.sh clone: ${lines[lines.length - 1] ?? ""} (${((Date.now() - t0) / 1000).toFixed(1)}s)`,
  );
}

/** Put the clone back the way it was found (`deps.sh clean <dir>`): the restore
 *  copies the curated `packages.lock.json` files in and MSBuild writes `obj/`.
 *  The clones are shared between agents/languages, so leaving those behind is a
 *  dirty working tree for whoever builds next. Never fatal. */
export function csharpCleanClone(
  inputDir: string,
  log: (s: string) => void,
): void {
  try {
    const out = execFileSync(
      "bash",
      [join(HERE, "deps.sh"), "clean", inputDir],
      {
        env: dotnetEnv(),
        encoding: "utf8",
        timeout: 5 * 60 * 1000,
        maxBuffer: 16 * 1024 * 1024,
      },
    );
    const lines = out.trim().split("\n");
    log(`[csintel] ${lines[lines.length - 1] ?? "deps.sh clean: done"}`);
  } catch (e) {
    log(`[csintel] deps.sh clean failed (clone left dirty): ${String(e)}`);
  }
}

/* --------------------------------- output -------------------------------- */

type RawFile = {
  path: string;
  project: string;
  occurrences: [number, number, number, string, string][];
  enclosing: [number, number, string][];
};

type RawStats = {
  Roslyn: string;
  Msbuild: string;
  RefPacks: string[];
  Files: number;
  Occurrences: number;
  Resolved: number;
  Unresolved: number;
  DroppedNameMismatch: number;
  Symbols: number;
  L0: number;
  L1: number;
  WithDoc: number;
  CompileErrors: number;
  Generated: number;
  OtherOrigin: number;
  Inheritdoc: number;
  ParamDocs: number;
  Where: Record<string, number>;
  ProjectLog: string[];
  WallSeconds: number;
};

/** Load a csintel output dir into join-ready records. */
export function loadCsintelOutput(
  dir: string,
  files: Set<string>,
  log: (s: string) => void,
): IntelExtractResult {
  const symbols = JSON.parse(
    readFileSync(join(dir, "symbols.json"), "utf8"),
  ) as Record<string, IntelSymbol>;
  const rawFiles = JSON.parse(
    readFileSync(join(dir, "files.json"), "utf8"),
  ) as RawFile[];
  const lookup = (id: string): IntelSymbol | undefined => symbols[id];
  const records = new Map<string, IntelFileRecords>();
  let occ = 0;
  let unknown = 0;
  for (const f of rawFiles) {
    if (!files.has(f.path)) {
      continue;
    }
    const table = new Map<string, IntelSymbol>();
    const need = (id: string): boolean => {
      if (table.has(id)) {
        return true;
      }
      const s = symbols[id];
      if (s === undefined) {
        unknown++;
        return false;
      }
      table.set(id, s);
      return true;
    };
    const occurrences: IntelOccurrence[] = [];
    for (const [line, col, length, symbolId, role] of f.occurrences) {
      if (!need(symbolId)) {
        continue;
      }
      occurrences.push({
        line,
        col,
        length,
        symbolId,
        role: role as CodeIntelRole,
      });
      occ++;
    }
    const enclosing: IntelEnclosing[] = [];
    for (const [line, endLine, symbolId] of f.enclosing) {
      if (!need(symbolId)) {
        continue;
      }
      enclosing.push({ line, endLine, symbolId });
    }
    records.set(f.path, {
      path: f.path,
      symbols: table,
      occurrences,
      enclosing,
      lookup,
    });
  }
  log(
    `[csintel] loaded ${records.size} file record(s), ${occ} occurrence(s), ${Object.keys(symbols).length} symbol(s) in the global table${unknown > 0 ? `, ${unknown} unknown id(s) dropped` : ""}`,
  );
  return { records, shared: new Map() };
}

/* -------------------------------- extractor ------------------------------ */

export const csharpRoslynExtractor: IntelExtractor = {
  id: "csintel-roslyn",
  tier: "precise",
  deps: { script: join(HERE, "deps.sh") },
  truth: { script: "ctx-eval/truth-csharp.mjs", languages: ["csharp"] },
  probe: probeCsharp,
  async extract(input: IntelExtractInput): Promise<IntelExtractResult> {
    const files = new Set(input.files);
    const reuse = process.env["INTEL_CS_RAW"];
    if (reuse !== undefined && reuse !== "") {
      input.log(`[csintel] reusing raw output at ${reuse}`);
      return loadCsintelOutput(resolve(reuse), files, input.log);
    }
    const work =
      process.env["INTEL_WORK_DIR"] !== undefined &&
      process.env["INTEL_WORK_DIR"] !== ""
        ? resolve(process.env["INTEL_WORK_DIR"], input.language, input.slug)
        : mkdtempSync(join(tmpdir(), "intel-cs-"));
    mkdirSync(work, { recursive: true });
    if (process.env["INTEL_CS_SKIP_DEPS"] !== "1") {
      csharpDeps(input.inputDir, input.log);
    }
    const listPath = join(work, "served-files.txt");
    writeFileSync(listPath, `${[...files].sort().join("\n")}\n`);
    const dll = join(csharpToolsDir(), "csintel", "bin", "csintel.dll");
    const args = [dll, input.inputDir, work, `--files=${listPath}`];
    const sln = process.env["INTEL_CS_SLN"];
    if (sln !== undefined && sln !== "") {
      args.push(`--sln=${resolve(input.inputDir, sln)}`);
    }
    input.log(`[csintel] dotnet ${args.join(" ")}`);
    const t0 = Date.now();
    const { stderr } = await execFile(dotnetBin(), args, {
      cwd: input.inputDir,
      env: dotnetEnv(),
      timeout: ONE_HOUR_MS,
      maxBuffer: 256 * 1024 * 1024,
    });
    for (const line of stderr.split("\n")) {
      if (line.startsWith("[csintel]") || line.startsWith("[ws] Failure")) {
        input.log(line);
      }
    }
    const ranDeps = process.env["INTEL_CS_SKIP_DEPS"] !== "1";
    if (ranDeps && process.env["INTEL_CS_KEEP_CLONE"] !== "1") {
      csharpCleanClone(input.inputDir, input.log);
    }
    const stats = JSON.parse(
      readFileSync(join(work, "stats.json"), "utf8"),
    ) as RawStats;
    input.log(
      `[csintel] ${stats.Files} file(s), ${stats.Resolved}/${stats.Occurrences} identifier(s) resolved, ${stats.Symbols} symbol(s) (L0 ${stats.L0} + L1 ${stats.L1}), ${stats.WithDoc} with doc, ${stats.ParamDocs} param doc(s), ${stats.Inheritdoc} inheritdoc follow(s), ${stats.CompileErrors} compile error(s), ref packs ${stats.RefPacks.join("; ")} — ${((Date.now() - t0) / 1000).toFixed(1)}s`,
    );
    return loadCsintelOutput(work, files, input.log);
  },
};
