// SPDX-License-Identifier: AGPL-3.0-only
// Rust ground truth for the intel eval lines: rust-analyzer LSP hover +
// definition (truth-lsp.mjs --only=rust) driven with the PINNED toolchain of
// scripts/codebases/intel/lang/rust/tools.lock.json — the same rust-analyzer
// build the extractor uses (rustup component), so the oracle and the sidecar
// share resolution rules; the conformance scoring (score.mjs) is what tells
// the structured data apart from the hover.
//
//   node --import tsx scripts/ctx-eval/truth-rust.mjs [--out=…] [--lines=…] [--corpus=…] [--clones=…]
// Env: RUSTUP_HOME / CARGO_HOME (host rustup or $INTEL_TOOLS/rust/*).
import { execFileSync, spawnSync } from "node:child_process";
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

const here = path.dirname(fileURLToPath(import.meta.url));
const lock = JSON.parse(
  fs.readFileSync(path.join(here, "../codebases/intel/lang/rust/tools.lock.json"), "utf8"),
);
const toolchain = lock.find((r) => r.tool === "rust-toolchain").version;
const cargoHome = process.env.CARGO_HOME;
const rustup =
  cargoHome !== undefined && fs.existsSync(path.join(cargoHome, "bin", "rustup"))
    ? path.join(cargoHome, "bin", "rustup")
    : "rustup";
const ra = execFileSync(rustup, ["which", "rust-analyzer", "--toolchain", toolchain], {
  encoding: "utf8",
}).trim();
const argv = process.argv.slice(2).filter((a) => !a.startsWith("--only="));
const r = spawnSync(
  process.execPath,
  ["--import", "tsx", path.join(here, "truth-lsp.mjs"), "--only=rust", `--rust-analyzer=${ra}`, ...argv],
  { stdio: "inherit", env: { ...process.env, RUSTUP_TOOLCHAIN: toolchain } },
);
process.exit(r.status ?? 1);
