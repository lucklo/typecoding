#!/usr/bin/env bash
# SPDX-License-Identifier: AGPL-3.0-only
# Python intel source set — toolchain + per-clone dependency setup (intel v3 §2).
#
#   deps.sh --requirements          print the (optional) system pre-steps per OS
#   deps.sh toolchain               install the pinned toolchain into $INTEL_TOOLS/python
#   deps.sh clone <abs clone path> [<slug>] [--constraints <file>]
#                                   create the per-repo venv ($INTEL_TOOLS/python/venvs/<slug>)
#                                   with the project installed (`pip install -e .[extras]`),
#                                   pinned by <file> when given / found under curation/python/<slug>/,
#                                   else captured to <clone>-constraints.txt next to the venv
#
# Everything is installed locally (never system-wide): a pinned CPython from
# python-build-standalone (so the stdlib that griffe reads and the `python3.13.15`
# version string in every sidecar are byte-identical on macOS and Linux), the scip
# CLI release binary, scip-python + pyright from npm (host node ≥ 20 on PATH), and a
# tools venv with griffe (structure) + jedi (truth). Idempotent: every step checks
# its marker before downloading. Pins live in tools.lock.json next to this file.
# $INTEL_TOOLS is resolved by lang/tools-dir.sh — the ONE rule this script and lang/tools.ts
# share; it used to default to an unchecked <checkout>/../typecoding-ctx-corpus/tools.
set -euo pipefail

HERE="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
# THE resolution rule, shared with lang/tools.ts (trust finding N3): one file,
# sourced here, so `deps.sh toolchain` installs where the extractor looks.
. "$HERE/../tools-dir.sh"
INTEL_TOOLS="$(intel_tools_dir "$(cd "$HERE/../../../../../.." && pwd)")"
export INTEL_TOOLS
PY_TOOLS="$INTEL_TOOLS/python"
PBS_TAG=20260825
PY_VERSION=3.13.15
SCIP_TAG=v0.9.0
SCIP_PYTHON_VERSION=0.6.6
PYRIGHT_VERSION=1.1.411
GRIFFE_VERSION=2.2.0
JEDI_VERSION=0.20.0
REPO_ROOT="$(cd "$HERE/../../../../../.." && pwd)"   # the worktree (curation/ lives here)

os="$(uname -s)"; arch="$(uname -m)"
case "$os/$arch" in
  Darwin/arm64)   PY_TRIPLE=aarch64-apple-darwin;     SCIP_ASSET=scip-darwin-arm64 ;;
  Darwin/x86_64)  PY_TRIPLE=x86_64-apple-darwin;      SCIP_ASSET=scip-darwin-amd64 ;;
  Linux/x86_64)   PY_TRIPLE=x86_64-unknown-linux-gnu; SCIP_ASSET=scip-linux-amd64 ;;
  Linux/aarch64|Linux/arm64) PY_TRIPLE=aarch64-unknown-linux-gnu; SCIP_ASSET=scip-linux-arm64 ;;
  *) echo "deps.sh: unsupported platform $os/$arch" >&2; exit 2 ;;
esac

# sha256 per asset (tools.lock.json carries the same values)
sha_of() {
  case "$1" in
    cpython-aarch64-apple-darwin)     echo 149038dd0c194c25d4616d7e42a35f67f2edee96412788f74115819b6a4c8548 ;;
    cpython-x86_64-apple-darwin)      echo d33d61f7f4982c94216e14a43599c75657b7d0839277fc72bc6dbac53e8229bc ;;
    cpython-x86_64-unknown-linux-gnu) echo 8af9a8214c71b2dd698005e39fab87aad02a994330508857da4e6d1ba7e6ddb6 ;;
    cpython-aarch64-unknown-linux-gnu) echo e5d0df1a6070a8614d808496e5ea28c727480e40ffcce1a94697a067f1690aa8 ;;
    scip-darwin-arm64) echo 3078af4c0a9e809089a0bba8befc618add950cf4e429e92c78392bb5d4c99c9a ;;
    scip-darwin-amd64) echo 39d8b16cafd6b331532d935c230c7a8f3d03d83d50fa972be3ab269f2d8267e8 ;;
    scip-linux-amd64)  echo fc2e7273e110be9f35924da1066000183791e8bfdb0391355de6eaaa070fec75 ;;
    scip-linux-arm64)  echo e97aaf597ab6a6b6fbb1bbc43993e6efb596284aaea9c3fa5b20d75186367c5e ;;
    *) echo "" ;;
  esac
}

sha256_file() {
  if command -v sha256sum >/dev/null 2>&1; then sha256sum "$1" | cut -d' ' -f1
  else shasum -a 256 "$1" | cut -d' ' -f1; fi
}

