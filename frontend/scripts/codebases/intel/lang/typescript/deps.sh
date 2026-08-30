#!/usr/bin/env bash
# deps.sh — toolchain + per-clone dependency setup for the TypeScript/JavaScript
# intel extractor (tsintel). Linux (x86_64, aarch64) and macOS (arm64, x86_64).
#
#   deps.sh --requirements          print the system prerequisites per OS
#   deps.sh toolchain               install the pinned toolchain into $INTEL_TOOLS/typescript
#   deps.sh clone <path> [<lang> <slug>]
#                                   install one clone's dependencies (frozen lock,
#                                   --ignore-scripts) with the repo's own package manager;
#                                   lock-less repos get a generated lock stored under
#                                   curation/<lang>/<slug>/package-lock.json (needs lang+slug)
#
# Env: INTEL_TOOLS — resolved by lang/tools-dir.sh, the ONE rule shared with lang/tools.ts
#      (env, else <repo>/../typecoding-ctx-corpus/tools when it exists, else the tools dir next
#      to the corpus <repo>/codebase points at, else <repo>/.intel-tools; this script used to
#      resolve ONLY through the codebase symlink and exit 2 without one),
#      INTEL_CURATION (default: <repo>/curation). Never brew/apt; never system-wide.
set -euo pipefail

HERE="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
REPO_ROOT="$(cd "$HERE/../../../../../.." && pwd)"
# THE resolution rule, shared with lang/tools.ts (trust finding N3): one file,
# sourced here, so `deps.sh toolchain` installs where the extractor looks.
. "$HERE/../tools-dir.sh"
INTEL_TOOLS="$(intel_tools_dir "$REPO_ROOT")"
export INTEL_TOOLS
INTEL_CURATION="${INTEL_CURATION:-$REPO_ROOT/curation}"
TS_TOOLS="$INTEL_TOOLS/typescript"
PM_DIR="$TS_TOOLS/pm"
PM11_DIR="$TS_TOOLS/pm11"
BUN_DIR="$TS_TOOLS/bun"

BUN_VERSION=1.2.20
PNPM_VERSION=10.28.1
PNPM11_VERSION=11.5.0
YARN_VERSION=1.22.22

os="$(uname -s)"; arch="$(uname -m)"
# bun's plain x64 builds are compiled for Haswell+ (AVX2) and die with SIGILL on
# older CPUs and on VMs that mask AVX2 — those need the `-baseline` asset.
# musl hosts (Alpine) need the `-musl` asset. Both are release assets of the
# same pinned bun version; the chosen name is checksum-verified below.
has_avx2_linux() { grep -qw avx2 /proc/cpuinfo 2>/dev/null; }
has_avx2_darwin() { sysctl -n machdep.cpu.leaf7_features 2>/dev/null | tr ' ' '\n' | grep -qix avx2; }
case "$os" in
  Linux)
    bun_libc=""; ls /lib/ld-musl-* >/dev/null 2>&1 && bun_libc="-musl"
    case "$arch" in
      x86_64) if has_avx2_linux; then bun_target="bun-linux-x64${bun_libc}"; else bun_target="bun-linux-x64${bun_libc}-baseline"; fi;;
      aarch64|arm64) bun_target="bun-linux-aarch64${bun_libc}";;
      *) echo "unsupported Linux arch $arch" >&2; exit 2;;
    esac;;
  Darwin)
    case "$arch" in
      arm64) bun_target=bun-darwin-aarch64;;
      x86_64) if has_avx2_darwin; then bun_target=bun-darwin-x64; else bun_target=bun-darwin-x64-baseline; fi;;
      *) echo "unsupported macOS arch $arch" >&2; exit 2;;
    esac;;
  *) echo "unsupported OS $os" >&2; exit 2;;
esac

requirements() {
  cat <<EOF
Requirements (host-level, outside this script):
  both   : node 24.x on PATH (tools.lock.json: 24.16.0) with npm; git; curl; unzip
  linux  : official tarball https://nodejs.org/dist/v24.16.0/node-v24.16.0-linux-{x64,arm64}.tar.xz
           (apt: unzip ca-certificates curl git — the only apt packages)
  macos  : nvm install 24.16.0 (or the official pkg); Xcode CLT not needed
Everything else (typescript 6.0.3 + @types/node 24.3.0, bun $BUN_VERSION, pnpm $PNPM_VERSION/$PNPM11_VERSION,
yarn $YARN_VERSION) is installed by 'deps.sh toolchain' under \$INTEL_TOOLS/typescript ($TS_TOOLS).
Clone installs run with --ignore-scripts and a frozen lock; no native builds, no postinstall.
This host resolves to bun asset '$bun_target.zip' (sha256-verified against tools.lock.json):
  x86_64 without AVX2 (older CPU / masked in a VM) -> the -baseline asset, musl libc -> the -musl asset.
EOF
}

