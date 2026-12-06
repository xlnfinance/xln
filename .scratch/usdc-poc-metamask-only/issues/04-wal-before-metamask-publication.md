# WAL before MetaMask publication

Type: grilling
Label: wayfinder:grilling
Status: resolved
Owner: Codex
Blocked by: 02

## Question

How will the hosted Runtime receive the exact wallet-signed transaction before
publication, correlate it with the approved attempt, and release it only
after durable server WAL commit? Decide the handoff between wallet RPC gateway
and hosted Runtime, and define the results when either component restarts before
commit, after commit, or after publication but before reply.

Distinguish the gateway's application-level expiry from deadlines enforced by
the signed transaction or called contract. A gateway holding a signed `approve`
can publish those bytes while the nonce remains usable.

Use the result of [Hosted user Runtime availability](02-hosted-user-runtime-availability.md).
Read [the proposed gateway handoff](../spec.md#publication-and-recovery),
[the prepared transaction commit](../../../core/runtime/j-submit/preparation-driver.ts#L36),
and [the headless approval recovery rules](../../../docs/runtime/usdc-poc-execution.md#start-operators-and-execute-one-run).

## Answer

The owner accepted this gateway handoff and exact-wire recovery for the testnet PoC.

1. **Prepare the attempt.** Bind the active `runId` and step to the approved
   EVM chain, payer, nonce, exact call and permitted fees before opening
   MetaMask. The wallet request uses `eth_sendTransaction`. MetaMask returns
   a hash to the browser. The selected XLN RPC must receive the signed bytes
   as `eth_sendRawTransaction` for this design to work. Use the pinned Chrome
   extension and configured RPC for each testnet.
   [MetaMask transaction request](https://docs.metamask.io/metamask-connect/evm/reference/json-rpc-api/eth_sendTransaction/),
   [MetaMask RPC selection](https://support.metamask.com/configure/networks/how-to-add-a-custom-network-rpc).
2. **Commit the exact wire.** The public wallet RPC validates the recovered
   signer, chain, call, nonce, fees and applicable Hanko and resolves the
   original attempt by its authorized slot. It hands the wire to the owning
   user Runtime for canonical admission. Reuse the payer binding agreed for
   reconnect. The server WAL commits the exact bytes and hash before the
   Runtime releases publication. Use the existing approval record for
   ERC-20 `approve` and the prepared J attempt for batches.
   [Current RPC entry](../../../jurisdictions/scripts/usdc-cross-j-preflight/operators/gateway.ts#L225),
   [approval record](../../../core/runtime/j-submit/evm/wallet-approval.ts#L40),
   [prepared J commit](../../../core/runtime/j-submit/preparation-driver.ts#L36).
3. **Publish through the committed path.** The Runtime releases a J batch
   through its committed outbox and an `approve` through its committed approval
   record. Check that the exact attempt remains eligible under the current
   state and grant. Use the same server-only publisher against the configured
   upstream, outside the public wallet RPC admission route. Return the exact
   hash once upstream accepts it or reports it already known. A lost HTTP
   response leaves the attempt recoverable from the original WAL and chain
   evidence. [Post-commit effects](../../../core/runtime/frame/lifecycle/post-commit.ts#L43),
   [WAL before effects](../../../docs/wal.md#9-runtime-frames-and-outbox),
   [upstream publisher](../../../jurisdictions/scripts/usdc-cross-j-preflight/execution/submission.ts#L85).

Use the signed transaction's fee fields within the approved limits and allow
retransmission only of the exact committed bytes under the still-valid grant.
This PoC uses a fixed wire for each slot. The existing reducer can derive the
fee limits from the wire. The hosted preparation must select that mode for
this attempt instead of requesting a wider fee authorization while the wallet
RPC reply is pending. [Fee validation](../../../core/runtime/j-submit/evm/evm-fee-authorization.ts#L81),
[recording the prepared wire](../../../core/runtime/j-submit/prepared-transaction.ts#L80).

Before commit, the XLN path makes zero upstream sends. After commit, the
Runtime reconciles the exact hash and approved nonce and resumes the same
attempt when allowed. If the hash is already known, continue observing it.
If the nonce is consumed by a different transaction or the outcome cannot be
resolved, hold that step. Permit an eligible exact-wire `approve` to resume
from its committed record. The headless `approve` currently pauses on a
recorded attempt without a verified receipt. The hosted behavior requires
its own evidence. An expired grant permits inspection. A previously published
transaction can still confirm after the gateway's application deadline.
[Current approval recovery](../../../jurisdictions/scripts/usdc-cross-j-preflight/execution/flow/approval.ts#L18),
[exact-wire retry](../../../core/runtime/j-submit/j-submit.ts#L566).

First proof: trace a real MetaMask `approve` through signed RPC ingress, the
server WAL commit and upstream publication. Interrupt before commit and verify
zero upstream sends. Interrupt after commit and before publication, then resume
with the same bytes and hash. Also lose the reply after upstream accepts and
reconcile the original hash. Confirm the selected wallet route on both testnets
with the pinned configuration. Endpoint selection and `chainId` alone cannot
establish the publication path.

## Comments

[The local approval prototype](../approve-prototype/readme.md) verified signed
RPC ingress from the official MetaMask 13.59.0 extension and all three
interruption points with the canonical server WAL and local Anvil. The fresh
wallet flow adds and selects the XLN RPC network before requesting account
access. Both public testnet RPC selections still require evidence.

The [local E2R probe](../batch-prototype/readme.md#wal-before-publication)
committed the exact MetaMask batch wire through `recordJPreparedTransaction`.
It observed zero upstream E2R sends before the commit and one after it. The
same gateway returned the existing hash on an exact retry. The
[restart regression](../batch-prototype/readme.md#runtime-restart-before-publication)
killed the Runtime after the commit and before publication. A fresh process
reopened the same WAL without the payer key, sent the exact wire once and
recorded the original transaction hash.
