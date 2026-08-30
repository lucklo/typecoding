#!/usr/bin/env bash
# deps.sh — toolchain + dependency setup for the C/C++ intel extractor (ccintel).
#
#   deps.sh --requirements      print the system pre-steps per OS (libclang is an
#                               allowed system requirement: Xcode on macOS,
#                               apt.llvm.org clang-21 on Linux)
#   deps.sh toolchain           create $INTEL_TOOLS/cc/venv with the pinned
#                               clang python bindings, install the pinned cmake
#                               into $INTEL_TOOLS/cc/cmake (sha256 verified),
#                               probe libclang + the compiler, write
#                               $INTEL_TOOLS/cc/env.json
#   deps.sh clone <dir>         produce the compile database of one clone:
#                               cmake -DCMAKE_EXPORT_COMPILE_COMMANDS=ON into
#                               $INTEL_TOOLS/cc/work/<slug>/build (the clone is
#                               never written); non-CMake repos are reported
#   deps.sh env                 print the exports the extractor runs with
#
# Idempotent; Linux (x86_64 + aarch64) and macOS (arm64 + x86_64); no brew/apt
# inside (they are documented pre-steps only). Pins: tools.lock.json next to
# this script. Env overrides:
#   INTEL_TOOLS      tools dir. Resolved by lang/tools-dir.sh, the ONE rule this and
#                    lang/tools.ts share: $INTEL_TOOLS, else <repo>/../typecoding-ctx-corpus/tools
#                    if it exists, else the tools dir next to the corpus <repo>/codebase points
#                    at, else <repo>/.intel-tools
#   INTEL_CC_PYTHON  interpreter used to create the venv (default: python3)
#   INTEL_CC_CMAKE_ARGS  extra cmake arguments for `deps.sh clone`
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