need() { command -v "$1" >/dev/null 2>&1 || { echo "deps.sh: missing $1 (see --requirements)" >&2; exit 2; }; }

sha256_of() { if command -v sha256sum >/dev/null 2>&1; then sha256sum "$1" | cut -d' ' -f1; else shasum -a 256 "$1" | cut -d' ' -f1; fi; }

# the pinned sha256 of one release asset, read from tools.lock.json (single source)
lock_sha256() { node -e "const r=require('$HERE/tools.lock.json').find(x=>x.tool===process.argv[1]);const s=(r&&r.sha256)||{};process.stdout.write(typeof s==='object'&&s[process.argv[2]]?s[process.argv[2]]:'')" "$1" "$2"; }

# a local package manager's own version, probed from ITS OWN directory: pnpm >= 10
# self-delegates to the `packageManager` field of the INVOCATION cwd, so probing
# from the worktree (which pins pnpm@10.28.1) reports 10.28.1 for every pnpm.
pm_version() { (cd "$1" && "$1/node_modules/.bin/$2" --version 2>/dev/null) || true; }

toolchain() {
  need node; need npm; need curl; need unzip
  mkdir -p "$TS_TOOLS"
  # 1. typescript + @types/node from the committed lock (exact integrity)
  cp "$HERE/toolchain/package.json" "$TS_TOOLS/package.json"
  cp "$HERE/toolchain/package-lock.json" "$TS_TOOLS/package-lock.json"
  if [ "$(node -p "try{require('$TS_TOOLS/node_modules/typescript/package.json').version}catch{''}")" != "6.0.3" ] \
     || [ "$(node -p "try{require('$TS_TOOLS/node_modules/@types/node/package.json').version}catch{''}")" != "24.3.0" ]; then
    (cd "$TS_TOOLS" && npm ci --ignore-scripts --no-audit --no-fund)
  fi
  node -e "const ts=require('$TS_TOOLS/node_modules/typescript'); if (typeof ts.createProgram!=='function') { console.error('typescript has no JS API'); process.exit(1) }; console.log('typescript', ts.version)"
  # 2. package managers, pinned, local
  mkdir -p "$PM_DIR" "$PM11_DIR"
  if [ ! -x "$PM_DIR/node_modules/.bin/pnpm" ] || [ "$(pm_version "$PM_DIR" pnpm)" != "$PNPM_VERSION" ] \
     || [ ! -x "$PM_DIR/node_modules/.bin/yarn" ]; then
    (cd "$PM_DIR" && printf '{"name":"pm","private":true}' > package.json && npm install --no-audit --no-fund --ignore-scripts "pnpm@$PNPM_VERSION" "yarn@$YARN_VERSION")
  fi
  if [ ! -x "$PM11_DIR/node_modules/.bin/pnpm" ] || [ "$(pm_version "$PM11_DIR" pnpm)" != "$PNPM11_VERSION" ]; then
    (cd "$PM11_DIR" && printf '{"name":"pm11","private":true}' > package.json && npm install --no-audit --no-fund --ignore-scripts "pnpm@$PNPM11_VERSION")
  fi
  # 3. bun (hono, and any bun.lock repo) — official release zip, pinned
  if [ ! -x "$BUN_DIR/bin/bun" ] || [ "$("$BUN_DIR/bin/bun" --version)" != "$BUN_VERSION" ]; then
    mkdir -p "$BUN_DIR/bin"
    tmp="$(mktemp -d)"
    curl -fsSL -o "$tmp/bun.zip" "https://github.com/oven-sh/bun/releases/download/bun-v$BUN_VERSION/$bun_target.zip"
    want_sha="$(lock_sha256 bun "$bun_target.zip")"
    got_sha="$(sha256_of "$tmp/bun.zip")"
    if [ -z "$want_sha" ]; then
      echo "deps.sh: no pinned sha256 for $bun_target.zip in tools.lock.json (got $got_sha) — add it before ingesting" >&2
      rm -rf "$tmp"; exit 2
    elif [ "$want_sha" != "$got_sha" ]; then
      echo "deps.sh: sha256 mismatch for $bun_target.zip: want $want_sha, got $got_sha" >&2
      rm -rf "$tmp"; exit 1
    fi
    unzip -q -o "$tmp/bun.zip" -d "$tmp"
    mv "$tmp/$bun_target/bun" "$BUN_DIR/bin/bun"
    chmod +x "$BUN_DIR/bin/bun"
    rm -rf "$tmp"
    echo "deps.sh: bun $bun_target.zip sha256 ok ($got_sha)"
  fi
  echo "toolchain ok: typescript $(node -p "require('$TS_TOOLS/node_modules/typescript/package.json').version"), @types/node $(node -p "require('$TS_TOOLS/node_modules/@types/node/package.json').version"), bun $("$BUN_DIR/bin/bun" --version) ($bun_target), pnpm $(pm_version "$PM_DIR" pnpm), pnpm11 $(pm_version "$PM11_DIR" pnpm), yarn $(pm_version "$PM_DIR" yarn)"
}

