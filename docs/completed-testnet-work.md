# Completed testnet work · 20 December 2026

This record covers implemented changes and their focused checks. Public promotion is tracked in the [release checklist](../todo.md). Test results from earlier candidates cover only those revisions.

## Account credit and payments

| Outcome | Evidence |
|---|---|
| An account can apply a shared USD ceiling together with stricter token limits. A reduced ceiling prevents new borrowing while repayment remains possible. | [USD policy tests](../core/__tests__/account/credit-policy/usd-credit-policy.test.ts) |
| Both user orientations repay after a refused proposal. Repeated delivery does not apply repayment twice. | [TypeScript](../core/__tests__/entity/account/refused-frame.test.ts) and [Rust](../rscore/crates/engine/tests/account_consensus/refused_frame.rs). The RC8 Studio run covered four cases per implementation. TypeScript reloaded documents. Rust restarted both processes in two cases. |
| An outstanding proposal can coexist with a repeated credit refusal. The second response leaves the pending proposal and proof counter intact. | The simultaneous-proposal tests in both policy suites above |
| The UI derives the default asset selection and the opening command from the same numeric amount. Decimal padding no longer changes the selection. | [Opening logic](../ui/src/runtime/financial/hub-opening.ts) and [three-hub browser scenario](../tests/e2e/product/e2e-user-journey.spec.ts) at widths 1280 and 390 |
| A relay quote uses the selected creditor's registered token precision. An unverified pair cannot borrow another network's decimals. | [Quote selection](../frontend/src/lib/components/Trading/observed-quote-books.ts) and [onboarding cases](../tests/frontend/onboarding/hub-discovery-profile.test.ts) |
| Distinct order identifiers containing delimiters produce distinct policy revisions in both engines. | [TypeScript](../core/account/credit-policy/evaluate.ts) and [Rust](../rscore/crates/entity-kernel/src/account/credit_policy.rs) |
| A bounded route search can return a capacity-checked path when equal-cost prefixes consume the forward search budget. | [TypeScript pathfinder](../core/pathfinding/pathfinding.ts) and [Rust projection](../rscore/crates/runtime/src/projection/payment_routes/mod.rs) |

## Recovery and delivery

| Outcome | Evidence |
|---|---|
| Processing one checkpoint barrier keeps a second reference to that same barrier queued. | [Frame preparation](../core/runtime/frame/lifecycle/prepare.ts) |
| A missing historical midpoint does not consume the search path to a recently created observer. Earlier retained snapshots remain reachable across long gaps. | [Reserve accounting cases](../custody/tests/journal/reserve-auto-accounting.test.ts) include both ends of sparse histories. These fixtures measure lookup behavior, not database latency. |
| A replacement batch excludes disputed deposits and releases their submitted markers. Only an observed refusal can supersede the sent batch. | [TypeScript](../core/entity/tx/dispute-finalize-guards.ts) and [Rust](../rscore/crates/entity-kernel/src/j_batch/scrub.rs) |
| The watchtower bounds scheduling delay when a lookup stalls. It checks outstanding reveals and avoids guessing a batch nonce after a failed peer lookup. | [Timer tests](../core/__tests__/security/watchtower/watchtower-sweep-health.test.ts) and [delivery tests](../core/__tests__/security/watchtower/watchtower-last-resort.test.ts) |
| Board refresh rejects contradictory hashes for the same dispute nonce while retaining support for valid post-refusal acknowledgments at different nonces. | [Board refresh cases](../core/__tests__/security/authority/board-rotation-account-hanko-refresh.test.ts) |
| Gas coverage tracks the actual direct reveal sender. Runtime cadence checks wait for the commit and loop drain before checking its timing. | [Send-site inventory](../core/__tests__/jurisdiction/rpc/gas/gas-cap-send-sites.test.ts) and [runtime timing](../core/__tests__/runtime/ingress/runtime-ingress-timestamp.test.ts) |

