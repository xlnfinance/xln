# Reconnect and sign the same run

Type: grilling
Label: wayfinder:grilling
Status: resolved
Owner: Codex
Blocked by: 02

## Question

What binds the connected MetaMask EOA, its two Entities, and the current
`runId` to one hosted Runtime? Choose what committed state and pending action
the browser receives on reconnect, how it catches up on view changes, and what
binds a user signature to the current frame or intent. Decide which events make
an open prompt stale when a second tab or a server restart advances the run.

Use the result of [Hosted user Runtime availability](02-hosted-user-runtime-availability.md).
Use its [user signing pauses](02-hosted-user-runtime-availability.md#user-signing-pauses)
to distinguish a pending wallet action from a step that can resume from WAL.
Read [the external-signature design](../spec.md#external-xln-signatures) and
[the remote runtime adapter](../../../core/api/runtime-adapter/remote.ts#L208).

## Answer

The owner accepted this reconnect flow for the testnet PoC.

1. **Wallet session.** Authenticate the selected MetaMask EOA with a one-time
   [Sign-In with Ethereum challenge](https://eips.ethereum.org/EIPS/eip-4361).
   Validate the expected origin, chain, address, nonce, expiration and
   signature. Reuse a valid session bound to the same EOA on reconnect. A new
   or expired session requires a login signature. The session permits scoped
   reads and returning the exact requested signature. Each financial operation
   still needs its own canonical authority. The existing adapter owner binding
   verifies the Runtime ID and serves a different purpose.
   [Current owner binding](../../../core/api/runtime-adapter/security/owner-binding.ts#L25).
2. **Original run.** Resolve the hosted Runtime and its WAL from the
   authenticated EOA and the two configured chain, stack and Entity bindings.
   Allow one active financial run for that binding in this PoC. Return the
   original `runId` on reconnection and check ownership when the client supplies
   a `runId`. Completed runs remain available for status. On each reconnect,
   read both legs, the committed step and the next eligible action from one
   committed frame. Use Runtime ticks to trigger a fresh read; refresh on
   reconnect even at the same height. Reject stale socket responses and
   reconcile a lower height or conflicting frame hash before enabling signing.
   [Run identities](../../../jurisdictions/scripts/usdc-cross-j-preflight/execution/status/wal.ts#L43),
   [committed read](../../../core/api/runtime-adapter/resolve.ts#L590),
   [tick](../../../core/api/runtime-adapter/server.ts#L107).
3. **Exact pending action.** Reuse accepted signatures from WAL and ask for a
   missing signature on explicit user action. Bind the request to the run,
   step, signer, stack, Entity and exact payload, plus the owning protocol
   context such as J range and parent round or EVM nonce and approved call.
   Revalidate each response at admission. A new Runtime height alone leaves
   an otherwise valid action usable. When another tab has already committed
   the exact action, return its recorded progress. A changed context holds or
   replaces the stale request under the restart rules. Recover request context
   from canonical state and the signed payload without a browser WAL.
   [Exact submitted WAL input](../../../core/runtime/mempool/input-completion.ts#L138),
   [accepted restart rules](02-hosted-user-runtime-availability.md#server-restart-during-a-wallet-prompt).
