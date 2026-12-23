#!/bin/bash
# Build and stage a disposable-network app separately from Developer ID releases.
set -euo pipefail
cd "$(dirname "$0")/../.."
[[ $(uname -sm) == 'Darwin arm64' ]] || { echo 'Apple silicon required' >&2; exit 1; }
[[ -z $(git status --porcelain) ]] || { echo 'Clean checkout required' >&2; exit 1; }
sha=$(git rev-parse HEAD)
version=$(cat VERSION)
[[ $version =~ ^[0-9]+\.[0-9]+\.[0-9]+$ && $sha =~ ^[a-f0-9]{40}$ ]]
app='Xln Wallet.app'
bundle="native/dist/desktop/mac-arm64/$app"
out="native/dist/testnet/$sha"
[[ ! -e "$out" ]] || { echo "Already staged at $out" >&2; exit 1; }
bun run test:cleanup --scope=desktop --reason=mac-package
bun run native desktop --local-app --smoke
[[ $(git rev-parse HEAD) == "$sha" && -z $(git status --porcelain) ]]
[[ $(plutil -extract CFBundleShortVersionString raw -o - "$bundle/Contents/Info.plist") == "$version" ]]
[[ $(plutil -extract CFBundleIdentifier raw -o - "$bundle/Contents/Info.plist") == finance.xln.wallet.desktop.testnet ]]
mkdir -p native/dist/testnet
temp=$(mktemp -d native/dist/testnet/stage.XXXXXXXX)
trap 'rm -rf -- "$temp"' EXIT
mkdir -p "$temp/web/downloads"
file="xln-testnet-$sha-mac-arm64.zip"
archive="$temp/web/downloads/$file"
ditto -c -k --sequesterRsrc --keepParent "$bundle" "$archive"
ditto -x -k "$archive" "$temp/check"
copy="$temp/check/$app"
codesign --verify --deep --strict "$copy"
identity=$(codesign -dv "$copy" 2>&1)
grep -Fxq 'Signature=adhoc' <<< "$identity"
cmp "$bundle/Contents/MacOS/XLN" "$copy/Contents/MacOS/XLN"
mkdir "$temp/profile"
XLN_ELECTRON_SMOKE=1 "$copy/Contents/MacOS/XLN" --user-data-dir="$PWD/$temp/profile" 2>&1 | tee "$temp/smoke.log"
grep -Fxq XLN_ELECTRON_SMOKE_READY "$temp/smoke.log"
digest=$(shasum -a 256 "$archive" | cut -d ' ' -f 1)
printf '{"channel":"testnet","arch":"arm64","version":"%s","sha":"%s","url":"/downloads/%s","sha256":"%s"}\n' \
  "$version" "$sha" "$file" "$digest" > "$temp/web/macos-release.json"
mv "$temp/web" "$out"
echo "Testnet only · ad hoc signature · $out"
