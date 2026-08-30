#!/usr/bin/env bash
# deps.sh — toolchain + dependency setup for the Kotlin intel extractor (kintel).
#
#   deps.sh --requirements      print the (optional) system pre-steps per OS
#   deps.sh toolchain           install the pinned Temurin JDK 21 (sha256 verified)
#                               into $INTEL_TOOLS/kotlin/jdk/<os>-<arch>/, the pinned
#                               Analysis API + compiler jars into $INTEL_TOOLS/kotlin/lib/
#                               (sha256 verified) and compile kintel/Kintel.kt into
#                               $INTEL_TOOLS/kotlin/kintel/kintel.jar
#   deps.sh clone <dir>         prepare one clone: write the lock
#                               curation/kotlin/<slug>/intel-modules.json (ONE Gradle run
#                               with intel-modules.init.gradle when the lock is missing;
#                               network) and mirror every locked artifact into
#                               $INTEL_TOOLS/kotlin/m2/<g>/<a>/<v>/ (jar copied from the
#                               Gradle cache or downloaded from Maven Central, sha1
#                               verified; -sources.jar downloaded + unpacked when
#                               published — a non-404 failure aborts instead of
#                               caching "no sources"). The clone is left exactly as
#                               it was found: the one Gradle run creates
#                               .gradle/.kotlin/build dirs inside it and this script
#                               deletes the ones it created before returning.
#   deps.sh env                 print the exports the extractor runs with
#
# Idempotent; Linux (x86_64 + aarch64) and macOS (arm64 + x86_64); no brew/apt.
# Pins come from tools.lock.json next to this script. Env overrides:
#   INTEL_TOOLS   tools dir — resolved by lang/tools-dir.sh, the ONE rule shared with
#                 lang/tools.ts (env, else the sibling corpus tools dir, else the tools dir
#                 next to <repo>/codebase's target, else <repo>/.intel-tools)
#   INTEL_JDK     use this JDK home instead of the pinned Temurin (NOT portable:
#                 its version reaches def.version of every JDK symbol)
#   GRADLE_USER_HOME  Gradle cache for the lock step (default $INTEL_TOOLS/kotlin/gradle-home)
set -euo pipefail

HERE="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
REPO="$(cd "$HERE/../../../../../.." && pwd)"
LOCK="$HERE/tools.lock.json"

# THE resolution rule, shared with lang/tools.ts (trust finding N3): one file,
# sourced here, so `deps.sh toolchain` installs where the extractor looks.
. "$HERE/../tools-dir.sh"
INTEL_TOOLS="$(intel_tools_dir "$REPO")"
export INTEL_TOOLS
KT="$INTEL_TOOLS/kotlin"

case "$(uname -s)" in
  Linux) OS=linux; JOS=linux ;;
  Darwin) OS=darwin; JOS=mac ;;
  *) echo "deps.sh: unsupported OS $(uname -s)" >&2; exit 1 ;;
esac
case "$(uname -m)" in
  x86_64|amd64) ARCH=amd64; JARCH=x64 ;;
  aarch64|arm64) ARCH=arm64; JARCH=aarch64 ;;
  *) echo "deps.sh: unsupported arch $(uname -m)" >&2; exit 1 ;;
esac

