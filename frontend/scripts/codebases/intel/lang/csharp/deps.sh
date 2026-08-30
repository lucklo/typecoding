#!/usr/bin/env bash
# C# intel source set — toolchain + per-clone dependency setup (Linux x86_64/aarch64 and macOS).
#
#   deps.sh --requirements            print the (optional) system packages per OS
#   deps.sh toolchain                 pinned .NET SDK into $INTEL_TOOLS/csharp/dotnet + build csintel (idempotent)
#   deps.sh truth-tool                build csquickinfo (the Roslyn QuickInfo truth oracle) — not needed for ingest
#   deps.sh clone <path> [<sln>]      `dotnet restore` of one clone into the private NuGet cache (locked mode when
#                                     curation/csharp/<slug>/locks/ exists; `LOCKS=write` records the lock files there)
#   deps.sh clean <path>              undo what `clone` wrote INTO the clone (the curated packages.lock.json copies
#                                     that git does not track + the obj/ dirs the restore created) — clones are shared
#
# Everything is installed under $INTEL_TOOLS/csharp. $INTEL_TOOLS is resolved by lang/tools-dir.sh — the ONE rule
# this script and lang/tools.ts share (env, else <repo>/../typecoding-ctx-corpus/tools when it exists, else the tools
# dir next to the corpus <repo>/codebase points at, else <repo>/.intel-tools). It used to fall back to
# ${XDG_CACHE_HOME:-$HOME/.cache}/typecode-intel/tools, which lang/csharp/index.ts stopped doing at 96bcc9c51 — the
# two halves then disagreed on any host without the sibling corpus (trust finding N3):
#   dotnet/   the SDK (dotnet-install.sh, ~650 MB)      nuget/  NUGET_PACKAGES cache        home/  DOTNET_CLI_HOME
#   csintel/{src,bin}  the extractor built from frontend/scripts/codebases/intel/lang/csharp/csintel
# No brew / apt inside; nothing touches ~/.nuget, ~/.dotnet or the system dotnet.
set -euo pipefail

HERE=$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)
REPO_ROOT=$(cd "$HERE/../../../../../.." && pwd)
# THE resolution rule, shared with lang/tools.ts (trust finding N3): one file,
# sourced here, so `deps.sh toolchain` installs where the extractor looks.
. "$HERE/../tools-dir.sh"
INTEL_TOOLS="$(intel_tools_dir "$REPO_ROOT")"
export INTEL_TOOLS
CS=$INTEL_TOOLS/csharp
SDK_VERSION=$(grep -A1 '"tool": "dotnet-sdk"' "$HERE/tools.lock.json" | sed -n 's/.*"version": "\([^"]*\)".*/\1/p' | head -1)
[ -n "$SDK_VERSION" ] || { echo "deps.sh: cannot read the dotnet-sdk version from tools.lock.json" >&2; exit 1; }

export DOTNET_ROOT=$CS/dotnet
export PATH=$DOTNET_ROOT:$PATH
# NUGET_PACKAGES may be pre-set (the Linux container shares the host cache read-write); default = private cache
export NUGET_PACKAGES=${NUGET_PACKAGES:-$CS/nuget}
export DOTNET_CLI_HOME=$CS/home
export DOTNET_CLI_TELEMETRY_OPTOUT=1 DOTNET_NOLOGO=1 DOTNET_CLI_UI_LANGUAGE=en DOTNET_SKIP_FIRST_TIME_EXPERIENCE=1
export DOTNET_CLI_USE_MSBUILD_SERVER=0 MSBUILDDISABLENODEREUSE=1 DOTNET_GENERATE_ASPNET_CERTIFICATE=false MSBUILDTERMINALLOGGER=off
# no ICU on a bare container: invariant globalization is what the extractor uses anyway
command -v ldconfig >/dev/null 2>&1 && ! ldconfig -p 2>/dev/null | grep -q libicu && export DOTNET_SYSTEM_GLOBALIZATION_INVARIANT=1 || true

os=$(uname -s)
arch=$(uname -m)
case "$os" in
  Linux|Darwin) ;;
  *) echo "deps.sh: unsupported OS $os" >&2; exit 1 ;;
