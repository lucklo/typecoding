// SPDX-License-Identifier: AGPL-3.0-only
/**
 * Shared helpers for the per-language source-set adapters (plan v3 §2):
 * where pinned toolchains live, what host we are on, and the committed
 * `tools.lock.json` fragment every language keeps next to its adapter.
 *
 * Tools are NEVER installed system-wide: `deps.sh toolchain` of each language
 * puts them under `$INTEL_TOOLS/<lang>/…`. The directory is resolved by ONE
 * rule, spelled twice — here, and in `lang/tools-dir.sh`, which every
 * `lang/<lang>/deps.sh` sources:
 *   1. `$INTEL_TOOLS` when set to a non-empty value;
 *   2. `<repo>/../typecoding-ctx-corpus/tools` when that directory exists
 *      (the shared tools dir of the prototype rounds on the dev Mac);
 *   3. `<tools next to the corpus <repo>/codebase points at>` — the same
 *      layout reached through the symlink, for a checkout whose corpus is not
 *      its sibling (this was the typescript adapter's private rule);
 *   4. `<repo>/.intel-tools` otherwise.
 *
 * This function is the ONLY resolution rule on the TypeScript side (v3 finding
 * H1/G4). Four languages used to carry a private copy — rust returned
 * `$INTEL_TOOLS` raw and could not build without it, python treated
 * `INTEL_TOOLS=""` as set and produced the relative path `python`, csharp fell
 * back to `$XDG_CACHE_HOME`, php to a hard-coded relative path with no
 * existence check. They all call this now.
 *
 * v3 (trust finding N3): the sentence that used to stand here — "the directory
 * is resolved the same way here and in every `deps.sh`" — was FALSE. The shells
 * carried eleven hand-written copies of three different rules. Measured with
 * `INTEL_TOOLS` unset over three constructed host layouts: **2 of 11** shells
 * disagreed with this function when the sibling corpus exists and
 * `<repo>/codebase` points elsewhere, **5 of 11** with neither present, and
 * **10 of 11** when the corpus is reached only through the `codebase` symlink.
 * They now all source `lang/tools-dir.sh`, and
 * `__tests__/scripts/intel/tools-dir.spec.ts` runs both halves over those
 * layouts and requires the same answer — the claim is a test, not a comment.
 */
import { existsSync, realpathSync } from "node:fs";
import { readFile } from "node:fs/promises";
import { arch as osArch, platform } from "node:os";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";

const here = dirname(fileURLToPath(import.meta.url));
/** repository root (frontend/scripts/codebases/intel/lang → 5 levels up) */
export const REPO_ROOT = resolve(here, "..", "..", "..", "..", "..");

/** the shell half of this rule, sourced by every `lang/<lang>/deps.sh` */
export const TOOLS_DIR_SH = join(here, "tools-dir.sh");

/**
 * The rule itself, for an arbitrary repository root — so the conformance test
 * can run it over a constructed host layout without copying the checkout.
 * {@link intelToolsDir} is this applied to {@link REPO_ROOT}.
 */
export function intelToolsDirFor(repoRoot: string): string {
  const env = process.env["INTEL_TOOLS"];
  if (env !== undefined && env !== "") {
    return resolve(env);
  }
  const sibling = resolve(repoRoot, "..", "typecoding-ctx-corpus", "tools");
  if (existsSync(sibling)) {
    return sibling;
  }
  // the shared corpus layout reached through the clone symlink:
  // <corpus>/codebase/<slug> clones next to <corpus>/tools
  const clones = join(repoRoot, "codebase");
  if (existsSync(clones)) {
    try {
      const viaClones = join(dirname(realpathSync(clones)), "tools");
      if (existsSync(viaClones)) {
        return viaClones;
      }
    } catch {
      /* fall through to the in-repo default */
    }
  }
  return join(repoRoot, ".intel-tools");
}

export function intelToolsDir(): string {
  return intelToolsDirFor(REPO_ROOT);
}

export type HostOs = "linux" | "darwin";
export type HostArch = "amd64" | "arm64";

/** Go-style os/arch names of this host (the only two OSes the ingest supports). */
export function hostOsArch(): { os: HostOs; arch: HostArch } {
  const p = platform();
  const a = osArch();
  const os: HostOs | undefined =
    p === "linux" ? "linux" : p === "darwin" ? "darwin" : undefined;
  const arch: HostArch | undefined =
    a === "x64" ? "amd64" : a === "arm64" ? "arm64" : undefined;
  if (os === undefined || arch === undefined) {
    throw new Error(
      `unsupported ingest host ${p}/${a} (linux|darwin × x64|arm64)`,
    );
  }
  return { os, arch };
}

/** One row of a language's `tools.lock.json` (brief §2). */
export type ToolLockRow = {
  tool: string;
  version: string;
  /** sha / tag / url the version was pinned to */
  pin: string;
  /** optional per `<os>-<arch>` checksum of the downloaded artefact */
  sha256?: Record<string, string>;
  linux: { install: string };
  macos: { install: string };
  /** free text: what the tool is used for (extractor, oracle, …) */
  role?: string;
};

export async function readToolsLock(path: string): Promise<ToolLockRow[]> {
  const rows = JSON.parse(await readFile(path, "utf8")) as ToolLockRow[];
  if (!Array.isArray(rows) || rows.length === 0) {
    throw new Error(`${path}: expected a non-empty array of tool rows`);
  }
  return rows;
}

export function lockRow(rows: ToolLockRow[], tool: string): ToolLockRow {
  const row = rows.find((r) => r.tool === tool);
  if (row === undefined) {
    throw new Error(`tools.lock.json has no row for '${tool}'`);
  }
  return row;
}
