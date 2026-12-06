# Hosted user Runtime availability

Type: grilling
Label: wayfinder:grilling
Status: resolved
Owner: Codex
Blocked by: 01

## Question

What keeps both authenticated J watches current while the browser is closed?
Choose the lifecycle of the hosted user Runtime during a funded run, the scope
of shared RPC work, and the single WAL writer for that Runtime across process
restart or failover. Decide when reads and signing must wait after an RPC outage
or host restart.

Use the result of [Browser trust in hosted state](01-browser-trust-in-hosted-state.md).
Read [the current headless readiness barrier](../../../jurisdictions/scripts/usdc-cross-j-preflight/execution/flow/operator-barrier.ts#L38)
and [public catch-up evidence](../../../docs/evidence/ts-usdc-cross-j-poc/rpc-catchup-results.md).

## Comments

The [closed-browser watcher prototype](../watcher-prototype/readme.md#observed-result)
verified two authenticated observation pages and their WAL replay without a
user financial key. The original deposit credited once after a native fixture
signature. It also reproduced the stock watcher halt before observation intake
and the missing-key failure when replay reentered native Entity signing.
[Task 08](08-watcher-and-wal-replay-without-wallet-key.md) tracks the production
watcher and replay changes.

### User signing pauses

The hosted Runtime waits when the next step needs a fresh signature from the
user's EOA or either of the user's Entities. The current headless Runtime owns
the keys that sign these operations. The MetaMask-only PoC must admit the exact
externally signed material at the corresponding boundary.

| Stage | User signature boundary |
| --- | --- |
| Open or update the Hub Accounts | The user Entity signs its Account proposal or ACK when applicable. The signing manifest includes any required dispute proof. [Proposal](../../../core/account/consensus/proposal/finalize.ts#L112), [ACK](../../../core/account/consensus/index.ts#L645). |
| Ethereum Sepolia approval | The user EOA signs the ERC-20 `approve` call for exactly 1 USDC. [Approval](../../../jurisdictions/scripts/usdc-cross-j-preflight/execution/flow/approval.ts#L82). |
| Ethereum Sepolia deposit and collateral | E2R and R2C each require the source Entity's batch Hanko and the user's EVM transaction signature. [Ingress](../../../core/scenarios/usdc-poc/journey/ingress.ts#L28), [batch Hanko](../../../core/entity/tx/handlers/j-batch/j-broadcast.ts#L331). |
| Credit confirmed chain activity in XLN | The current path signs the user Entity's J-prefix attestation and the certified `j_event` range when due, then certifies the Entity frame. This may pause deposit or cover reconciliation after the chain has already confirmed the transaction. [Attestation](../../../core/jurisdiction/machine/history/j-prefix-consensus.ts#L443), [range](../../../core/jurisdiction/machine/history/j-prefix-consensus.ts#L855). |
| Cross-J and target cover | The intent enters both user Entities and the Account updates require their exact signatures. The request for cover also enters the target user's Account. The target Hub signs and pays for the Arbitrum Sepolia cover transaction. [Cross-J admission](../../../core/runtime/command/api.ts#L87), [cover request](../../../core/scenarios/usdc-poc/journey/cover.ts#L99), [cover payer](../../../jurisdictions/scripts/usdc-cross-j-preflight/execution/receipt-event.ts#L68). |
| Arbitrum Sepolia withdrawal | The target user provides the applicable Account and settlement proof signatures. Hub supplies the counterparty settlement Hanko. The target user signs the Entity batch Hanko and the one EVM transaction containing C2R and R2E. [Withdrawal](../../../core/scenarios/usdc-poc/external-payout.ts#L43), [settlement proof](../../../core/entity/tx/handlers/payments/settle.ts#L144), [counterparty Hanko](../../../core/entity/tx/handlers/payments/settle.ts#L678). |

With the current payers and transaction split, four EVM transactions belong to
the user and one belongs to Hub. The MetaMask prompt count also depends on how
the integration supplies the required XLN signatures. Verify that path in a
wallet run. Include the existing payer fee authorization when adapting EVM
preparation, and establish the technical Runtime identity for authenticated
relay envelopes. [Fee authorization](../../../core/runtime/j-submit/evm/evm-fee-authorization.ts#L104),
[relay envelope](../../../core/runtime/admit/entity-input-envelope-auth.ts#L43).

While the browser is closed, the host can read chain data, check known hashes,
and deliver eligible work already signed and committed in the WAL. It pauses
at the first missing user signature for the affected step. The current watcher
holds its cursor at a financial event until the Entity certifies the prefix.
Whether the host can keep acquiring and verifying later blocks during that
pause is an open part of this decision. Reconnect reads the original `runId`
and can show chain confirmation separately from the committed XLN state.
[Watcher cursor](../../../core/jurisdiction/adapter/events/history-ingress.ts#L237),
[WAL and outbox](../../../docs/wal.md#9-runtime-frames-and-outbox).

### Watcher behavior while a user signature is pending

The current watcher authenticates headers and receipts before it builds Runtime
ingress. On a due J event, ingress builds a signed local J-prefix attestation
before enqueuing the observation. The Entity consensus loop can also request that
signature. With the user's key absent, the existing synchronous signer raises
an error that watcher polling handles as fatal. A missing signature needs an
explicit waiting state in the MetaMask-only design.
[Range read](../../../core/jurisdiction/adapter/rpc/watcher/rpc-watcher-ingress.ts#L177),
[ingress before enqueue](../../../core/jurisdiction/adapter/events/history-ingress.ts#L254),
[Entity consensus](../../../core/entity/consensus/j-prefix/prefix-round.ts#L117),
[watcher failure handling](../../../core/jurisdiction/adapter/rpc/watcher/rpc-watcher-controller.ts#L169).

The owner accepted background chain scanning for the testnet PoC. Keep the
existing authenticated `observeJRange` ingress and write observations to the
user's Runtime WAL while the Entity signature is pending. `observeJRange`
records local J history. The Entity-certified height and balances advance only
through the existing certification and admission path. The watcher checks
whether the previous scan page is present in local history separately from the
certified cursor. Report a page as stored only after the actual WAL commit or
a committed read.
[Observation reducer](../../../core/runtime/tx/tx-handlers.ts#L213),
[durable scan page](../../../core/jurisdiction/adapter/rpc/watcher/rpc-watcher-poll.ts#L67),
[certified cursor](../../../core/jurisdiction/adapter/watcher/observe/watcher-cursor.ts#L191),
[committed read](../../../core/api/runtime-adapter/resolve.ts#L590).

Prepare the exact J range and Entity context for MetaMask outside the Runtime
writer. On return, validate the signed range against canonical local history
and the current Entity round. Additional blocks can be scanned while this
request is pending. Match the original range rather than asking the wallet to
sign a moving head. Reconcile a reorg before admitting an affected request.
The design uses the existing history and WAL. The size and replay cost of a
long uncertified suffix still need evidence.
[Validation at the selected height](../../../core/jurisdiction/machine/history/j-prefix-consensus.ts#L819),
[reorg handling](../../../core/jurisdiction/adapter/rpc/watcher/rpc-watcher-canonical.ts#L667).

A fresh lazy Entity can also need a signed `j_anchor` during setup. The
reconnect case starts with the established Entity and its original WAL.
[Anchor admission](../../../core/jurisdiction/adapter/rpc/watcher/rpc-watcher-anchor-start.ts#L113).

For the proposed first proof, disconnect MetaMask after submitting E2R and keep
the server running. Show the authenticated scan advancing beyond the deposit
while the Entity still waits, then resume the same `runId` and credit the
deposit once after valid signatures arrive.

### Server restart during a wallet prompt

The owner accepted these testnet PoC restart rules. Recovery uses the same
`runId` and committed WAL.

1. **Awaiting signature.** Rebuild the pending XLN action from committed
   observations and Entity state. If an old prompt returns a signature, check
   its original purpose, range, stack, signer, Entity round, parent and
   authorization against the restored state. Additional scanned blocks leave
   the original range eligible if it is still canonical and matches the round.
   Request a fresh signature for any remaining obligation whose original
   request became stale. [Attestation fields](../../../core/jurisdiction/machine/history/j-prefix-consensus.ts#L454),
   [range at the signed height](../../../core/jurisdiction/machine/history/j-prefix-consensus.ts#L819).
2. **Signature received and commit uncertain.** Resolve the previous attempt
   from committed state before offering another prompt. A surviving client or
   gateway can submit the original signed payload again if it still matches
   the restored action. If no accepted copy is recoverable and validation shows
   the action is still pending, request the missing signature. In the pinned
   gateway flow, EVM broadcast requires a confirmed commit of the exact signed
   bytes. [Commit gate](../../../core/runtime/j-submit/preparation-driver.ts#L36).
3. **Signature committed.** Replay the accepted input and pending outputs, then
   request only the next missing signature. An exact replay of a committed
   request returns the recorded progress. For EVM, reconcile the original hash
   and the approved nonce. Any allowed retry submits the exact committed bytes.
   An unknown outcome or nonce conflict holds the affected step. The current
   headless `approve` path explicitly pauses on a recorded attempt without a
   verified receipt. [WAL replay](../../../docs/wal.md#9-runtime-frames-and-outbox),
   [prepared batch reconciliation](../../../core/runtime/j-submit/j-submit.ts#L566),
   [approval pause](../../../jurisdictions/scripts/usdc-cross-j-preflight/execution/flow/approval.ts#L18).

Allow the browser to reconnect and obtain a signature for a verified pending
J observation while delivery and new spending are fenced. The existing drain
conditions include due Entity finality, so gating this recovery signature on
full readiness would leave both sides waiting. [Drain condition](../../../core/jurisdiction/adapter/operations/backlog-drain-status.ts#L99),
[current startup barrier](../../../jurisdictions/scripts/usdc-cross-j-preflight/execution/flow/operator-barrier.ts#L38).

Choose the request identity in [Reconnect and sign the same run](03-reconnect-and-sign-the-same-run.md)
and the exact gateway handoff in [WAL before MetaMask publication](04-wal-before-metamask-publication.md).

## Answer

The owner accepted continuous operation for the testnet PoC.

1. **Service startup.** Start the configured user's Runtime and its Ethereum
   Sepolia and Arbitrum Sepolia watchers with the backend. For a new wallet,
   start its Runtime and watchers after its Entity bindings are established.
   Use the stand's configured RPC gateway and existing batches. Each watcher
   keeps its canonical chain and stack validation.
   [Watcher startup](../../../core/runtime/loop/loop-watchers.ts#L33),
   [Entity binding](../../../core/jurisdiction/adapter/rpc/watcher/rpc-watcher-poll.ts#L192).
2. **Between transfers.** Keep the Runtime and both watchers active during
   browser disconnects, while waiting for MetaMask, and after a verified payout.
   Verification finishes the `runId`. The Runtime keeps observing for the next
   transfer. Continue writing authenticated observations under the agreed
   [background scanning rules](#watcher-behavior-while-a-user-signature-is-pending).
   Quote or authority expiry holds new spending while remaining obligations can
   still be observed. [Run completion](../../../jurisdictions/scripts/usdc-cross-j-preflight/execution/flow/receipt-report.ts#L116).
3. **Restart and readiness.** One process owns the user's original WAL at any
   time. A replacement process acquires exclusive ownership before restoring
   and starting the watchers. The browser can read the last available committed
   status during recovery. Resume pending J signatures and release new spending
   according to the [accepted restart rules](#server-restart-during-a-wallet-prompt).
   Planned stand shutdown quiesces ingress and drains accepted work before
   closing the original stores. [Store ownership](../../../docs/runtime/usdc-poc-session.md#what-startup-verifies),
   [shutdown sequence](../../../core/scenarios/usdc-poc/user.ts#L224).

The [recovery boundary](05-availability-of-recovery-evidence.md#answer) covers
replacement with the original storage. Evaluate wider RPC sharing and deployment
sizing against measured PoC evidence.
