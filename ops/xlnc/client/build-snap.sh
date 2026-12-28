#!/usr/bin/env bash
# Both build scripts call this after pinning both archives and creating a fresh XLNC distribution.
set -euo pipefail
[[ $# == 3 ]] || exit 2
here=$(cd "$(dirname "$0")" && pwd)
jdk="${JAVA_HOME:?Set JAVA_HOME to JDK 21.0.11}/bin"
[[ $("$jdk/javac" -version) == "javac 21.0.11" ]] || { echo 'XLNC SNAP requires JDK 21.0.11' >&2; exit 1; }
lib=$(cd "$2" && pwd)
module="$lib/besu-ethereum-eth-25.9.0.jar"
work=$3
name=org/hyperledger/besu/ethereum/eth/sync/SavePreMergeHeadersStep
entry="$name.class"
mkdir "$work"
work=$(cd "$work" && pwd)
mkdir "$work/classes" "$work/before" "$work/after"
tar -xzOf "$1" "besu-25.9.0/ethereum/eth/src/main/java/$name.java" > "$work/SavePreMergeHeadersStep.java"
(cd "$work" && GIT_CEILING_DIRECTORIES="$(dirname "$work")" git apply "$here/snap.patch")
"$jdk/javac" -proc:none -g:none --release 21 -cp "$lib/*" -d "$work/classes" "$work/SavePreMergeHeadersStep.java"

# Keep the original manifest and every other entry. Never load a shadow class from a second JAR.
cp "$module" "$work/new.jar"
TZ=UTC "$jdk/jar" --update --file "$work/new.jar" --date=2025-09-24T00:00:00Z -C "$work/classes" "$entry"
"$jdk/jar" --list --file "$module" | LC_ALL=C sort > "$work/entries"
"$jdk/jar" --list --file "$work/new.jar" | LC_ALL=C sort | cmp "$work/entries" -
(cd "$work/before" && "$jdk/jar" --extract --file "$module")
(cd "$work/after" && "$jdk/jar" --extract --file "$work/new.jar")
cmp "$work/classes/$entry" "$work/after/$entry"
"$jdk/javap" -c -p "$work/after/$entry" > "$work/step.txt"
grep -q 'instanceof.*consensus/qbft/validator/ForkingValidatorProvider' "$work/step.txt"
if cmp -s "$work/before/$entry" "$work/after/$entry"; then
  echo 'XLNC SNAP change missing' >&2
  exit 1
fi
mv "$work/before/$entry" "$work/original.class"
mv "$work/after/$entry" "$work/patched.class"
diff -qr "$work/before" "$work/after"
expected=1c2b73b880235ac47cd33dfa246ffb5dcde0788c6f56d507af6010558d36f3c7
[[ $(shasum -a 256 < "$work/new.jar" | cut -d' ' -f1) == "$expected" ]] || { echo "Unexpected XLNC SNAP build" >&2; exit 1; }
mv "$work/new.jar" "$module"
shasum -a 256 "$module"
