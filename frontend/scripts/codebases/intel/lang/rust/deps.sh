#!/usr/bin/env bash
# deps.sh — toolchain + per-clone dependency setup for the Rust intel source set.
#
#   deps.sh --requirements          print the (optional) system packages per OS
#   deps.sh toolchain               install the pinned nightly + components + std JSON into $INTEL_TOOLS/rust (idempotent)
#   deps.sh clone <clone-dir> [slug] prepare one clone: work copy, curated Cargo.lock, cargo fetch/vendor (network once)
#   deps.sh probe                   print what rustintel would record in `tool`
#
# Pins come from tools.lock.json next to this script. Linux (x86_64 + aarch64)
# and macOS (arm64 + x86_64) are handled by rustup's own target detection; the
# analysis target is ALWAYS x86_64-unknown-linux-gnu (its rust-std is added on
# other hosts so `cargo check/doc --target` works without linking).
#
# Env: INTEL_TOOLS (shared tools dir; no longer REQUIRED — lang/tools-dir.sh resolves it by the
#      ONE rule this script and lang/tools.ts share),
#      RUSTUP_HOME / CARGO_HOME (default $INTEL_TOOLS/rust/{rustup,cargo}; set both
#      to reuse a host rustup), INTEL_CACHE_DIR (work copies, default
#      <repo>/frontend/.cache/intel).
set -euo pipefail

HERE=$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)
REPO_ROOT=$(cd "$HERE/../../../../../.." && pwd)
# THE resolution rule, shared with lang/tools.ts (trust finding N3): one file,
# sourced here, so `deps.sh toolchain` installs where the extractor looks.
. "$HERE/../tools-dir.sh"
INTEL_TOOLS="$(intel_tools_dir "$REPO_ROOT")"
export INTEL_TOOLS
LOCK="$HERE/tools.lock.json"
NODE=${NODE:-node}

need() { command -v "$1" >/dev/null 2>&1 || { echo "deps.sh: missing required command '$1'" >&2; exit 2; }; }

lock_field() { # lock_field <tool> <field>
  "$NODE" -e 'const l=require(process.argv[1]);const r=l.find(x=>x.tool===process.argv[2]);if(!r){process.exit(3)};const v=r[process.argv[3]];process.stdout.write(typeof v==="string"?v:JSON.stringify(v))' "$LOCK" "$1" "$2"
}

OS=$(uname -s)
case "$OS" in
  Linux) HOST_OS=linux ;;
  Darwin) HOST_OS=macos ;;
  *) echo "deps.sh: unsupported OS $OS" >&2; exit 2 ;;
esac

EXPECT_RUSTUP=$(lock_field rustup version)
TOOLCHAIN=$(lock_field rust-toolchain version)
EXPECT_RUSTC=$(lock_field rust-toolchain pin)
DOCS_VER=$(lock_field rust-docs-json version)
DOCS_URL=$(lock_field rust-docs-json pin)
DOCS_SHA=$(lock_field rust-docs-json sha256)
CANONICAL_TARGET=x86_64-unknown-linux-gnu

