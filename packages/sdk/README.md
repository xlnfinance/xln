# `@xln/sdk` — Instant Clearing SDK

Zero-dependency TypeScript/Bun/Node SDK for integrating XLN instant zero-gas clearing (`USDT` / `USDC` / `WETH` across Ethereum & TRON) into OTC desks, Telegram bots, merchants, and AI agents.

## Quickstart

Both links can be built offline. Replace the sample recipient and token IDs with values from the target network's Depository catalog. The same symbol can have different IDs on different networks.

```ts
import { createXlnClient } from '@xln/sdk';

const xln = createXlnClient({ apiBaseUrl: 'https://xln.finance' });

const payUrl = xln.createInvoiceLink({
  "recipientEntityId": "0x1111111111111111111111111111111111111111111111111111111111111111",
  "tokenId": 1,
  "amount": "25.00",
  "description": "API credits · 1000 calls"
});

const desktopUrl = xln.createDesktopPayLink({
  "recipientEntityId": "0x1111111111111111111111111111111111111111111111111111111111111111",
  "tokenId": 3,
  "amount": "500.00"
});
```

To inspect the connected stack, use the same client online.

```ts
const [health, hubs, jurisdictions, tower] = await Promise.all([
  xln.health(),
  xln.hubs(),
  xln.jurisdictions(),
  xln.watchtowerHealth(),
]);
```

## Use Cases

- **OTC & Exchanges (`USDT-TRC20 ↔ USDC-ERC20`):** Instant cross-network settlement without bridge custody risk.
- **Telegram Bots & Merchants:** Drop `payUrl` or QR into any chat; zero gas for buyers.
- **AI Agents (M2M):** Pay-per-call settlement over credit-collateralized accounts with signed receipts.
