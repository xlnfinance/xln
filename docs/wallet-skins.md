# Wallet skins

A skin arranges six shortcuts on the wallet dashboard. In React, Desk and Ledger, open **Settings → Appearance → Wallet skins**. In Svelte, open **Wallet skins** in the shell bar. Choose a preset, pick two actions to exchange their positions, and choose a layout and an accent. The preview never opens a financial form. **Use this skin** applies the selection. Close or Escape discards the draft. During a tutorial, the default shortcuts return until the lesson is closed. The installed skin stays saved. **Reset to default** restores each shell's original controls.

## File format

```json
{
  "version": 1,
  "name": "Morning",
  "layout": "tiles",
  "accent": "lagoon",
  "actions": ["receive", "pay", "swap", "move", "lend", "manage"]
}
```

A file contains one UTF-8 JSON object up to 2,048 bytes. All five fields are required once. The name starts with a letter or number and contains up to 32 Unicode letters, marks, numbers, spaces, underscores or hyphens. Use `tiles` or `rows` with `lagoon`, `iris` or `amber`. List all six IDs exactly once, in reading order. Extra fields, duplicate actions and unknown versions are rejected.

| Action | React and Ledger, relative to the shell | Svelte account tab | Opens |
| --- | --- | --- | --- |
| pay | /pay | send | Recipient and amount |
| receive | /receive | receive | Payment address and invoice |
| swap | /swap | swap | Token pair and quote |
| move | /move | move | Transfer between locations |
| lend | /lend | lending | Loans and savings |
| manage | /manage | configure | Account controls |

The [host registry](../frontend/src/lib/wallet-shells/skin.ts) owns each label and destination. A skin has no fields for code, stylesheets, links, content, transaction parameters or credentials. Wallet components retain readiness checks, network and dispute indicators, all review screens, signatures and receipts. Recovery, settings and the skin reset remain outside the customizable area.

## Share and review

Open **Import or share JSON** to paste, read a local file or download a layout. One active skin is shared between shells on the same browser origin. Other devices can import the file manually. The preference is separate from wallet backups. Invalid saved preferences leave the standard controls available.

**Submit on GitHub** opens an issue draft with the validated configuration. Review the name and the JSON before posting publicly. A submission cannot install itself. Maintainers can review the six destinations and include the entry in [gallery.json](../frontend/src/lib/wallet-shells/gallery.json) through a normal code review.

Run the following focused checks from the repository root. Each browser group uses a separate short stand.

```sh
(cd ui && bun test src/runtime/wallet-skin.test.ts src/components/home/WalletActions.test.tsx)
bun run qa:changed --path=frontend/src/lib/wallet-shells/gallery.json --only=skins-react --run
bun run qa:changed --path=frontend/src/lib/wallet-shells/gallery.json --only=skins-svelte --run
bun run qa:changed --path=frontend/src/lib/wallet-shells/gallery.json --only=ledger --run
```
