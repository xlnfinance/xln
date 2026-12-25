#!/bin/bash
# Turns one finished run of desktop-testnet.yml, and the Mac build that the site offers, into one GitHub release.
#   publish-testnet-files.sh <run id>             collects and checks the files, publishes nothing
#   publish-testnet-files.sh <run id> --publish   also creates the GitHub release of this commit
# The site has to offer the Mac build of the same commit first (pack-mac-testnet.sh): its bytes are published as they are.
# After that, testnet-release.json from the same folder goes to the root of the site: it makes the page offer them.
set -euo pipefail
run=${1:?run id of desktop-testnet.yml}
repo=xlnfinance/xln
read -r sha conclusion workflow < <(gh run view "$run" -R "$repo" --json headSha,conclusion,workflowName -q '[.headSha,.conclusion,.workflowName]|join(" ")')
[[ $sha =~ ^[0-9a-f]{40}$ && $conclusion == success && $workflow == 'Xln Wallet desktop test builds' ]] ||
  { echo "Run $run is not a successful desktop test build: $sha $conclusion $workflow" >&2; exit 1; }
tag="testnet-${sha:0:9}"
out=$(mktemp -d)
gh run download "$run" -R "$repo" -D "$out/run"
mkdir "$out/files"
take() {
  local found
  found=$(find "$out/run" -type f -name "$1")
  [[ -n $found && $(wc -l <<< "$found") -eq 1 ]] || { echo "Expected one $1, found: $found" >&2; exit 1; }
  mv "$found" "$out/files/$2"
}
take 'xlnfinance-*.tgz' xlnfinance.tgz
take 'xln-wallet-*-win32-x64.zip' xln-wallet-windows-x64.zip
take 'xln-wallet-*-linux-x64.tar.gz' xln-wallet-linux-x64.tar.gz
grep -Fq "/$tag/xlnfinance.tgz" <(tar -xzOf "$out/files/xlnfinance.tgz" package/dist/source.json) ||
  { echo 'The launcher was packed for another commit' >&2; exit 1; }
mac=$(curl -fsS --max-time 30 https://xln.finance/macos-release.json)
path="/downloads/xln-testnet-$sha-mac-arm64.zip"
[[ $mac == *'"channel":"testnet"'* && $mac == *"\"sha\":\"$sha\""* && $mac == *"\"url\":\"$path\""* ]] ||
  { echo "The site offers the Mac build of another commit: $mac" >&2; exit 1; }
curl -fsS --max-time 900 -o "$out/files/xln-wallet-mac-arm64.zip" "https://xln.finance$path"
[[ $mac == *"\"sha256\":\"$(shasum -a 256 "$out/files/xln-wallet-mac-arm64.zip" | cut -d ' ' -f 1)\""* ]] ||
  { echo 'The Mac build differs from the checksum on the site' >&2; exit 1; }
cd "$out/files"
shasum -a 256 -- * > SHA256SUMS
entry() { printf '"%s":{"sha256":"%s","bytes":%s}' "$1" "$(shasum -a 256 "$2" | cut -d ' ' -f 1)" "$(wc -c < "$2" | tr -d ' ')"; }
printf '{"sha":"%s","files":{%s,%s,%s,%s}}\n' "$sha" "$(entry launcher xlnfinance.tgz)" \
  "$(entry macos xln-wallet-mac-arm64.zip)" \
  "$(entry windows xln-wallet-windows-x64.zip)" "$(entry linux xln-wallet-linux-x64.tar.gz)" > "$out/testnet-release.json"
cat SHA256SUMS
echo "Record for the page: $out/testnet-release.json"
if [[ ${2:-} != --publish ]]; then
  echo "Nothing was published. Add --publish to create the release $tag."
  exit 0
fi
gh release create "$tag" ./* -R "$repo" --target "$sha" --prerelease --title "Testnet ${sha:0:9}" \
  --notes 'Test builds without a developer signature. Test funds only. Compare the checksums in SHA256SUMS.'
