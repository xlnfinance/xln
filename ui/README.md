# XLN wallet

## Services in Pay

In a demo wallet on a test network, select **Pay → To → VPN → Demo · Simulate payment**. The 1 test USDC price is illustrative. The demo runs locally without sending a payment or contacting a provider. You can preview and download `xln-vpn-demo.txt`. The sample has no keys and uses `vpn.invalid`, so it cannot connect.

## Optional storefronts

Set these public Vite variables before building the wallet. Omit a variable to hide its entry in **Pay → To**.

| Variable | Value |
| --- | --- |
| `VITE_XLN_INFERENCE_URL` | AI inference storefront URL |
| `VITE_XLN_BRIDGE_ORIGIN` | Bridge origin with [Shop enabled](../custody/README.md#daybreak-coffee). The wallet opens `/shop/`. This origin also configures Bridge sign-in. |

Use HTTPS storefronts that issue XLN payment links or QR codes. Local Vite development allows HTTP when both hosts are loopback addresses. Keep credentials out of these public settings.

Choosing a storefront opens its site in a new tab without sending the wallet address, draft or referrer. Open the seller’s link or scan its QR code, then review and confirm the invoice in Pay.
