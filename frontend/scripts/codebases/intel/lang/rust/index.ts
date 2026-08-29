// SPDX-License-Identifier: AGPL-3.0-only
/**
 * The Rust source-set adapter (plan v3 §"Architecture"): an `IntelExtractor`
 * that runs `rustintel` (rust-analyzer scip + rustdoc JSON + cargo metadata,
 * see rustintel.ts) and hands its `IntelRecords` to the shared join, plus the
 * two side entry points the round asks every language for:
 *
 *   deps(clone)  → `deps.sh clone <path>` (toolchain check, vendored deps)
 *   truth(...)   → `ctx-eval/truth-rust.mjs` (rust-analyzer LSP hover/definition)
 *
 * `INTEL_RUST_RECORDS=<records.json>` makes `extract()` load a records file
 * produced by the CLI (`rustintel.ts extract`) instead of running the
 * pipeline — that is how the Linux leg's records are joined on the host and
 * diffed against the macOS build. Either way the records pass through the
 * same JSON serialisation, so both paths are one code path.
 */
import { spawnSync } from "node:child_process";
import { readFileSync } from "node:fs";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import type { IntelExtractor, IntelExtractOutput } from "../../types";
import {
  deserializeOutput,
  lastRustIntelStats,
  outputJson,
  runRustIntel,
  rustToolVersions,
  RUST_INTEL_ID,
  RUST_TOOLCHAIN,
  TOOLS_LOCK,
  type SerializedOutput,
} from "./rustintel";

const here = dirname(fileURLToPath(import.meta.url));

export { lastRustIntelStats, RUST_INTEL_ID, RUST_TOOLCHAIN, TOOLS_LOCK };

export const rustIntelExtractor: IntelExtractor & {
  /** rust runs its two scripts synchronously and hands the caller the
   *  captured output, so these stay language-private (they do not fit
   *  types.ts `prepareClone`, which is async and returns nothing) */
  runDeps(clone: string): { ok: boolean; output: string };
  runTruth(args: string[]): { ok: boolean; output: string };
} = {
  id: RUST_INTEL_ID,
  tier: "precise",
  deps: { script: join(here, "deps.sh") },
  truth: { script: "ctx-eval/truth-rust.mjs", languages: ["rust"] },
  async probe() {
    return (await rustToolVersions()).tool;
  },
  async extract(input): Promise<IntelExtractOutput> {
    const pre = process.env["INTEL_RUST_RECORDS"];
    const serialized: SerializedOutput =
      pre !== undefined
        ? (JSON.parse(readFileSync(pre, "utf8")) as SerializedOutput)
        : (JSON.parse(outputJson(await runRustIntel(input))) as SerializedOutput);
    if (pre !== undefined) {
      input.log(`[${RUST_INTEL_ID}] records loaded from ${pre} (${serialized.tool})`);
      const v = await rustToolVersions();
      if (serialized.tool !== v.tool) {
        throw new Error(`[${RUST_INTEL_ID}] records were produced by '${serialized.tool}', this host probes '${v.tool}'`);
      }
    }
    const out = deserializeOutput(serialized);
    // only the served files get records (a pre-computed file may hold more)
    const served = new Set(input.files);
    for (const path of [...out.records.keys()]) {
      if (!served.has(path)) {
        out.records.delete(path);
      }
    }
    return { records: out.records, shared: new Map() };
  },
  runDeps(clone) {
    const r = spawnSync("bash", [join(here, "deps.sh"), "clone", resolve(clone)], { encoding: "utf8", env: process.env });
    return { ok: r.status === 0, output: `${r.stdout}${r.stderr}` };
  },
  runTruth(args) {
    const script = resolve(here, "../../../../ctx-eval/truth-rust.mjs");
    const r = spawnSync(process.execPath, ["--import", "tsx", script, ...args], { encoding: "utf8", env: process.env });
    return { ok: r.status === 0, output: `${r.stdout}${r.stderr}` };
  },
};
