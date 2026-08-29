// SPDX-License-Identifier: AGPL-3.0-only
/**
 * Shared helpers for the per-language source-set adapters (plan v3 §2):
 * where pinned toolchains live, what host we are on, and the committed
 * `tools.lock.json` fragment every language keeps next to its adapter.
 *
 * Tools are NEVER installed system-wide: `deps.sh toolchain` of each language
 * puts them under `$INTEL_TOOLS/<lang>/…`. The directory is resolved the same
 * way here and in every `deps.sh`:
 *   1. `$INTEL_TOOLS` when set;
 *   2. `<repo>/../typecoding-ctx-corpus/tools` when that directory exists
 *      (the shared tools dir of the prototype rounds on the dev Mac);
 *   3. `<repo>/.intel-tools` otherwise.
 */
import { existsSync } from "node:fs";
import { readFile } from "node:fs/promises";
import { arch as osArch, platform } from "node:os";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";

const here = dirname(fileURLToPath(import.meta.url));
/** repository root (frontend/scripts/codebases/intel/lang → 5 levels up) */
export const REPO_ROOT = resolve(here, "..", "..", "..", "..", "..");

export function intelToolsDir(): string {
  const env = process.env["INTEL_TOOLS"];
  if (env !== undefined && env !== "") {
    return resolve(env);
  }
  const sibling = resolve(REPO_ROOT, "..", "typecoding-ctx-corpus", "tools");
  if (existsSync(sibling)) {
    return sibling;
  }
  return join(REPO_ROOT, ".intel-tools");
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
    throw new Error(`unsupported ingest host ${p}/${a} (linux|darwin × x64|arm64)`);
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
