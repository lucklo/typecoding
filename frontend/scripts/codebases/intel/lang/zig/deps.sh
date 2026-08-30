#!/usr/bin/env bash
# deps.sh — toolchain + dependency setup for the Zig intel extractor (zigintel).
#
#   deps.sh --requirements           print the (optional) system pre-steps per OS
#   deps.sh toolchain [<zig ver>...]  install the pinned zig + matching zls (official
#                                    tarballs, sha256 verified) into
#                                    $INTEL_TOOLS/zig/zig-<ver>/<os>-<arch>/ and
#                                    $INTEL_TOOLS/zig/zls-<ver>/<os>-<arch>/zls
#                                    default versions: 0.16.0 0.14.1 (pilot + second
#                                    repo); `all` = every zig row of tools.lock.json
#   deps.sh clone <dir>               fetch a clone's packages (`zig build --fetch=all`
#                                    with the repo's pinned zig; hermetic caches) —
#                                    0.16 extracts them into <clone>/zig-pkg/, older
#                                    into $ZIG_GLOBAL_CACHE_DIR/p/
#   deps.sh verify [<target>...]      check every tools.lock.json sha256 WITHOUT
#                                    writing a tarball (curl | sha256) — pass
#                                    targets like x86_64-linux to check a host
#                                    this machine cannot run (default: all four)
#   deps.sh env <dir>                 print the exports the extractor runs with
#   deps.sh version <dir>             print "<zig> <zls>" for a clone (repos.json /
#                                    build.zig.zon minimum_zig_version)
#
# Idempotent; Linux (x86_64 + aarch64) and macOS (arm64 + x86_64); no brew/apt.
# Pins come from tools.lock.json + repos.json next to this script (read with node,
# which the extractor needs anyway). Env overrides:
#   INTEL_TOOLS       tools dir — resolved by lang/tools-dir.sh, the ONE rule shared with
#                     lang/tools.ts (env, else the sibling corpus tools dir, else the tools
#                     dir next to <repo>/codebase's target, else <repo>/.intel-tools)
#   INTEL_ZIG_VERSION force a zig version for `clone`/`env` (must be in the lock)
#   ZIG_GLOBAL_CACHE_DIR / ZIG_LOCAL_CACHE_DIR / INTEL_ZLS_CACHE
#                     caches (default: $INTEL_TOOLS/zig/cache/<os>-<arch>/… —
#                     per HOST, so a container never writes the host's cache)
set -euo pipefail

HERE="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
REPO="$(cd "$HERE/../../../../../.." && pwd)"
LOCK="$HERE/tools.lock.json"
REPOS="$HERE/repos.json"

# THE resolution rule, shared with lang/tools.ts (trust finding N3): one file,
# sourced here, so `deps.sh toolchain` installs where the extractor looks.
. "$HERE/../tools-dir.sh"
INTEL_TOOLS="$(intel_tools_dir "$REPO")"
export INTEL_TOOLS

case "$(uname -s)" in
  Linux) OS=linux; ZOS=linux ;;
  Darwin) OS=darwin; ZOS=macos ;;
  *) echo "deps.sh: unsupported OS $(uname -s)" >&2; exit 1 ;;
esac
case "$(uname -m)" in
  x86_64|amd64) ARCH=amd64; ZARCH=x86_64 ;;
  aarch64|arm64) ARCH=arm64; ZARCH=aarch64 ;;
  *) echo "deps.sh: unsupported arch $(uname -m)" >&2; exit 1 ;;
esac
TARGET="$ZARCH-$ZOS"   # key of the urls/sha256 maps (zig's own naming)
# zig/zls caches are per HOST (os-arch): a Linux container and the macOS host
# must never share $ZIG_GLOBAL_CACHE_DIR (results README §9.4). An already-set
# ZIG_*_CACHE_DIR / INTEL_ZLS_CACHE from the caller always wins.
CACHE_ROOT="$INTEL_TOOLS/zig/cache/$OS-$ARCH"

command -v node >/dev/null 2>&1 || { echo "deps.sh: node (24) is required on PATH" >&2; exit 1; }