esac

# sha256 of stdin — `sha256sum` (coreutils, every Linux) or `shasum -a 256` (macOS, perl); same digest either way
sha256_stdin() {
  if command -v sha256sum >/dev/null 2>&1; then sha256sum | cut -d' ' -f1
  elif command -v shasum >/dev/null 2>&1; then shasum -a 256 | cut -d' ' -f1
  else echo "deps.sh: neither sha256sum nor shasum found" >&2; exit 1; fi
}

# The ICU runtime package name carries ICU's major version, so it is different on
# every Ubuntu release: libicu74 on 24.04, libicu78 on 26.04 (the ingest host).
# Naming the absent one is not a no-op — `apt-get install` fails the WHOLE line
# with "Unable to locate package", so curl/ca-certificates/git do not get
# installed either, and the SDK host then runs in invariant globalization (line
# 41) rather than with ICU. Resolve the name against this host's apt when there
# is one; otherwise print both known names.
icu_pkg() {
  local p=""
  if command -v apt-cache >/dev/null 2>&1; then
    p=$( { apt-cache --names-only search '^libicu[0-9]+$' 2>/dev/null || true; } \
         | awk '{print $1}' | LC_ALL=C sort -V | tail -1 )
  fi
  if [ -n "$p" ]; then printf '%s' "$p"; else printf '%s' "libicu78-or-libicu74"; fi
}

requirements() {
  local icu; icu=$(icu_pkg)
  cat <<EOF
optional system pre-steps (documented, NOT run by this script):
  Linux (Ubuntu/Debian): apt-get install -y curl ca-certificates git $icu libssl3t64 zlib1g   # libicu optional (invariant mode is used when absent)
                         ICU package = this host's (26.04 libicu78, 24.04 libicu74); a name from the other release does not exist and fails the whole apt-get line
                         x86_64 and aarch64 both served by dotnet-install.sh
  macOS:                 nothing (Xcode/brew not needed); curl + git ship with the OS
EOF
}

toolchain() {
  mkdir -p "$CS" "$NUGET_PACKAGES" "$DOTNET_CLI_HOME"
  if [ ! -x "$DOTNET_ROOT/dotnet" ] || [ "$("$DOTNET_ROOT/dotnet" --version 2>/dev/null || true)" != "$SDK_VERSION" ]; then
    echo "deps.sh: installing .NET SDK $SDK_VERSION for $os/$arch into $DOTNET_ROOT"
    [ -f "$CS/dotnet-install.sh" ] || curl -sSL https://dot.net/v1/dotnet-install.sh -o "$CS/dotnet-install.sh"
    bash "$CS/dotnet-install.sh" --version "$SDK_VERSION" --install-dir "$DOTNET_ROOT" --no-path
  fi
  local v; v=$("$DOTNET_ROOT/dotnet" --version)
  [ "$v" = "$SDK_VERSION" ] || { echo "deps.sh: SDK $v != pinned $SDK_VERSION" >&2; exit 1; }
  # the version number alone does not identify an SDK build; `commit` is the same on every RID of one release,
  # so a mismatch means this host got a different build than the one the pins/sidecars were produced with
  local want got
  want=$(grep -A2 '"tool": "dotnet-sdk"' "$HERE/tools.lock.json" | sed -n 's/.*"commit": "\([^"]*\)".*/\1/p' | head -1)
  got=$("$DOTNET_ROOT/dotnet" --info 2>/dev/null | sed -n 's/^ *Commit: *\([0-9a-f]*\).*/\1/p' | head -1)
  if [ -n "$want" ] && [ -n "$got" ] && [ "$want" != "$got" ]; then
    echo "deps.sh: WARNING sdk commit $got != tools.lock.json $want (same version $SDK_VERSION, different build) — re-verify byte-identity before ingesting" >&2
  fi
  # numeric version order (a plain sort puts 9.0.x above 10.0.x) — this string is
  # what probe() puts into every sidecar's `tool` field
  local refpack; refpack=$(ls "$DOTNET_ROOT/packs/Microsoft.NETCore.App.Ref" | LC_ALL=C sort -t. -k1,1n -k2,2n -k3,3n | tail -1)
  echo "deps.sh: dotnet-sdk $v, Microsoft.NETCore.App.Ref $refpack"
  build_tool csintel
}

