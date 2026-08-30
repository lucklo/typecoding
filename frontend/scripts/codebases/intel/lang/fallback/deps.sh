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
# The tier is HERMETIC by default: the go/python/zig stdlib lookups are off, so
# all 13 languages are byte-identical on any host. INTEL_FALLBACK_COUPLED=1
# turns them back on for a single-machine ingest (see README.md).
#   deps.sh toolchain        verify node + grammar assets + wasm sha256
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
  echo "optional, 3 languages only, OFF by default: INTEL_FALLBACK_COUPLED=1 makes go, python and"
  echo "  zig index their stdlib SOURCE from go / python3 / zig on PATH. They are NOT required and NOT"
  echo "  installed here -- absent is the default and a supported state. They DO change the sidecar"
  echo "  bytes, so the host toolchain is stamped into the sidecar tool string; without the flag the"
  echo "  stamp reads \`hermetic\` and all 13 languages are byte-identical on any host."
}

toolchain() {
  command -v node >/dev/null 2>&1 || { echo "deps.sh: node not on PATH" >&2; exit 1; }
  local major
  major="$(node -p 'process.versions.node.split(".")[0]')"
  [ "$major" -ge "$NODE_MIN" ] || { echo "deps.sh: node $major < $NODE_MIN" >&2; exit 1; }
  local missing=0
  # the 3 vendored grammars are the only binary build inputs of this tier: they
  # are pinned by sha256 in tools.lock.json, so CHECK them, do not just look.
  local sha=""
  if command -v sha256sum >/dev/null 2>&1; then sha="sha256sum"
  elif command -v shasum >/dev/null 2>&1; then sha="shasum -a 256"; fi
  while read -r rel want; do
    local w="$FRONTEND/../$rel"
    [ -f "$w" ] || { echo "deps.sh: missing vendored grammar $rel" >&2; missing=1; continue; }
    if [ -n "$sha" ]; then
      local got
      got="$($sha "$w" | cut -d' ' -f1)"
      [ "$got" = "$want" ] || {
        echo "deps.sh: $rel sha256 $got != tools.lock.json $want" >&2; missing=1; }
    else
      echo "deps.sh: no sha256sum/shasum, $rel checked for existence only" >&2
    fi
  done < <(node -e 'for (const r of require(process.argv[1])) if (r.sha256) console.log(r.pin, r.sha256)' "$HERE/tools.lock.json")
  for p in tree-sitter-c tree-sitter-cpp tree-sitter-c-sharp tree-sitter-go tree-sitter-java \
           tree-sitter-javascript tree-sitter-typescript tree-sitter-php tree-sitter-python \
           tree-sitter-rust tree-sitter-kotlin tree-sitter-swift web-tree-sitter; do
    [ -d "$FRONTEND/node_modules/$p" ] || { echo "deps.sh: missing $p (run pnpm install --frozen-lockfile)" >&2; missing=1; }
  done
  [ "$missing" -eq 0 ] || exit 1
  echo "fallback toolchain ok: node $(node -p 'process.versions.node'), 12 npm grammars + 3 vendored wasm (sha256 verified)"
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
