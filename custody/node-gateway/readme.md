# XLN Bridge test node gateway

This local release candidate connects the [custody rails](../rails.ts) to **Bitcoin Core regtest** and **Solana test validator or Devnet**. It reads node history and publishes finalized native deposits to a Unix socket. An independent approval service handles withdrawal policy, signing and broadcast. The gateway holds no blockchain signing keys. Mainnet is out of scope.

## Operator setup

Use a dedicated private directory, one gateway process and one bridge instance under the same local account. The gateway creates a mode 0600 socket. Use separate SQLite files for the gateway, bridge and approval service. Keep a consistent backup of all three including SQLite WAL state. A database of another format is refused with `GATEWAY_SCHEMA_CHANGED`. Never reset an individual database, reuse a pool on a new ledger, or change clusters under an existing deployment.

Create a JSON file with arrays of fresh, unused, operator-controlled **public** deposit addresses. For example, replace these placeholders with lower-case Bitcoin regtest SegWit addresses and ordinary Solana system accounts under operator control.

```json
{
  "BTC": ["<unused bcrt1 address>"],
  "SOL": ["<unused Solana public key>"]
}
```

Omit a chain to disable it. Keep every previously assigned address in the file when adding capacity. Restart to load extra addresses. The gateway verifies Bitcoin addresses via [validateaddress](https://bitcoincore.org/en/doc/29.0.0/rpc/util/validateaddress/) and checks Solana public key encoding. The operator must verify ownership, account type and lack of prior use. Send funds only after receiving the allocated route. The initial tip or finalized slot is an exclusive lower bound.

| Environment variable      | Value                                                                                                                                                                      |
| ------------------------- | -------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `BRIDGE_NATIVE_SOCKET`    | Absolute Unix socket path shared with the bridge                                                                                                                           |
| `GATEWAY_DB`              | Absolute path to the gateway's persistent SQLite database                                                                                                                  |
| `GATEWAY_POOL_FILE`       | Path to the operator's pool JSON                                                                                                                                           |
| `GATEWAY_APPROVER_SOCKET` | Absolute path to the separate test approval service socket                                                                                                                 |
| `BTC_REGTEST_RPC`         | For BTC, a loopback HTTP origin such as `http://127.0.0.1:18443`                                                                                                           |
| `BTC_RPC_BASIC`           | Optional HTTP Basic value without the scheme for the dedicated read-only regtest RPC user. Supply via the service manager and keep credentials out of URLs and pool files. |
| `SOL_NETWORK`             | For SOL, `validator` or `devnet`                                                                                                                                           |
| `SOL_VALIDATOR_RPC`       | For a validator, a loopback HTTP origin such as `http://127.0.0.1:8899`                                                                                                    |
| `SOL_VALIDATOR_GENESIS`   | For a validator, the independently recorded base58 genesis hash of that local cluster                                                                                      |

Start the configured gateway with `bun custody/node-gateway/server.ts`. The bridge needs `BRIDGE_MODE=custody`, the same `BRIDGE_NATIVE_SOCKET`, and `BRIDGE_NATIVE_ASSETS=BTC,SOL`, where every name needs an enabled pool. A pool may stay enabled for an asset the bridge has switched off. Keep these settings separate from simulation. The gateway checks network identity, validates the pools and completes an initial scan before listening. Configure all test nodes to retain full transaction history for the entire interval between scans.

## Deposit semantics

- `POST /v1/destination` accepts `{symbol,address}`. Returns `{valid:true,address,network}` after the active scanner validates the destination and the gateway excludes deposit addresses. Bitcoin uses the configured regtest node. SOL checks public key encoding and excludes the system program. The result does not establish recipient control. The separate signer must still verify its payout policy.
- `POST /v1/address` accepts `{owner,symbol}`. SQLite permanently binds one address to each owner and symbol. Pool exhaustion fails allocation. All routes have an empty memo.
- `POST /v1/deposits` accepts `{cursor,limit}`. Start at zero with a limit from 1 to 100. Persist the returned cursor in the same commit as all credits, as Rails does. Every page declares a `networks` map with a stable chain ID per configured asset. The ledger binds those IDs on its first poll. This cursor is the last journal serial returned. An empty page leaves it unchanged. One pass over all addresses of an asset commits its events and resume points together, after the head of the pass is confirmed to be on the chain still. A reorganization during the pass publishes nothing. Event identity is symbol, transaction ID and index. Each event names in `owner` who held the address and memo when the payment was made. It is empty for a payment in a block or slot no newer than the newest one at the allocation, and the bridge then leaves that payment to its operator. A gateway for another network must give the same proof. The journal has no automatic retention cutoff.
- **BTC** checks [getblockchaininfo](https://bitcoincore.org/en/doc/29.0.0/rpc/blockchain/getblockchaininfo/) for a synchronized regtest node. It follows [getblockhash](https://bitcoincore.org/en/doc/29.0.0/rpc/blockchain/getblockhash/) and [getblock](https://bitcoincore.org/en/doc/29.0.0/rpc/blockchain/getblock/) at verbosity 2. Each matching non-coinbase output is credited by transaction ID and output number after at least six confirmations. Mining rewards and mempool transactions are excluded. A changed checkpoint stops publication and requires operator reconciliation. There are no automatic reversals.
- **SOL** checks [getGenesisHash](https://solana.com/docs/rpc/http/getgenesishash) against the operator pin or [the SDK Devnet hash](https://github.com/anza-xyz/solana-sdk/blob/master/cluster-type/src/lib.rs). Devnet uses the [public Devnet RPC](https://solana.com/docs/references/clusters). Each scan pins a finalized [slot](https://solana.com/docs/rpc/http/getslot), pages backward with [getSignaturesForAddress](https://solana.com/docs/rpc/http/getsignaturesforaddress) and stores the continuation signature until it encounters the previous boundary or an empty page. A detected [history gap](https://solana.com/docs/rpc/http/getfirstavailableblock) or missing receipt stops progress. Each successful [getTransaction](https://solana.com/docs/rpc/http/gettransaction) receipt contributes its positive net lamport change for that address at the account index. Multiple changes to one account in one transaction are combined. This includes positive native balance changes such as rent refunds. Keep deposit addresses dedicated to receiving SOL. SPL balances are excluded. Only legacy and v0 transactions are supported. One confirmation in the bridge denotes one finalized receipt.
- Monetary values use the original JSON number tokens and integer arithmetic. Run Bun with JSON reviver source support. Both scanners publish finalized records only. They trust the configured RPC for complete, consistent history. Silent omissions by a provider cannot be independently detected. Each cycle handles up to 64 blocks or 64 signatures per assigned address, serially, and waits three seconds before the next cycle. This is for small test pools. RPC errors, public endpoint throttling or more than 25 seconds since the last successful cycle put that asset in the page's `offline` list. The other one continues.

## Withdrawal approval contract

The gateway accepts Rails requests at `POST /v1/withdrawal`. Before forwarding, it durably binds the transfer ID to the canonical intent. It calls the separate approval socket at the same path with `Idempotency-Key` equal to the unchanged transfer ID. The JSON fields are `id`, `owner`, `direction` (withdrawal), `symbol`, `network` (bitcoin-regtest or solana- followed by the pinned genesis hash), `address`, `memo` and `amount` in decimal coin units. `release` is `false` while withdrawals of the asset are paused: report the receipt of an earlier broadcast or `pending`, and never start a new payment.

**The recipient receives the full amount. The operator pays network fees from its own budget. If the operator cannot cover the fees, the approval service must durably reject the request before broadcast.** The service must validate the destination, memo, test network, available funds and approval policy. It must independently persist each ID and intent before any send, never broadcast twice for the same ID, and return the current receipt for retries. A timeout may occur after the external system acted.

Return the same `id` and one of these statuses.

- `pending` keeps the reservation in place. Missing approval service, errors, timeout, changed intent and inconsistent receipts also keep the transfer pending.
- `sent` or `finalized` requires the same chain transaction ID in `txId` throughout. The approval service determines withdrawal finality.
- `rejected` without a transaction ID is an irreversible refusal before any broadcast.
- `failed` with the broadcast `txId` states that this transaction can never execute any more, for example because its Solana blockhash has expired or its Bitcoin inputs were spent by another final transaction. The service must have final proof and must never pay this ID again.

Only `rejected` and `failed` release the reservation.

The external approval service is a deployment prerequisite for actual test withdrawals. This directory includes no signer. Run `bun test custody/node-gateway/gateway.test.ts` for offline RPC fixtures, SQLite restart, Rails crediting and withdrawal retries. These tests do not start nodes or contact a live network.