# build_tool <name>: copy lang/csharp/<name>/ sources into $CS/<name>/src, build into $CS/<name>/bin, record the source hash
build_tool() {
  local name=$1
  local src="$HERE/$name" dst="$CS/$name/src" bin="$CS/$name/bin"
  local hash
  hash=$( (cd "$src" && for f in $(ls | grep -E '\.(cs|csproj)$' | LC_ALL=C sort); do printf '%s' "$f"; cat "$f"; done) | sha256_stdin)
  if [ -f "$bin/$name.dll" ] && [ "$(cat "$bin/source.sha256" 2>/dev/null || true)" = "$hash" ]; then
    echo "deps.sh: $name up to date ($bin)"
    return
  fi
  mkdir -p "$dst"
  rm -rf "$dst"/*.cs "$dst"/*.csproj "$dst/obj" "$dst/bin"
  cp "$src"/*.cs "$src"/*.csproj "$dst/"
  echo "deps.sh: building $name → $bin"
  ( cd "$dst" && "$DOTNET_ROOT/dotnet" build "$name.csproj" -c Release -nologo -v q -o "$bin" -p:NuGetAudit=false )
  rm -rf "$dst/obj" "$dst/bin"
  printf '%s\n' "$hash" > "$bin/source.sha256"
}

# clone <path> [<sln|csproj>]: restore (idempotent; seconds when the cache is warm)
clone() {
  local dir=${1:?clone path}
  local target=${2:-}
  [ -x "$DOTNET_ROOT/dotnet" ] || { echo "deps.sh: run 'deps.sh toolchain' first" >&2; exit 1; }
  dir=$(cd "$dir" && pwd)
  if [ -z "$target" ]; then
    target=$(ls "$dir"/*.slnx "$dir"/*.sln 2>/dev/null | LC_ALL=C sort | head -1 || true)
    [ -n "$target" ] || target=$(ls "$dir"/src/*.slnx "$dir"/src/*.sln 2>/dev/null | LC_ALL=C sort | head -1 || true)
  fi
  local slug; slug=$(basename "$dir")
  local locks="$HERE/../../../../../../curation/csharp/$slug/locks"
  # PublishAot=false + UseCurrentRuntimeIdentifier=false: AOT / self-contained apps otherwise restore the HOST rid's
  # ILCompiler (runtime.osx-arm64.… vs runtime.linux-x64.…) — an OS-specific lock file and assets file; analysis never
  # needs a rid or the AOT toolchain (csintel evaluates the projects with the same two flags)
  local args=(-p:NuGetAudit=false -p:ContinuousIntegrationBuild=true -p:TreatWarningsAsErrors=false -p:UseCurrentRuntimeIdentifier=false -p:PublishAot=false -nologo -v q)
  if [ "${LOCKS:-}" = "write" ]; then
    args+=(-p:RestorePackagesWithLockFile=true)
  elif [ -d "$locks" ]; then
    # curated lock files → the exact same package graph on every host
    ( cd "$locks" && find . -name packages.lock.json -print0 | while IFS= read -r -d '' f; do mkdir -p "$dir/$(dirname "$f")"; cp "$f" "$dir/$f"; done )
    args+=(-p:RestorePackagesWithLockFile=true -p:RestoreLockedMode=true)
  fi
  if [ -n "$target" ]; then
    echo "deps.sh: dotnet restore $(basename "$target") ${args[*]}"
    ( cd "$dir" && "$DOTNET_ROOT/dotnet" restore "$target" "${args[@]}" )
  else
    echo "deps.sh: no solution — restoring every csproj"
    ( cd "$dir" && find . -name '*.csproj' -not -path '*/obj/*' -not -path '*/bin/*' -print0 | LC_ALL=C sort -z | xargs -0 -n1 "$DOTNET_ROOT/dotnet" restore "${args[@]}" )
  fi
  if [ "${LOCKS:-}" = "write" ]; then
    mkdir -p "$locks"
    ( cd "$dir" && find . -name packages.lock.json -not -path '*/obj/*' -print0 | while IFS= read -r -d '' f; do mkdir -p "$locks/$(dirname "$f")"; cp "$f" "$locks/$f"; done )
    echo "deps.sh: wrote $(find "$locks" -name packages.lock.json | wc -l | tr -d ' ') lock file(s) to $locks"
  fi
  check_locks "$dir"
  "$DOTNET_ROOT/dotnet" build-server shutdown >/dev/null 2>&1 || true
  echo "deps.sh: restored $slug ($(find "$dir" -path '*/obj/project.assets.json' | wc -l | tr -d ' ') project(s))"
}

