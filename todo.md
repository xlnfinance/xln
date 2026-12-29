# XLN release checklist

This is the only live TODO/NEXT file. Testnet uses test funds only. See the [roadmap](https://github.com/xlnfinance/xln/blob/main/docs/roadmap.md) for longer-term plans.

## Next on main

- [ ] Exercise the board rotation and revocation flows in the browser. Require fresh authorization after revocation. Verify retention under quota pressure and restore from a clean device before reducing backup data.
- [ ] Mirror Wave 4B-3a stale-grace counter-finalize retirement, initial-body exit hold-back, `finalizeQueued` reset, and `+1ms` wake in `rscore/crates/entity-kernel/src/local_control.rs` (`next_broadcast`, Cycle 6/7 Rust parity).
- [ ] Align `core/hanko/signing.ts` `isPreviousBoardGraceAllowed` with `EntityRegistryOps.sol` `retiredBoardValidUntil` for 3+ board rotations within 7 days (Cycle 1/7).
- [ ] A proposal whose author alone has the quorum is evicted when its payment cannot be prepared. Prepare it like a proposal that waits for votes (`core/books/pay/materialize-context.ts`).
- [ ] After one leader rotation, replace a dead leader whose only work is a pending peer frame without waiting for other work or a deadline (`core/entity/consensus/leader/index.ts`).
- [ ] In-process chain: a scan can see the head of a block whose receipt or receipts root is not stored yet. Publish the head after both (`browservm-provider.ts`, `createBlock`, `recordTransactionReceipt`).
- [ ] In-process watcher: a scan refused while persistence quiesces is not asked for again if the watcher was never stopped, and a start that joins the failing scan of an ended session rejects unhandled (`browservm-history.ts`). No production path found.
- [ ] `node/storage/database/epoch-archive.ts`: a missing epoch directory itself must stay a loud ENOENT; only a file inside it may vanish under a reader. No production path removes one today. (review of 2466f3738)
- [ ] `j-watcher-import-wake.test.ts`: also prove that a stop rejects with the fault of its own session. (review of 2466f3738)
- [ ] Before upgrading a store in place, replay its WAL with the new build: frames recorded before `4adc691fd` can read differently.
- [ ] Check in a React test that a second tab takes the wallet over after the first one closes.
- [ ] Bring Rust to parity in local admission before its runtimes go online again, each with a shared vector:
  `plan_local_admission` lacks the `crossPullLockConflict` check. `new_candidate` in `entity-kernel/src/resident.rs` clears `unadmitted_writes`
  for protocol transactions that the proposer adds itself. J-event, scheduled and inbound merges bypass `stage_local_work`.
  `apply_outbound_work` marks an Account changed when nothing was admitted.
- [ ] Verify multi-signer reconnect redelivery when a peer comes back online after a half-open round without manual round reset (noted in `scripts/qa/swarm-test.ts`).

- [ ] Verify a successful GitHub `build-and-test` push run on `main` for the exact candidate SHA before rollout.
- [ ] Run `bun run gate:predeploy` on clean source before authorized testnet deployment.
  Match the served wallet build and the backend to that revision. Retain post-deploy health.
- [ ] Verify organizations, custody, personal payment with an unfinished 2/2 board,
  Mac background receipt, backup recovery and both swap legs on the same candidate.

## Testnet acceptance

**17 December 2026** · 35 of 38 historical incident groups resolved. The [retained frame audit](docs/evidence/wal-cross-j-expiry-20261211.json) checked 610 hashes and 607 links. It covers December 11. December 6 predates the archive. Repeating all 54 delayed cancellations on fresh data closed both legs of each order. The original rejected inputs are missing.

- [ ] Let a hub serve a request to bring shares bought on the exchange to the chain. It locks collateral on its own only for
  tokens with a USD rate, so today its operator deposits them by hand, and they do not vote before that.
- [ ] Watch the public hubs after the next release for a cross-network close that waits behind a user command.
  Local tests cover reconnect, restart and a Hub that reads the answer and the next Account frame together.
- [ ] Verify H2 replacement and persistence drain under full browser load on an isolated host.
  Keep the 16 browser stands off the 8-core live host under CPU quota.
  Reconcile incident groups before accepting production health. Check desktop download verification guidance.
- [ ] Rehearse a future profile format upgrade with nonempty custom maker descriptions. Preserve operator text and renew certificates through the board before opening delivery.
- [ ] Check custody ledger generation and simulated coins first. If still pending, arrange an authorized fresh testnet migration. Preserve signed hub state, check unassigned receipts and fund the maker through test deposits.
- [ ] Reconcile three historical hub failures from December 6 and 11. Verify retained commitments around each event. Keep any missing evidence explicit. The previous logger lost the cause when a long line was clipped.
- [ ] Carry the reveal of a cross-network swap through the public testnet tower for an offline user, with one leg on native TRON.
  A local Ethereum and a local java-tron prove it so far. Give the tower key a limited balance or a daily gas budget.
- [ ] Prove on the public testnet that a lost board seat comes back from its member's brainvault or mnemonic.
- [ ] A 2-of-2 board whose follower signed a timeout vote under the old rule waits forever; the new rule never creates that vote. Clear it with the fresh testnet, and decide whether a leader waits a full timeout from when its work arrived.
- [ ] Verify custody identity continuity through an authorized file-based rollout. Use
  `/var/lib/xln/rdb/secrets/custody.seed` without `XLN_MESH_RUNTIME_SEEDS_JSON` in the shell.
  Reinstall `pm2-logrotate` if still required and compare `custody.entityId` in `/api/health` before and after.
  Verify `grep -c XLN_MESH_RUNTIME_SEEDS_JSON ~/.pm2/dump.pm2 ~/.pm2/dump.pm2.bak` reports
  zero for both saved snapshots. Retain only redacted evidence.
- [ ] Custody: hot-key withdrawal signer on our server, real-network adapters, reserve comparison against chain.
- [ ] Test proportional distribution of C and D from the organization’s own reserve to separately verified recipient entities. Verify D buybacks through the wallet on a listed hub with nonzero fees. Reconcile settled balances and exclude issuer reserves from circulation.
- [ ] For a future registry only, offer a fixed supply by default or opt in at creation to increases by a strict majority of B voting weight or circulating C. Bind the choice to the signed charter. Cover replay, snapshots, additional issuance and existing organizations before deployment. The current registry fixes each supply at 100 billion.

## XLNC full-node acceptance

[Contract governance and acceptance](docs/xlnc.md) and [fixed lab](docs/xlnc-soft-mainnet.md). Treat these as separate gates from the hosted guest testnet.

- [ ] Integrate continuous receipt and tag delivery with the hosted service. Keep unmatched operations pending. Do not import retired balances or automatically reassign old payment tags.
- [ ] Verify 2,880 saturated 30-second blocks in 86,400 seconds and full replay within 600 seconds including shutdown. Keep the December 17 short-block experiment separate.
- [ ] Demonstrate the C-elected Board and 1 → 4 → 9 handovers on independent Besu hosts. Check each 3-of-4 combination, first successor commit, quorum loss, recovery and replay. Keep C liquid. No service bond in the candidate.
- [ ] Prove a voted limit at 525,600 through proposal, import, wallet verification and independent replay. Test a cancelled release at the staging boundary on a synchronized local node. Keep installation and data transitions out of 0.2.
- [ ] Exercise funded competing D relayers, duplicate suppression, failed gas costs and cross-jurisdiction settlement. Reconcile the Foundation's primary proceeds independently of secondary sales.
- [ ] Measure initial join, missed cycles, disk growth, input-heavy blocks, state-heavy blocks and correlated exits on each supported device. Gate wallet activity on a fresh local full node.
- [ ] Before a shared network, agree on independent validator hosts, Foundation board custody, admission, fee policy and a supported client release.

## Organization rules

The creator proposes the board. B is the ordered set of signing seats and weights committed in the board hash. C is CONTROL stock. D is DIVIDEND stock. F is the stack Foundation, entity 1. Board replacement priority runs from C to B to D to F. A billion units are 1% of one full class. Votes count against eligible circulating shares. The first release credits the organization’s reserve. It does not pay each signer.

## Mainnet v1 scope

Pay, same-J Swap, Cross-swap and Lending on EVM and native TRON (multi-token: USDC/USDT/WETH
and WTRX/USDC/USDT), with owning E2E in the React wallet `ui/` at `/ui/`. TypeScript is the sole
launch engine. Organizations and custody are required in v1. Open participation with users' own funds; no protocol monetary cap. Testnet
evidence never authorizes real-funds activation.

## Mainnet v1 blockers, in order

1. After the authorized testnet rollout, certify one clean SHA with `bun run gate:mainnet` and
   retain receipts under `docs/evidence/`. Obtain owner approval before a long release run. Include all browser tests, ten native TRON phases,
   watchtower recovery, production health and 100k storage.
2. Self-hosted controlled EVM (up to 3 EVM chains) and native TRON testnets on our production
   server (owner-controlled funds; no external public testnet faucets needed) on current bytecode
   with a real clock: three disputes (own collateral; counterparty owes beyond collateral -> exact
   payout plus debt row; stale dispute against an offline wallet -> watchtower counters) and
   secured/unsecured exits.
3. Verify Hub replay and health on a fresh testnet generated from the candidate.
   The synthetic signed replay now preserves all 21 outbox positions. Equivalence to the
   deployed H2 failure remains unproven. Keep integrity checks and verify live health.
   Keep heavy E2E isolated from the live stack.
   Deploy a separately approved green SHA and pass `bun run prod:health:capped-testnet`.
4. Real mainnet operations runbook drilled: chain/RPC, operator keys, watchtower gas policy,
   backup/restore and last-resort dispute drills, monitoring thresholds, rollback. `bun run deploy:mainnet`
   starts and updates the stack; it still needs a record, a separate host, secrets and funds from the owner.
5. Require 10 consecutive green main push runs. Run #2144 broke the preceding six-run streak.
6. Optional pre-mainnet ABI polish (owner sign-off if doing one final contract redeploy): relax
   `Court.sol` counter-dispute `ResponseSeconds` equality and drop the dead ABI field `cooperative`.
   Keep `starterCounterArguments`: it is live and hashed into the dispute hash.
7. Record contract/runtime review findings and resolve confirmed blockers.

## Post-launch v1.1 (not Mainnet v1 blockers)

- Extend Rust H1 coverage to other histories and combinations of simultaneous accounts.
  [Two mixed H1 recordings](docs/evidence/runtime-parity-2bee3f708.json) matched on all
  1,458 frames with 1, 4 and 8 workers on each engine. Check history-reader counterexamples
  separately. TS remains the sole v1 launch engine.
- Close the Rust recovery gaps against a TypeScript WAL before Rust takes over a Runtime that TypeScript wrote.
  Replay refuses recorded `jInputs`, the numbered-registration intents, and Entity inputs with `proposedFrame`,
  `hashPrecommits` or `hashPrecommitFrame`. Restore refuses two local validators of one Entity
  (`REPLICA_META_COUNT:2`). The two engines also check the content of stored Entity contexts at different doors,
  and Rust history fails on the missing frame below an imported checkpoint.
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

- [ ] Keep React web, desktop, Android and iOS aligned on receiving, QR payment, test funds, swaps, company setup, recovery and accessible appearance controls. Test narrow screens with transparency disabled.
- [ ] Recheck the browser extension, CLI install and Windows and Linux builds on their target systems.
- [ ] After v1, verify mobile packaging. Capacitor mobile now builds the canonical React wallet in `native/dist/mobile-wallet` (`xln-site` meta injected before `offlineCopy` hash), and `initializeNativeShell` is wired in `ui/src/bootstrap.tsx` / `ui/src/native/shell.ts` with deep-link routing in `ui/src/App.tsx`. Remaining: build a signed Android APK with JDK 21 and Android SDK 36, replace sample Android assertions and install on a phone. Build the SwiftUI client with full Xcode and a valid development profile, install on an iPhone, and test the same flows including background and cold restart. Browser emulation and simulator receipts cover only their own environments.

## Release evidence

Follow the [acceptance gate](docs/mainnet-acceptance-gate.md) on a single clean SHA.
Record outstanding findings and receipts. A new blocker reopens the affected checks.
