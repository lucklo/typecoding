#!/usr/bin/env bash
# deps.sh — toolchain + dependency setup for the Swift intel extractor (swiftintel).
#
#   deps.sh --requirements      print the system pre-steps per OS (Xcode / apt packages)
#   deps.sh toolchain           macOS: verify the Xcode toolchain is the pinned Swift
#                               (tools.lock.json) and record its bin dir; Linux: download
#                               the pinned swift.org tarball into $INTEL_TOOLS/swift/<name>/
#                               (x86_64 and aarch64). Writes $INTEL_TOOLS/swift/toolchain.env.
#   deps.sh clone <dir> [<curation dir>]
#                               resolve + build ONE clone with its dependencies and tests
#                               (`swift package resolve` honouring an archived
#                               Package.resolved from <curation dir>, then
#                               `swift build --build-tests`), archive Package.resolved
#                               into <curation dir> when the repo does not commit one.
#   deps.sh env                 print the exports the extractor runs with
#
# Idempotent; Linux (x86_64 + aarch64, Ubuntu 24.04) and macOS (arm64 + x86_64);
# never installs anything system-wide (no brew/apt here — see --requirements).
# Pins come from tools.lock.json next to this script. Env overrides:
#   INTEL_TOOLS   tools dir — resolved by lang/tools-dir.sh, the ONE rule shared with
#                 lang/tools.ts (env, else the sibling corpus tools dir, else the tools dir
#                 next to <repo>/codebase's target, else <repo>/.intel-tools)
#   SWIFT_TOOLCHAIN_BIN  override the toolchain bin dir (skips discovery)
set -euo pipefail

HERE="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
REPO="$(cd "$HERE/../../../../../.." && pwd)"
LOCK="$HERE/tools.lock.json"

# THE resolution rule, shared with lang/tools.ts (trust finding N3): one file,
# sourced here, so `deps.sh toolchain` installs where the extractor looks.
. "$HERE/../tools-dir.sh"
INTEL_TOOLS="$(intel_tools_dir "$REPO")"
export INTEL_TOOLS
SWIFT_DIR="$INTEL_TOOLS/swift"
ENV_FILE="$SWIFT_DIR/toolchain.env"

case "$(uname -s)" in
  Linux) OS=linux ;;
  Darwin) OS=darwin ;;
  *) echo "deps.sh: unsupported OS $(uname -s)" >&2; exit 1 ;;
esac
case "$(uname -m)" in
  x86_64|amd64) ARCH=x86_64 ;;
  aarch64|arm64) ARCH=aarch64 ;;
  *) echo "deps.sh: unsupported arch $(uname -m)" >&2; exit 1 ;;
esac

