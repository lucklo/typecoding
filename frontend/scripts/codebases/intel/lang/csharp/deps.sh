#!/usr/bin/env bash
# C# intel source set — toolchain + per-clone dependency setup (Linux x86_64/aarch64 and macOS).
#
#   deps.sh --requirements            print the (optional) system packages per OS
#   deps.sh toolchain                 pinned .NET SDK into $INTEL_TOOLS/csharp/dotnet + build csintel (idempotent)
#   deps.sh truth-tool                build csquickinfo (the Roslyn QuickInfo truth oracle) — not needed for ingest
#   deps.sh clone <path> [<sln>]      `dotnet restore` of one clone into the private NuGet cache (locked mode when
#                                     curation/csharp/<slug>/locks/ exists; `LOCKS=write` records the lock files there)
#
# Everything is installed under $INTEL_TOOLS/csharp (default /Users/lukasz/Repos/typecoding-ctx-corpus/tools/csharp):
#   dotnet/   the SDK (dotnet-install.sh, ~650 MB)      nuget/  NUGET_PACKAGES cache        home/  DOTNET_CLI_HOME
#   csintel/{src,bin}  the extractor built from frontend/scripts/codebases/intel/lang/csharp/csintel
# No brew / apt inside; nothing touches ~/.nuget, ~/.dotnet or the system dotnet.
set -euo pipefail

HERE=$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)
INTEL_TOOLS=${INTEL_TOOLS:-/Users/lukasz/Repos/typecoding-ctx-corpus/tools}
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

requirements() {
  cat <<EOF
optional system pre-steps (documented, NOT run by this script):
  Linux (Ubuntu/Debian): apt-get install -y curl ca-certificates git libicu74 libssl3t64 zlib1g   # libicu optional (invariant mode is used when absent)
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
  local refpack; refpack=$(ls "$DOTNET_ROOT/packs/Microsoft.NETCore.App.Ref" | sort | tail -1)
  echo "deps.sh: dotnet-sdk $v, Microsoft.NETCore.App.Ref $refpack"
  build_tool csintel
}

# build_tool <name>: copy lang/csharp/<name>/ sources into $CS/<name>/src, build into $CS/<name>/bin, record the source hash
build_tool() {
  local name=$1
  local src="$HERE/$name" dst="$CS/$name/src" bin="$CS/$name/bin"
  local hash
  hash=$( (cd "$src" && for f in $(ls | grep -E '\.(cs|csproj)$' | LC_ALL=C sort); do printf '%s' "$f"; cat "$f"; done) | shasum -a 256 | cut -d' ' -f1)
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
  "$DOTNET_ROOT/dotnet" build-server shutdown >/dev/null 2>&1 || true
  echo "deps.sh: restored $slug ($(find "$dir" -path '*/obj/project.assets.json' | wc -l | tr -d ' ') project(s))"
}

case "${1:-}" in
  --requirements) requirements ;;
  toolchain) toolchain ;;
  truth-tool) build_tool csquickinfo ;;
  clone) shift; clone "$@" ;;
  *) echo "usage: deps.sh --requirements | toolchain | truth-tool | clone <path> [<sln>]" >&2; exit 2 ;;
esac