fetch() { # url dest sha
  local url="$1" dest="$2" want="$3"
  if [ -f "$dest" ] && [ "$(sha256_file "$dest")" = "$want" ]; then return 0; fi
  echo "deps.sh: downloading $url"
  curl -fsSL --retry 3 -o "$dest.part" "$url"
  local got; got="$(sha256_file "$dest.part")"
  if [ -n "$want" ] && [ "$got" != "$want" ]; then
    echo "deps.sh: sha256 mismatch for $url ($got != $want)" >&2; rm -f "$dest.part"; exit 3
  fi
  mv "$dest.part" "$dest"
}

PY_HOME="$PY_TOOLS/cpython-$PY_VERSION/python"
PYTHON="$PY_HOME/bin/python3"
TOOLS_VENV="$PY_TOOLS/venv"
NODE_PREFIX="$PY_TOOLS/npm"

requirements() {
  cat <<EOF
Python intel toolchain — system requirements (everything else is installed by 'deps.sh toolchain' under \$INTEL_TOOLS/python):
  both OSes: curl, tar, gzip; node >= 20 on PATH (scip-python + pyright are npm packages; host node 24 is used)
  macOS:     nothing else (python-build-standalone CPython $PY_VERSION, no Xcode needed)
  Linux:     glibc >= 2.17 (Ubuntu 24.04 ok), ca-certificates; x86_64 and aarch64 both supported
             apt example (optional, container): apt-get install -y curl ca-certificates tar gzip
  network:   GitHub releases (python-build-standalone $PBS_TAG, scip $SCIP_TAG), npm registry, PyPI (once; cached afterwards)
EOF
}

toolchain() {
  mkdir -p "$PY_TOOLS/dl" "$PY_TOOLS/bin"
  # 1. CPython (python-build-standalone, install_only_stripped)
  if [ ! -x "$PYTHON" ]; then
    local asset="cpython-$PY_VERSION+$PBS_TAG-$PY_TRIPLE-install_only_stripped.tar.gz"
    fetch "https://github.com/astral-sh/python-build-standalone/releases/download/$PBS_TAG/$asset" \
      "$PY_TOOLS/dl/$asset" "$(sha_of "cpython-$PY_TRIPLE")"
    rm -rf "$PY_TOOLS/cpython-$PY_VERSION"; mkdir -p "$PY_TOOLS/cpython-$PY_VERSION"
    tar -xzf "$PY_TOOLS/dl/$asset" -C "$PY_TOOLS/cpython-$PY_VERSION"
    rm -f "$PY_TOOLS/dl/$asset"
  fi
  "$PYTHON" -c 'import sys; assert sys.version_info[:3] == (3, 13, 15), sys.version'
  # 2. scip CLI (release binary)
  if [ ! -x "$PY_TOOLS/bin/scip" ] || ! "$PY_TOOLS/bin/scip" --version 2>/dev/null | grep -q "scip version $SCIP_TAG"; then
    fetch "https://github.com/scip-code/scip/releases/download/$SCIP_TAG/$SCIP_ASSET.tar.gz" \
      "$PY_TOOLS/dl/$SCIP_ASSET.tar.gz" "$(sha_of "$SCIP_ASSET")"
    tar -xzf "$PY_TOOLS/dl/$SCIP_ASSET.tar.gz" -C "$PY_TOOLS/bin" scip
    chmod +x "$PY_TOOLS/bin/scip"
    rm -f "$PY_TOOLS/dl/$SCIP_ASSET.tar.gz"
  fi
  # 3. scip-python + pyright (npm, exact versions, no scripts)
  command -v node >/dev/null 2>&1 || { echo "deps.sh: node >= 20 must be on PATH" >&2; exit 4; }
  if [ ! -x "$NODE_PREFIX/node_modules/.bin/scip-python" ] || [ ! -x "$NODE_PREFIX/node_modules/.bin/pyright-langserver" ] \
     || ! grep -q "\"version\": \"$SCIP_PYTHON_VERSION\"" "$NODE_PREFIX/node_modules/@sourcegraph/scip-python/package.json" 2>/dev/null \
     || ! grep -q "\"version\": \"$PYRIGHT_VERSION\"" "$NODE_PREFIX/node_modules/pyright/package.json" 2>/dev/null; then
    mkdir -p "$NODE_PREFIX"
    cat > "$NODE_PREFIX/package.json" <<EOF
{ "name": "typecode-intel-python-tools", "private": true,
  "dependencies": { "@sourcegraph/scip-python": "$SCIP_PYTHON_VERSION", "pyright": "$PYRIGHT_VERSION" } }
EOF
    ( cd "$NODE_PREFIX" && npm install --no-audit --no-fund --ignore-scripts --no-package-lock --loglevel=error )
  fi
  # 4. tools venv: griffe (structure), jedi (truth oracle) — exact pins, no extras
  if [ ! -x "$TOOLS_VENV/bin/python" ] || ! "$TOOLS_VENV/bin/python" -c "import importlib.metadata as m; assert m.version('griffelib')=='$GRIFFE_VERSION' and m.version('jedi')=='$JEDI_VERSION'" 2>/dev/null; then
    "$PYTHON" -m venv --clear "$TOOLS_VENV"
    "$TOOLS_VENV/bin/python" -m pip install -q --disable-pip-version-check \
      "griffe==$GRIFFE_VERSION" "griffelib==$GRIFFE_VERSION" "griffecli==$GRIFFE_VERSION" "colorama==0.4.6" \
      "jedi==$JEDI_VERSION" "parso==0.8.7"
  fi
  cat <<EOF
deps.sh: toolchain ready under $PY_TOOLS
  python:      $PYTHON ($("$PYTHON" --version 2>&1))
  scip:        $PY_TOOLS/bin/scip ($("$PY_TOOLS/bin/scip" --version | head -1))
  scip-python: $NODE_PREFIX/node_modules/.bin/scip-python ($SCIP_PYTHON_VERSION, typeshed $(cat "$NODE_PREFIX/node_modules/@sourcegraph/scip-python/dist/typeshed-fallback/commit.txt" 2>/dev/null | cut -c1-8))
  pyright:     $NODE_PREFIX/node_modules/.bin/pyright-langserver ($PYRIGHT_VERSION)
  tools venv:  $TOOLS_VENV (griffe $GRIFFE_VERSION, jedi $JEDI_VERSION)
EOF
}

