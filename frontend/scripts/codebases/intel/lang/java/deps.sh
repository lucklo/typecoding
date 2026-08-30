#!/usr/bin/env bash
# deps.sh — toolchain + dependency setup for the Java intel extractor (javaintel).
#
#   deps.sh --requirements      print the (optional) system pre-steps per OS
#   deps.sh toolchain           install the pinned Temurin JDK (adoptium tarball,
#                               sha256 verified) into $INTEL_TOOLS/java/jdk/<ver>/<os>-<arch>,
#                               extract its lib/src.zip (the stdlib source tree the
#                               extractor attributes docs/params/lines from), install
#                               the pinned Maven, compile javaintel with that JDK
#   deps.sh clone <dir>         resolve every Maven module of a clone: prints the
#                               compile+test classpath, fetches -sources.jars, runs
#                               generate-sources (templated/generated code), and writes
#                               $INTEL_TOOLS/java/work/<basename>/deps.json with
#                               OS-independent (m2-relative) jar paths + coordinates
#   deps.sh clean <dir>         remove the target/ dirs Maven wrote into the clone
#   deps.sh truth-tool          download jdtls (oracle only) into $INTEL_TOOLS/java/jdtls
#   deps.sh env                 print the exports the extractor runs with
#
# Idempotent; Linux (x86_64 + aarch64) and macOS (arm64 + x86_64); no brew/apt.
# Pins come from tools.lock.json next to this script. Env overrides:
#   INTEL_TOOLS   tools dir — resolved by lang/tools-dir.sh, the ONE rule shared with
#                 lang/tools.ts (env, else the sibling corpus tools dir, else the tools dir
#                 next to <repo>/codebase's target, else <repo>/.intel-tools)
set -euo pipefail

HERE="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
REPO="$(cd "$HERE/../../../../../.." && pwd)"
LOCK="$HERE/tools.lock.json"

# THE resolution rule, shared with lang/tools.ts (trust finding N3): one file,
# sourced here, so `deps.sh toolchain` installs where the extractor looks.
. "$HERE/../tools-dir.sh"
INTEL_TOOLS="$(intel_tools_dir "$REPO")"
export INTEL_TOOLS

case "$(uname -s)" in
  Linux) OS=linux ;;
  Darwin) OS=mac ;;
  *) echo "deps.sh: unsupported OS $(uname -s)" >&2; exit 1 ;;
esac
case "$(uname -m)" in
  x86_64|amd64) ARCH=x64 ;;
  aarch64|arm64) ARCH=aarch64 ;;
  *) echo "deps.sh: unsupported arch $(uname -m)" >&2; exit 1 ;;
esac