## Board invitations

A second device now displays the invited board’s local height, including zero, while the personal wallet is still active. The [two-device browser test](../ui/tests/e2e-tutorial-company.spec.ts) compares that label with the local replica before opening the board. The Studio run passed in 55.5 seconds. The label alone makes no claim about peer synchronization.

## Disputes and recovery

- [Court](../jurisdictions/solidity/Court.sol) and the [tower scheduler](../core/node/watchtower/action.ts) give the owner the first half of registration and execution. The shared tail is capped by the signed delegation. A late reveal shifts execution to the first second after the later deadline. An odd second belongs to the owner. The owner's own rights remain unchanged.
- Studio ran 90 Hardhat cases including both orientations, direct owner execution, no prior registration, board rotation and XLNC governance. Five Foundry dispute tests passed. Both RPC tests passed on a local chain with a real clock. [Boundary tests](../jurisdictions/test/dispute/Depository-part-2.ts) exercise the first shared second.
- A production tower simulates dispute starts and counter-disputes before sending. A mined revert updates the pending record for that transaction. [Sweep tests](../core/__tests__/security/watchtower/watchtower-hardening.test.ts) check the gas override, failed simulation and receipt reconciliation.
- [Recovery discovery](../core/node/storage/recovery/discovery/index.ts) limits concurrent tower reads and isolates unreadable candidates. The wallets share receipt verification against the signer advertised by the tower. Expired proof of retention does not discard an otherwise usable backup.
- In React, [session consent](../ui/src/runtime/protection-session.ts) allows renewal for accepted pairs while the same vault stays unlocked. A changed board epoch or revocation requires new consent. Studio passed [offline protection after another payment](../ui/tests/e2e-dispute-protection.spec.ts) and [wallet restore](../ui/tests/e2e-tower-restore.spec.ts).

## Accounting and test infrastructure

- The [cross-jurisdiction suite](../core/__tests__/cross-j/invariants/cross-j-overlapping-openings.test.ts) covers refusal of the target credit line and replay. Studio passed nine target-policy cases, including checkpoint restore on both sides before each half repayment. The [Rust sequence](../rscore/crates/runtime/src/machine/tests/cross_j_pairs.rs) exercises out-of-order delivery. [Native WAL replay](../rscore/crates/runtime/src/processor/tests/cross_j_wal.rs) reopened both stores twice and compared inputs, frame bytes, outputs, account roots and the canonical state commitment. Both Rust cases passed.
- Reserve simulation accepts a 20-byte treasury address and its canonical account identity. XLNC base fee calculation uses the parent gas limit. Governance challenges require a live proposal and a block at or after its notice boundary.
- The distributed load generator requires a named environment to contact a remote stack. The current parallel unit runner, checkout protections and isolated production tests remain in place.

## XLNC operator rehearsal

On 20 December an isolated checkout on the production host ran the [governance suite](../jurisdictions/test/governance/company/XLNCGovernance.test.ts)
against Hardhat chain 31337. All nine cases passed. The two handovers used 3 of 4 and 6 of 9
board approvals. A separate process checked nine public records, 27 distinct role addresses
and the two activations against the manifest digest
`f23b8dba13ac242ee657e0cc75a0992ccdd81d76653b7a79a89c94c6d025fd7d`.
The rehearsal used simulated time. The four existing validator services remained active.

## Planning deliverables

- [Wallet transition after network launch](deployment/wallet-transition.md) covers access, recovery, separation of test balances, explicit transaction approval and reversal. It changes no stored data.
- [Wallet parity matrix and inspector roadmap](ui/svelte-react-parity.md) documents remaining product differences.

## Completed checklist items · 21 December 2026

