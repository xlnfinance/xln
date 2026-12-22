# Watchtower Service Map

This folder owns the standalone recovery/watchtower API service.

## What it does

- stores encrypted recovery bundles outside core/api/server/index.ts
- enforces per-lookup retention and byte quotas
- signs tower receipts
- serves restore/discovery APIs
- stores delayed last-resort appointments
- executes delayed counter-dispute sweeps from a standalone service boundary
- carries the hash-ladder reveal of a cross-network swap to its second network
- records tower action receipts for audit/debug

## Cross-network delivery

The wallet relays published evidence while it is online. The tower is a fallback.
A tower accepts an order only when its relay wallet can cover the estimated cost.
Acceptance does not prove settlement. Keep the client connected until both networks
confirm the swap. A backup restores the recorded state but cannot extend either deadline.

An operator can stop accepting new relay orders by leaving the separate relay
wallet unfunded on a fresh deployment. Keep the dispute wallet funded. On an active
deployment, finish accepted orders before retiring the relay service. Removing a
tower from a wallet stops future offers and does not cancel an accepted order.

## Main files

- `store.ts`
  LevelDB-backed lookup storage, quota enforcement, receipt signing, and action receipts.
- `http.ts`
  HTTP handlers for appointment, restore, receipt, complaint, sweep, and action receipt endpoints.
- `action.ts`
  Delayed last-resort sweep engine. Reads last-resort appointments, watches dispute
  state, and submits tower-only counter-disputes in the final rescue window.
- `reveal-port/`
  The order that covers one cross-network swap: what a wallet sends and a tower accepts. And the wallet that pays for the
  reveals.
- `client.ts`
  The wallet side: receipt checks and the offer of live swaps to every tower.
- `standalone-server.ts`
  Bun server entrypoint. Equivalent in spirit to `core/network/relay/standalone-server.ts`.
  Publishes `towerId`, `signerAddress`, and quota limits on `/` and `/healthz`
  so wallets can bind delayed authorizations to the exact tower address. Last-resort
  remedy payloads are encrypted to the account `watchSeed` and can only be opened
  after `DisputeStarted` reveals that seed on-chain. Health also
  exposes persisted lookup / last-resort appointment / action-receipt counts so
  operators can verify restart persistence cheaply.

## Called by

- `frontend/src/lib/stores/vault/vaultStore.ts`
- `ui/src/runtime/recovery-sync.ts`
- external operators running `bun run watchtower`

## Boundary

This service is intentionally not part of `core/api/server/index.ts`.
Runtime correctness stays in core/storage/consensus. Watchtower is cheap
operator infrastructure layered on top.

Current boundary:

- yes: blind backup / restore
- yes: delayed tower counter-dispute execution path
- yes: permissionless reveal ports between the stacks of the tower's own deployment
- no: runtime-embedded tower logs or side effects
- no: general-purpose on-chain spending authority
