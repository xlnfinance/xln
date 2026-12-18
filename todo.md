# XLN release checklist

This is the only live TODO/NEXT file. Testnet uses test funds only. See the [roadmap](https://github.com/xlnfinance/xln/blob/main/docs/roadmap.md) for longer-term plans.

## Testnet acceptance

**17 December 2026** · 35 of 38 historical incident groups resolved. The [retained frame audit](docs/evidence/wal-cross-j-expiry-20261211.json) checked 610 hashes and 607 links. It covers December 11. December 6 predates the archive. Repeating all 54 delayed cancellations on fresh data closed both legs of each order. The original rejected inputs are missing.

- [x] Deploy [9912161ec](docs/evidence/testnet-9912161ec.json) after all seven CI jobs passed. Verify ten public files, three hub histories and reserves, and 65 account roots and balances. Test a Mac swap and recovery with a second receipt totalling 200 test USDC.
- [x] Recover cross-jurisdiction confirmations after reconnect when a second swap separates the two ACKs. Keep a deferred pair separate from its next retry. Verify nine expired orders after restart, including late duplicates, through signed delivery.
- [x] Test registration of 1/1 and 2/2 boards, a personal QR payment after reload with a pending 2/2 board, renaming, initial C and D reserves and zero circulating stock before distribution.
- [x] Exercise a 100,000 D sale and buyback in BrowserVM on a hub with a D/USDC book and zero fees. Reconcile both clients, the hub and on-chain reserves after withdrawal.
- [x] Reconcile the delayed market maker acknowledgment on testnet. After the public capacity rounding change, 13 maker profiles needed new signatures. Publishing their roles cleared 91 queued messages. H1 and the maker agreed on frame 47 and the next swap at frame 48. The other 57 account roots and balances stayed unchanged through settlement.
- [x] Test a cold direct connection with a missing source profile. Park the affected queue until the signed route is ready, keep other destinations moving and deliver the waiting frames in order.
- [ ] Rehearse a future profile format upgrade with nonempty custom maker descriptions. Preserve operator text and renew certificates through the board before opening delivery.
- [x] Measure the first account on a fresh Mac wallet. The hosted run took 4.808 seconds from the wallet screen. A background QR receipt of 5 test USDC raised the tray count from zero to one.
- [x] Verify the complete Mac tray count 0 to 1 to 0 on 115a73901 after unlocking. The sender retained 94.999995 test USDC after paying 5. H1 and the market maker agreed on frame 50 and the account root with both queues empty.
- [ ] On one clean commit verify both wallets, CI, a personal payment after reopening a wallet with an unfinished 2/2 board, a Mac background receipt, backup recovery, custody and both swap legs.
- [ ] Verify the new delivery fix on the public testnet. Retire the old testnet custody ledger and simulated coins together. Start a fresh ledger, check unassigned receipts and fund the new maker through testnet deposits. Preserve signed hub state.
- [ ] Reconcile three historical hub failures from December 6 and 11. Verify retained commitments around each event. Keep any missing evidence explicit. The previous logger lost the cause when a long line was clipped.
- [ ] Prove on the public testnet that a lost board seat comes back from its member's brainvault or mnemonic.
- [ ] A device that accepts an invitation after its board moved past height 0 stays at height 0 while the wallet says "connected": show the real state.
- [ ] A 2-of-2 board whose follower signed a timeout vote under the old rule waits forever; the new rule never creates that vote. Clear it with the fresh testnet, and decide whether a leader waits a full timeout from when its work arrived.
- [ ] Stranger profile limits: nine counterexample tests fail at tag `flood-limits-wip`; write the fix against them.
- [ ] Cross-jurisdiction close stalls until the next reconnect when a deferred or restarted dispatch retries the leg ACK inside a successor proposal and the Hub takes both envelopes in one frame (`pair-match-failed(cohort-size:4)`). Reproducer: `/Users/ra/xln-audit/.audit/rv4/t2.test.ts`, test B1.
- [ ] Custody: a signed deposit tag for a user who does not exist yet is dropped (`custody/onchain/ledger.ts:63`); store the verified tag before the owner check so the operator sees the payer's intent.
- [ ] Custody stream: a saved position from a wiped ledger silently skips the first credits (`custody/stream/incoming.ts`); answer 409 above the user's highest credit number.
- [ ] Deploy: `deploy-platform.sh` recreates the PM2 process and drops the live custody seed override, which took custody down for ten minutes on 2026-12-18. Read the custody seed from the secrets directory in `start-server.sh`, and make `deploy:prod` preserve chains by default.
- [ ] The mainnet gate cannot share one 8-core host with the live stack: 16 browser stands and the soak time out under a CPU quota. Give it its own machine or a profile sized for the host.
- [ ] `deploy-platform.sh` ends every hub, maker and orchestrator process on the host by name, test stands included; scope it to the PM2 stack.
- [ ] The install page no longer tells desktop users to verify the installer signature or SHA256; decide whether that sentence returns.
- [ ] PM2 restarts `xln-server` with no delay, backoff or cap: a lasting start failure becomes thousands of restarts a day (about 150,000 exits on 2026-12-02) and inflates the incident counters. Add a restart delay and a cap.
- [ ] Two browser tests pass alone 3 of 3 and fail in the 6-lane full suite: `e2e-radapter-remote-part-1.spec.ts` "real H2 replacement gates browser money commands" (the wallet polls `/api/tokens` on the killed H2 and the error guard counts the refused connection) and `e2e-runtime-persistence.spec.ts:66` (`PERSISTENCE_DRAIN_TIMEOUT`).
- [ ] Open incident groups on the live journal are all ended episodes (notes in `/root/xln-rc-logs/incidents-20261218/` on the server); the operator has not marked them read, so the gate's production health stage stays red.
- [ ] Anvil receives the chain mnemonic on its command line, readable by any local process listing; pass it by file before real funds.
- [ ] Check the Svelte wallet and the scan and paste paths for a payment link judged before the first view frame.
- [ ] Custody: hot-key withdrawal signer on our server, real-network adapters, reserve comparison against chain.
- [ ] Test proportional distribution of C and D from the organization’s own reserve to separately verified recipient entities. Verify D buybacks through the wallet on a listed hub with nonzero fees. Reconcile settled balances and exclude issuer reserves from circulation.
- [ ] For a future registry only, offer a fixed supply by default or opt in at creation to increases by a strict majority of B voting weight or circulating C. Bind the choice to the signed charter. Cover replay, snapshots, additional issuance and existing organizations before deployment. The current registry fixes each supply at 100 billion.

## XLNC full-node devnet

[Specification and reproducible commands](docs/xlnc-soft-mainnet.md). Treat these as separate gates from the hosted guest testnet.

- [x] Pin the dedicated QBFT build, four test validators and 6M gas. Verify progress at 3/4, halt at 2/4 and convergence after recovery.
- [x] Verify seven deployed contracts, binding, Foundation #1, board hash, shares and the cap on every deployment receipt.
- [x] Start a fifth FULL node, stop it and check a real missed block against the validator roots. Reject short windows and empty load as full-day evidence.
- [x] Launch four full validators at 30 seconds on one host. Verify 27 consecutive intervals, three mock assets, the [reserve and collateral transfers](docs/evidence/xlnc-20261217/payments-30.json) and 25 event proofs.
- [x] Merge account, R2R and R2C credits into one owner-scoped stream with a durable cursor. Exercise late signatures, duplicate delivery, manual assignment, paused deposits, restart, HTTP reconnect by Last-Event-ID and logout.
- [x] Verify [two credits](docs/evidence/xlnc-20261217/credit-30.json) with a live XLNC observer and a fresh ledger. Check unassigned transfers, restart, signed tags, replay and exact balance.
- [ ] Integrate continuous receipt and tag delivery with the hosted service. Keep unmatched operations pending. Do not import retired balances or automatically reassign old payment tags.
- [ ] Verify 2,880 saturated 30-second blocks in 86,400 seconds and full replay within 600 seconds including shutdown. The separate December 17 experiment with 12-second blocks starts at height 13 and targets 7,213. Keep its measurements separate.
- [ ] Keep C liquid. Verify a C-elected Foundation board and independent server keys with any three of four signatures. Test a separate operator bond, one replacement at a time, a successor commit and a seven-day exit delay subject to open disputes. No rotation is authorized by the read-only tool.
- [ ] Measure initial join, missed cycles, disk growth, input-heavy blocks, state-heavy blocks and correlated exits on each supported device. Gate wallet activity on a fresh local full node.
- [ ] Before a shared network, agree on independent validator hosts, Foundation board custody, admission, fee policy and a supported client release.

## Organization rules

The creator proposes the board. B is the ordered set of signing seats and weights committed in the board hash. C is CONTROL stock. D is DIVIDEND stock. F is the stack Foundation, entity 1. Board replacement priority runs from C to B to D to F. A billion units are 1% of one full class. Votes count against eligible circulating shares. The first release credits the organization’s reserve. It does not pay each signer.

## Mainnet v1 scope

Pay, same-J Swap, Cross-swap and Lending on EVM and native TRON (multi-token: USDC/USDT/WETH
and WTRX/USDC/USDT), with functional parity and owning E2E in both wallets: flagship React `ui/`
at `/ui/` and Svelte `frontend/` at `/app` sharing one canonical Runtime. TypeScript is the sole
launch engine. Open participation with users' own funds; no protocol monetary cap. Testnet
evidence never authorizes real-funds activation.

## Mainnet v1 blockers, in order

1. Certify one clean SHA with `bun run gate:mainnet` and
   retain receipts under `docs/evidence/`. Only short local checks are authorized until the owner approves a longer run. Include all browser tests, nine native TRON phases,
   watchtower recovery, production health, 100k storage and uninterrupted 1h soak.
2. Self-hosted controlled EVM (up to 3 EVM chains) and native TRON testnets on our production
   server (owner-controlled funds; no external public testnet faucets needed) on current bytecode
   with a real clock: three disputes (own collateral; counterparty owes beyond collateral -> exact
   payout plus debt row; stale dispute against an offline wallet -> watchtower counters) and
   secured/unsecured exits.
3. Verify Hub replay and health on a fresh testnet generated from the candidate.
   The synthetic signed replay now preserves all 21 outbox positions. Equivalence to the
   deployed H2 failure remains unproven. Keep integrity checks and restore health access.
   The server is upgraded to 32 GB RAM and 160 GB disk and may run heavy E2E (owner, 2026-12-16).
   Deploy a separately approved green SHA and pass `bun run prod:health:capped-testnet`.
4. Real mainnet operations runbook drilled: chain/RPC, operator keys, watchtower gas policy,
   backup/restore and last-resort dispute drills, monitoring thresholds, rollback. `bun run deploy:mainnet`
   starts and updates the stack; it still needs a record, a separate host, secrets and funds from the owner.
5. Honest GitHub CI green on `main` for 10 consecutive runs (`push: [main]` enabled in `aaa0e1d64`).
6. Optional pre-mainnet ABI polish (owner sign-off if doing one final contract redeploy): relax
   `Court.sol` counter-dispute `ResponseSeconds` equality and drop dead ABI fields (`cooperative`,
   `starterCounterArguments`; `DepositoryOps` double Hanko decode/ecrecover already closed via
   `EntityRegistry.verifyHankoWithExpiry` while keeping `531 B` EIP-170 headroom).

## Post-launch v1.1 (not Mainnet v1 blockers)

- Extend Rust H1 coverage to other histories and combinations of simultaneous accounts.
  [Two mixed H1 recordings](docs/evidence/runtime-parity-2bee3f708.json) matched on all
  1,458 frames with 1, 4 and 8 workers on each engine. Check history-reader counterexamples
  separately. TS remains the sole v1 launch engine.
- Rust prices by token id; TypeScript prices by the Entity's committed `usdReferenceTokens`.
  `rscore/crates/protocol/src/tokens.rs` and `mmMidPriceTicks` in `core/rscore/entity/round-wire.ts`
  still take the catalog row of a token id, and the Rust Entity root does not hash the rows. The two
  engines agree only on a development stack. Parity test that catches it: one hub on a stack whose
  rows are USDT at id 1 only, with a second 18-decimal token listed at id 2, runs `setHubConfig`
  and `openAccount` through both engines; `rebalance_policy` txs and the Entity root must match
  (TypeScript: a policy for id 1 only).
- Certify H1 payments and same-J exchange on a clean revision. The [local results](docs/evidence/exchange-local-20261214.json)
  include 20,000 payment deliveries and a best drain time of 26.046 s (limit 25 s). After
  deferred hashing, 2,000 users settled 20,000 trades in 27.871 s with four Account
  workers and 27.777 s with eight (718–720/s, target 10,000/s). The one-second
  10,000-pair burst took 7.534 s to settle. It cannot certify a 20 s rate.
- [Short replay on 115a73901](docs/evidence/rust-h1-115a73901.json). 40,000 swaps in 8.572 s including
  drain (4,666.36/s). The same 95 frames matched at W1, W4 and W8. All eight workers received input.
- [Rust H1 short replay](docs/evidence/rust-h1-14937b2ed.json) on 14937b2ed. 40,000 swaps settled
  in 8.499 s including drain (4,706.44/s). All 103 TS and Rust frames agreed at W1, W4 and W8.
  The four-second input window is diagnostic only.
- [Local Rust H1 diagnostic](docs/evidence/rust-h1-3450f353c.json), target 4,000/s,
  reproducible with `bun run qa:probe:parity 4 --throughput`. At 3450f353c, 2,000 wallets settled 40,000 swaps
  in 8.205 s including drain. TypeScript and Rust agreed on 97 frames at W1, W4 and W8.
  The four-second offer window only supports short diagnostics.
- The longer-term Rust same-J target is 10,000 settled trades/s. [Local H1 at b7ee4a749](docs/evidence/rust-h1-b7ee4a749.json)
  passed 5,000/s with 120,000 trades in 23.058 s on 1,200 wallets and eight Account workers.
  Both engines replayed 229 frames including nine after restart with 1, 4 and 8 workers.
  Both higher loads exhausted 32 outstanding offers per Account. Measure time to a committed
  fill before changing scheduling. [Live and replay commands](docs/parallel.md#rust-h1-with-bounded-same-j-wallet-traffic).
- Architecture type-tightening wave (post-v1.1 zero-hurry refactor): expand branded IDs (`B1`),
  eliminate optional fields on `EntityState` (`B2`, state-root change) and schema-derived `AccountTx`/
  `EntityTx` unified hashing (`A3`, consensus-hash change), split `RuntimeReplica` (`B3`), unify
  `Result<T, E>` (`B4`), standardize entity naming/verbs (`A4/A5/C1/C5`).
- Independent multi-operator topology: two external market makers and three independent hub
  operators proving H2 failure while H1-H3 stays executable ([launch design](docs/launch-design.md)).
- Custom transformer clause on one Account with explicit counterparty acceptance (TS + Rust
  parity, no Solidity change), then hub mirror rule and route-wide install.
- Owner commercial adoption: 10 conversations with OTC/MM/payout firms -> >=2 written intents.

## Client follow-up

- [ ] Keep React web, desktop, Svelte, Android and iOS aligned on receiving, QR payment, test funds, swaps, company setup, recovery and accessible appearance controls. Test narrow screens with transparency disabled.
- [ ] Recheck the browser extension, CLI install and Windows and Linux builds on their target systems.
- [ ] Last priority for this release is mobile packaging. Build a signed Android APK with JDK 21 and Android SDK 36, replace sample Android assertions and install on a phone. Build the SwiftUI client with full Xcode and a valid development profile, install on an iPhone, and test the same flows including background and cold restart. Browser emulation and simulator receipts cover only their own environments.

## Release evidence contract

A candidate is publishable only after all of the following are green on the same immutable SHA
and the independent contract/runtime audit reports no blocker:

- `bun run check`
- `bun run gate:release` (all 47 steps from step 1)
- `bun run gate:mainnet` (all three layers including unit tests, native TRON, 100k scale and 1h uninterrupted soak)
- post-deploy `bun run prod:health`
- green unit tests, deterministic scenarios and React + Svelte browser E2E on the same bytes

Any new blocker is added here immediately and removes release authority until fixed and re-gated.