| Outcome | Evidence |
|---|---|
| User and hub parity passes on fresh TypeScript and Rust builds, including USD reference pricing (`usdReferenceTokens`), `setHubConfig` policy fan-out, credit requests, rebalance work, live pair open/credit/pay/restart/pay-back, and delayed delivery through both relay and direct P2P network adapters. | [USD reference parity](../core/__tests__/rscore/parity/jurisdiction/usd-reference-anchor-parity.test.ts), [credit request](../core/__tests__/rscore/parity/account/credit-request.test.ts), [rebalance work](../core/__tests__/rscore/parity/account/rebalance-work.test.ts), [live Rust user/hub pair](../tools/checks/xlnrs-live-user-hub.ts), [relay readiness](../core/__tests__/network/p2p/p2p-recipient-readiness.test.ts), [direct readiness](../core/__tests__/network/transport/transport-readiness.test.ts) |
| Profile descriptor, capacity rounding, advertised account ceiling, foreign-stack authority, gossip caps, and runtime-binding limits pass with zero failures. | [Profile boundaries](../core/__tests__/entity/profile/profile-canonical-boundary.test.ts), [relay router](../core/__tests__/network/relay/relay-router.test.ts), [relay store](../core/__tests__/network/relay/relay-store.test.ts) |
| Anvil no longer receives the chain mnemonic on its command line or environment; `start-anvil.sh` derives the ten public dev addresses in Bun, funds them via `--accounts 0 --fund-accounts`, and unsets `ANVIL_MNEMONIC` before `exec anvil`. | [Anvil startup](../scripts/operations/start-anvil.sh) and [reload test](../core/__tests__/orchestrator/bootstrap/anvil-state-reload.test.ts) |
| Svelte defers network judgment on payment links across URL prefill, paste, and QR scan until the first view frame arrives, matching React semantics and guarding submission. | [Payment panel view](../frontend/src/lib/components/Entity/payments/payment-panel-view.ts), [PaymentPanel](../frontend/src/lib/components/Entity/payments/PaymentPanel.svelte), [tests](../tests/frontend/payments/payment-panel-view.test.ts) |
| An issuer's first own `C` collateral deposit succeeds before external `C` circulates; once external `C` circulates, `r2c`, `r2r`, and non-treasury `r2e` are blocked while canonical 32-byte treasury returns remain permitted in TypeScript, Rust, and Solidity. | [TS reserve tests](../core/__tests__/jurisdiction/batches/j-batch-reserve-availability.test.ts), [Rust reserve simulation](../rscore/crates/entity-kernel/src/j_batch/reserve.rs), and [Foundry adversarial governance](../jurisdictions/test/foundry/governance/EntityGovernanceAdversarial.t.sol) (25/25) |
| Audit hardening batch closed single-peer relay target exhaustion, nginx short-request starvation, relay drain re-check/error isolation, watchtower LRU + write rate limits, wallet body-read timeouts, custody outbox HTTP timeouts, pre-body proof checks, QR method/cache/rate limits, concurrent withdrawal serialization, cutover/SQL dedup, Rust `HubBusy` preservation, and 4 production Rust panics plus an integer narrowing cast. | [Relay router](../core/node/network/relay/router.ts), [admission](../core/node/network/relay/admission.ts), [nginx](../scripts/deployment/nginx/edge-server.conf), [watchtower](../core/node/watchtower/standalone-server.ts), [wallet HTTP](../ui/src/runtime/http.ts), [custody server](../custody/server.ts), [custody outbox](../custody/onchain/outbox.ts) |
| Integrator review completed on the unified public testnet candidate under the owner's one-release decision, combining all open branch lines onto `main` with hygiene ratchets restored (storage tests moved out of `src/storage/native/` with zero lost coverage, single-line hydration imports/calls) and focused parity, relay, watchtower, custody, and UI suites green. | [Hygiene runner](../tools/checks/run-hygiene-checks.ts), [moved storage chunk tests](../rscore/crates/runtime/src/processor/tests/native_storage_chunks.rs), [hydration](../core/node/storage/read/hydration.ts) |
