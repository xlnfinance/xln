# xln wallet for Chrome and Brave

A thin shell around the one wallet of `ui/`. It holds the manifest, the start, the side panel and a hidden page
that receives while no window is open. Screens, keys, storage and the engine are the shared code.

## Developer mode

This is the main way: you build what you run. It needs git and Bun of the version in `package.json`.

```sh
git clone https://github.com/xlnfinance/xln && cd xln
bun run native:extension
```

The command prints the version, the commit, a checksum and the folder `native/extension/dist`. Open
`chrome://extensions`, switch on **Developer mode**, press **Load unpacked** and choose that folder.
The icon of xln opens the wallet in the side panel. Settings has a button for a full tab.

The same commit gives the same bytes. Settings → Extension shows the commit and the checksum of the loaded copy, which
is the SHA-256 of `files.sha256`. To check the files themselves, run in the folder:

```sh
shasum -a 256 -c files.sha256 && shasum -a 256 files.sha256
```

This copy never updates by itself. Settings says when the site runs a newer version. Then run `git pull`, build again and
press the round arrow at xln in `chrome://extensions`. **Remove** deletes the wallet together with the extension.

## Packages

`bun run native:extension:package` also writes two archives, each with its `.sha256`:

- `native/dist/chrome/xln-finance-chrome-<version>.zip` for people who do not build. Unzip it and load the folder.
- `native/dist/web-store/xln-web-store-<version>.zip` for the Chrome Web Store. Only `key` is missing in its manifest,
  because the store gives its own.

The public `key` fixes the address of the extension, and storage belongs to that address. The relay and the site know it
as `XLN_EXTENSION_ORIGIN`. Before the first store release put the key of the store item here and in that constant.
A change moves everybody to an empty wallet, so it has to happen before people keep money in the extension.

## What it may do

| Permission | Why |
| --- | --- |
| `sidePanel` | opens the wallet beside the page |
| `offscreen` | keeps one hidden page that receives while no window is open |
| `alarms` | starts that page again when Chrome ended it |
| `unlimitedStorage` | keeps Account proofs from being evicted |

It has no access to the sites you visit and injects nothing into them. Only xln.finance can ask it to open a payment link,
and nothing is paid until you confirm it in the wallet. Chrome refuses every script that is not in the package.

## Receiving with the wallet closed

Payments arrive while Chrome is running, also with the wallet closed. When Chrome is closed, nothing arrives. A wallet
that asks for a password receives only after you unlock it once in each start of Chrome: its keys stay in memory.
**Lock** ends receiving at once. One lock of the browser decides which page runs the wallet, so it never runs twice.
