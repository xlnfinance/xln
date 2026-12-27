# Xln Wallet desktop

Electron serves a single React wallet at `/ui/` and the bookmarked `/ui2/` paths.
The network observer at `/app?observer=1` shares the same
Runtime and Account worker.

Run from the repo root:

```sh
bun run native:desktop
```

For an Apple Silicon test Mac, run `bun run native desktop --local-app --smoke`
and open `native/dist/desktop/mac-arm64/Xln Wallet.app`. The local bundle
has its own wallet profile and an ad hoc signature. It leaves the system's
`xln://` handler unchanged. Distribution still requires the normal Developer ID
signature and Apple notarization through `--package`.

The installed macOS app offers **Start XLN at login (locked)** in the XLN
menu bar item. This starts the menu only. Open XLN and unlock a wallet to
receive payments.

Closing the window hides the connected wallet. It stays unlocked and keeps
processing payments while the Mac is awake and online. Use **Lock screen** in
Settings to hide balances and require your password while continuing to receive
payments, or **Sign out** to stop receiving payments completely. **Quit XLN**
asks before stopping the wallet.

The active Runtime reads committed payment receipts once. The menu shows
the number of new incoming payments across its local wallets while the window
is in the background. Hub forwarding and other people's profiles are excluded.
Only the count reaches macOS. Returning to the wallet marks the current feed
read on this device. Reloading or quitting starts a new count at the latest
committed frame. Payment history remains available in Activity.

If the window process exits unexpectedly, the menu shows **stopped** next to the pyramid.
Choose **Open XLN** and unlock the wallet again to resume receiving payments.

The loopback port is saved in `desktop-prefs.json` because local wallet
storage belongs to its origin. If another process occupies that port, close
it and reopen XLN. Changing the port would hide the existing wallet data.
