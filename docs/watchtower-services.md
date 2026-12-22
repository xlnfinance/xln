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
- Active chain sweeps require `--enable-last-resort-agent` (`XLN_WATCHTOWER_ENABLE_LAST_RESORT=1`) and a funded `XLN_WATCHTOWER_PRIVATE_KEY` (EVM gas / TRON Energy & TRX).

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
4. **Reveal ports:** From `sourceDeadline + 1` to `sourceDeadline + 3,600` the tower compares the two registry slots of each order and sends `registerHashLadderReveal` when Source is higher. This stage runs last, for at most `30 s` of each sweep, and starts at a random order. It works on 16 orders side by side, so a network that answers slowly holds up only its own. One failed order is a log line (`port.failed`) and does not make the tower unhealthy. Orders are counted apart from backups, so neither can fill the place of the other.
   - **Gas exposure:** The tower pays for one Target transaction per ported swap. Orders are free, and a stranger can register a ladder of their own on a cheap Source network to make the tower pay on an expensive Target network. The tower therefore never spends the price of one largest counter-dispute (`2^24` gas) on reveals: `0.017 ETH` at `1 gwei`, `1,678 TRX` at `100 sun`. With less than that it refuses new orders with `WATCHTOWER_GAS_KEPT_FOR_DISPUTES`, and the wallet shows no coverage. Keep the balance above the reserve, limit what is above it and watch `port.sent`. On Tempo the reserve protects nothing, because fees are paid in stablecoins and `eth_getBalance` returns a constant.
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