# per-repo extras / env (the corpus repos that need them; default: plain `pip install -e .`)
extras_of() {
  case "$1" in
    httpx) echo "[brotli,cli,http2,socks,zstd]" ;;
    fastapi) echo "[all]" ;;
    *) echo "" ;;
  esac
}
env_of() {
  case "$1" in
    sqlalchemy) echo "DISABLE_SQLALCHEMY_CEXT=1" ;;
    *) echo "" ;;
  esac
}

clone() {
  local dir="${1:?absolute clone path}"; shift
  local slug="" constraints=""
  while [ $# -gt 0 ]; do
    case "$1" in
      --constraints) constraints="$2"; shift 2 ;;
      *) slug="$1"; shift ;;
    esac
  done
  [ -n "$slug" ] || slug="$(basename "$dir")"
  case "$dir" in /*) ;; *) echo "deps.sh clone: the clone path must be absolute" >&2; exit 2 ;; esac
  [ -x "$PYTHON" ] || { echo "deps.sh clone: run 'deps.sh toolchain' first" >&2; exit 4; }
  [ -n "$constraints" ] || { [ -f "$REPO_ROOT/curation/python/$slug/constraints.txt" ] && constraints="$REPO_ROOT/curation/python/$slug/constraints.txt"; } || true
  local venv="$PY_TOOLS/venvs/$slug"
  local extras; extras="$(extras_of "$slug")"
  local envs; envs="$(env_of "$slug")"
  local marker="$venv/.intel-installed"
  local want="$(git -C "$dir" rev-parse HEAD 2>/dev/null || echo nogit) $extras $(test -n "$constraints" && sha256_file "$constraints" || echo none)"
  if [ -f "$marker" ] && [ "$(cat "$marker")" = "$want" ]; then
    echo "deps.sh: venv up to date: $venv"; return 0
  fi
  "$PYTHON" -m venv --clear "$venv"
  "$venv/bin/python" -m pip install -q --disable-pip-version-check --upgrade "pip==26.2"
  local cargs=()
  [ -n "$constraints" ] && cargs=(-c "$constraints")
  # shellcheck disable=SC2086
  env $envs "$venv/bin/python" -m pip install -q --disable-pip-version-check "${cargs[@]}" -e "$dir$extras"
  if [ -z "$constraints" ]; then
    "$venv/bin/python" -m pip freeze --exclude-editable --disable-pip-version-check | grep -v -E '^(pip|setuptools|wheel)==' > "$PY_TOOLS/venvs/$slug-constraints.txt"
    echo "deps.sh: captured $PY_TOOLS/venvs/$slug-constraints.txt — store it as curation/python/$slug/constraints.txt for reproducible ingests"
  fi
  echo "$want" > "$marker"
  echo "deps.sh: venv ready: $venv ($("$venv/bin/python" -m pip list --disable-pip-version-check 2>/dev/null | wc -l | tr -d ' ') dists)"
}

case "${1:-}" in
  --requirements) requirements ;;
  toolchain) toolchain ;;
  clone) shift; clone "$@" ;;
  *) echo "usage: deps.sh --requirements | toolchain | clone <abs clone path> [<slug>] [--constraints <file>]" >&2; exit 2 ;;
esac