lock_field() { # lock_field <tool> <field>
  awk -v tool="$1" -v field="$2" '
    /"tool":/ { cur = $0; sub(/.*"tool": *"/, "", cur); sub(/".*/, "", cur) }
    cur == tool && index($0, "\"" field "\":") { v = $0; sub(".*\"" field "\": *\"", "", v); sub(/".*/, "", v); print v; exit }
  ' "$LOCK"
}

lock_json() { # lock_json <tool> <field> [key]
  "${INTEL_CC_PYTHON:-python3}" -c '
import json,sys
rows=json.load(open(sys.argv[1]))
r=next((x for x in rows if x["tool"]==sys.argv[2]), None)
if r is None: sys.exit(3)
v=r.get(sys.argv[3]) if len(sys.argv)<5 else (r.get(sys.argv[3]) or {}).get(sys.argv[4])
if v is None: sys.exit(4)
sys.stdout.write(str(v))
' "$LOCK" "$@"
}

sha256() {
  if command -v sha256sum >/dev/null 2>&1; then sha256sum "$1" | awk '{print $1}'
  else shasum -a 256 "$1" | awk '{print $1}'; fi
}

BINDINGS_VERSION="$(lock_field clang-python version)"
CMAKE_VERSION="$(lock_field cmake version)"
TARGET="$OS-$ARCH"          # key of the urls/sha256 maps (hostOsArch() naming)
CC_DIR="$INTEL_TOOLS/cc"
VENV="$CC_DIR/venv"
WORK="$CC_DIR/work"
CMAKE_DIR="$CC_DIR/cmake"
# the macOS tarball is an app bundle, the Linux one a plain prefix
if [ "$OS" = darwin ]; then CMAKE_BIN="$CMAKE_DIR/CMake.app/Contents/bin/cmake"; else CMAKE_BIN="$CMAKE_DIR/bin/cmake"; fi
PY="${INTEL_CC_PYTHON:-python3}"

requirements() {
  cat <<EOF
C/C++ intel extractor — system requirements (pre-steps; everything else is installed by this script into \$INTEL_TOOLS/cc)
  linux (Ubuntu 24.04 / Debian 12; x86_64 or aarch64):
    apt-get install -y ca-certificates curl gnupg lsb-release python3 python3-venv make g++-13 libstdc++-13-dev   # NOT cmake: pinned by this script
    curl -fsSL https://apt.llvm.org/llvm.sh -o /tmp/llvm.sh && bash /tmp/llvm.sh 21     # adds the apt.llvm.org repo + clang-21, libclang-21-dev, lld-21 …
    apt-get install -y clang-21 libclang-21-dev clangd-21                                # clangd-21 = truth oracle only
    (libclang: /usr/lib/llvm-21/lib/libclang-21.so.1 — libclang.so.1 on distros that ship the unversioned SONAME; libstdc++ headers: /usr/include/c++/13; glibc 2.39)
  macOS (arm64 or x86_64):
    Xcode 26 (Apple clang 21.0.0, ships libclang.dylib + clangd) or the matching Command Line Tools
    python3 >= 3.12 (brew install python@3.13, or python.org)
  cmake:   NOT a system requirement — \`deps.sh toolchain\` installs the pinned cmake $CMAKE_VERSION into \$INTEL_TOOLS/cc/cmake (sha256 verified)
  TARGET (read this before running an ingest): a c/cpp sidecar describes the stdlib named by the
    cc-stdlib-table pin in tools.lock.json — ubuntu-24.04 / clang-21 / libstdc++-13 / glibc-2.39 — on every host.
    macOS supplies what the table has and reports the rest as skeletons; a LINUX host that is not that target
    (ubuntu-26.04 = libstdc++-15 / glibc-2.43) REFUSES: run the ingest in an ubuntu:24.04 container, or
    regenerate the table (INTEL_CC_WRITE_STDLIB_TABLE=…), re-pin it and re-ingest every c/cpp codebase.
    INTEL_CC_ALLOW_STDLIB_MISMATCH=1 downgrades the refusal to a warning (produces non-portable sidecars).
  network: once, for \`pip install clang==$BINDINGS_VERSION\` (~200 KB) and the cmake tarball (~50 MB); nothing per clone
  disk:    venv ~15 MB; compile databases < 1 MB per clone (cmake configure only, no build)
  per-repo build tools for the full corpus (README): scons (godot), bear (sqlite/valkey/nginx/tmux/jq), tcl (sqlite), dev headers (curl: libssl-dev zlib1g-dev; raylib: X11/GL; tmux: libevent/ncurses)
EOF
}

find_python() {
  if ! command -v "$PY" >/dev/null 2>&1; then
    echo "deps.sh: $PY not found (need python3 >= 3.12; set INTEL_CC_PYTHON)" >&2; exit 1
  fi
  "$PY" -c 'import sys; assert sys.version_info >= (3, 12), sys.version' || { echo "deps.sh: python >= 3.12 required" >&2; exit 1; }
}

# The compile database is an INPUT of the extractor, so its producer is pinned
# like every other tool: never the distro's cmake (Ubuntu 26.04 = 4.2.3,
# brew = 4.4.2 — both hard-error on `cmake_minimum_required(VERSION <3.5)`,
# which corpus repos still declare, and both emit a different database).
install_cmake() {
  if [ -x "$CMAKE_BIN" ] && "$CMAKE_BIN" --version 2>/dev/null | head -1 | grep -q "$CMAKE_VERSION"; then
    echo "cmake: $CMAKE_VERSION already at $CMAKE_BIN"; return
  fi
  url="$(lock_json cmake urls "$TARGET")" || { echo "deps.sh: no cmake url for $TARGET" >&2; exit 1; }
  want="$(lock_json cmake sha256 "$TARGET")" || { echo "deps.sh: no cmake sha256 for $TARGET" >&2; exit 1; }
  echo "cmake: downloading $url"
  tmp="$(mktemp -d "${TMPDIR:-/tmp}/cmake.XXXXXX")"
  curl -fsSL "$url" -o "$tmp/cmake.tar.gz"
  got="$(sha256 "$tmp/cmake.tar.gz")"
  if [ "$got" != "$want" ]; then
    echo "deps.sh: sha256 mismatch for $url: got $got want $want" >&2; rm -rf "$tmp"; exit 1
  fi
  rm -rf "$CMAKE_DIR"; mkdir -p "$CMAKE_DIR"
  tar -C "$CMAKE_DIR" --strip-components 1 -xzf "$tmp/cmake.tar.gz"
  rm -rf "$tmp"
  [ -x "$CMAKE_BIN" ] || { echo "deps.sh: $CMAKE_BIN missing after extracting $url" >&2; exit 1; }
  echo "cmake: installed $("$CMAKE_BIN" --version | head -1) at $CMAKE_BIN"
}

toolchain() {
  find_python
  mkdir -p "$CC_DIR" "$WORK"
  if [ -x "$VENV/bin/python" ] && "$VENV/bin/python" -c "import importlib.metadata as m, sys; sys.exit(0 if m.version('clang') == '$BINDINGS_VERSION' else 1)" 2>/dev/null; then
    echo "clang-python: $BINDINGS_VERSION already in $VENV"
  else
    echo "clang-python: creating $VENV with clang==$BINDINGS_VERSION"
    rm -rf "$VENV"
    "$PY" -m venv "$VENV"
    "$VENV/bin/python" -m pip install --quiet --disable-pip-version-check "clang==$BINDINGS_VERSION"
  fi
  install_cmake
  # probe: resolves libclang / compiler / sysroot / stdlib versions and writes env.json
  "$VENV/bin/python" "$HERE/ccintel.py" probe --write "$CC_DIR/env.json"
  echo "toolchain: $(cat "$CC_DIR/env.json" | "$VENV/bin/python" -c 'import json,sys; e=json.load(sys.stdin); print(e["tool"])')"
}

# Per-repo cmake options (the pilot repos + the CMake repos of the corpus that
# need a switch to include their tests/examples in the compile database).
cmake_args_for() {
  case "$1" in
    mimalloc) echo "-DMI_BUILD_TESTS=ON -DMI_BUILD_SHARED=OFF -DMI_BUILD_OBJECT=OFF -DMI_BUILD_STATIC=ON" ;;
    fmt) echo "-DFMT_TEST=ON -DFMT_DOC=OFF -DFMT_INSTALL=OFF" ;;
    libuv) echo "-DLIBUV_BUILD_TESTS=ON" ;;
    zstd) echo "-DZSTD_BUILD_TESTS=ON -DZSTD_BUILD_PROGRAMS=ON -DZSTD_BUILD_CONTRIB=ON" ;;
    raylib) echo "-DBUILD_EXAMPLES=ON" ;;
    curl) echo "-DBUILD_TESTING=ON" ;;
    nlohmann-json) echo "-DJSON_BuildTests=ON" ;;
    abseil-cpp) echo "-DABSL_BUILD_TESTING=ON -DABSL_USE_EXTERNAL_GOOGLETEST=OFF -DBUILD_TESTING=ON -DCMAKE_CXX_STANDARD=17" ;;
    leveldb) echo "-DLEVELDB_BUILD_TESTS=ON" ;;
    *) echo "-DBUILD_TESTING=ON" ;;
  esac
}

clone() {
  dir="${1:?clone dir}"
  dir="$(cd "$dir" && pwd)"
  slug="$(basename "$dir")"
  [ -x "$VENV/bin/python" ] || { echo "deps.sh: run 'deps.sh toolchain' first" >&2; exit 1; }
  [ -x "$CMAKE_BIN" ] || { echo "deps.sh: no pinned cmake at $CMAKE_BIN — run 'deps.sh toolchain' first (the host cmake is deliberately NOT used)" >&2; exit 1; }
  build="$WORK/$slug/build"
  if [ ! -f "$dir/CMakeLists.txt" ]; then
    case "$slug" in
      zstd) src="$dir/build/cmake" ;;
      *) echo "deps.sh: $slug has no CMakeLists.txt — compile database must come from Bear/scons (README §full corpus); ccintel will synthesise commands from the include dirs" >&2
         mkdir -p "$build"; echo "[]" > "$build/compile_commands.json"; exit 0 ;;
    esac
  else
    src="$dir"
  fi
  if [ -f "$build/compile_commands.json" ] && [ "$build/compile_commands.json" -nt "$src/CMakeLists.txt" ]; then
    echo "compdb: $build/compile_commands.json exists ($(grep -c '"file"' "$build/compile_commands.json") entries)"
    return
  fi
  rm -rf "$build"; mkdir -p "$build"
  cc_env=()
  if [ "$OS" = linux ]; then
    [ -x /usr/bin/clang-21 ] && cc_env=(CC=/usr/bin/clang-21 CXX=/usr/bin/clang++-21)
  fi
  # shellcheck disable=SC2046
  echo "compdb: $CMAKE_BIN -S $src -B $build $(cmake_args_for "$slug") ${INTEL_CC_CMAKE_ARGS:-}"
  # ${cc_env[@]+…}: bash 3.2 (the /bin/bash of a stock macOS ingest host) treats
  # "${empty[@]}" as unbound under `set -u` — the guard keeps the expansion empty.
  env ${cc_env[@]+"${cc_env[@]}"} "$CMAKE_BIN" -S "$src" -B "$build" -G "Unix Makefiles" -DCMAKE_EXPORT_COMPILE_COMMANDS=ON \
    -DCMAKE_BUILD_TYPE=Debug $(cmake_args_for "$slug") ${INTEL_CC_CMAKE_ARGS:-} > "$build/cmake.log" 2>&1 \
    || { echo "deps.sh: cmake configure failed — see $build/cmake.log" >&2; tail -20 "$build/cmake.log" >&2; exit 1; }
  # provenance: the compile database (hence what ccintel parses) depends on the
  # cmake that produced it; record it next to the database. It is the PINNED one.
  "$CMAKE_BIN" --version | head -1 > "$build/cmake-version.txt"
  echo "compdb: $(grep -c '"file"' "$build/compile_commands.json") entries in $build/compile_commands.json ($(cat "$build/cmake-version.txt"))"
}

env_print() {
  cat <<EOF
export INTEL_TOOLS="$INTEL_TOOLS"
export INTEL_CC_VENV="$VENV"
export INTEL_CC_WORK="$WORK"
EOF
}

case "${1:-}" in
  --requirements|requirements) requirements ;;
  toolchain) toolchain ;;
  clone) clone "${2:-}" ;;
  env) env_print ;;
  *) echo "usage: deps.sh --requirements | toolchain | clone <dir> | env" >&2; exit 1 ;;
esac
