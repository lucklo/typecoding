#!/usr/bin/env bash
# deps.sh — toolchain + dependency setup for the C/C++ intel extractor (ccintel).
#
#   deps.sh --requirements      print the system pre-steps per OS (libclang is an
#                               allowed system requirement: Xcode on macOS,
#                               apt.llvm.org clang-21 on Linux)
#   deps.sh toolchain           create $INTEL_TOOLS/cc/venv with the pinned
#                               clang python bindings, probe libclang + the
#                               compiler, write $INTEL_TOOLS/cc/env.json
#   deps.sh clone <dir>         produce the compile database of one clone:
#                               cmake -DCMAKE_EXPORT_COMPILE_COMMANDS=ON into
#                               $INTEL_TOOLS/cc/work/<slug>/build (the clone is
#                               never written); non-CMake repos are reported
#   deps.sh env                 print the exports the extractor runs with
#
# Idempotent; Linux (x86_64 + aarch64) and macOS (arm64 + x86_64); no brew/apt
# inside (they are documented pre-steps only). Pins: tools.lock.json next to
# this script. Env overrides:
#   INTEL_TOOLS      tools dir (default: <repo>/../typecoding-ctx-corpus/tools if it
#                    exists, else <repo>/.intel-tools — same rule as lang/tools.ts)
#   INTEL_CC_PYTHON  interpreter used to create the venv (default: python3)
#   INTEL_CC_CMAKE_ARGS  extra cmake arguments for `deps.sh clone`
set -euo pipefail

HERE="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
REPO="$(cd "$HERE/../../../../../.." && pwd)"
LOCK="$HERE/tools.lock.json"

if [ -z "${INTEL_TOOLS:-}" ]; then
  if [ -d "$REPO/../typecoding-ctx-corpus/tools" ]; then
    INTEL_TOOLS="$(cd "$REPO/../typecoding-ctx-corpus/tools" && pwd)"
  else
    INTEL_TOOLS="$REPO/.intel-tools"
  fi
fi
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

BINDINGS_VERSION="$(lock_field clang-python version)"
CC_DIR="$INTEL_TOOLS/cc"
VENV="$CC_DIR/venv"
WORK="$CC_DIR/work"
PY="${INTEL_CC_PYTHON:-python3}"

requirements() {
  cat <<EOF
C/C++ intel extractor — system requirements (pre-steps; everything else is installed by this script into \$INTEL_TOOLS/cc)
  linux (Ubuntu 24.04 / Debian 12; x86_64 or aarch64):
    apt-get install -y ca-certificates curl gnupg lsb-release python3 python3-venv cmake make g++-13 libstdc++-13-dev
    curl -fsSL https://apt.llvm.org/llvm.sh -o /tmp/llvm.sh && bash /tmp/llvm.sh 21     # adds the apt.llvm.org repo + clang-21, libclang-21-dev, lld-21 …
    apt-get install -y clang-21 libclang-21-dev clangd-21                                # clangd-21 = truth oracle only
    (libclang: /usr/lib/llvm-21/lib/libclang-21.so.1 — libclang.so.1 on distros that ship the unversioned SONAME; libstdc++ headers: /usr/include/c++/13; glibc 2.39)
  macOS (arm64 or x86_64):
    Xcode 26 (Apple clang 21.0.0, ships libclang.dylib + clangd) or the matching Command Line Tools
    cmake >= 3.20 (brew install cmake, or cmake.org)
    python3 >= 3.12 (brew install python@3.13, or python.org)
  network: once, for \`pip install clang==$BINDINGS_VERSION\` (~200 KB); nothing per clone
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
  echo "compdb: cmake -S $src -B $build $(cmake_args_for "$slug") ${INTEL_CC_CMAKE_ARGS:-}"
  # ${cc_env[@]+…}: bash 3.2 (the /bin/bash of a stock macOS ingest host) treats
  # "${empty[@]}" as unbound under `set -u` — the guard keeps the expansion empty.
  env ${cc_env[@]+"${cc_env[@]}"} cmake -S "$src" -B "$build" -G "Unix Makefiles" -DCMAKE_EXPORT_COMPILE_COMMANDS=ON \
    -DCMAKE_BUILD_TYPE=Debug $(cmake_args_for "$slug") ${INTEL_CC_CMAKE_ARGS:-} > "$build/cmake.log" 2>&1 \
    || { echo "deps.sh: cmake configure failed — see $build/cmake.log" >&2; tail -20 "$build/cmake.log" >&2; exit 1; }
  # provenance: the compile database (hence what ccintel parses) depends on the
  # host cmake; record which one produced it next to the database.
  cmake --version | head -1 > "$build/cmake-version.txt"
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
