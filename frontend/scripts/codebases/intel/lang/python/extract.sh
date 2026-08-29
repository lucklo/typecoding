#!/usr/bin/env bash
# SPDX-License-Identifier: AGPL-3.0-only
# Python intel source set — the language-native extraction steps, runnable without
# node/tsx/pnpm (intel v3 §2/§3: the portability leg runs THIS in a container and the
# shared TypeScript join on the host with INTEL_PY_REUSE=1).
#
#   extract.sh <abs clone path> <slug> <work dir> [--parser google|sphinx|numpy|auto]
#
# The work dir must already hold the adapter's phase-1 inputs, which are pure
# functions of the SCIP index (lang/python/index.ts writes them during a normal build):
#   positions.json   unannotated locals to hover (path, 0-based line, UTF-16 col)
#   names.json       (module, qualname[, param]) to describe + the served file list
#   cdocs-in.json    stdlib objects whose docstrings come from the interpreter
# It produces, in the adapter's own order and with the adapter's exact arguments:
#   env.json         `pyintel.py env` under the per-repo venv
#   index.scip       scip-python 0.6.6 over the clone (pyrightconfig.json pinned to
#                    pythonPlatform Linux / pythonVersion 3.13 for the run, then restored)
#   hover.json       `pyintel.py hover` (pyright-langserver 1.1.411)
#   structure.json   `pyintel.py structure` (griffe 2.2.0, static)
#   cdocs.json       `pyintel.py cdocs` (pinned CPython 3.13.15, stdlib imports only)
# Every artefact is a deterministic function of (clone, venv, toolchain) and carries
# no absolute path except env.json's `stdlibDir` / `sitePackages` roots, which the
# adapter uses to relativise paths and never copies into a sidecar.
set -euo pipefail

HERE="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
# the tools root defaults to `<checkout>/../typecoding-ctx-corpus/tools` (the layout of this
# machine) and carries no user/home path; set INTEL_TOOLS on any other host
INTEL_TOOLS="${INTEL_TOOLS:-$(cd "$HERE/../../../../../../.." && pwd)/typecoding-ctx-corpus/tools}"
PY_TOOLS="$INTEL_TOOLS/python"

clone="${1:?abs clone path}"; slug="${2:?slug}"; work="${3:?work dir}"; shift 3
parser="auto"
while [ $# -gt 0 ]; do
  case "$1" in
    --parser) parser="$2"; shift 2 ;;
    *) echo "extract.sh: unknown argument $1" >&2; exit 2 ;;
  esac
