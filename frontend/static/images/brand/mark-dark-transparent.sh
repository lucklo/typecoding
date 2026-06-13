#!/usr/bin/env bash
# Build the "dark, transparent-corner" mark variant.
#
# mark-dark.svg is a dark rounded tile (#323437, rx=112) with the orange </> glyph.
# The 512x512 canvas corners OUTSIDE the rounded tile have no fill — they are
# transparent in the SVG — but the committed mark-dark.png baked them to opaque
# white. This script derives mark-dark-transparent.{svg,png} keeping the dark
# rounded tile while guaranteeing the corners (edges) stay transparent.
set -euo pipefail
cd "$(dirname "$0")"

SRC="mark-dark.svg"
SVG="mark-dark-transparent.svg"
PNG="mark-dark-transparent.png"
SIZE="${1:-512}"

# Derived SVG = source unchanged (dark tile kept; corners already transparent).
cp "$SRC" "$SVG"

# Rasterize on a transparent canvas so the corners keep alpha=0.
# rsvg-convert preserves SVG alpha (no flattening to white).
rsvg-convert -w "$SIZE" -h "$SIZE" -b none "$SVG" -o "$PNG"

echo "wrote $SVG"
echo "wrote $PNG (${SIZE}x${SIZE})"
