#!/usr/bin/env bash
# deps.sh — PHP toolchain + clone preparation for the intel extractor (plan v3).
#
#   deps.sh --requirements      print the system packages needed per OS (the only
#                               brew/apt step; nothing here installs system-wide)
#   deps.sh toolchain           download the pinned phars from tools.lock.json into
#                               $INTEL_TOOLS/php (composer, phpstan, phpactor for the
#                               truth oracle), sha256-verified, idempotent
#   deps.sh clone <path>        `composer install` for one clone using slugs.json
#                               (COMPOSER_ROOT_VERSION, lock config) with the lock
#                               restored from / captured into
#                               $INTEL_CURATION/php/<slug>/composer.lock
#
# Both OSes: Linux (x86_64 + aarch64) and macOS are handled by the same code —
# the toolchain is pure PHP (phars); only `php` itself is a system requirement.
set -euo pipefail

HERE=$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)
REPO=$(cd "$HERE/../../../../../.." && pwd)
# THE resolution rule, shared with lang/tools.ts (trust finding N3): one file,
# sourced here, so `deps.sh toolchain` installs where the extractor looks.
. "$HERE/../tools-dir.sh"
INTEL_TOOLS="$(intel_tools_dir "$REPO")"
export INTEL_TOOLS
INTEL_CURATION=${INTEL_CURATION:-$REPO/curation}
PHP=${INTEL_PHP_BIN:-php}
TOOLS=$INTEL_TOOLS/php
LOCK=$HERE/tools.lock.json
SLUGS=$HERE/slugs.json

die() { echo "deps.sh: $*" >&2; exit 1; }

lock_field() { # lock_field <tool> <field>
  "$PHP" -r '$l = json_decode(file_get_contents($argv[1]), true); foreach ($l as $r) if ($r["tool"] === $argv[2]) { echo $r[$argv[3]] ?? ""; exit; }' "$LOCK" "$1" "$2"
}

sha256_of() {
  if command -v sha256sum >/dev/null 2>&1; then sha256sum "$1" | cut -d' ' -f1; else shasum -a 256 "$1" | cut -d' ' -f1; fi
}

fetch_phar() { # fetch_phar <tool> <filename>
  local tool=$1 file=$2 url sha want
  url=$(lock_field "$tool" pin)
  want=$(lock_field "$tool" sha256)
  if [ -f "$TOOLS/$file" ] && [ "$(sha256_of "$TOOLS/$file")" = "$want" ]; then
    echo "  $file: present ($want)"
    return
  fi
  echo "  $file: downloading $url"
  curl -fsSL -o "$TOOLS/$file.tmp" "$url"
  sha=$(sha256_of "$TOOLS/$file.tmp")
  [ "$sha" = "$want" ] || { rm -f "$TOOLS/$file.tmp"; die "$file sha256 $sha != pinned $want"; }
  mv "$TOOLS/$file.tmp" "$TOOLS/$file"
}

case "${1:-}" in
  --requirements)
    cat <<EOF
