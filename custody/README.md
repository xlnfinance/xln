# XLN Bridge

A custodial spot exchange for converting native coins to and from XLN balances. The operator owes the balance until withdrawal settles. A trade changes the custody ledger immediately. A blockchain deposit still needs finality. EVM-to-EVM swaps open the [XLN wallet](https://xln.finance/ui/swap?mode=same).

## Try the local candidate

From the repository root with the XLN development dependencies installed, run the following command.

```sh
bun run stand:run --reason bridge --timeout-ms 1800000 -- bun custody/dev.ts --wallet
```

Open [the test exchange](http://127.0.0.1:8097/) after the wallet is ready. This runs a fresh local XLN stack, a separate simulation API and an independent quoting process. The demo runs for up to 30 minutes. Use Ctrl+C to stop earlier. The wallet stack uses temporary data. The simulation retains its own database at `db-tmp/bridge-simulation.sqlite`. Choose another `BRIDGE_SIM_DB` for a new simulation. A database is bound to its mode and cannot be reused across modes. For an already running HTTP test wallet, omit `--wallet` and set `CUSTODY_WALLET_URL` to the local wallet URL.

1. Choose **Login with XLN**, open the XLN app, select a local demo wallet and check the origin. Approve the login and choose **Return to XLN Bridge**. Another device cannot reach a loopback URL.
2. In **Funds**, add 5,000 test USDC. Buy 0.01 BTC via Quick swap. Check the cost, price cap and fee before confirming.
3. Sell 0.001 BTC as a post-only limit at 125,000 USDC. Check **Open orders**, cancel, then verify that the reserved BTC returned to **Balances**.
4. Simulate a withdrawal to `test:alice`. Log out, authenticate with the same wallet and check orders, fills, transfers and balances. Simulated addresses and prices are test data only.

The local XLN custody instance at port 8087 is separate. It uses the daemon and settled XLN receipts. Without a configured gateway the native markets there are offline. When the wallet address is public the service is reached through nginx, and `buildCustodyServiceLaunch` sets `CUSTODY_TRUST_PROXY=1` so per-client rate limits use `X-Real-IP` instead of sharing `127.0.0.1`.

## Markets and accounting

The simulation has BTC, SOL, XRP, ZEC, DOGE, XMR, ADA, XLM, BCH, NEAR, LTC and TRX against USDC, USDT and WETH. This is a curated list informed by the [market-cap table](https://coinmarketcap.com/). It includes TRON as a separate TVM network. Listing a symbol does not enable withdrawals. Only Bitcoin regtest and Solana test clusters have bundled node adapters. The other ten require network-specific adapters, their own test evidence and an approved signer before activation.

- All amounts enter as decimal strings. The matching engine uses integer lots, ticks and asset atoms. The grid guarantees integral settlement on partial fills. Native token IDs never enter the XLN daemon.
- Quick swap submits a fill-or-kill order with a user-reviewed worst price. Limit orders rest until filled or cancelled. The book uses XLN price/time priority, rejects self-trading and enforces post-only. Depth is capped at 60 price levels per side.
- A buy reserves the full limit cost. A sell reserves the base amount. Settlement releases price improvement immediately. The taker pays 10 basis points on the received asset with rounding carried between fills of the same order. Maker fees are zero. These are RC settings.
- SQLite WAL with full synchronous writes owns balances, holds, individual trades, fees and transfer state. Order retries reuse the original client order ID. Withdrawal retries reuse the same client ID. On ambiguous submission keep the reservation until a durable receipt resolves it.
- Money leaves only to an address that the account's wallet has signed once, with its network and memo. The XLN address approved at login counts as signed. A stolen session can therefore trade but cannot withdraw to a new address.
- XLN withdrawals use an explicit fee quote and a maximum approved fee. A native payout takes the listed network fee out of the purchase, and the operator pays the miner or validator with it. The recipient gets exactly the reviewed amount.

## Withdraw to XLN wallet

Use the custody dashboard on port 8087. Sign in from the wallet with the receiving entity selected. The wallet displays that entity and includes it in the signed approval. The destination belongs to this session. Sign in again to change it. A wallet without a selected entity can use the exchange but cannot request automatic delivery.

- Choose **Withdraw to XLN wallet**, a confirmed native balance and USDC, USDT or WETH. The preview shows the minimum fill price, proceeds, exchange fee, routing fee, final wallet amount and destination. A native quote lasts 30 seconds. A market must have a healthy deposit gateway, sufficient bids and an XLN payment route.
- **Convert and send** runs an all-or-nothing sale and reserves a single outgoing payment in one SQLite transaction. A shortfall rolls everything back even if the user already owns enough of the output token. Price improvements and rounding remainders stay in custody. After commit, failure to deliver does not reverse the trade. A definitive payment failure returns the reserve in the output token. A command whose outcome is unknown stays reserved in **review**. The service asks the daemon about exactly that payment and returns the reserve only when it can no longer start.
- Select an existing XLN balance and **Max** for a fee-inclusive transfer to the approved wallet without a trade. EVM-to-EVM swaps remain in the wallet.
- Reopening an in-progress delivery retrieves its server status. Repeating confirmation with the same quote ID returns the recorded result. The daemon resumes reserved commands on restart. The reconciliation report links each delivery to its withdrawal and its funding source. It does not attest to external reserves.

## Send coins to an address

Open the custody dashboard, sign in with XLN and choose **Send coins to an address**. Choose an enabled BTC or SOL network, enter the gross purchase quantity in the native asset and paste the external destination. **Deposit USDC** opens the XLN invoice for this account. Approve it in the wallet and use **Return to Send to chain** after custody has credited the deposit. Account funding and final withdrawal need separate confirmations.

- The gateway checks the destination on the configured network and excludes its deposit pool. The 30-second review shows the network, full address, expected USDC cost, maximum USDC reservation at the worst ask, trading fee and network fee in the purchased coin, and the exact amount to the recipient. A confirming order can spend less than the quote. Any deterioration beyond the displayed cost cancels the operation.
- The order must fill completely. The exchange buy and native withdrawal reservation commit together. A failure before commit leaves both balances unchanged. After commit a definitive refusal before broadcast restores the native asset and its network fee to the custody balance. A pending or sent transfer remains reserved while the service reconciles the same request. The network fee is fixed in the listing and stays with the operator, who pays the miner or validator.
- Refreshing the tab resumes the same withdrawal ID. Check the transaction and destination before creating another order. Reconciliation ties each confirmed purchase to its fill, charged fee, actual spend and native transfer. Network confirmation still depends on the external approval service.
- In the isolated browser runs the separate maker first buys the incoming BTC or SOL, then posts that inventory for sale. The buyer pays a new 5 USDC invoice from the wallet, buys the inventory, and receives 0.0000899 BTC or 0.04895 SOL on an independent test address. Test senders and destinations are created for each run. A normal development launch has no native gateway or automatically funded operator.

### Daybreak Coffee

Open [the local demo shop](http://127.0.0.1:8087/shop/) with the development stack running over HTTP. Customers need no exchange login. Each order has a ten-minute invoice, an XLN link and a QR code. One network address may place 60 orders in ten seconds. The wallet fixes the customer-facing amount, destination and order memo. For instant payments, the React wallet ranks funded routes by the median time from local submission to the matching sender-side HTLC finalization. It retains up to seven successful observations per exact path, network, wallet runtime and token for 24 hours, with a global limit of 256. Failed, ambiguous and incomplete payments do not contribute. Unmeasured routes remain selectable. If no funded route has a measurement, or two times tie, the lower fee wins, then stable path order. The wallet sends no probe payments. The history measures local end-to-end observations and cannot predict the next settlement with certainty. Customers can change routes and must explicitly confirm the payment.

A receipt requires a committed deposit matching merchant, order, token and amount. The order reference is unique, so a credited payment settles its order even after expiry. An unrelated deposit cannot pay the order. A duplicate transfer still needs merchant review. A loopback installation uses a dedicated test merchant by default. To credit a separate wallet, log in once as that merchant and set `BRIDGE_SHOP_RUNTIME` to its runtime address before restarting custody. Remote installations require this explicit mapping. Use a wallet URL reachable from the scanning device. Localhost QR links are suitable for a single machine.

### Local USD sandbox

Set `BRIDGE_DEMO_BANK=1` on a loopback custody service with a local wallet and no public origin. The sandbox offers a five-minute test USD quote at one USDC per test dollar before the route fee. There is no bank or card processing. Approval requires a separate operator with an existing funded test XLN account. Inspect the request and match the exact entered decimal amount. Use a unique test reference for each settlement.

```sh
bun custody/bridge/settle-demo.ts <custody.sqlite> <delivery-id> <operator-user-id> test_reference001 0.50
```

The operator debit, user credit and payout reserve commit together. A browser request alone cannot credit funds. This command is for disposable test data. A production integration still requires a selected provider, authoritative settlement and reversal handling, a funded account and reconciliation with that provider.

## Services and operator controls

| Process                              | Role                                                                                                                                                                                           |
| ------------------------------------ | ---------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `bun custody/server.ts`              | Serves the exchange, approves requests via XLN, follows daemon receipts and polls the private network service. Start through the existing custody launcher for inherited daemon configuration. |
| `bun custody/market-maker.ts`        | Quotes from an independent pre-funded wallet in the same local WAL. No public quoting route exists.                                                                                            |
| `bun custody/node-gateway/server.ts` | Allocates addresses and follows finalized chain receipts. See [network configuration and external approval protocol](node-gateway/readme.md).                                                  |
| `bun custody/operator.ts`           | Opens, limits, pauses and delists assets and markets, and gives final deposits of both rails without an owner to one. Run it without arguments for the syntax. |
| `bun custody/reconcile.ts PATH`      | Reads a consistent snapshot, checks holds, trade legs and fees, and reports internal liabilities including outstanding withdrawals. Held and unassigned deposits are listed beside them. A nonzero exit blocks release.                             |

The single API process owns three-minute login requests. The XLN wallet signs a fixed identification message after consent. Approval alone opens no session. The wallet receives a one-time code, and only the initiating browser can exchange it, through the wallet's return link or typed in after a QR scan, for an eight-hour HTTP-only session. The account is associated with the runtime address. A new approval replaces the previous session. A restart expires outstanding login requests. Existing anonymous accounts remain separate. Reconcile their ownership and balances before any cutover. Never assign them to the next wallet that signs in.

For a test deployment set `BRIDGE_MODE=custody`, `BRIDGE_ORIGIN=https://bridge.xln.finance` and `CUSTODY_WALLET_URL=https://xln.finance/ui/` or matching test origins. The public wallet build accepts the bridge origin compiled in `VITE_XLN_BRIDGE_ORIGIN` and defaults to the above domain. A TLS proxy must preserve the public Host and HTTPS scheme and connect over loopback. Only expose the web API. Keep node RPC, SQLite and signing sockets private. Use a separate database per environment. `/api/health` answers `ok: true` only while the daemon is connected and its journal is followed, and `custody.stopped` names the reason while the service takes no new work. A caller on the host itself also gets `waiting`: receipts without an owner, held deposits and withdrawals in review. Operators must also confirm the daemon connection, enabled markets, funded inventory and both sides of each intended book.

Set identical `CUSTODY_DB_PATH` and `BRIDGE_NATIVE_ASSETS` on the API and maker. Configure `BRIDGE_NATIVE_SOCKET` for the gateway. Its deposit pages include a `networks` map from asset symbol to immutable network ID. It must contain every configured asset and may contain more: an asset switched off here leaves the others online, and its deposits wait. The first accepted map binds the custody database to those chains. Preserve both databases and the signing service's durable outbox together. Stop submissions during recovery and reconcile before reopening.

### Listing an asset

Every market starts in `transfer`: deposits and withdrawals only. An operator moves it through `post` (resting orders only), `limit`, then `full`. `cancel` refuses new orders and `delisted` also returns every reservation. Each change is one row in an append-only log with a name, a reason and an optional start time. The newest decision always wins, so an emergency stop cannot be undone by an opening that was scheduled earlier.

```sh
bun custody/operator.ts set BTC-USDC phase=full --at 2027-01-15T12:00:00Z --by alice --note "launch"
bun custody/operator.ts set SOL withdrawals=false --by alice --note "node upgrade"
```

- Deposits and withdrawals pause separately. Trading continues while a node is offline because both sides are already in custody.
- A deposit below the minimum, or during a pause, is recorded as held and credited when the rule allows it. A withdrawal that was not sent before a pause waits. One that was sent is followed to its end.
- `unmatched` lists final payments without an owner: a wrong or missing memo, an XLN payment without a known user, or a payment made before its address was given to anyone. They block nobody, and `assign` credits each one once. It refuses a payment whose holder the gateway already named, one below the required confirmations, and one to an address that was never given out here.
- XLN assets take only `deposits`, `withdrawals` and `minDeposit`. Their route quotes its own fee.
- The gateway contradicting an earlier report of the same transaction pauses that asset alone.
- A user approves one exact network fee. If it changes before confirmation the withdrawal must be reviewed again.
- One process serves a ledger. A second one refuses to start, and a killed one leaves no lock behind.

### When the journal stops

### Incoming XLN payments

`GET /api/incoming?after=0` is an authenticated EventSource stream for one owner.
Each `deposit` event carries an opaque payment ID, `rail` (account, r2r or r2c),
token ID, integer amount as a string, payer and original time in milliseconds.
Save the numeric SSE ID after processing the event. The next request resumes
after that ID. The browser's `Last-Event-ID` takes precedence over the query.
Deduplicate by payment ID. Account frames and chain heights use separate clocks.

A deposit enters the stream in the same database transaction that credits
the owner. Unknown tags remain in the operator queue. A verified reserve
payment retains the sender and encoded batch. A signed attribution or a
manual assignment can name the owner once. Held deposits appear in Transfers
and enter the stream only when credited. No receipt or tag signature is sent
to other customers. The isolated XLNC exercise uses a fresh schema v5 ledger.
The hosted schema v4 ledger must remain separate until cutover is verified.

### Runtime journal

The service credits XLN deposits and settles XLN withdrawals by reading every daemon frame in order. If it cannot read the next one, receipts may be missing, so it answers `JOURNAL_STOPPED` to everything except cancelling an order, and sends no new XLN payment. Payments already sent are still followed. `custody.stopped` in `/api/health` and the `journal.sync_failed` log line carry the reason. Work resumes by itself with the next frame that continues the ledger.

- `CUSTODY_JOURNAL_NOT_READ_YET`: the daemon has not answered since the start. Check its address, its credentials and its log.
- `RUNTIME_ACTIVITY_VIEW_UNAVAILABLE`, `frame receipt history is unavailable` or `CUSTODY_JOURNAL_REGRESSED`: the daemon was restored from a backup without the frames after this ledger's cursor. Start it from a copy that still has them. Never edit `journal_cursor`: a skipped frame is a lost deposit or a payment with an unknown result. If no copy has the frames, keep the service stopped, compare `reconcile.ts` with the balances of the custody Entity's Accounts, and settle the difference with the counterparties before opening a new ledger.
- Any other code is a contradiction between a frame and this ledger. Nothing of that page was applied. Investigate before restarting.

`withdrawal.unknown_payment` in the log means that the custody Entity paid with a withdrawal reference that this ledger never reserved. It stops nothing, but money left outside the ledger, so look at who can sign for the Entity.

### Market maker

Sign in once with a dedicated runtime, fund it and set `BRIDGE_MM_RUNTIME` to its public address. Set `BRIDGE_MM_MARKS` to a local JSON file updated by an independent price publisher via atomic rename. It contains a Unix millisecond timestamp and quote units per whole base coin. Set `BRIDGE_MM_LIMITS` to a JSON object of per-market quote budgets per side. These sample numbers illustrate the schema.

```json
{ "timestamp": 0, "prices": { "BTC-USDC": "98200", "SOL-WETH": "0.068" } }
```

```sh
export BRIDGE_MM_LIMITS='{"BTC-USDC":"250","SOL-WETH":"0.2"}'
```

Timestamp zero deliberately leaves the maker idle. No test prices or issuance are available in custody mode. Quoting requires fresh gateway and price timestamps within 30 seconds. Quotes have leases and expire after a process failure. The maker skips crossing orders and sizes against its actual inventory. A per-side quote budget limits resting orders. A live rollout also requires cumulative inventory, loss and withdrawal limits and an independent source of prices.

### Our testnet

The exchange on our own server runs against simulated coin networks (`testnet/`). They speak the protocol of `node-gateway` over the same socket, so nothing in the exchange knows the difference. Addresses look like `xlntest-btc-…`, which no real network accepts. A block takes 5 seconds and a payment is final after three. Every new address receives one first payment. Prices are the real ones from Kraken's public ticker, except WETH: it keeps the fixed demo price at which our hubs swap it, so nobody can profit from a difference. If the prices stop, the market maker withdraws its quotes.

The ledger is bound to the networks that it saw first, so a ledger of the testnet can never be connected to real nodes. Real money starts with an empty ledger and `node-gateway` on the socket.

Two ordinary customer accounts keep all 36 markets alive (`testnet/makers/makers.ts`): one places 20 levels on each side with `market-maker.ts`, the other takes a little of them, about every 15 seconds. The page says that a test market maker places the orders. Nobody has to do anything after a deployment that erases the state:

- The keys of both accounts come from `$XLN_RDB_ROOT/secrets/test-makers.seed`, made on the first start. The accounts sign in through the public login, so their numbers and addresses are like those of any customer.
- Markets without any decision in the listing log are opened. A decision of an operator always stays.
- A balance below 85 percent of its target is filled up. Coins come from the simulated networks. USDC, USDT and WETH come from the public faucet: a wallet of its own process asks for them, 100 at a time, and pays the exchange like a customer. Nothing writes a balance directly, so `reconcile.ts` stays clean.
- A quote that nobody filled is deleted from the ledger after its lease, together with its two rows of the exchange ledger (`exchange/quote-history.ts`). Orders with a fill, orders without a lease and orders of other accounts are never deleted. Trades stop at 150,000.

`pm2 restart xln-test-coins` starts everything again. To see what it does, read its log.

## Verification

Run heavy stages one at a time. Tests create disposable accounts and isolated chains.

```sh
bun test ./custody core/__tests__/custody ui/src/runtime/financial/route-timings.test.ts ui/src/screens/invoice-checkout.test.ts
bun node_modules/typescript/bin/tsc -p custody/tsconfig.json --pretty false
bun run --cwd ui check
bun run stand:run --reason bitcoin --timeout-ms 120000 -- bun custody/node-gateway/regtest.ts
bun run stand:run --reason solana --timeout-ms 180000 -- bun custody/node-gateway/validator.ts
# Prefix the next command with BRIDGE_E2E_REGTEST=1 for Bitcoin Core or
# BRIDGE_E2E_SOLANA=1 for the local Solana validator. Run them separately.
# Each run checks both directions, including a fresh XLN-funded purchase,
# destination receipt and replay after reload.
# Without either flag the test uses deterministic BTC confirmation events.
bun core/scripts/e2e/runners/run-e2e-parallel-isolated.ts --shards=1 --workers-per-shard=1 --pw-files=tests/e2e-custody.spec.ts --strict-browser-health --preserve-artifacts --max-failures=1
bun core/scripts/e2e/runners/run-e2e-parallel-isolated.ts --shards=1 --workers-per-shard=1 --pw-files=tests/e2e/payments/e2e-three-hub-payment.spec.ts,tests/e2e/swap/e2e-three-hub-swap.spec.ts --strict-browser-health --preserve-artifacts --max-failures=1
bun run check
```

Use `BITCOIND` to point to [Bitcoin Core](https://bitcoincore.org/en/download/) and `SOLANA_VALIDATOR` to point to the [Agave validator](https://github.com/anza-xyz/agave/releases/tag/v4.4.2) next to its solana and solana-keygen binaries if they are outside PATH. The disposable validator tests create local payers and destinations. They do not provide a persistent signing service.

## Release boundary

This candidate has no public deployment or live liquidity. Reconciliation checks the internal journal only. Require an independent comparison with controlled on-chain assets and XLN claims, backup and restore drills, operational withdrawal approvals, monitoring, a reviewed custody policy and jurisdiction-specific clearance before any real-funds use. Keep unverified networks disabled.
