#!/bin/bash
# Turns one finished run of desktop-testnet.yml, and the Mac build that the site offers, into one GitHub release.
#   publish-testnet-files.sh <run id>             collects and checks the files, publishes nothing
#   publish-testnet-files.sh <run id> --publish   also creates the GitHub release of this commit
# desktop-testnet.yml runs the second line itself when a tag testnet-<first nine digits of the commit> is pushed.
# The commit has to be on main, and the site has to offer its Mac build (pack-mac-testnet.sh), which is published as it is.
# After that, testnet-release.json of the release goes to the root of the site, where it makes the page offer the files.
# On the server, and again after every deploy, because a deploy replaces the folder:
#   curl -fsSL https://github.com/xlnfinance/xln/releases/download/<tag>/testnet-release.json -o /root/xln/frontend/build/testnet-release.json
set -euo pipefail
run=${1:?run id of desktop-testnet.yml}
repo=xlnfinance/xln
IFS=$'\t' read -r sha builds android_build workflow < <(gh run view "$run" -R "$repo" --json headSha,jobs,workflowName \
  -q '[.headSha,([.jobs[]|select(.name|startswith("desktop "))|.conclusion]|sort|join(",")),([.jobs[]|select(.name=="android")|.conclusion]|join(",")),.workflowName]|join("\t")')
[[ $sha =~ ^[0-9a-f]{40}$ && $builds == success,success,success && $android_build == success && $workflow == 'Xln Wallet desktop test builds' ]] ||
  { echo "Run $run is not a successful testnet build: $sha $builds android=$android_build $workflow" >&2; exit 1; }
tag="testnet-${sha:0:9}"
main=$(gh api "repos/$repo/compare/$sha...main" -q .status)
[[ $main == ahead || $main == identical ]] || { echo "$sha is not on main: $main" >&2; exit 1; }
mac=$(curl -fsS --max-time 30 https://xln.finance/macos-release.json)
path="/downloads/xln-testnet-$sha-mac-arm64.zip"
[[ $mac == *'"channel":"testnet"'* && $mac == *"\"sha\":\"$sha\""* && $mac == *"\"url\":\"$path\""* ]] ||
  { echo "The site offers the Mac build of another commit: $mac" >&2; exit 1; }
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
take 'xln-wallet-chrome.zip' xln-wallet-chrome.zip
take 'xln-wallet-android-testnet.apk' xln-wallet-android-testnet.apk
grep -Fq "/$tag/xlnfinance.tgz" <(tar -xzOf "$out/files/xlnfinance.tgz" package/dist/source.json) ||
  { echo 'The launcher was packed for another commit' >&2; exit 1; }
curl -fsS --max-time 900 -o "$out/files/xln-wallet-mac-arm64.zip" "https://xln.finance$path"
[[ $mac == *"\"sha256\":\"$(shasum -a 256 "$out/files/xln-wallet-mac-arm64.zip" | cut -d ' ' -f 1)\""* ]] ||
  { echo 'The Mac build differs from the checksum on the site' >&2; exit 1; }
cd "$out/files"
entry() { printf '"%s":{"sha256":"%s","bytes":%s}' "$1" "$(shasum -a 256 "$2" | cut -d ' ' -f 1)" "$(wc -c < "$2" | tr -d ' ')"; }
printf '{"sha":"%s","files":{%s,%s,%s,%s,%s,%s}}\n' "$sha" "$(entry launcher xlnfinance.tgz)" \
  "$(entry macos xln-wallet-mac-arm64.zip)" \
  "$(entry windows xln-wallet-windows-x64.zip)" "$(entry linux xln-wallet-linux-x64.tar.gz)" \
  "$(entry chrome xln-wallet-chrome.zip)" "$(entry android xln-wallet-android-testnet.apk)" > testnet-release.json
shasum -a 256 -- * > SHA256SUMS
cat SHA256SUMS testnet-release.json
echo "The files: $out/files"
if [[ ${2:-} != --publish ]]; then
  echo "Nothing was published. Add --publish to create the release $tag."
  exit 0
fi
gh release create "$tag" ./* -R "$repo" --target "$sha" --prerelease --title "Testnet ${sha:0:9}" \
  --notes 'Test builds without a developer signature. Test funds only. Compare the checksums in SHA256SUMS.'