lock_hash() { # sha of the lock that drove the install (marker for idempotence)
  if command -v sha256sum >/dev/null 2>&1; then sha256sum "$1" | cut -c1-16; else shasum -a 256 "$1" | cut -c1-16; fi
}

clone() {
  local dir="$1"; local lang="${2:-}"; local slug="${3:-}"
  [ -f "$dir/package.json" ] || { echo "deps.sh: $dir has no package.json" >&2; exit 2; }
  need node; need npm
  export PATH="$BUN_DIR/bin:$PM_DIR/node_modules/.bin:$PATH"
  export CI=1 HUSKY=0 PLAYWRIGHT_SKIP_BROWSER_DOWNLOAD=1 PUPPETEER_SKIP_DOWNLOAD=1 CYPRESS_INSTALL_BINARY=0 npm_config_ignore_scripts=true
  local pm lock
  local pmField; pmField="$(node -p "require('$dir/package.json').packageManager||''")"
  if [ -f "$dir/bun.lock" ] || [ -f "$dir/bun.lockb" ]; then pm=bun; lock="$dir/bun.lock"; [ -f "$lock" ] || lock="$dir/bun.lockb"
  elif [ -f "$dir/pnpm-lock.yaml" ]; then pm=pnpm; lock="$dir/pnpm-lock.yaml"
  elif [ -f "$dir/yarn.lock" ]; then pm=yarn; lock="$dir/yarn.lock"
  elif [ -f "$dir/package-lock.json" ]; then pm=npm; lock="$dir/package-lock.json"
  else
    # lock-less repo: use the stored generated lock, or generate + store it
    pm=npm; lock="$dir/package-lock.json"
    local stored="$INTEL_CURATION/$lang/$slug/package-lock.json"
    if [ -n "$lang" ] && [ -f "$stored" ]; then
      cp "$stored" "$lock"
    else
      echo "deps.sh: $dir has no lockfile — generating one (npm install --package-lock-only)" >&2
      (cd "$dir" && npm install --package-lock-only --ignore-scripts --no-audit --no-fund)
      if [ -n "$lang" ] && [ -n "$slug" ]; then mkdir -p "$INTEL_CURATION/$lang/$slug" && cp "$lock" "$stored" && echo "deps.sh: stored $stored" >&2
      else echo "deps.sh: pass <lang> <slug> to store the generated lock under curation/ (else the install is not reproducible)" >&2; fi
    fi
  fi
  local marker="$dir/node_modules/.intel-deps"; local want; want="$pm:$(lock_hash "$lock")"
  if [ -f "$marker" ] && [ "$(cat "$marker")" = "$want" ]; then echo "deps ok (cached): $dir [$pm]"; return 0; fi
  case "$pm" in
    bun)  (cd "$dir" && bun install --frozen-lockfile --ignore-scripts --no-progress);;
    pnpm) local pnpmBin="$PM_DIR/node_modules/.bin/pnpm"; local wantPnpm="$PNPM_VERSION"
          case "$pmField" in pnpm@11*) pnpmBin="$PM11_DIR/node_modules/.bin/pnpm"; wantPnpm="$PNPM11_VERSION";; esac
          case "$pmField" in
            ""|"pnpm@$PNPM_VERSION"|"pnpm@$PNPM11_VERSION") ;;
            pnpm@*) echo "deps.sh: $dir pins '$pmField' — pnpm >= 10 self-delegates to that exact version (one network fetch, cached in pnpm's own home, NOT in \$INTEL_TOOLS); the pinned $wantPnpm only bootstraps it. The version is fixed by the repo at its pinned SHA, so the install stays reproducible." >&2;;
          esac
          (cd "$dir" && "$pnpmBin" install --frozen-lockfile --ignore-scripts --config.confirmModulesPurge=false);;
    yarn) (cd "$dir" && yarn install --frozen-lockfile --ignore-scripts --non-interactive --no-progress);;
    npm)  (cd "$dir" && npm ci --ignore-scripts --no-audit --no-fund);;
  esac
  mkdir -p "$dir/node_modules" && echo "$want" > "$marker"
  echo "deps ok: $dir [$pm]"
}

case "${1:-}" in
  --requirements) requirements;;
  toolchain) toolchain;;
  clone) shift; [ $# -ge 1 ] || { echo "usage: deps.sh clone <path> [<lang> <slug>]" >&2; exit 2; }; clone "$@";;
  *) echo "usage: deps.sh --requirements | toolchain | clone <path> [<lang> <slug>]" >&2; exit 2;;
esac
