#!/usr/bin/env bash
# SPDX-License-Identifier: AGPL-3.0-only
#
# Dependency setup for the tree-sitter FALLBACK intel tier (all 13 languages).
#
# The fallback tier deliberately has NO language toolchain: it is Node plus the
# tree-sitter grammar WASMs that the tokenizer already ships, so `deps.sh
# toolchain` only verifies that those exist, and `deps.sh clone <path>`
# verifies the clone is readable. Nothing is downloaded per language and
# nothing is installed system-wide; that is the whole point of this tier —
# it must work when the precise tier's toolchain does not.
#
#   deps.sh --requirements   what each OS needs (nothing but node)
#
# INTEL_FALLBACK_HERMETIC=1 additionally disables the go/python/zig stdlib
# lookups, making all 13 languages byte-identical on any host (see README.md).
#   deps.sh toolchain        verify node + grammar assets (idempotent)
#   deps.sh clone <path>     verify a clone can be indexed (no install)
set -euo pipefail

HERE="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
FRONTEND="$(cd "$HERE/../../../../.." && pwd)"
CODEBASES="$FRONTEND/scripts/codebases"
NODE_MIN=22

usage() { sed -n '3,14p' "${BASH_SOURCE[0]}"; }

requirements() {
  case "$(uname -s)" in
    Linux)  echo "linux: node >= ${NODE_MIN} (nodejs.org tarball, x86_64 or aarch64); no compiler, no language runtime, no root" ;;
    Darwin) echo "macos: node >= ${NODE_MIN} (nvm or the darwin tarball); no Xcode, no language runtime" ;;
    *)      echo "unsupported OS $(uname -s): node >= ${NODE_MIN} is the only requirement" ;;
  esac
  echo "both: pnpm install --frozen-lockfile in the repo root (grammar packages come from pnpm-lock.yaml)"
  echo "optional, 3 languages only: go / python3 / zig on PATH make go, python and zig index their"
  echo "  stdlib SOURCE. They are NOT required and NOT installed here -- absent is a supported state."
  echo "  They DO change the sidecar bytes, so they are stamped into the sidecar tool string;"
  echo "  export INTEL_FALLBACK_HERMETIC=1 to skip the lookup and get host-independent bytes on all 13."
}

toolchain() {
  command -v node >/dev/null 2>&1 || { echo "deps.sh: node not on PATH" >&2; exit 1; }
  local major
  major="$(node -p 'process.versions.node.split(".")[0]')"
  [ "$major" -ge "$NODE_MIN" ] || { echo "deps.sh: node $major < $NODE_MIN" >&2; exit 1; }
  local missing=0
  for w in "$CODEBASES/wasm/swift.wasm" "$CODEBASES/wasm/kotlin.wasm" "$CODEBASES/wasm/zig.wasm"; do
    [ -f "$w" ] || { echo "deps.sh: missing vendored grammar $w" >&2; missing=1; }
  done
  for p in tree-sitter-c tree-sitter-cpp tree-sitter-c-sharp tree-sitter-go tree-sitter-java \
           tree-sitter-javascript tree-sitter-typescript tree-sitter-php tree-sitter-python \
           tree-sitter-rust tree-sitter-kotlin tree-sitter-swift web-tree-sitter; do
    [ -d "$FRONTEND/node_modules/$p" ] || { echo "deps.sh: missing $p (run pnpm install --frozen-lockfile)" >&2; missing=1; }
  done
  [ "$missing" -eq 0 ] || exit 1
  echo "fallback toolchain ok: node $(node -p 'process.versions.node'), 12 npm grammars + 3 vendored wasm"
}

clone() {
  local dir="${1:-}"
  [ -n "$dir" ] || { echo "deps.sh clone <path>" >&2; exit 1; }
  [ -d "$dir" ] || { echo "deps.sh: clone $dir not found" >&2; exit 1; }
  # the fallback tier reads SOURCE only: no package manager, no build, no
  # network. A clone with nothing installed indexes exactly the same.
  echo "clone ok: $dir ($(find "$dir" -type f | wc -l | tr -d ' ') files, no dependency install needed)"
}

case "${1:-}" in
  --requirements) requirements ;;
  toolchain)      toolchain ;;
  clone)          shift; clone "$@" ;;
  *)              usage; exit 1 ;;
esac
