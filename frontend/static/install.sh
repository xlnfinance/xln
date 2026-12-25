#!/bin/bash
# Install the published Mac app in the current user's Applications folder.
set -euo pipefail
terminal_path=${PATH:-}
export PATH=/usr/bin:/bin:/usr/sbin:/sbin
umask 077

fail() { printf 'XLN: %s\n' "$*" >&2; exit 1; }
field() { plutil -extract "$1" raw -expect string -o - "$staging/release.json" 2>/dev/null; }

# A new Mac does not search ~/.local/bin. This only prints: the files of the person's shell stay as they are.
tell_how_to_open() {
  [[ ":$terminal_path:" != *":$HOME/.local/bin:"* ]] || return 0
  local profile='~/.zshrc'
  [[ ${SHELL:-} != */bash ]] || profile='~/.bash_profile'
  printf '\nYour terminal does not find xln by its short name yet. Open the wallet with:\n  ~/.local/bin/xln\n'
  printf 'To use the short name xln in new terminals, type this line once:\n'
  printf '  echo '\''export PATH="$HOME/.local/bin:$PATH"'\'' >> %s\n' "$profile"
}

install_xln() {
  [[ $(uname -s) == Darwin && $(sysctl -n hw.optional.arm64 2>/dev/null) == 1 ]] ||
    fail 'This installer requires an Apple Silicon Mac. Open https://xln.finance/ui/ for the web wallet.'
  [[ $EUID != 0 ]] || fail 'Run as your normal account without sudo.'
  mkdir -p "$HOME/Applications"
  staging=$(mktemp -d "$HOME/Applications/.xln-install.XXXXXXXX") || fail 'Cannot create installation folder.'
  trap 'rm -rf -- "$staging"' EXIT

  local version sha arch digest team url expected signature channel name identifier app dest
  local zip="$staging/wallet.zip"
  local -a fetch=(curl -qfsSL --proto '=https' --proto-redir '=https' --retry 2 --connect-timeout 10)
  "${fetch[@]}" --max-time 30 -o "$staging/release.json" https://xln.finance/macos-release.json ||
    fail 'No published Mac release is available. Open https://xln.finance/ui/ instead.'
  channel=$(field channel) || fail 'No Mac release is available. Open https://xln.finance/ui/ instead.'
  version=$(field version) && sha=$(field sha) && arch=$(field arch) && digest=$(field sha256) && url=$(field url) ||
    fail 'Incomplete release information.'
  [[ $version =~ ^(0|[1-9][0-9]*)(\.(0|[1-9][0-9]*)){2}$ && $arch == arm64 &&
     $sha =~ ^[a-f0-9]{40}$ && $digest =~ ^[a-f0-9]{64}$ ]] || fail 'Invalid release information.'
  case "$channel" in
    testnet)
      name="Xln Wallet.app"
      identifier=finance.xln.wallet.desktop.testnet
      [[ "$url" == "/downloads/xln-testnet-$sha-mac-arm64.zip" ]] || fail 'Unexpected testnet download.'
      expected="https://xln.finance$url"
      printf 'Test funds only. No Apple Developer ID. macOS may block this app.\n'
      ;;
    release)
      name="Xln Wallet.app"
      identifier=finance.xln.wallet.desktop
      team=$(field teamId) && [[ $team =~ ^[A-Z0-9]{10}$ ]] || fail 'Invalid Apple team.'
      expected="https://github.com/xlnfinance/xln/releases/download/v$version/xln-finance-$version-mac-arm64-signed-notarized.zip"
      [[ "$url" == "$expected" ]] || fail 'Unexpected download address.'
      ;;
    *) fail 'Unknown release channel.' ;;
  esac
  dest="$HOME/Applications/$name"
  [[ ! -e "$dest" && ! -L "$dest" ]] || fail "Already installed at $dest. No files changed. To update, quit the app, move it to the Trash and run this command again. Your wallet and node data lie outside the app."
  printf 'Downloading %s (%s)\n' "$name" "$sha"
  "${fetch[@]}" --max-time 900 -o "$zip" "$expected"
  [[ "$(shasum -a 256 "$zip" | cut -d ' ' -f 1)" == "$digest" ]] || fail 'Download checksum mismatch.'
  ditto -x -k "$zip" "$staging"
  app="$staging/$name"
  [[ -d "$app" && ! -L "$app" ]] || fail 'Missing application.'
  codesign --verify --deep --strict "$app"
  signature=$(codesign --display --verbose=4 "$app" 2>&1)
  grep -Fxq "Identifier=$identifier" <<< "$signature" || fail 'Unexpected application identifier.'
  [[ $(plutil -extract CFBundleShortVersionString raw -o - "$app/Contents/Info.plist") == "$version" ]] ||
    fail 'Unexpected application version.'
  if [[ $channel == release ]]; then
    grep -Fxq "TeamIdentifier=$team" <<< "$signature" || fail 'Unexpected developer.'
    spctl --assess --type execute "$app"
  else
    grep -Fxq 'Signature=adhoc' <<< "$signature" || fail 'Unexpected testnet signature.'
  fi
  [[ ! -e "$dest" && ! -L "$dest" ]] || fail 'Another installation is present.'
  mv -n "$app" "$HOME/Applications/"
  [[ ! -e "$app" ]] || fail 'Could not install the app.'
  printf 'Installed %s\n' "$dest"
  local resources="$dest/Contents/Resources/app"
  if [[ -x "$resources/daemon/bun" ]]; then
    local cli
    cli=$("$resources/daemon/bun" "$resources/native/desktop/cli.cjs") || fail 'Could not install the xln command.'
    printf 'CLI installed at %s\n' "$cli"
    if [[ $mode == --browser ]]; then "$cli" open; fi
    tell_how_to_open
  elif [[ $mode == --browser ]]; then
    fail 'This build has no bundled node.'
  fi
}

mode=${1:-}
[[ $# -le 1 && ( -z "$mode" || $mode == --browser ) ]] || fail 'Usage: install.sh [--browser]'
install_xln