requirements() {
  cat <<EOF
Rust intel source set — system requirements (everything else is installed by this script into \$INTEL_TOOLS/rust)
  linux (x86_64, aarch64): curl, xz-utils (tar -J), ca-certificates, a C compiler for crates with build scripts
      apt-get install -y curl xz-utils ca-certificates build-essential pkg-config
      optional per repo (bevy/nushell/qdrant/uv/zellij): cmake libssl-dev libsqlite3-dev libclang-dev libasound2-dev libudev-dev libx11-dev libxkbcommon-dev libwayland-dev
      (a cross C toolchain is NOT needed: crates whose build script compiles native code for the
       canonical target are excluded from the rustdoc set on EVERY host, so the output is the same
       on x86_64 and aarch64 — see rustintel.ts nativeBuildExclusions)
  macos (arm64, x86_64): Xcode Command Line Tools (cc), curl, tar with xz support (system tar has it)
      C build scripts that must cross-compile for the canonical target (e.g. ripgrep's pcre2-sys) fail here
      (cargo doc --keep-going); those crates — and the crates that depend on them — are dropped from the
      rustdoc set on EVERY host and keep rust-analyzer's string signatures, so macOS, aarch64 Linux and
      x86_64 Linux emit the same bytes.
  node 24 (host) for the extractor; network once per clone for \`cargo fetch\`.
EOF
}

toolchain() {
  need curl; need tar
  : "${INTEL_TOOLS:?set INTEL_TOOLS to the shared tools dir (e.g. ~/Repos/typecoding-ctx-corpus/tools)}"
  export RUSTUP_HOME=${RUSTUP_HOME:-$INTEL_TOOLS/rust/rustup}
  export CARGO_HOME=${CARGO_HOME:-$INTEL_TOOLS/rust/cargo}
  mkdir -p "$RUSTUP_HOME" "$CARGO_HOME" "$INTEL_TOOLS/rust"
  if [ ! -x "$CARGO_HOME/bin/rustup" ] && ! command -v rustup >/dev/null 2>&1; then
    echo "deps.sh: installing rustup into $CARGO_HOME (no PATH changes)"
    curl -sSf https://sh.rustup.rs | sh -s -- -y --no-modify-path --default-toolchain none --profile minimal
  fi
  RUSTUP=$CARGO_HOME/bin/rustup
  if [ ! -x "$RUSTUP" ]; then
    RUSTUP=$(command -v rustup || true)
    [ -n "$RUSTUP" ] || { echo "deps.sh: rustup not found in $CARGO_HOME/bin nor on PATH after install" >&2; exit 4; }
  fi
  RUSTUP_V=$("$RUSTUP" --version 2>/dev/null | head -1)
  case "$RUSTUP_V" in
    "rustup $EXPECT_RUSTUP"*) ;;
    *) echo "deps.sh: WARNING rustup is '$RUSTUP_V', tools.lock.json pins $EXPECT_RUSTUP (the toolchain itself is pinned and verified below, so this is not fatal)" >&2 ;;
  esac
  echo "deps.sh: rustup = $RUSTUP ($RUSTUP_V); host OS $HOST_OS; RUSTUP_HOME=$RUSTUP_HOME CARGO_HOME=$CARGO_HOME"
  if ! "$RUSTUP" run "$TOOLCHAIN" rustc --version >/dev/null 2>&1; then
    "$RUSTUP" toolchain install "$TOOLCHAIN" --profile minimal --component rust-src,rust-docs-json,rust-analyzer
  else
    "$RUSTUP" component add rust-src rust-docs-json rust-analyzer --toolchain "$TOOLCHAIN" >/dev/null
  fi
  HOST=$("$RUSTUP" run "$TOOLCHAIN" rustc -vV | sed -n 's/^host: //p')
  if [ "$HOST" != "$CANONICAL_TARGET" ]; then
    "$RUSTUP" target add "$CANONICAL_TARGET" --toolchain "$TOOLCHAIN" >/dev/null
  fi
  GOT=$("$RUSTUP" run "$TOOLCHAIN" rustc --version)
  if [ "$GOT" != "$EXPECT_RUSTC" ]; then
    echo "deps.sh: toolchain $TOOLCHAIN is '$GOT', tools.lock.json expects '$EXPECT_RUSTC'" >&2; exit 4
  fi
  # std/core/alloc rustdoc JSON of the canonical target (same bytes on every host)
  DOCS_DIR=$INTEL_TOOLS/rust/rust-docs-json/$DOCS_VER
  if [ ! -s "$DOCS_DIR/std.json" ]; then
    mkdir -p "$DOCS_DIR"
    TMP=$(mktemp -d)
    echo "deps.sh: downloading $DOCS_URL"
    curl -sSL -o "$TMP/docs.tar.xz" "$DOCS_URL"
    GOTSHA=$( (command -v sha256sum >/dev/null && sha256sum "$TMP/docs.tar.xz" || shasum -a 256 "$TMP/docs.tar.xz") | cut -d' ' -f1)
    if [ "$GOTSHA" != "$DOCS_SHA" ]; then echo "deps.sh: sha256 mismatch for rust-docs-json ($GOTSHA != $DOCS_SHA)" >&2; rm -rf "$TMP"; exit 4; fi
    tar -xJf "$TMP/docs.tar.xz" --strip-components=6 -C "$DOCS_DIR" 'rust-docs-json-nightly-x86_64-unknown-linux-gnu/rust-docs-json-preview/share/doc/rust/json'
    rm -rf "$TMP"
  fi
  echo "deps.sh: toolchain OK — $GOT, host $HOST, analysis target $CANONICAL_TARGET, std JSON $DOCS_DIR"
  echo "export RUSTUP_HOME=$RUSTUP_HOME CARGO_HOME=$CARGO_HOME INTEL_TOOLS=$INTEL_TOOLS"
}

clone() {
  local dir=${1:?clone dir}; local slug=${2:-$(basename "$dir")}
  : "${INTEL_TOOLS:?set INTEL_TOOLS}"
  export RUSTUP_HOME=${RUSTUP_HOME:-$INTEL_TOOLS/rust/rustup}
  export CARGO_HOME=${CARGO_HOME:-$INTEL_TOOLS/rust/cargo}
  RUSTUP=$CARGO_HOME/bin/rustup; [ -x "$RUSTUP" ] || RUSTUP=$(command -v rustup)
  export RUSTUP_TOOLCHAIN=$TOOLCHAIN CARGO_TERM_COLOR=never
  local cache=${INTEL_CACHE_DIR:-$REPO_ROOT/frontend/.cache/intel}
  local work=$cache/rust/work/$slug/src
  mkdir -p "$work"
  # work copy (the clone is never written to); vendor/target/.cargo survive re-runs
  if command -v rsync >/dev/null 2>&1; then
    rsync -a --delete --exclude .git --exclude target --exclude vendor --exclude .cargo --exclude index.scip "$dir/" "$work/"
  else
    find "$work" -mindepth 1 -maxdepth 1 ! -name vendor ! -name target ! -name .cargo -exec rm -rf {} +
    (cd "$dir" && tar --exclude=.git --exclude=target --exclude=vendor --exclude=.cargo -cf - .) | (cd "$work" && tar -xf -)
  fi
  if [ ! -f "$work/Cargo.lock" ]; then
    if [ -f "$REPO_ROOT/curation/rust/$slug/Cargo.lock" ]; then
      cp "$REPO_ROOT/curation/rust/$slug/Cargo.lock" "$work/Cargo.lock"
      echo "deps.sh: $slug has no Cargo.lock — using curation/rust/$slug/Cargo.lock"
    else
      echo "deps.sh: $slug has no Cargo.lock and no curation/rust/$slug/Cargo.lock; generate one with: cargo +$TOOLCHAIN generate-lockfile (in a copy) and commit it" >&2; exit 5
    fi
  fi
  ( cd "$work" && "$RUSTUP" run "$TOOLCHAIN" cargo fetch --locked )
  mkdir -p "$work/.cargo"
  ( cd "$work" && "$RUSTUP" run "$TOOLCHAIN" cargo vendor --locked vendor > "$work/.cargo/config.toml" )
  echo "deps.sh: clone OK — work copy $work, $(ls "$work/vendor" | wc -l | tr -d ' ') vendored crate(s)"
}

probe() {
  : "${INTEL_TOOLS:?set INTEL_TOOLS}"
  export RUSTUP_HOME=${RUSTUP_HOME:-$INTEL_TOOLS/rust/rustup}
  export CARGO_HOME=${CARGO_HOME:-$INTEL_TOOLS/rust/cargo}
  export PATH=$CARGO_HOME/bin:$PATH
  ( cd "$REPO_ROOT/frontend" && "$NODE" --import tsx scripts/codebases/intel/lang/rust/rustintel.ts probe )
}

case "${1:-}" in
  --requirements) requirements ;;
  toolchain) toolchain ;;
  clone) shift; clone "$@" ;;
  probe) probe ;;
  *) echo "usage: deps.sh --requirements | toolchain | clone <dir> [slug] | probe" >&2; exit 2 ;;
esac