# check_locks <dir>: the bytes-identical guarantee rests on a package graph that carries NO host runtime identifier.
# -p:UseCurrentRuntimeIdentifier=false -p:PublishAot=false are global MSBuild properties, so a plain <PropertyGroup>
# in a repo's Directory.Build.props cannot override them — but an explicit <RuntimeIdentifier> or a
# TreatAsLocalProperty can, and then the lock file grows a RID-qualified target group ("…,Version=v10.0/osx-arm64")
# and the host's ILCompiler. Both are visible in the lock files, so fail loudly here instead of shipping sidecars
# that only reproduce on this OS. (RID-specific package IDS like runtime.win-x64.… are fine: every host resolves the
# same set — only a RID-qualified TARGET group or an ilcompiler package is host-dependent.)
check_locks() {
  local dir=$1 hits=""
  hits=$( { grep -rlE '"[^"]*Version=v[0-9][^"]*/[^"]+"[[:space:]]*:' --include=packages.lock.json "$dir" || true
            grep -rliE '"[^"]*microsoft\.dotnet\.ilcompiler[^"]*"[[:space:]]*:' --include=packages.lock.json "$dir" || true
          } | LC_ALL=C sort -u)
  if [ -n "$hits" ]; then
    echo "deps.sh: HOST-SPECIFIC LOCK FILE(S) — the restore picked a runtime identifier, sidecars would not be OS-identical:" >&2
    echo "$hits" >&2
    echo "deps.sh: check the repo's Directory.Build.props for <RuntimeIdentifier>/TreatAsLocalProperty and re-record the locks with LOCKS=write after neutralising it" >&2
    return 1
  fi
}

# clean <path>: put a shared clone back the way it was found — remove the curated packages.lock.json copies that
# `clone` wrote (only files git does not track: a repo that commits its own lock file keeps it) and the obj/ dirs
# the restore created (identified by their project.assets.json). Nothing else in the clone is touched.
clean() {
  local dir=${1:?clean path}
  dir=$(cd "$dir" && pwd)
  local slug; slug=$(basename "$dir")
  local locks="$HERE/../../../../../../curation/csharp/$slug/locks" removed=0 objs=0
  if [ -d "$locks" ]; then
    while IFS= read -r -d '' f; do
      local rel=${f#./} tracked=1
      [ -f "$dir/$rel" ] || continue
      if git -C "$dir" rev-parse --git-dir >/dev/null 2>&1; then
        git -C "$dir" ls-files --error-unmatch "$rel" >/dev/null 2>&1 || tracked=0
      else
        tracked=0
      fi
      [ "$tracked" = "0" ] || continue
      rm -f "$dir/$rel"; removed=$((removed + 1))
    done < <(cd "$locks" && find . -name packages.lock.json -print0)
  fi
  while IFS= read -r -d '' assets; do
    rm -rf "$(dirname "$assets")"; objs=$((objs + 1))
  done < <(find "$dir" -path '*/obj/project.assets.json' -print0)
  echo "deps.sh: cleaned $slug ($removed lock file copy/copies, $objs obj/ dir(s))"
}

case "${1:-}" in
  --requirements) requirements ;;
  toolchain) toolchain ;;
  truth-tool) build_tool csquickinfo ;;
  clone) shift; clone "$@" ;;
  clean) shift; clean "$@" ;;
  *) echo "usage: deps.sh --requirements | toolchain | truth-tool | clone <path> [<sln>] | clean <path>" >&2; exit 2 ;;
esac
