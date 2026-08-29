#!/usr/bin/env bash
# Regenerate the whole ground truth (results/truth.json) for every language in lines.json.
# Each script merges into the same --out (saveTruth keeps existing keys and sorts them), so
# running them one after another yields one complete, deterministic file.
#
#   RESULTS=…/scratchpad/results bash scripts/ctx-eval/truth-all.sh [--out=<truth.json>] [extra args…]
#
# Needs (results/env.json): gopls on ~/go/bin, the jedi venv + the httpx venv, the hono clone's
# node_modules (tsserver), rust-analyzer in the corpus tools dir, zig 0.16.0 + zls 0.16.0 under
# <corpus>/tools/zig. Node 24 + tsx (workspace dev dependency) for truth-lsp.mjs.
set -euo pipefail
export PATH=$HOME/.nvm/versions/node/v24.16.0/bin:$HOME/go/bin:$HOME/.cargo/bin:/Users/lukasz/Repos/typecoding-ctx-corpus/tools/bin:$PATH
cd "$(dirname "$0")/../.."   # frontend/
node scripts/ctx-eval/truth.mjs --only=go "$@"
node scripts/ctx-eval/truth.mjs --only=python "$@"
node scripts/ctx-eval/truth-ts.mjs "$@"
node --import tsx scripts/ctx-eval/truth-lsp.mjs --only=rust "$@"
node --import tsx scripts/ctx-eval/truth-lsp.mjs --only=zig "$@"
