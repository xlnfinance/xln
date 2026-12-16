# xln finance desktop

Electron serves the flagship wallet at `/ui/`, Ledger at `/ui2/` and the classic
wallet at `/app` from one loopback origin. Both React shells must ship the same
Runtime and Account worker as the classic wallet.

Run from the repo root:

```sh
bun run native:desktop
```

The installed macOS app offers **Start XLN at login (locked)** in the XLN
menu bar item. This starts the menu only. Open XLN and unlock a wallet to
receive payments.

Closing the window hides the connected wallet. It stays unlocked and keeps
processing payments while the Mac is awake and online. Use **Lock** in
Settings before leaving an unattended device. **Quit XLN** asks before
stopping the wallet.

While the wallet is in the background, the menu counts confirmed incoming
payments for the active entity. Notifications show only the count. Returning
to the wallet clears it. Review receipts in Activity.

The loopback port is saved in `desktop-prefs.json` because local wallet
storage belongs to its origin. If another process occupies that port, close
it and reopen XLN. Changing the port would hide the existing wallet data.
