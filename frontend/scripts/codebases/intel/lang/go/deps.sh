#!/usr/bin/env bash
# deps.sh — toolchain + dependency setup for the Go intel extractor (gointel).
#
#   deps.sh --requirements      print the (optional) system pre-steps per OS
#   deps.sh toolchain           install the pinned Go (official tarball, sha256
#                               verified) into $INTEL_TOOLS/go/<ver>/<os>-<arch>/go
#                               and build gointel into $INTEL_TOOLS/go/bin/<os>-<arch>/
#   deps.sh clone <dir>         download the modules of every go.mod in a clone
#                               (vendored modules: nothing to download) — the
#                               clone itself is never written (-modfile copy)
#   deps.sh oracle              install the pinned gopls (conformance suite
#                               only, never the ingest) into
#                               $INTEL_TOOLS/go/bin/<os>-<arch> — never
#                               system-wide, never $HOME/go/bin
#   deps.sh env                 print the exports the extractor runs with
#
# Idempotent; Linux (x86_64 + aarch64) and macOS (arm64 + x86_64); no brew/apt.
# Pins come from tools.lock.json next to this script. Env overrides:
#   INTEL_TOOLS   tools dir — resolved by lang/tools-dir.sh, the ONE rule shared with
#                 lang/tools.ts (env, else the sibling corpus tools dir, else the tools dir
#                 next to <repo>/codebase's target, else <repo>/.intel-tools)
#   GOMODCACHE    module cache (default $INTEL_TOOLS/go/modcache; a warm shared
#                 cache such as ~/go/pkg/mod is fine: no path reaches the output)
#   GOCACHE       build cache (default $INTEL_TOOLS/go/gocache)
set -euo pipefail

HERE="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
REPO="$(cd "$HERE/../../../../../.." && pwd)"
LOCK="$HERE/tools.lock.json"

# THE resolution rule, shared with lang/tools.ts (trust finding N3): one file,
# sourced here, so `deps.sh toolchain` installs where the extractor looks.
. "$HERE/../tools-dir.sh"
INTEL_TOOLS="$(intel_tools_dir "$REPO")"
export INTEL_TOOLS

case "$(uname -s)" in
  Linux) OS=linux ;;
  Darwin) OS=darwin ;;
  *) echo "deps.sh: unsupported OS $(uname -s)" >&2; exit 1 ;;
esac
case "$(uname -m)" in
  x86_64|amd64) ARCH=amd64 ;;
  aarch64|arm64) ARCH=arm64 ;;
  *) echo "deps.sh: unsupported arch $(uname -m)" >&2; exit 1 ;;
esac