lock_field() { # lock_field <tool> <field>
  awk -v tool="$1" -v field="$2" '
    /"tool":/ { cur = $0; sub(/.*"tool": *"/, "", cur); sub(/".*/, "", cur) }
    cur == tool && index($0, "\"" field "\":") { v = $0; sub(".*\"" field "\": *\"", "", v); sub(/".*/, "", v); print v; exit }
  ' "$LOCK"
}

JDK_VERSION="$(lock_field jdk version)"            # 21.0.12.1+1
JDK_DIR="$KT/jdk/$OS-$ARCH/jdk-$JDK_VERSION"
if [ "$OS" = darwin ]; then JDK_HOME_PIN="$JDK_DIR/Contents/Home"; else JDK_HOME_PIN="$JDK_DIR"; fi
JDK_HOME="${INTEL_JDK:-$JDK_HOME_PIN}"
AN_VERSION="$(lock_field analysis-kotlin-symbols version)"
KC_VERSION="$(lock_field kotlin-compiler-embeddable version)"
KINTEL_VERSION="$(lock_field kintel version)"
LIB="$KT/lib"
KINTEL_JAR="${KINTEL_JAR:-$KT/kintel/kintel.jar}"
export GRADLE_USER_HOME="${GRADLE_USER_HOME:-$KT/gradle-home}"
M2="$KT/m2"
MAVEN="${INTEL_MAVEN:-https://repo1.maven.org/maven2}"   # overridable for an internal mirror / tests

sha256() {
  if command -v sha256sum >/dev/null 2>&1; then sha256sum "$1" | awk '{print $1}'
  else shasum -a 256 "$1" | awk '{print $1}'; fi
}
sha1() {
  if command -v sha1sum >/dev/null 2>&1; then sha1sum "$1" | awk '{print $1}'
  else shasum -a 1 "$1" | awk '{print $1}'; fi
}

# fetch <url> <dest> <sha256|-> : download once, verify
fetch() {
  local url="$1" dest="$2" want="$3"
  if [ -f "$dest" ] && { [ "$want" = "-" ] || [ "$(sha256 "$dest")" = "$want" ]; }; then return 0; fi
  mkdir -p "$(dirname "$dest")"
  echo "deps: downloading $url"
  curl -fsSL "$url" -o "$dest.part"
  if [ "$want" != "-" ]; then
    local got; got="$(sha256 "$dest.part")"
    if [ "$got" != "$want" ]; then echo "deps.sh: sha256 mismatch for $url: got $got want $want" >&2; rm -f "$dest.part"; exit 1; fi
  fi
  mv "$dest.part" "$dest"
}

requirements() {
  cat <<EOF
Kotlin intel extractor — system requirements (optional pre-steps; everything else is installed by this script into \$INTEL_TOOLS)
  linux (Ubuntu 24.04 / Debian; x86_64 or aarch64):  apt-get install -y ca-certificates curl unzip   (tar + gzip are in the base image; add xz-utils only if you unpack the official node 24 .tar.xz — node is needed for lock-from-gradle.mjs)
  macOS (arm64 or x86_64):                           nothing (curl, tar, unzip, shasum ship with the OS)
  network: once, for the Temurin JDK tarball (~200 MB), 8 jars from Maven Central (~150 MB), the repo's Gradle wrapper + plugins
           (~500 MB per Gradle major, lock step only) and the locked artifacts (+ -sources.jar) per clone
  disk:    ~330 MB JDK + 150 MB jars + Gradle home (clikt 500 MB; deletable after the lock exists) + m2 mirror (clikt 30 MB)
  RAM:     kintel -Xmx4g (clikt peaks well below 1 GB); Gradle lock step ~1 GB
EOF
}

toolchain() {
  mkdir -p "$KT" "$LIB" "$KT/kintel" "$M2"
  # 1. JDK
  if [ -n "${INTEL_JDK:-}" ]; then
    echo "jdk: using INTEL_JDK=$INTEL_JDK (unpinned)"
  elif [ -x "$JDK_HOME_PIN/bin/java" ]; then
    echo "jdk: $JDK_VERSION already at $JDK_HOME_PIN"
  else
    local ver="${JDK_VERSION%%+*}" build="${JDK_VERSION##*+}"
    local tarball="OpenJDK21U-jdk_${JARCH}_${JOS}_hotspot_${ver}_${build}.tar.gz"
    local url="https://github.com/adoptium/temurin21-binaries/releases/download/jdk-${ver}%2B${build}/$tarball"
    local want; want="$(lock_field jdk "$OS-$ARCH")"
    [ -n "$want" ] || { echo "deps.sh: no jdk sha256 for $OS-$ARCH in $LOCK" >&2; exit 1; }
    local tmp; tmp="$(mktemp -d "${TMPDIR:-/tmp}/jdk.XXXXXX")"
    fetch "$url" "$tmp/$tarball" "$want"
    mkdir -p "$KT/jdk/$OS-$ARCH"
    rm -rf "$JDK_DIR"
    tar -C "$KT/jdk/$OS-$ARCH" -xzf "$tmp/$tarball"
    rm -rf "$tmp"
    [ -x "$JDK_HOME_PIN/bin/java" ] || { echo "deps.sh: JDK did not unpack to $JDK_HOME_PIN" >&2; ls "$KT/jdk/$OS-$ARCH" >&2; exit 1; }
    echo "jdk: installed $JDK_VERSION at $JDK_HOME_PIN"
  fi
  # 2. jars (Analysis API fat jar + the compiler that builds kintel)
  fetch "$MAVEN/org/jetbrains/dokka/analysis-kotlin-symbols/$AN_VERSION/analysis-kotlin-symbols-$AN_VERSION.jar" "$LIB/analysis-kotlin-symbols-$AN_VERSION.jar" "$(lock_field analysis-kotlin-symbols jar)"
  local jar coord
  for coord in \
    "org/jetbrains/kotlin/kotlin-compiler-embeddable/$KC_VERSION/kotlin-compiler-embeddable-$KC_VERSION.jar" \
    "org/jetbrains/kotlin/kotlin-stdlib/$KC_VERSION/kotlin-stdlib-$KC_VERSION.jar" \
    "org/jetbrains/kotlin/kotlin-script-runtime/$KC_VERSION/kotlin-script-runtime-$KC_VERSION.jar" \
    "org/jetbrains/kotlin/kotlin-reflect/1.6.10/kotlin-reflect-1.6.10.jar" \
    "org/jetbrains/kotlin/kotlin-daemon-embeddable/$KC_VERSION/kotlin-daemon-embeddable-$KC_VERSION.jar" \
    "org/jetbrains/kotlinx/kotlinx-coroutines-core-jvm/1.8.0/kotlinx-coroutines-core-jvm-1.8.0.jar" \
    "org/jetbrains/annotations/13.0/annotations-13.0.jar"; do
    jar="$(basename "$coord")"
    fetch "$MAVEN/$coord" "$LIB/$jar" "$(lock_field kotlin-compiler-embeddable "$jar")"
  done
  # 3. kintel
  local src="$HERE/kintel/Kintel.kt"
  if [ -f "$KINTEL_JAR" ] && [ "$KINTEL_JAR" -nt "$src" ] && [ "$("$JDK_HOME/bin/java" -cp "$KINTEL_JAR:$LIB/analysis-kotlin-symbols-$AN_VERSION.jar" KintelKt -version 2>/dev/null)" = "kintel $KINTEL_VERSION" ]; then
    echo "kintel: $KINTEL_VERSION already at $KINTEL_JAR"
  else
    echo "kintel: compiling $KINTEL_VERSION with kotlin-compiler-embeddable $KC_VERSION"
    local kcp="$LIB/kotlin-compiler-embeddable-$KC_VERSION.jar:$LIB/kotlin-stdlib-$KC_VERSION.jar:$LIB/kotlin-script-runtime-$KC_VERSION.jar:$LIB/kotlin-reflect-1.6.10.jar:$LIB/kotlin-daemon-embeddable-$KC_VERSION.jar:$LIB/kotlinx-coroutines-core-jvm-1.8.0.jar:$LIB/annotations-13.0.jar"
    "$JDK_HOME/bin/java" -Xmx2g -cp "$kcp" org.jetbrains.kotlin.cli.jvm.K2JVMCompiler -no-stdlib -no-reflect \
      -cp "$LIB/analysis-kotlin-symbols-$AN_VERSION.jar:$LIB/kotlin-stdlib-$KC_VERSION.jar" \
      -Xskip-prerelease-check -Xallow-unstable-dependencies -Xsuppress-version-warnings -nowarn -jvm-target 21 \
      -d "$KINTEL_JAR" "$src"
    [ "$("$JDK_HOME/bin/java" -cp "$KINTEL_JAR:$LIB/analysis-kotlin-symbols-$AN_VERSION.jar" KintelKt -version)" = "kintel $KINTEL_VERSION" ] || { echo "deps.sh: built kintel is not $KINTEL_VERSION" >&2; exit 1; }
    echo "kintel: built $KINTEL_JAR"
  fi
}

# mirror one artifact: m2/<g path>/<a>/<v>/<a>-<v>.jar (+ -sources/ dir or .nosources)
mirror_artifact() {
  local coord="$1" sha="$2" cached="$3"
  local g="${coord%%:*}" rest="${coord#*:}" a v
  a="${rest%%:*}"; v="${rest#*:}"
  local dir="$M2/${g//.//}/$a/$v" jar="$M2/${g//.//}/$a/$v/$a-$v.jar"
  mkdir -p "$dir"
  if [ ! -f "$jar" ] || { [ -n "$sha" ] && [ "$(sha1 "$jar")" != "$sha" ]; }; then
    local src=""
    if [ -n "$sha" ] && [ -n "$cached" ] && [ -f "$GRADLE_USER_HOME/caches/modules-2/files-2.1/$g/$a/$v/$sha/$cached" ]; then
      src="$GRADLE_USER_HOME/caches/modules-2/files-2.1/$g/$a/$v/$sha/$cached"
      cp "$src" "$jar.part"
    else
      echo "deps: downloading $MAVEN/${g//.//}/$a/$v/$a-$v.jar"
      curl -fsSL "$MAVEN/${g//.//}/$a/$v/$a-$v.jar" -o "$jar.part"
    fi
    if [ -n "$sha" ] && [ "$(sha1 "$jar.part")" != "$sha" ]; then
      echo "deps.sh: sha1 mismatch for $coord (got $(sha1 "$jar.part") want $sha)" >&2; rm -f "$jar.part"; exit 1
    fi
    mv "$jar.part" "$jar"
  fi
  if [ ! -d "$dir/$a-$v-sources" ] && [ ! -f "$dir/$a-$v.nosources" ]; then
    # Whether an artifact has sources decides whether its symbols carry KDoc,
    # so "no sources" must mean "Maven Central has none" and never "the network
    # hiccuped": a cached transient failure would silently drop docs from every
    # sidecar on this host and break byte-identity against the other OS.
    local sj="$dir/$a-$v-sources.jar" code
    code="$(curl -sL "$MAVEN/${g//.//}/$a/$v/$a-$v-sources.jar" -o "$sj.part" -w '%{http_code}')" || code=000
    case "$code" in
      200)
        mv "$sj.part" "$sj"
        rm -rf "$dir/$a-$v-sources.part"
        mkdir -p "$dir/$a-$v-sources.part"
        unzip -qo "$sj" -d "$dir/$a-$v-sources.part" -x 'META-INF/*' || true
        mv "$dir/$a-$v-sources.part" "$dir/$a-$v-sources"
        rm -f "$sj"
        ;;
      404|403|410)  # definitively not published
        rm -f "$sj.part"; : > "$dir/$a-$v.nosources"
        ;;
      *)
        rm -f "$sj.part"
        echo "deps.sh: $coord -sources.jar fetch returned HTTP $code — refusing to record 'no sources' for a transient failure (it would silently remove this artifact's docs from every sidecar). Fix the network and re-run 'deps.sh clone'." >&2
        exit 1
        ;;
    esac
  fi
}

