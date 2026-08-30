# SPDX-License-Identifier: AGPL-3.0-only
# shellcheck shell=bash
#
# tools-dir.sh — THE resolution rule for $INTEL_TOOLS, on the shell side.
#
# There is one rule for where a language's pinned toolchain lives, and it is
# spelled twice: once in TypeScript (`intelToolsDirFor()` in lang/tools.ts, which
# the extractors call) and once here (which every `lang/*/deps.sh` sources, and
# which INSTALLS into that directory). The two halves must answer the same for
# any host layout, or `deps.sh toolchain` installs the pinned tools into one
# directory and the extractor looks in another.
#
# v3 (trust finding N3): they did not. Measured across three constructed host
# layouts before this file existed, with INTEL_TOOLS unset, 11 shells each:
#
#   A  sibling corpus exists, <repo>/codebase points elsewhere   2 of 11 disagreed
#   B  no sibling, no <repo>/codebase                            5 of 11 disagreed
#   C  no sibling, <repo>/codebase -> a corpus that has tools/   10 of 11 disagreed
#
# (typescript resolved through the symlink and nothing else did; csharp fell
# back to $XDG_CACHE_HOME, php and python to a sibling they never checked for,
# rust refused to resolve at all.) Everything worked on the two ingest hosts
# only because both export INTEL_TOOLS explicitly — candidate 1 below.
#
# The rule, in order:
#   1. $INTEL_TOOLS when set to a non-empty value (made absolute);
#   2. <repo>/../typecoding-ctx-corpus/tools when that directory EXISTS
#      (the shared tools dir of the dev Mac and of the x86_64 box);
#   3. the tools dir next to the corpus <repo>/codebase points at, i.e.
#      dirname(realpath(<repo>/codebase))/tools, when that EXISTS — for a
#      checkout whose corpus is not its sibling;
#   4. <repo>/.intel-tools otherwise.
#
# Usage, from lang/<lang>/deps.sh:
#   . "$HERE/../tools-dir.sh"          # defines intel_tools_dir()
#   INTEL_TOOLS="$(intel_tools_dir "$REPO")"
#   export INTEL_TOOLS
#
# `frontend/__tests__/scripts/intel/tools-dir.spec.ts` runs this function and
# `intelToolsDirFor()` over the layouts above and requires them to be equal.

intel_tools_dir() {
  intel_tools_dir__repo=$1
  if [ -z "$intel_tools_dir__repo" ]; then
    echo "intel_tools_dir: pass the repository root" >&2
    return 2
  fi
  # 1. explicit, non-empty $INTEL_TOOLS (an EMPTY value is "not set": the python
  #    adapter used to treat "" as set and produced the relative path `python`)
  if [ -n "${INTEL_TOOLS:-}" ]; then
    case "$INTEL_TOOLS" in
      /*) printf '%s\n' "$INTEL_TOOLS" ;;
      *) printf '%s\n' "$PWD/$INTEL_TOOLS" ;;
    esac
    return 0
  fi
  # 2. the sibling corpus
  if [ -d "$intel_tools_dir__repo/../typecoding-ctx-corpus/tools" ]; then
    ( cd "$intel_tools_dir__repo/../typecoding-ctx-corpus/tools" && pwd )
    return 0
  fi
  # 3. the corpus the clone symlink points at
  if [ -e "$intel_tools_dir__repo/codebase" ]; then
    intel_tools_dir__via=$( cd "$intel_tools_dir__repo/codebase" 2>/dev/null && pwd -P )
    if [ -n "$intel_tools_dir__via" ] && [ -d "$(dirname "$intel_tools_dir__via")/tools" ]; then
      printf '%s\n' "$(dirname "$intel_tools_dir__via")/tools"
      return 0
    fi
  fi
  # 4. in-repo default
  printf '%s\n' "$intel_tools_dir__repo/.intel-tools"
}
