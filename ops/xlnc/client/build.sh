#!/usr/bin/env bash
# Compile the complete QBFT module from upstream source into a separate XLNC distribution.
set -euo pipefail
[[ $# == 3 ]] || { echo "Usage: $0 besu-25.9.0.tar.gz source-25.9.0.tar.gz NEW_DIRECTORY" >&2; exit 2; }
here=$(cd "$(dirname "$0")" && pwd)
jdk="${JAVA_HOME:?Set JAVA_HOME to JDK 21}/bin"
[[ $("$jdk/javac" -version) == "javac 21."* ]]
[[ $(shasum -a 256 < "$1" | cut -d' ' -f1) == 8f881667ae5e62970270d8184e6555657b12b3f9fa1c77114f7f8497118f6bc6 ]]
[[ $(shasum -a 256 < "$2" | cut -d' ' -f1) == 520dc4cc50854c22338a9b387c3b1fd8059a0b610a05540832baafe1e5fccc4a ]]
out=$3
mkdir "$out"
out=$(cd "$out" && pwd)
work=$(mktemp -d)
trap 'rm -rf "$work"' EXIT
module=besu-consensus-qbft-25.9.0.jar
tar -xzf "$1" -C "$out" --strip-components 1 --exclude="*/lib/$module"
tar -xzf "$2" -C "$work" --strip-components 6 besu-25.9.0/consensus/qbft/src/main/java
(cd "$work" && git apply "$here/consensus.patch")
mkdir "$work/classes"
find "$work/org" -name '*.java' -print0 | xargs -0 "$jdk/javac" -proc:none -g:none --release 21 \
  -cp "$out/lib/*" -d "$work/classes"
(
  cd "$work/classes"
  find org -type f | LC_ALL=C sort > ../entries
  "$jdk/jar" --create --no-manifest --file "$out/lib/$module" --date=2025-09-24T00:00:00Z @../entries
)
bash "$here/build-snap.sh" "$2" "$out/lib" "$work/snap"
"$jdk/javac" -proc:none -cp "$out/lib/*" -d "$work/check" "$here/CheckHeaders.java"
"$jdk/java" -cp "$work/check:$out/lib/*" CheckHeaders
shasum -a 256 "$out/lib/$module"