# tools.lock.json is tiny; read it with the shell only (no jq/node needed)
lock_field() { # lock_field <tool> <field>
  awk -v tool="$1" -v field="$2" '
    /"tool":/ { cur = $0; sub(/.*"tool": *"/, "", cur); sub(/".*/, "", cur) }
    cur == tool && index($0, "\"" field "\":") { v = $0; sub(".*\"" field "\": *\"", "", v); sub(/".*/, "", v); print v; exit }
  ' "$LOCK"
}
SWIFT_VERSION="$(lock_field swift version)"           # 6.3.3
SWIFT_RELEASE="swift-${SWIFT_VERSION}-RELEASE"
if [ "$ARCH" = x86_64 ]; then
  LINUX_TARBALL="${SWIFT_RELEASE}-ubuntu24.04.tar.gz"
  LINUX_URL="https://download.swift.org/swift-${SWIFT_VERSION}-release/ubuntu2404/${SWIFT_RELEASE}/${LINUX_TARBALL}"
  LINUX_DIR="$SWIFT_DIR/${SWIFT_RELEASE}-ubuntu24.04"
else
  LINUX_TARBALL="${SWIFT_RELEASE}-ubuntu24.04-aarch64.tar.gz"
  LINUX_URL="https://download.swift.org/swift-${SWIFT_VERSION}-release/ubuntu2404-aarch64/${SWIFT_RELEASE}/${LINUX_TARBALL}"
  LINUX_DIR="$SWIFT_DIR/${SWIFT_RELEASE}-ubuntu24.04-aarch64"
fi

requirements() {
  cat <<EOF
Swift intel extractor — system requirements (the toolchain itself is a system requirement on macOS; on Linux it is downloaded into \$INTEL_TOOLS)
  macOS (arm64 or x86_64): Xcode 26.6 (17F113) selected (\`sudo xcode-select -s /Applications/Xcode.app\`) — ships Apple Swift ${SWIFT_VERSION}, sourcekit-lsp, swift-symbolgraph-extract, the macOS SDK + XCTest overlay
  linux (Ubuntu 24.04, x86_64 or aarch64): swift.org runtime packages for the ${SWIFT_RELEASE} tarball —
      apt-get install -y binutils git gnupg2 libc6-dev libcurl4-openssl-dev libedit2 libgcc-13-dev libncurses-dev libpython3-dev libsqlite3-0 libstdc++-13-dev libxml2-dev libz3-dev pkg-config tzdata unzip zlib1g-dev ca-certificates curl
      (GRDB additionally needs libsqlite3-dev; SnapKit/Kingfisher/Rectangle need UIKit/AppKit and cannot build on Linux → fallback tier)
  node 24.16.0 on PATH (host script runtime; nvm or the official tarball)
  network: once, for the Linux tarball (${LINUX_URL}, ~1.05 GB) and \`swift package resolve\` per clone
  disk: Linux toolchain ~2 GB installed; per clone .build 200 MB–1 GB (+ symbol-graph cache ~60 MB per toolchain under \$INTEL_TOOLS/swift/symbolgraphs)
EOF
}

toolchain() {
  mkdir -p "$SWIFT_DIR"
  local bin
  if [ -n "${SWIFT_TOOLCHAIN_BIN:-}" ]; then
    bin="$SWIFT_TOOLCHAIN_BIN"
  elif [ "$OS" = darwin ]; then
    if ! command -v xcrun >/dev/null 2>&1; then
      echo "deps.sh: xcrun not found — install Xcode 26.6 (see --requirements)" >&2; exit 1
    fi
    bin="$(dirname "$(xcrun --find swift)")"
  else
    if [ ! -x "$LINUX_DIR/usr/bin/swift" ]; then
      echo "deps.sh: downloading ${LINUX_URL}" >&2
      mkdir -p "$SWIFT_DIR/downloads"
      curl -fL --retry 3 -o "$SWIFT_DIR/downloads/$LINUX_TARBALL" "$LINUX_URL"
      # swift.org publishes a PGP .sig, not a sha256; verify it when gpg is present
      if command -v gpg >/dev/null 2>&1; then
        curl -fL --retry 3 -o "$SWIFT_DIR/downloads/$LINUX_TARBALL.sig" "$LINUX_URL.sig" || true
        if [ -s "$SWIFT_DIR/downloads/$LINUX_TARBALL.sig" ]; then
          gpg --keyserver hkp://keyserver.ubuntu.com --recv-keys 'A62A E125 BBBF BB96 A6E0  42EC 925C C1CC ED3D 1561' >/dev/null 2>&1 || true
          gpg --verify "$SWIFT_DIR/downloads/$LINUX_TARBALL.sig" "$SWIFT_DIR/downloads/$LINUX_TARBALL" || echo "deps.sh: WARNING signature not verified (gpg key unavailable)" >&2
        fi
      fi
      mkdir -p "$LINUX_DIR"
      tar -xzf "$SWIFT_DIR/downloads/$LINUX_TARBALL" -C "$LINUX_DIR" --strip-components=1
      rm -f "$SWIFT_DIR/downloads/$LINUX_TARBALL"
    fi
    bin="$LINUX_DIR/usr/bin"
  fi
  local ver
  ver="$("$bin/swift" --version 2>&1 | head -n 2 | tr '\n' ' ')"
  case "$ver" in
    *"Swift version ${SWIFT_VERSION} "*) ;;
    *) echo "deps.sh: toolchain at $bin is '$ver', tools.lock.json pins Swift ${SWIFT_VERSION}" >&2; exit 1 ;;
  esac
  for t in swift sourcekit-lsp swift-symbolgraph-extract; do
    [ -x "$bin/$t" ] || { echo "deps.sh: $bin/$t missing" >&2; exit 1; }
  done
  # the macOS SDK version is EMITTED (def.version of every SDK-module symbol),
  # so it is pinned exactly like the compiler
  if [ "$OS" = darwin ]; then
    local sdk_pin sdk_have
    sdk_pin="$(lock_field macos-sdk version)"
    sdk_have="$(xcrun --show-sdk-version)"
    if [ -n "$sdk_pin" ] && [ "$sdk_pin" != "$sdk_have" ]; then
      echo "deps.sh: selected SDK is macOS $sdk_have, tools.lock.json pins $sdk_pin (SDK symbols carry it as def.version)" >&2
      exit 1
    fi
  fi
  {
    echo "SWIFT_TOOLCHAIN_BIN=$bin"
    echo "SWIFT_TOOLCHAIN_VERSION=$SWIFT_VERSION"
    if [ "$OS" = darwin ]; then
      echo "SWIFT_SDK=$(xcrun --show-sdk-path)"
      echo "SWIFT_PLATFORM_DEV=$(xcrun --show-sdk-platform-path)/Developer"
    fi
  } > "$ENV_FILE"
  mkdir -p "$SWIFT_DIR/symbolgraphs"
  echo "deps.sh: toolchain ok — $ver (env in $ENV_FILE)"
}

load_env() {
  if [ -f "$ENV_FILE" ]; then
    # shellcheck disable=SC1090
    . "$ENV_FILE"
  else
    toolchain >/dev/null
    # shellcheck disable=SC1090
    . "$ENV_FILE"
  fi
  export PATH="$SWIFT_TOOLCHAIN_BIN:$PATH"
}

clone() {
  local dir="${1:?clone dir}"
  local curation="${2:-}"
  load_env
  if [ ! -f "$dir/Package.swift" ]; then
    echo "deps.sh: $dir has no Package.swift (Xcode-project repos need xcodebuild → not supported by this extractor; use the fallback tier)" >&2
    exit 2
  fi
  local archived="" committed=0
  if [ -f "$dir/Package.resolved" ] && git -C "$dir" ls-files --error-unmatch Package.resolved >/dev/null 2>&1; then
    committed=1
  fi
  if [ -n "$curation" ]; then
    mkdir -p "$curation"
    archived="$curation/Package.resolved"
  fi
  # Lock-less repos: the archived Package.resolved (curation/swift/<slug>/) pins the
  # transitive dependency graph across ingests; first ingest archives what resolve wrote.
  if [ "$committed" = 0 ] && [ -n "$archived" ] && [ -f "$archived" ]; then
    cp "$archived" "$dir/Package.resolved"
  fi
  ( cd "$dir" && swift package resolve )
  if [ "$committed" = 0 ] && [ -n "$archived" ] && [ ! -f "$archived" ] && [ -f "$dir/Package.resolved" ]; then
    cp "$dir/Package.resolved" "$archived"
    echo "deps.sh: archived $archived (repo commits no Package.resolved)"
  fi
  # A build copied from another path carries a stale module cache (PCM paths are
  # absolute) — always rebuild the products from scratch when the tree moved.
  if [ -d "$dir/.build" ] && [ -f "$dir/.build/build.db" ] && ! ( cd "$dir" && swift build --build-tests >/dev/null 2>&1 ); then
    echo "deps.sh: incremental build failed — rebuilding products" >&2
    rm -rf "$dir/.build/arm64-apple-macosx" "$dir/.build/x86_64-apple-macosx" "$dir/.build/x86_64-unknown-linux-gnu" "$dir/.build/aarch64-unknown-linux-gnu" "$dir/.build/debug" "$dir/.build/build.db" "$dir/.build/index-build"
  fi
  ( cd "$dir" && swift build --build-tests )
  echo "deps.sh: built $dir (products in $dir/.build)"
}

env_out() {
  load_env
  echo "export INTEL_TOOLS=$INTEL_TOOLS"
  echo "export SWIFT_TOOLCHAIN_BIN=$SWIFT_TOOLCHAIN_BIN"
  echo "export SWIFT_TOOLCHAIN_VERSION=$SWIFT_TOOLCHAIN_VERSION"
  [ -n "${SWIFT_SDK:-}" ] && echo "export SWIFT_SDK=$SWIFT_SDK"
  [ -n "${SWIFT_PLATFORM_DEV:-}" ] && echo "export SWIFT_PLATFORM_DEV=$SWIFT_PLATFORM_DEV"
  echo "export PATH=$SWIFT_TOOLCHAIN_BIN:\$PATH"
}

case "${1:-}" in
  --requirements) requirements ;;
  toolchain) toolchain ;;
  clone) shift; clone "$@" ;;
  env) env_out ;;
  --dry-run)
    echo "os=$OS arch=$ARCH INTEL_TOOLS=$INTEL_TOOLS"
    echo "toolchain: $([ "$OS" = darwin ] && echo "xcrun --find swift (Xcode 26.6)" || echo "$LINUX_URL → $LINUX_DIR")"
    echo "clone <dir>: swift package resolve (archived Package.resolved honoured) && swift build --build-tests"
    ;;
  *) echo "usage: deps.sh --requirements | toolchain | clone <dir> [<curation dir>] | env | --dry-run" >&2; exit 2 ;;
esac