# tools.lock.json is tiny; read it with the shell only (no jq/node needed)
lock_field() { # lock_field <tool> <field>   (first "<field>": after the tool's row starts)
  awk -v tool="$1" -v field="$2" '
    /"tool":/ { cur = $0; sub(/.*"tool": *"/, "", cur); sub(/".*/, "", cur) }
    cur == tool && index($0, "\"" field "\":") { v = $0; sub(".*\"" field "\": *\"", "", v); sub(/".*/, "", v); print v; exit }
  ' "$LOCK"
}
lock_sha() { lock_field "$1" "$2"; } # lock_sha <tool> <os-arch>: the sha256 map keys are unique per row

GO_VERSION="$(lock_field go version)"
GOINTEL_VERSION="$(lock_field gointel version)"
GOROOT_PIN="$INTEL_TOOLS/go/$GO_VERSION/$OS-$ARCH/go"
GOBIN_DIR="$INTEL_TOOLS/go/bin/$OS-$ARCH"
export GOMODCACHE="${GOMODCACHE:-$INTEL_TOOLS/go/modcache}"
export GOCACHE="${GOCACHE:-$INTEL_TOOLS/go/gocache}"
export GOTOOLCHAIN=local
unset GOROOT GOFLAGS

sha256() {
  if command -v sha256sum >/dev/null 2>&1; then sha256sum "$1" | awk '{print $1}'
  else shasum -a 256 "$1" | awk '{print $1}'; fi
}

requirements() {
  cat <<EOF
Go intel extractor — system requirements (optional pre-steps; everything else is installed by this script into \$INTEL_TOOLS)
  linux (Ubuntu 24.04 / Debian; x86_64 or aarch64):  apt-get install -y ca-certificates curl   (tar + gzip are in the base image)
  macOS (arm64 or x86_64):                           nothing (curl, tar, shasum ship with the OS)
  network: once, for the Go tarball (~70 MB), golang.org/x/tools (gointel build) and \`go mod download\` per clone
  disk:    ~260 MB Go toolchain + GOCACHE (bubbletea 90 MB, caddy ~1 GB) + GOMODCACHE (bubbletea 40 MB, caddy ~600 MB)
  no C toolchain: every pass runs with CGO_ENABLED=0 (cgo-only packages fall back to their !cgo variants or report a package error)
EOF
}

toolchain() {
  mkdir -p "$INTEL_TOOLS/go" "$GOBIN_DIR" "$GOMODCACHE" "$GOCACHE"
  if [ -x "$GOROOT_PIN/bin/go" ] && "$GOROOT_PIN/bin/go" version 2>/dev/null | grep -q " $GO_VERSION "; then
    echo "go: $GO_VERSION already at $GOROOT_PIN"
  else
    tarball="$GO_VERSION.$OS-$ARCH.tar.gz"
    want="$(lock_sha go "$OS-$ARCH")"
    [ -n "$want" ] || { echo "deps.sh: no sha256 for $OS-$ARCH in $LOCK" >&2; exit 1; }
    tmp="$(mktemp -d "${TMPDIR:-/tmp}/gotc.XXXXXX")"
    echo "go: downloading https://go.dev/dl/$tarball"
    curl -fsSL "https://go.dev/dl/$tarball" -o "$tmp/$tarball"
    got="$(sha256 "$tmp/$tarball")"
    if [ "$got" != "$want" ]; then
      echo "deps.sh: sha256 mismatch for $tarball: got $got want $want" >&2; rm -rf "$tmp"; exit 1
    fi
    rm -rf "$GOROOT_PIN"
    mkdir -p "$(dirname "$GOROOT_PIN")"
    tar -C "$(dirname "$GOROOT_PIN")" -xzf "$tmp/$tarball"
    rm -rf "$tmp"
    "$GOROOT_PIN/bin/go" version | grep -q " $GO_VERSION " || { echo "deps.sh: installed go is not $GO_VERSION" >&2; exit 1; }
    echo "go: installed $GO_VERSION at $GOROOT_PIN"
  fi
  export PATH="$GOROOT_PIN/bin:$PATH"
  if [ -x "$GOBIN_DIR/gointel" ] && [ "$("$GOBIN_DIR/gointel" -version 2>/dev/null)" = "gointel $GOINTEL_VERSION" ] \
     && [ "$GOBIN_DIR/gointel" -nt "$HERE/gointel/main.go" ] && [ "$GOBIN_DIR/gointel" -nt "$HERE/gointel/builtin.go" ]; then
    echo "gointel: $GOINTEL_VERSION already at $GOBIN_DIR/gointel"
  else
    echo "gointel: building $GOINTEL_VERSION (golang.org/x/tools pinned in gointel/go.mod)"
    ( cd "$HERE/gointel" && GOFLAGS=-mod=mod GOPROXY="${GOPROXY:-https://proxy.golang.org,direct}" go build -trimpath -o "$GOBIN_DIR/gointel" . )
    [ "$("$GOBIN_DIR/gointel" -version)" = "gointel $GOINTEL_VERSION" ] || { echo "deps.sh: built gointel is not $GOINTEL_VERSION" >&2; exit 1; }
    echo "gointel: built $GOBIN_DIR/gointel"
  fi
}

clone() {
  dir="${1:?clone dir}"
  dir="$(cd "$dir" && pwd)"
  [ -x "$GOROOT_PIN/bin/go" ] || { echo "deps.sh: run 'deps.sh toolchain' first" >&2; exit 1; }
  export PATH="$GOROOT_PIN/bin:$PATH"
  # every go.mod outside vendor/testdata/hidden dirs, shallowest first
  find "$dir" -name go.mod -not -path '*/vendor/*' -not -path '*/testdata/*' -not -path '*/.*' -not -path '*/_*' | sort | while read -r modfile; do
    mod="$(dirname "$modfile")"
    rel="${mod#"$dir"}"; rel="${rel#/}"; [ -n "$rel" ] || rel=.
    if [ -f "$mod/vendor/modules.txt" ]; then
      echo "deps: $rel is vendored (vendor/modules.txt) — nothing to download"
      continue
    fi
    tmp="$(mktemp -d "${TMPDIR:-/tmp}/gomod.XXXXXX")"
    cp "$mod/go.mod" "$tmp/go.mod"
    [ -f "$mod/go.sum" ] && cp "$mod/go.sum" "$tmp/go.sum"
    echo "deps: $rel — go mod download (modfile copy, clone untouched)"
    ( cd "$mod" && GOFLAGS="-mod=mod -modfile=$tmp/go.mod" GOPROXY="${GOPROXY:-https://proxy.golang.org,direct}" go mod download )
    rm -rf "$tmp"
  done
  echo "deps: done for $dir (GOMODCACHE=$GOMODCACHE)"
}

oracle() { # gopls for ctx-eval/truth.mjs; NOT needed to ingest a codebase
  [ -x "$GOROOT_PIN/bin/go" ] || { echo "deps.sh: run 'deps.sh toolchain' first" >&2; exit 1; }
  export PATH="$GOROOT_PIN/bin:$PATH"
  mkdir -p "$GOBIN_DIR"
  want="$(lock_field gopls version)"
  pin="$(lock_field gopls pin)"
  if [ -x "$GOBIN_DIR/gopls" ] && "$GOBIN_DIR/gopls" version 2>/dev/null | grep -q "$want"; then
    echo "gopls: $want already at $GOBIN_DIR/gopls"
    return
  fi
  echo "gopls: installing $pin into $GOBIN_DIR (oracle only)"
  # a throwaway module cache: gopls' own dependencies are not part of any
  # ingest and would otherwise sit in the shared $GOMODCACHE forever
  tmp="$(mktemp -d "${TMPDIR:-/tmp}/gopls.XXXXXX")"
  GOBIN="$GOBIN_DIR" GOMODCACHE="$tmp/mod" GOFLAGS=-mod=mod \
    GOPROXY="${GOPROXY:-https://proxy.golang.org,direct}" go install "$pin"
  chmod -R u+w "$tmp" 2>/dev/null || true
  rm -rf "$tmp"
  "$GOBIN_DIR/gopls" version | grep -q "$want" || { echo "deps.sh: installed gopls is not $want" >&2; exit 1; }
  echo "gopls: installed $GOBIN_DIR/gopls"
}

env_print() {
  cat <<EOF
export INTEL_TOOLS="$INTEL_TOOLS"
export PATH="$GOROOT_PIN/bin:$GOBIN_DIR:\$PATH"
export GOTOOLCHAIN=local GOPROXY=off CGO_ENABLED=0
export GOMODCACHE="$GOMODCACHE"
export GOCACHE="$GOCACHE"
unset GOROOT GOFLAGS
EOF
}

case "${1:-}" in
  --requirements|requirements) requirements ;;
  toolchain) toolchain ;;
  clone) clone "${2:-}" ;;
  oracle|gopls) oracle ;;
  env) env_print ;;
  *) echo "usage: deps.sh --requirements | toolchain | clone <dir> | oracle | env" >&2; exit 1 ;;
esac