# tools.lock.json is tiny; read it with the shell only (no jq/node needed)
lock_field() { # lock_field <tool> <field>
  awk -v tool="$1" -v field="$2" '
    /"tool":/ { cur = $0; sub(/.*"tool": *"/, "", cur); sub(/".*/, "", cur) }
    cur == tool && index($0, "\"" field "\":") { v = $0; sub(".*\"" field "\": *\"", "", v); sub(/".*/, "", v); print v; exit }
  ' "$LOCK"
}

JDK_VERSION="$(lock_field jdk version)"                 # 21.0.12.1+1
JDK_TAG="jdk-$JDK_VERSION"                              # jdk-21.0.12.1+1
JDK_FILE_VER="$(echo "$JDK_VERSION" | tr '+' '_')"     # 21.0.12.1_1
MAVEN_VERSION="$(lock_field maven version)"
JAVAINTEL_VERSION="$(lock_field javaintel version)"
JDTLS_VERSION="$(lock_field jdtls version)"

JAVA_DIR="$INTEL_TOOLS/java"
JDK_DIR="$JAVA_DIR/jdk/$JDK_VERSION/$OS-$ARCH"
if [ "$OS" = mac ]; then JDK_HOME="$JDK_DIR/Contents/Home"; else JDK_HOME="$JDK_DIR"; fi
JDK_SRC="$JAVA_DIR/jdk/$JDK_VERSION/$OS-$ARCH-src"
MAVEN_HOME="$JAVA_DIR/maven/apache-maven-$MAVEN_VERSION"
M2="$JAVA_DIR/m2"
JAVAINTEL_DIR="$JAVA_DIR/javaintel"
WORK="$JAVA_DIR/work"
JAVAC_EXPORTS="--add-exports jdk.compiler/com.sun.tools.javac.code=ALL-UNNAMED --add-exports jdk.compiler/com.sun.tools.javac.tree=ALL-UNNAMED --add-exports jdk.compiler/com.sun.tools.javac.api=ALL-UNNAMED"

sha256() {
  if command -v sha256sum >/dev/null 2>&1; then sha256sum "$1" | awk '{print $1}'
  else shasum -a 256 "$1" | awk '{print $1}'; fi
}
sha512() {
  if command -v sha512sum >/dev/null 2>&1; then sha512sum "$1" | awk '{print $1}'
  else shasum -a 512 "$1" | awk '{print $1}'; fi
}
source_hash() { cat "$HERE"/javaintel/*.java | sha256 /dev/stdin; }

requirements() {
  cat <<EOF
Java intel extractor — system requirements (optional pre-steps; everything else is installed by this script into \$INTEL_TOOLS)
  linux (Ubuntu 24.04 / Debian; x86_64 or aarch64):  apt-get install -y ca-certificates curl unzip   (tar + gzip are in the base image; the JDK needs no extra libs)
  macOS (arm64 or x86_64):                           nothing (curl, tar, unzip, shasum ship with the OS)
  network: once, for the Temurin JDK tarball (~200 MB), Maven (~10 MB), and Maven's dependency + plugin resolution per clone (gson ≈ 60 MB into \$INTEL_TOOLS/java/m2)
  disk:    JDK ~330 MB + extracted src.zip ~220 MB per os-arch, Maven 10 MB, m2 cache per corpus (gson 60 MB), work dir < 1 MB per clone
  no system JDK/Maven is used or required; the repo's own mvnw/gradlew are never run
  in a container (portability leg / CI): point INTEL_TOOLS at a CONTAINER-LOCAL dir (INTEL_TOOLS=/tmp/intel-tools) — installing into a
        bind-mounted tools dir as root leaves root-owned files the host user cannot rewrite; if the container must write into a mounted
        clone or out dir, run it with -u \$(id -u):\$(id -g) or chown those paths back afterwards
EOF
}

# Installing as root into a bind-mounted tools dir that a non-root host user also
# writes: the host cannot rewrite what root leaves behind. Warn, do not block —
# a genuinely root-owned ingest host is legitimate.
warn_if_root_in_shared_tools() {
  [ "$(id -u)" = 0 ] || return 0
  owner="$(ls -ld "$INTEL_TOOLS" 2>/dev/null | awk '{print $3}')"
  [ -n "$owner" ] && [ "$owner" != root ] || return 0
  echo "deps.sh: WARNING running as root but $INTEL_TOOLS is owned by '$owner' — installs will be root-owned." >&2
  echo "deps.sh:          use a container-local INTEL_TOOLS (see deps.sh --requirements) or chown back afterwards." >&2
}

toolchain() {
  mkdir -p "$JAVA_DIR/jdk/$JDK_VERSION" "$JAVA_DIR/maven" "$M2" "$JAVAINTEL_DIR" "$WORK"
  # 1. JDK
  if [ -x "$JDK_HOME/bin/javac" ] && "$JDK_HOME/bin/java" -version 2>&1 | grep -q "Temurin-$JDK_VERSION"; then
    echo "jdk: $JDK_TAG already at $JDK_HOME"
  else
    tarball="OpenJDK21U-jdk_${ARCH}_${OS}_hotspot_${JDK_FILE_VER}.tar.gz"
    url="https://github.com/adoptium/temurin21-binaries/releases/download/$(echo "$JDK_TAG" | sed 's/+/%2B/')/$tarball"
    want="$(lock_field jdk "$OS-$ARCH")"
    [ -n "$want" ] || { echo "deps.sh: no sha256 for $OS-$ARCH in $LOCK" >&2; exit 1; }
    tmp="$(mktemp -d "${TMPDIR:-/tmp}/jdk.XXXXXX")"
    echo "jdk: downloading $url"
    curl -fsSL "$url" -o "$tmp/$tarball"
    got="$(sha256 "$tmp/$tarball")"
    if [ "$got" != "$want" ]; then
      echo "deps.sh: sha256 mismatch for $tarball: got $got want $want" >&2; rm -rf "$tmp"; exit 1
    fi
    rm -rf "$JDK_DIR"; mkdir -p "$JDK_DIR"
    tar -C "$JDK_DIR" --strip-components=1 -xzf "$tmp/$tarball"
    rm -rf "$tmp"
    "$JDK_HOME/bin/java" -version 2>&1 | grep -q "Temurin-$JDK_VERSION" || { echo "deps.sh: installed JDK is not Temurin $JDK_VERSION" >&2; exit 1; }
    echo "jdk: installed $JDK_TAG at $JDK_HOME"
  fi
  # 2. stdlib sources (lib/src.zip → <module>/<pkg>/<Class>.java), used by --patch-module
  if [ -f "$JDK_SRC/.complete" ] && [ "$(cat "$JDK_SRC/.complete")" = "$JDK_VERSION" ]; then
    echo "jdk-src: already extracted at $JDK_SRC"
  else
    rm -rf "$JDK_SRC"; mkdir -p "$JDK_SRC"
    echo "jdk-src: extracting $JDK_HOME/lib/src.zip"
    if command -v unzip >/dev/null 2>&1; then
      unzip -qo "$JDK_HOME/lib/src.zip" -d "$JDK_SRC"
    else
      "$JDK_HOME/bin/jar" xf "$JDK_HOME/lib/src.zip" --dir="$JDK_SRC" 2>/dev/null || ( cd "$JDK_SRC" && "$JDK_HOME/bin/jar" xf "$JDK_HOME/lib/src.zip" )
    fi
    echo "$JDK_VERSION" > "$JDK_SRC/.complete"
    echo "jdk-src: $(find "$JDK_SRC" -name '*.java' | wc -l | tr -d ' ') files"
  fi
  # 3. Maven
  if [ -x "$MAVEN_HOME/bin/mvn" ]; then
    echo "maven: $MAVEN_VERSION already at $MAVEN_HOME"
  else
    tarball="apache-maven-$MAVEN_VERSION-bin.tar.gz"
    url="$(lock_field maven pin)"
    want="$(lock_field maven sha512)"
    tmp="$(mktemp -d "${TMPDIR:-/tmp}/mvn.XXXXXX")"
    echo "maven: downloading $url"
    curl -fsSL "$url" -o "$tmp/$tarball"
    got="$(sha512 "$tmp/$tarball")"
    if [ "$got" != "$want" ]; then
      echo "deps.sh: sha512 mismatch for $tarball" >&2; rm -rf "$tmp"; exit 1
    fi
    rm -rf "$MAVEN_HOME"
    tar -C "$JAVA_DIR/maven" -xzf "$tmp/$tarball"
    rm -rf "$tmp"
    echo "maven: installed $MAVEN_VERSION at $MAVEN_HOME"
  fi
  # 4. javaintel (compiled with the pinned JDK; source hash pins the build)
  want="$(source_hash)"
  if [ -f "$JAVAINTEL_DIR/source.sha256" ] && [ "$(cat "$JAVAINTEL_DIR/source.sha256")" = "$want" ] && [ -f "$JAVAINTEL_DIR/classes/javaintel/Main.class" ]; then
    echo "javaintel: $JAVAINTEL_VERSION already built ($want)"
  else
    echo "javaintel: compiling $JAVAINTEL_VERSION"
    rm -rf "$JAVAINTEL_DIR/classes"; mkdir -p "$JAVAINTEL_DIR/classes"
    # shellcheck disable=SC2086
    "$JDK_HOME/bin/javac" $JAVAC_EXPORTS -Xlint:none -proc:none -d "$JAVAINTEL_DIR/classes" "$HERE"/javaintel/*.java
    echo "$want" > "$JAVAINTEL_DIR/source.sha256"
    echo "javaintel: built into $JAVAINTEL_DIR/classes"
  fi
}

mvn_run() { # mvn_run <clone> <args…>
  local dir="$1"; shift
  ( cd "$dir" && JAVA_HOME="$JDK_HOME" MAVEN_OPTS="${MAVEN_OPTS:--Xmx1g -Djava.awt.headless=true}" \
      "$MAVEN_HOME/bin/mvn" --batch-mode --no-transfer-progress -Dmaven.repo.local="$M2" -Dstyle.color=never "$@" )
}

clone() {
  dir="${1:?clone dir}"
  dir="$(cd "$dir" && pwd)"
  [ -x "$JDK_HOME/bin/javac" ] && [ -x "$MAVEN_HOME/bin/mvn" ] || { echo "deps.sh: run 'deps.sh toolchain' first" >&2; exit 1; }
  [ -f "$dir/pom.xml" ] || { echo "deps.sh: $dir has no pom.xml (only Maven repos are supported by this extractor; Gradle repos → fallback tier)" >&2; exit 2; }
  name="$(basename "$dir")"
  out="$WORK/$name"; mkdir -p "$out"
  echo "deps: $name — mvn generate-test-sources(compile skipped) dependency:build-classpath dependency:sources (compile+test scope)"
  # 1+2. one reactor run through `generate-test-sources` — the phase AFTER `compile` in the default
  #      lifecycle. `compile` alone stops before it, so plugins bound to `generate-test-sources`
  #      (gson's protobuf-maven-plugin, build-helper add-test-source, …) never ran and the generated
  #      roots were missing from deps.json on any host whose clone had not been test-compiled by hand
  #      — a silent, host-dependent coverage difference. Compilation itself is still skipped
  #      (-Dmaven.main.skip; the lifecycle stops BEFORE test-compile, so no -Dmaven.test.skip is
  #      needed — and it must not be passed: gson's proto/pom.xml wires the protobuf plugin's own
  #      <skip> to ${maven.test.skip}, so setting it puts protoc back to sleep), but the `compile`
  #      phase stays in the lifecycle so Maven resolves reactor siblings to target/classes
  #      (MNG-2222) — which the extractor drops in favour of -sourcepath.
  #      Never packages or installs; -fae keeps going when one module (e.g. a native build) fails.
  mvn_run "$dir" -q -fae -DskipTests -Dmaven.main.skip=true -Dmdep.includeScope=test -Dmdep.outputFile=target/intel-classpath.txt -Dsilent=true \
      generate-test-sources dependency:build-classpath dependency:sources > "$out/mvn.log" 2>&1 \
      || echo "deps: maven reported failures (see $out/mvn.log) — modules without target/intel-classpath.txt get an empty classpath"
  # 3. deps.json: one entry per module dir that has sources; jar paths relative to the m2 repo
  "$JDK_HOME/bin/java" -cp "$JAVAINTEL_DIR/classes" javaintel.Deps "$dir" "$M2" "$out/deps.json"
  echo "deps: wrote $out/deps.json ($(grep -o '"dir"' "$out/deps.json" | wc -l | tr -d ' ') module(s))"
}

clean() {
  dir="${1:?clone dir}"
  find "$dir" -type d -name target -not -path '*/.git/*' -prune -exec rm -rf {} + 2>/dev/null || true
  echo "clean: removed Maven target/ dirs under $dir"
}

truth_tool() {
  mkdir -p "$JAVA_DIR/jdtls"
  if [ -d "$JAVA_DIR/jdtls/plugins" ] && ls "$JAVA_DIR/jdtls/plugins"/org.eclipse.equinox.launcher_*.jar >/dev/null 2>&1; then
    echo "jdtls: already at $JAVA_DIR/jdtls"; return
  fi
  base="https://download.eclipse.org/jdtls/milestones/$JDTLS_VERSION"
  # pinned by build stamp AND sha256: the milestone's latest.txt moves, and the
  # oracle has to answer with the same jdtls build every time it is re-run.
  file="$(lock_field jdtls file)"
  want="$(lock_field jdtls sha256)"
  [ -n "$file" ] && [ -n "$want" ] || { echo "deps.sh: no jdtls file/sha256 row in $LOCK" >&2; exit 1; }
  echo "jdtls: downloading $base/$file"
  tmp="$(mktemp -d "${TMPDIR:-/tmp}/jdtls.XXXXXX")"
  curl -fsSL "$base/$file" -o "$tmp/$file"
  got="$(sha256 "$tmp/$file")"
  if [ "$got" != "$want" ]; then
    echo "deps.sh: sha256 mismatch for $file: got $got want $want" >&2; rm -rf "$tmp"; exit 1
  fi
  tar -C "$JAVA_DIR/jdtls" -xzf "$tmp/$file"
  rm -rf "$tmp"
  echo "jdtls: installed $JDTLS_VERSION ($file) at $JAVA_DIR/jdtls"
}

env_print() {
  cat <<EOF
export INTEL_TOOLS="$INTEL_TOOLS"
export JAVA_HOME="$JDK_HOME"
export PATH="$JDK_HOME/bin:$MAVEN_HOME/bin:\$PATH"
export INTEL_JAVA_JDK_SRC="$JDK_SRC"
export INTEL_JAVA_M2="$M2"
export INTEL_JAVA_WORK="$WORK"
EOF
}

case "${1:-}" in
  --requirements|requirements) requirements ;;
  toolchain) warn_if_root_in_shared_tools; toolchain ;;
  clone) warn_if_root_in_shared_tools; clone "${2:-}" ;;
  clean) clean "${2:-}" ;;
  truth-tool) warn_if_root_in_shared_tools; truth_tool ;;
  env) env_print ;;
  *) echo "usage: deps.sh --requirements | toolchain | clone <dir> | clean <dir> | truth-tool | env" >&2; exit 1 ;;
esac