System requirements (the only packages installed outside \$INTEL_TOOLS):
  php >= 8.3 CLI with ext-mbstring, ext-xml/dom, ext-tokenizer, ext-json, ext-curl, ext-intl (filament), ext-ctype, ext-iconv,
    and ext-zip OR an \`unzip\` binary (Composer extracts dist archives; without either \`composer install\` fails)
    macOS:  brew install php            # 8.5.x with ext-zip (research + this round ran 8.5.9)
    Linux:  Ubuntu/Debian — the distro php may be older than 8.3; use ppa:ondrej/php:
              apt-get install -y software-properties-common && add-apt-repository -y ppa:ondrej/php \\
              && apt-get install -y php8.5-cli php8.5-mbstring php8.5-xml php8.5-curl php8.5-intl php8.5-zip unzip
            (x86_64 and aarch64 builds exist; verified aarch64 in ubuntu:24.04); alternative: the official php:8.5-cli image (+ apt-get install unzip git).
  git, curl, bash. No composer/phpstan system install: deps.sh toolchain downloads the pinned phars.
Environment: INTEL_TOOLS (default $INTEL_TOOLS), INTEL_CURATION (default $INTEL_CURATION), INTEL_PHP_BIN (default php).
EOF
    ;;
  toolchain)
    command -v "$PHP" >/dev/null 2>&1 || die "php not found — see deps.sh --requirements"
    ver=$("$PHP" -r 'echo PHP_VERSION;')
    "$PHP" -r 'exit(version_compare(PHP_VERSION, "8.3.0", ">=") ? 0 : 1);' || die "php $ver < 8.3"
    echo "php $ver ($(command -v "$PHP")), tools → $TOOLS"
    mkdir -p "$TOOLS" "$TOOLS/composer-home" "$TOOLS/composer-cache"
    fetch_phar composer composer.phar
    fetch_phar phpstan phpstan.phar
    fetch_phar phpactor phpactor.phar
    "$PHP" "$TOOLS/phpstan.phar" --version | grep -q "$(lock_field phpstan version)" || die "phpstan.phar version mismatch"
    echo "toolchain ok: composer $("$PHP" "$TOOLS/composer.phar" --version 2>/dev/null | head -1 | cut -d' ' -f3), $("$PHP" "$TOOLS/phpstan.phar" --version)"
    ;;
  clone)
    clone=${2:?clone path}
    [ -d "$clone" ] || die "no clone at $clone"
    clone=$(cd "$clone" && pwd)
    slug=$(basename "$clone")
    [ -f "$clone/composer.json" ] || die "$clone has no composer.json"
    [ -f "$TOOLS/composer.phar" ] || die "run deps.sh toolchain first"
    rootVersion=$("$PHP" -r '$s = json_decode(file_get_contents($argv[1]), true); echo $s[$argv[2]]["rootVersion"] ?? "dev-main";' "$SLUGS" "$slug")
    lockConfig=$("$PHP" -r '$s = json_decode(file_get_contents($argv[1]), true); echo !empty($s[$argv[2]]["lockConfig"]) ? 1 : 0;' "$SLUGS" "$slug")
    export COMPOSER_HOME="$TOOLS/composer-home" COMPOSER_CACHE_DIR="$TOOLS/composer-cache" COMPOSER_ROOT_VERSION="$rootVersion" COMPOSER_NO_INTERACTION=1
    cd "$clone"
    if [ "$lockConfig" = 1 ]; then
      "$PHP" "$TOOLS/composer.phar" config --no-plugins lock true
    fi
    curated="$INTEL_CURATION/php/$slug/composer.lock"
    if [ ! -f composer.lock ] && [ -f "$curated" ]; then
      echo "  restoring $curated"
      cp "$curated" composer.lock
    fi
    echo "  composer install ($slug, COMPOSER_ROOT_VERSION=$rootVersion)"
    "$PHP" "$TOOLS/composer.phar" install --no-interaction --no-progress --no-scripts --no-plugins --ignore-platform-reqs --no-ansi 2>&1 | grep -vE '^  - (Installing|Downloading|Extracting)' || true
    [ -f vendor/composer/installed.json ] || die "composer install produced no vendor/composer/installed.json"
    if [ ! -f "$curated" ] && [ -f composer.lock ]; then
      mkdir -p "$(dirname "$curated")"
      cp composer.lock "$curated"
      echo "  captured generated lock → $curated (commit it)"
    elif [ -f "$curated" ] && ! cmp -s composer.lock "$curated"; then
      echo "  WARNING: $clone/composer.lock differs from the curated lock — external symbols may drift" >&2
    fi
    echo "clone ok: $(ls vendor | wc -l | tr -d ' ') vendor dirs"
    ;;
  *)
    echo "usage: deps.sh --requirements | toolchain | clone <path>" >&2
    exit 2
    ;;
esac