# lock_json <tool> <field> [<subkey>]
lock_json() {
  node -e '
    const rows = JSON.parse(require("fs").readFileSync(process.argv[1], "utf8"));
    const r = rows.find((x) => x.tool === process.argv[2]);
    if (!r) { process.exit(3); }
    const v = process.argv[4] ? r[process.argv[3]]?.[process.argv[4]] : r[process.argv[3]];
    if (v === undefined) { process.exit(4); }
    process.stdout.write(String(v));
  ' "$LOCK" "$@"
}
zig_versions_in_lock() {
  node -e '
    const rows = JSON.parse(require("fs").readFileSync(process.argv[1], "utf8"));
    console.log(rows.filter((r) => r.tool.startsWith("zig-")).map((r) => r.version).join(" "));
  ' "$LOCK"
}
# zls version paired with a zig version = the zls-* row whose install text names that zig version
zls_for_zig() {
  node -e '
    const rows = JSON.parse(require("fs").readFileSync(process.argv[1], "utf8"));
    const want = process.argv[2];
    const r = rows.find((x) => x.tool.startsWith("zls-") && x.linux.install.includes(`toolchain ${want}`));
    if (!r) { process.exit(3); }
    process.stdout.write(r.version);
  ' "$LOCK" "$1"
}

sha256() {
  if command -v sha256sum >/dev/null 2>&1; then sha256sum "$1" | awk '{print $1}'
  else shasum -a 256 "$1" | awk '{print $1}'; fi
}

fetch_verified() { # fetch_verified <tool> <dest tarball>
  local tool="$1" dest="$2" url want got
  url="$(lock_json "$tool" urls "$TARGET")" || { echo "deps.sh: no url for $tool on $TARGET" >&2; exit 1; }
  want="$(lock_json "$tool" sha256 "$TARGET")" || { echo "deps.sh: no sha256 for $tool on $TARGET" >&2; exit 1; }
  echo "$tool: downloading $url"
  curl -fsSL "$url" -o "$dest"
  got="$(sha256 "$dest")"
  if [ "$got" != "$want" ]; then
    echo "deps.sh: sha256 mismatch for $url: got $got want $want" >&2; rm -f "$dest"; exit 1
  fi
}