# The clones are SHARED between agents/rounds: list the scratch dirs a Gradle
# run creates inside one so `clone` can delete exactly the ones it introduced.
scratch_dirs() {
  find "$1" -type d \( -name .gradle -o -name .kotlin -o -name build \) \
    -not -path '*/.git/*' -prune -print 2>/dev/null | LC_ALL=C sort
}

clone() {
  local dir="${1:?clone dir}"
  dir="$(cd "$dir" && pwd)"
  local slug; slug="$(basename "$dir")"
  local lock="$REPO/curation/kotlin/$slug/intel-modules.json"
  [ -x "$JDK_HOME/bin/java" ] || { echo "deps.sh: run 'deps.sh toolchain' first (no JDK at $JDK_HOME)" >&2; exit 1; }
  command -v node >/dev/null 2>&1 || { echo "deps.sh: node is required (lock-from-gradle.mjs)" >&2; exit 1; }
  if [ ! -f "$lock" ]; then
    local gw="$dir/gradlew"
    [ -x "$gw" ] || { echo "deps.sh: $dir has no gradlew and no lock at $lock" >&2; exit 1; }
    local tmp; tmp="$(mktemp -d "${TMPDIR:-/tmp}/kintel-lock.XXXXXX")"
    echo "deps: $slug — Gradle lock step (GRADLE_USER_HOME=$GRADLE_USER_HOME, network)"
    scratch_dirs "$dir" > "$tmp/pre.txt"
    ( cd "$dir" && JAVA_HOME="$JDK_HOME" "$gw" --init-script "$HERE/intel-modules.init.gradle" intelModules "-PintelOut=$tmp/modules.jsonl" \
        --no-daemon --no-configuration-cache --console=plain -q -Pkotlin.native.ignoreDisabledTargets=true -Dorg.gradle.jvmargs=-Xmx2g )
    local gv; gv="$(sed -n 's#.*distributions/gradle-\([0-9.]*\)-.*#\1#p' "$dir/gradle/wrapper/gradle-wrapper.properties" 2>/dev/null | head -1)"
    node "$HERE/lock-from-gradle.mjs" "$tmp/modules.jsonl" "$lock" "--gradle=$gv"
    # restore the shared clone: delete only the .gradle/.kotlin/build dirs this
    # Gradle run created (anything that was already there is left alone)
    scratch_dirs "$dir" > "$tmp/post.txt"
    local n=0 d
    while IFS= read -r d; do
      [ -n "$d" ] || continue
      rm -rf "$d"; n=$((n + 1))
    done < <(comm -13 "$tmp/pre.txt" "$tmp/post.txt")
    [ "$n" -eq 0 ] || echo "deps: removed $n Gradle scratch dir(s) from the clone"
    rm -rf "$tmp"
  else
    echo "deps: $slug — lock present at $lock"
  fi
  # mirror every locked artifact (jar + sources)
  node -e '
    const l = JSON.parse(require("fs").readFileSync(process.argv[1], "utf8"));
    for (const [c, a] of Object.entries(l.artifacts)) console.log(`${c}\t${a.sha1 ?? ""}\t${a.cachedName ?? ""}`);
  ' "$lock" | while IFS=$'\t' read -r coord sha cached; do
    mirror_artifact "$coord" "$sha" "$cached"
  done
  echo "deps: done for $dir ($(node -e 'const l=JSON.parse(require("fs").readFileSync(process.argv[1],"utf8"));console.log(Object.keys(l.artifacts).length)' "$lock") artifact(s) mirrored under $M2)"
}

env_print() {
  cat <<EOF
export INTEL_TOOLS="$INTEL_TOOLS"
export JAVA_HOME="$JDK_HOME"
export PATH="$JDK_HOME/bin:\$PATH"
export KINTEL_JAR="$KINTEL_JAR"
export KINTEL_ANALYSIS_JAR="$LIB/analysis-kotlin-symbols-$AN_VERSION.jar"
export KINTEL_M2="$M2"
EOF
}

case "${1:-}" in
  --requirements|requirements) requirements ;;
  toolchain) toolchain ;;
  clone) clone "${2:-}" ;;
  env) env_print ;;
  *) echo "usage: deps.sh --requirements | toolchain | clone <dir> | env" >&2; exit 1 ;;
esac
