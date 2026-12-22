# Watchtower daemon operations and SLAs

This document specifies the operational contract, HTTP surfaces, allowlist rules, and response SLAs for the standalone Watchtower daemon (`core/node/watchtower/standalone-server.ts`). Protocol cryptography and on-chain `Depository.sol` predicates are specified in [recovery-watchtower-protocol.md](recovery-watchtower-protocol.md).

---

## 1. Four services

A single standalone daemon may serve backup and rescue modes, backed by separate lookup namespaces, HTTP endpoints, and privacy boundaries:

| Service mode | HTTP upload endpoint | Privacy boundary | On-chain entrypoint |
|---|---|---|---|
| **Encrypted backup** (`blind_backup`) | `PUT /api/tower/appointment` | `AES-256-GCM` (`12 B` random IV) encrypted under `backupKey = keccak256("xln:recovery:key:v1|" || lower(runtimeId) || "|" || runtimeSeed)`; opaque permanently | None (`/api/tower/restore` only) |
| **Last-resort counter-dispute** (`delayed_last_resort`) | `PUT /api/tower/appointment` | `encryptedRemedy` `AES-256-GCM` sealed under `watchSeedKey = keccak256(solidityPacked("xln:tower:watch-seed-payload-key:v1", normalizeAccountWatchSeed(watchSeed)))` until `startDispute` calldata or `DisputeStarted` reveals `watchSeed` (unless co-hosted with `board_expiry` for that pair) | `Depository.watchtowerCounterDispute` |
| **Board-expiry dispute start** (`board_expiry`) | `PUT /api/tower/board-expiry` | Carries readable `encodedInitialProof` (disclosing `watchSeed` to that tower; empty `starterCounter*`) to initiate exit pre-dispute | `Depository.watchtowerStartDispute` |
| **Reveal port** (`reveal_port`) | `PUT /api/tower/reveal-port` | Readable hash, two stack ids and a deadline; no Entity, amount or signature ([protocol §5](recovery-watchtower-protocol.md#5-reveal-ports-for-cross-network-swaps)) | `Depository.registerHashLadderReveal` |

- **Counter-dispute boundary:** On a healthy current-board Account with no active dispute, a `delayed_last_resort` counter-dispute payload cannot start a dispute or spend reserves.
- **Board-expiry start boundary:** A `board_expiry` appointment invokes `Depository.watchtowerStartDispute` strictly when `EntityRegistry.verifyCurrentHankoSignature` fails on the counterparty's signature and `validUntil - expiryWindowSeconds <= block.timestamp < validUntil` (`DepositoryOps.sol:216-225`).
- **Reveal-port boundary:** The order gives the tower no right. The registry takes the same reveal from anyone, so a tower can carry it or do nothing.

---

## 2. HTTP surfaces and operator authentication

### Public client endpoints

```txt
GET  /healthz
GET  /api/tower/healthz
PUT  /api/tower/appointment
PUT  /api/tower/board-expiry
PUT  /api/tower/reveal-port
POST /api/tower/restore
GET  /api/tower/receipt/:lookupKey
POST /api/recovery/discover
POST /api/recovery/state
POST /api/recovery/complaint
```

### Guarded operator endpoints

```txt
POST /api/watchtower/sweep
GET  /api/watchtower/actions/:lookupKey
```

- Operator routes remain disabled unless `--enable-operator-api` (`XLN_WATCHTOWER_OPERATOR_API=1`) is set; binding to a non-loopback interface additionally requires `XLN_WATCHTOWER_OPERATOR_TOKEN`.
- Complaint intake requires `XLN_WATCHTOWER_ACCEPT_COMPLAINTS=1`.
- Active chain sweeps require `--enable-last-resort-agent` (`XLN_WATCHTOWER_ENABLE_LAST_RESORT=1`) and `XLN_WATCHTOWER_PRIVATE_KEY`.
- **Fund two addresses on every chain** (EVM gas / TRON Energy & TRX). `signerAddress` belongs to that key and answers disputes. `revealWalletAddress` follows from the key and pays for reveal ports ([§4](#4-sweep-execution-rules-and-service-level-objectives)). `GET /healthz` and the `service.listen` log line show both.

---

## 3. Daemon configuration and RPC allowlisting

### Backup-only deployment

```bash
bun core/node/watchtower/standalone-server.ts \
  --host 0.0.0.0 \
  --port 9100 \
  --db data/watchtower \
  --max-bundles 3 \
  --quota-bytes 4194304
```

### Backup + active on-chain rescue deployment

```bash
XLN_WATCHTOWER_PRIVATE_KEY="<funded-relayer-key>" \
XLN_WATCHTOWER_OPERATOR_TOKEN="<operator-bearer-token>" \
XLN_WATCHTOWER_ALLOWED_RPC_URLS="<comma-separated-canonical-rpc-origins>" \
bun core/node/watchtower/standalone-server.ts \
  --host 0.0.0.0 \
  --port 9100 \
  --db data/watchtower \
  --enable-last-resort-agent \
  --enable-operator-api \
  --sweep-interval-ms 30000
```

- **Defaults:** port `9100`, `3` retained backup slots per lookup key (clamped `2..8`), `4 MiB` byte quota per lookup key, `12`-month receipt retention.
- **Strict RPC URL allowlist:** Appointments declare their watched `(chainId, depositoryAddress, rpcUrl)`. Both appointment admission (`PUT /api/tower/appointment`) and sweep execution normalize `rpcUrl` and reject any origin absent from `XLN_WATCHTOWER_ALLOWED_RPC_URLS` (preventing SSRF against internal host endpoints). Operators must allowlist every exact public RPC URL advertised to client wallets across EVM and native TRON Jurisdictions.
- **Contracts served by reveal ports:** An order names contracts instead of RPC URLs. The tower carries reveals only between the stacks in its own deployment record, `XLN_JURISDICTIONS_PATH` (default: `jurisdictions/jurisdictions.json`), and finds each network among its allowed RPC URLs by `eth_chainId`. It reads the record again for every order and sweep, because a deployment may write it after the tower has started. It refuses any other contract, so a stranger cannot make it pay for one. `XLN_WATCHTOWER_ALLOWED_DEPOSITORIES` narrows this further when it is set.

---

## 4. Sweep execution rules and service-level objectives

On every `--sweep-interval-ms` tick (`30 s` default), the sweep engine evaluates the highest-ranked appointment per watched Account (`appointmentSequence`, then `proofNonce`, then bundle height):

1. **Sequence fence & state preflight:** Reads on-chain `AccountInfo`, `watchtowerMinSequence`, and `watchtowerPairMinSequence`. Skips superseded appointments or accounts with no actionable dispute / board-expiry condition.
2. **Stale active dispute (`watchtowerCounterDispute`):** When `ownerIsNonstarter`, `!params.cooperative`, `block.timestamp + lastResortWindowSeconds >= disputeTimeout`, and the stored proof beats `account.nonce` (or overrides an equal-nonce `RIGHT` proposal with `LEFT`), reads `watchSeed` from `DisputeStarted`, decrypts `encryptedRemedy`, verifies every domain field (`chainId`, `depository`, `entityId`, `counterentity`, `tower`, `proofNonce`, `proofBodyHash`, `watchSeed`), and submits `watchtowerCounterDispute` carrying `params.sig`. Once `block.timestamp >= disputeTimeout` (and `>= max(disputeTimeout, D) + 1` if the locked proof contains `Pull` Clauses), calling `watchtowerCounterDispute` with the same `FinalDisputeProof` (still supplying `params.sig`; `Depository.sol:462` clears `executable.sig = ""` internally) finalizes the pre-locked counter-proof.
3. **Expiring retired board (`watchtowerStartDispute`) & owner rotation:** When a counterparty's retired board enters `[validUntil - expiryWindowSeconds, validUntil)` with no active dispute and no refreshed current-board proof, submits `watchtowerStartDispute` to lock the expiring proof on-chain before `validUntil` (the owner's active board subsequently finalizes after timeout). Because `ownerAuthorizationHanko` requires `verifyCurrentHankoSignature`, an owner rotating its **own** board must immediately re-upload appointments under the new board. Operators monitor `/api/watchtower/actions/:lookupKey` for unconfirmed (`blockNumber == 0` / receipt-timeout) submissions and configure redundant independent towers.
4. **Reveal ports:** From `sourceDeadline + 1` to `sourceDeadline + 86,400` the tower compares the two registry slots of each order and sends `registerHashLadderReveal` when Source is higher. This stage runs last and begins nothing new after `30 s` of a sweep. It reads first, with four readers of its own for each Source stack, so a network that does not answer holds up only its own orders. Then it pays on each Target network in the order of acceptance. At most 16 reveals are on their way to one network, and the next ones follow when these are mined. A transaction that the gas price left behind is replaced at the same nonce by the reveal that is needed now. One failed order is a log line (`port.failed`). `/healthz` answers `503` when everything that the tower had to do failed in three sweeps in a row.
   - **Separate wallet:** Orders are free, and a stranger can register a ladder of their own on a cheap Source network to make the tower pay on an expensive Target network. A flood of orders can therefore empty the reveal wallet, but it touches neither the money nor the nonces of the wallet that answers disputes. Put into the reveal wallet what you agree to lose that way and watch `port.sent`.
   - **Capacity:** An order sets aside `240,000` gas at the present price, which pays for the dearest reveal even after the network gets three times dearer. The tower accepts an order only while the reveal wallet has this money for it and for every order accepted before it that waits on the same Target network. The money stays reserved until a sweep has seen the reveal there. `0.024 ETH` at `1 gwei` or `2,400 TRX` at `100 sun` cover 100 orders, and one network takes at most 960. Above that the answer is `TOWER_REVEAL_PORT_FULL`, and the user is told to stay online. A user's wallet asks again every ten minutes, so it also notices a dearer network or an empty reveal wallet.
   - **Shortage:** If a network gets more than three times dearer, the orders accepted first are paid first, and the money may not reach the last ones. The log says `wallet.short` with the address and the number of orders as soon as the present price is too high for all of them. Money that arrives is used by the next sweep.
   - **Limits:** Free orders can use up that capacity, or the `10,000` places for orders, for up to 33 days. Existing orders keep priority. A fee increase or an unavailable network can still prevent delivery. Orders are counted apart from backups and share only the total byte quota with them. The tower needs nodes that keep the logs of a reveal's block for as long as its orders live. On Tempo the capacity says nothing, because fees are paid in stablecoins there and `eth_getBalance` returns a constant.
5. **Action receipts & SLAs:**
   - **Backup restore SLO:** `< 60 s` end-to-end for `/api/tower/restore` fetch, local AES-GCM decryption, and Merkle/Hanko verification.
   - **On-chain rescue SLO & burst staggering:** `p95` submission within `2 × sweepIntervalMs` (`<= 60 s`) of window entry (`T - W_lastResort` or `validUntil - W_expiry`, where `W_expiry = 172,800 s` / `48 h` default satisfies $W_{\text{expiry}} > W_L + W_R - W_{\text{lastResort}} + t_{\text{obs}} + \Delta_{\text{sweep}} + t_{\text{incl}}$ across `24 h + 1 h` accounts), with priority-fee escalation across the trailing window (`W_lastResort = 7,200 s` default on `24 h` user windows; minimum `>= 1,800 s` on public L1 EVM and `>= 300 s` on native TRON). For user-facing accounts with $W_{\text{own}} > 6\text{ h}$, high-population hubs deterministically stagger per-Account `W_lastResort` via `keccak256(accountId)` across `[2 h, 6 h]` so simultaneous stale dispute starts distribute counter-registrations across blocks rather than concentrating into a single `2 h` slice.

---

## 5. Verification ladder

```bash
bun test core/__tests__/storage/recovery/recovery-tower.test.ts
bun test core/__tests__/security/watchtower/watchtower-last-resort.test.ts
bun test core/__tests__/security/watchtower/watchtower-hardening.test.ts
bun test core/__tests__/security/watchtower/watchtower-tron-submission.test.ts
bun test core/__tests__/security/watchtower/watchtower-rpc-last-resort.test.ts
bun test core/__tests__/security/watchtower/reveal-port
```