# verify [<target>...] — sha256 every lock row for the given targets, streaming
# (no disk write), so an x86_64 lock row can be checked from an arm64 machine.
verify() {
  local targets="$*" rc=0 tool target url want got
  if [ -z "$targets" ]; then targets="x86_64-linux aarch64-linux x86_64-macos aarch64-macos"; fi
  for target in $targets; do
    while IFS=' ' read -r tool url want; do
      [ -n "$tool" ] || continue
      got="$(curl -fsSL --retry 2 "$url" | { if command -v sha256sum >/dev/null 2>&1; then sha256sum; else shasum -a 256; fi; } | awk '{print $1}')"
      if [ "$got" = "$want" ]; then echo "OK   $tool $target $want"
      else echo "FAIL $tool $target want=$want got=$got url=$url"; rc=1; fi
    done <<EOF
$(node -e '
  const rows = JSON.parse(require("fs").readFileSync(process.argv[1], "utf8"));
  const t = process.argv[2];
  for (const r of rows) { if (r.urls?.[t] && r.sha256?.[t]) console.log([r.tool, r.urls[t], r.sha256[t]].join(" ")); }
' "$LOCK" "$target")
EOF
  done
  return $rc
}

requirements() {
  cat <<EOF
Zig intel extractor — system requirements (optional pre-steps; everything else is installed by this script into \$INTEL_TOOLS)
  linux (Ubuntu 24.04 / Debian; x86_64 or aarch64):  apt-get install -y ca-certificates curl xz-utils git   (tar is in the base image; git only for repos with git+https deps: dvui, libvaxis)
  macOS (arm64 or x86_64):                           nothing (curl, tar/xz, shasum, git ship with the OS / CLT)
  node 24 on PATH (the extractor and this script's lock reader)
  network: once per zig version (~50 MB zig + ~4 MB zls) and once per clone for \`zig build --fetch=all\`
  disk:    ~330 MB per unpacked zig version (0.16.0: 185 MB binary + lib/), zls 4-10 MB, caches under \$INTEL_TOOLS/zig/cache
  no C toolchain, no system zig: every pass runs the pinned zig/zls from \$INTEL_TOOLS
EOF
}

install_zig() { # install_zig <ver>
  local ver="$1" dir tmp
  dir="$INTEL_TOOLS/zig/zig-$ver/$OS-$ARCH"
  if [ -x "$dir/zig" ] && [ "$("$dir/zig" version 2>/dev/null)" = "$ver" ]; then
    echo "zig: $ver already at $dir"
  else
    tmp="$(mktemp -d "${TMPDIR:-/tmp}/zigtc.XXXXXX")"
    fetch_verified "zig-$ver" "$tmp/zig.tar.xz"
    rm -rf "$dir"; mkdir -p "$dir"
    tar -C "$dir" --strip-components=1 -xJf "$tmp/zig.tar.xz"
    rm -rf "$tmp"
    [ "$("$dir/zig" version)" = "$ver" ] || { echo "deps.sh: installed zig is not $ver" >&2; exit 1; }
    echo "zig: installed $ver at $dir"
  fi
}

install_zls() { # install_zls <ver>
  local ver="$1" dir tmp
  dir="$INTEL_TOOLS/zig/zls-$ver/$OS-$ARCH"
  if [ -x "$dir/zls" ] && [ "$("$dir/zls" --version 2>/dev/null)" = "$ver" ]; then
    echo "zls: $ver already at $dir"
  else
    tmp="$(mktemp -d "${TMPDIR:-/tmp}/zlstc.XXXXXX")"
    fetch_verified "zls-$ver" "$tmp/zls.tar.xz"
    rm -rf "$dir"; mkdir -p "$dir"
    tar -C "$dir" -xJf "$tmp/zls.tar.xz"
    rm -rf "$tmp"
    chmod +x "$dir/zls"
    [ "$("$dir/zls" --version)" = "$ver" ] || { echo "deps.sh: installed zls is not $ver" >&2; exit 1; }
    echo "zls: installed $ver at $dir"
  fi
}

toolchain() {
  local vers="$*" v zls
  if [ -z "$vers" ]; then vers="0.16.0 0.14.1"; fi
  if [ "$vers" = "all" ]; then vers="$(zig_versions_in_lock)"; fi
  mkdir -p "$CACHE_ROOT"
  for v in $vers; do
    install_zig "$v"
    zls="$(zls_for_zig "$v")" || { echo "deps.sh: no zls row paired with zig $v" >&2; exit 1; }
    install_zls "$zls"
  done
}

# version_for <dir> → "<zig> <zls>"
version_for() {
  local dir="$1" slug
  slug="$(basename "$dir")"
  node -e '
    const fs = require("fs");
    const repos = JSON.parse(fs.readFileSync(process.argv[1], "utf8"));
    const rows = JSON.parse(fs.readFileSync(process.argv[2], "utf8"));
    const slug = process.argv[3], dir = process.argv[4], force = process.env.INTEL_ZIG_VERSION;
    const zigs = rows.filter((r) => r.tool.startsWith("zig-")).map((r) => r.version);
    const zlsFor = (z) => rows.find((r) => r.tool.startsWith("zls-") && r.linux.install.includes(`toolchain ${z}`))?.version;
    let zig = force || repos[slug]?.zig;
    let zls = force ? undefined : repos[slug]?.zls;
    if (!zig) {
      const zon = fs.existsSync(`${dir}/build.zig.zon`) ? fs.readFileSync(`${dir}/build.zig.zon`, "utf8") : "";
      const m = /\.minimum_zig_version\s*=\s*"(\d+)\.(\d+)/.exec(zon);
      if (m) zig = zigs.find((v) => v.startsWith(`${m[1]}.${m[2]}.`));
    }
    if (!zig) { console.error(`deps.sh: no pinned zig for '${slug}' (add it to repos.json or set INTEL_ZIG_VERSION)`); process.exit(2); }
    if (!zigs.includes(zig)) { console.error(`deps.sh: zig ${zig} for '${slug}' has no tools.lock.json row`); process.exit(2); }
    zls = zls || zlsFor(zig);
    if (!zls) { console.error(`deps.sh: no zls row paired with zig ${zig}`); process.exit(2); }
    process.stdout.write(`${zig} ${zls}`);
  ' "$REPOS" "$LOCK" "$slug" "$dir"
}

env_print() { # env_print <dir>
  local dir="$1" slug v zig zls zigdir
  dir="$(cd "$dir" && pwd)"; slug="$(basename "$dir")"
  v="$(version_for "$dir")"; zig="${v% *}"; zls="${v#* }"
  zigdir="$INTEL_TOOLS/zig/zig-$zig/$OS-$ARCH"
  cat <<EOF
export INTEL_TOOLS="$INTEL_TOOLS"
export INTEL_ZIG="$zigdir/zig"
export INTEL_ZIG_LIB="$zigdir/lib"
export INTEL_ZLS="$INTEL_TOOLS/zig/zls-$zls/$OS-$ARCH/zls"
export ZIG_GLOBAL_CACHE_DIR="${ZIG_GLOBAL_CACHE_DIR:-$CACHE_ROOT/global-$zig}"
export ZIG_LOCAL_CACHE_DIR="${ZIG_LOCAL_CACHE_DIR:-$CACHE_ROOT/local/$slug}"
export INTEL_ZLS_CACHE="${INTEL_ZLS_CACHE:-$CACHE_ROOT/zls-$zls}"
EOF
}

clone() {
  local dir="${1:?clone dir}" v zig zls zigdir
  dir="$(cd "$dir" && pwd)"
  v="$(version_for "$dir")"; zig="${v% *}"; zls="${v#* }"
  zigdir="$INTEL_TOOLS/zig/zig-$zig/$OS-$ARCH"
  [ -x "$zigdir/zig" ] || { echo "deps.sh: run 'deps.sh toolchain $zig' first" >&2; exit 1; }
  export ZIG_GLOBAL_CACHE_DIR="${ZIG_GLOBAL_CACHE_DIR:-$CACHE_ROOT/global-$zig}"
  export ZIG_LOCAL_CACHE_DIR="${ZIG_LOCAL_CACHE_DIR:-$CACHE_ROOT/local/$(basename "$dir")}"
  mkdir -p "$ZIG_GLOBAL_CACHE_DIR" "$ZIG_LOCAL_CACHE_DIR"
  if [ ! -f "$dir/build.zig.zon" ] || ! grep -q '\.dependencies' "$dir/build.zig.zon"; then
    echo "deps: $(basename "$dir") has no build.zig.zon dependencies — nothing to fetch (zig $zig / zls $zls)"
    return 0
  fi
  echo "deps: $(basename "$dir") — zig $zig build --fetch=all (global cache $ZIG_GLOBAL_CACHE_DIR)"
  ( cd "$dir" && "$zigdir/zig" build --fetch=all )
  if [ -d "$dir/zig-pkg" ]; then
    echo "deps: packages in $dir/zig-pkg: $(ls "$dir/zig-pkg" | tr '\n' ' ')"
  else
    echo "deps: packages in $ZIG_GLOBAL_CACHE_DIR/p: $(ls "$ZIG_GLOBAL_CACHE_DIR/p" 2>/dev/null | tr '\n' ' ')"
  fi
}

case "${1:-}" in
  --requirements|requirements) requirements ;;
  toolchain) shift; toolchain "$@" ;;
  verify) shift; verify "$@" ;;
  clone) clone "${2:-}" ;;
  env) env_print "${2:?clone dir}" ;;
  version) version_for "$(cd "${2:?clone dir}" && pwd)"; echo ;;
  *) echo "usage: deps.sh --requirements | toolchain [<zig ver>...|all] | verify [<target>...] | clone <dir> | env <dir> | version <dir>" >&2; exit 1 ;;
esac
