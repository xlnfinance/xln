# `@xln/sdk` — 5-Line Instant Clearing SDK

Zero-dependency TypeScript/Bun/Node SDK for integrating XLN instant zero-gas clearing (`USDT` / `USDC` / `WETH` across Ethereum & TRON) into OTC desks, Telegram bots, merchants, and AI agents.

## Quickstart

```ts
import { createXlnClient } from '@xln/sdk';

const xln = createXlnClient({ apiBaseUrl: 'https://xln.finance' });

// 1. Inspect live hub mesh, jurisdictions (EVM + TRON), and Watchtower health
const [health, hubs, tower] = await Promise.all([
  xln.health(),
  xln.hubs(),
  xln.watchtowerHealth(),
]);

// 2. Generate a zero-gas invoice link (Web /ui/, QR code, Telegram bot, or Desktop xln://)
const payUrl = xln.createInvoiceLink({
  recipientEntityId: '0x1111111111111111111111111111111111111111111111111111111111111111',
  tokenSymbol: 'USDC',
  amount: '25.00',
  memo: 'API credits · 1000 calls',
});

const desktopUrl = xln.createDesktopPayLink({
  recipientEntityId: '0x1111111111111111111111111111111111111111111111111111111111111111',
  tokenSymbol: 'USDT',
  amount: '500.00',
});
```

## Use Cases

- **OTC & Exchanges (`USDT-TRC20 ↔ USDC-ERC20`):** Instant cross-network settlement without bridge custody risk.
- **Telegram Bots & Merchants:** Drop `payUrl` or QR into any chat; zero gas for buyers.
- **AI Agents (M2M):** Pay-per-call settlement over credit-collateralized accounts with signed receipts.
