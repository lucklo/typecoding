#!/usr/bin/env bash
# Generates the typecode.sh favicon / PWA icon / OG image set from the master
# SVGs in frontend/brand/. Re-run after editing a source SVG; outputs are
# committed. Requires `rsvg-convert` and ImageMagick (`magick`).
#
#   bash frontend/scripts/generate-brand-assets.sh
set -euo pipefail

cd "$(dirname "$0")/.."          # frontend/
BRAND="brand"
FAV="static/images/favicon"
ICONS="static/images/icons"
IMG="static/images"

command -v rsvg-convert >/dev/null || { echo "rsvg-convert not found"; exit 1; }
command -v magick >/dev/null || { echo "ImageMagick 'magick' not found"; exit 1; }

mkdir -p "$FAV" "$ICONS" "$IMG"

# square PNG from an SVG at a given size
png() { rsvg-convert -w "$2" -h "$2" "$1" -o "$3"; }

echo "favicons…"
cp "$BRAND/mark.svg" "$FAV/favicon.svg"
cp "$BRAND/safari-pinned-tab.svg" "$FAV/safari-pinned-tab.svg"
png "$BRAND/mark.svg" 16  "$FAV/favicon-16x16.png"
png "$BRAND/mark.svg" 32  "$FAV/favicon-32x32.png"
png "$BRAND/mark.svg" 48  /tmp/tcsh-fav-48.png
png "$BRAND/mark.svg" 180 "$FAV/apple-touch-icon.png"
png "$BRAND/mark.svg" 192 "$FAV/android-chrome-192x192.png"
png "$BRAND/mark.svg" 512 "$FAV/android-chrome-512x512.png"
magick "$FAV/favicon-16x16.png" "$FAV/favicon-32x32.png" /tmp/tcsh-fav-48.png "$FAV/favicon.ico"

echo "windows tiles…"
png "$BRAND/mark.svg" 128 "$FAV/mstile-70x70.png"
png "$BRAND/mark.svg" 270 "$FAV/mstile-150x150.png"
png "$BRAND/mark.svg" 558 "$FAV/mstile-310x310.png"
png "$BRAND/mark.svg" 270 /tmp/tcsh-tile.png
magick /tmp/tcsh-tile.png -background "#323437" -gravity center -extent 558x270 "$FAV/mstile-310x150.png"

echo "pwa icons…"
png "$BRAND/mark.svg"     512 "$ICONS/general_icon_x512.png"
png "$BRAND/maskable.svg" 512 "$ICONS/maskable_icon_x512.png"

echo "email logo + OG card…"
png "$BRAND/mark.svg" 512 "$IMG/logo.png"
rsvg-convert -w 1200 -h 630 "$BRAND/og.svg" -o "$IMG/social.png"

rm -f /tmp/tcsh-fav-48.png /tmp/tcsh-tile.png
echo "done."