done
case "$clone" in /*) ;; *) echo "extract.sh: the clone path must be absolute" >&2; exit 2 ;; esac

VENV="${INTEL_PY_VENV:-$PY_TOOLS/venvs/$slug}"
TOOLS_PY="${INTEL_PY_TOOLS_PYTHON:-$PY_TOOLS/venv/bin/python}"
SCIP_PYTHON="${INTEL_SCIP_PYTHON:-$PY_TOOLS/npm/node_modules/.bin/scip-python}"
PYRIGHT="${INTEL_PY_PYRIGHT:-$PY_TOOLS/npm/node_modules/.bin/pyright-langserver}"
TYPESHED="$PY_TOOLS/npm/node_modules/@sourcegraph/scip-python/dist/typeshed-fallback/stdlib"
for f in "$VENV/bin/python" "$TOOLS_PY" "$SCIP_PYTHON" "$PYRIGHT" "$TYPESHED/builtins.pyi"; do
  [ -e "$f" ] || { echo "extract.sh: missing $f — run deps.sh toolchain / deps.sh clone first" >&2; exit 4; }
done
for f in positions.json names.json cdocs-in.json; do
  [ -f "$work/$f" ] || { cat >&2 <<MSG
extract.sh: missing phase-1 input $work/$f
  The phase-1 inputs are written by the adapter, not by this script. Produce them once with a
  normal host build into the same work dir and copy the three files over:
    INTEL_WORK_DIR=<work root> pnpm --filter @monkeytype/frontend build-codebases \\
      python $slug $clone --intel=precise
    cp <work root>/python/$slug/{positions,names,cdocs-in}.json $work/
  They are a pure function of the SCIP index, so a copy from any host is valid.
MSG
    exit 4; }
done
mkdir -p "$work"

t() { date +%s.%N; }
t0="$(t)"
# 1. environment (dist versions, stdlib names, roots) under the PROJECT venv
"$VENV/bin/python" "$HERE/pyintel.py" env > "$work/env.json"

# 2. scip-python with the platform pin (same merge as lang/python/index.ts pinPyrightConfig)
version="$(git -C "$clone" rev-parse HEAD)"
cfg="$clone/pyrightconfig.json"
had_cfg=0
# an UNTRACKED pyrightconfig.json is our own pin left behind by an interrupted run, never a
# repo setting: drop it, or every later ingest faithfully "restores" the leftover over the
# repo's own [tool.pyright] (same rule as lang/python/index.ts pinPyrightConfig)
if [ -f "$cfg" ]; then
  if git -C "$clone" ls-files --error-unmatch -- pyrightconfig.json >/dev/null 2>&1; then
    had_cfg=1; cp "$cfg" "$work/pyrightconfig.orig.json"
  else
    echo "extract.sh: discarding an untracked pyrightconfig.json (leftover of an interrupted run)" >&2
    rm -f "$cfg"
  fi
fi
"$TOOLS_PY" - "$clone" <<'EOF'
import json, os, sys, tomllib
clone = sys.argv[1]; target = os.path.join(clone, "pyrightconfig.json"); base = {}
if os.path.exists(target):
    try:
        base = json.load(open(target, encoding="utf-8"))
    except Exception:
        base = {}
elif os.path.exists(os.path.join(clone, "pyproject.toml")):
    try:
        base = tomllib.load(open(os.path.join(clone, "pyproject.toml"), "rb")).get("tool", {}).get("pyright", {})
    except Exception:
        base = {}
base.update({"pythonPlatform": "Linux", "pythonVersion": "3.13"})
with open(target, "w", encoding="utf-8") as fh:
    json.dump(base, fh, indent=2); fh.write("\n")
EOF
restore() {
  if [ "$had_cfg" = 1 ]; then cp "$work/pyrightconfig.orig.json" "$cfg"; else rm -f "$cfg"; fi
}
trap restore EXIT
t1="$(t)"
( cd "$clone" && PATH="$VENV/bin:$PATH" VIRTUAL_ENV="$VENV" \
  "$SCIP_PYTHON" index . --project-name "$slug" --project-version "$version" --output "$work/index.scip" --quiet )
t2="$(t)"

# 3. pyright hover for the unannotated locals (still under the platform pin)
"$TOOLS_PY" "$HERE/pyintel.py" hover --clone "$clone" --python "$VENV/bin/python" --server "$PYRIGHT" \
  --positions "$work/positions.json" --out "$work/hover.json" 2> "$work/hover.err"
restore; trap - EXIT
t3="$(t)"

# 4. griffe structure
"$TOOLS_PY" "$HERE/pyintel.py" structure --clone "$clone" --env "$work/env.json" --names "$work/names.json" \
  --typeshed "$TYPESHED" --parser "$parser" --out "$work/structure.json" 2> "$work/structure.err"
t4="$(t)"

# 5. C-object docstrings
"$TOOLS_PY" "$HERE/pyintel.py" cdocs --names "$work/cdocs-in.json" --typeshed "$TYPESHED" --out "$work/cdocs.json"
t5="$(t)"

"$TOOLS_PY" - "$t0" "$t1" "$t2" "$t3" "$t4" "$t5" "$work" <<'EOF'
import json, sys
t = [float(x) for x in sys.argv[1:7]]
out = {"envS": round(t[1]-t[0], 2), "scipPythonS": round(t[2]-t[1], 2), "hoverS": round(t[3]-t[2], 2),
       "structureS": round(t[4]-t[3], 2), "cdocsS": round(t[5]-t[4], 2), "totalS": round(t[5]-t[0], 2)}
json.dump(out, open(sys.argv[7] + "/extract-timing.json", "w"), indent=1)
print("extract.sh:", json.dumps(out))
EOF
