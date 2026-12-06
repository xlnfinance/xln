# Availability of recovery evidence

Type: grilling
Label: wayfinder:grilling
Status: resolved
Owner: Codex
Blocked by: 01, 02

## Question

What must the user retain or be able to retrieve if the hosted Runtime becomes
unavailable? Define the boundary between resuming with the original server WAL,
restoring it from backup, and using the latest signed Account or dispute
evidence for exit. Decide whether a fresh browser with the same EOA must resume
the same run and whether user-held evidence is required for this PoC.

Use the results of [Browser trust in hosted state](01-browser-trust-in-hosted-state.md)
and [Hosted user Runtime availability](02-hosted-user-runtime-availability.md).
Read [bilaterality](../../../docs/architecture/bilaterality.md#shared-publication-and-common-enforcement),
[Runtime WAL recovery](../../../docs/wal.md), and
[the PoC recovery scope](../spec.md#outcome).

## Answer

The owner accepted the PoC recovery boundary with intact original Runtime storage.

1. **Browser loss.** A fresh profile with access to the original MetaMask EOA
   signs in again and resumes the same `runId` from the hosted Runtime. The
   original server-side identity, Entity bindings and WAL remain authoritative.
   Select the tested XLN RPCs again before signing new EVM transactions.
   [Reconnect decision](03-reconnect-and-sign-the-same-run.md#answer).
2. **Server loss with storage intact.** Keep the original Runtime stores on
   persistent storage that survives replacement of the compute instance. Fence
   the old writer before letting the replacement claim the stores. Restore the
   original Runtime identity and technical credentials, both Entity and stack
   bindings, and the original `runId` and authority. Verify the checkpoint,
   ordered WAL tail, and pending outbox through the committed head. Then resume
   under the already accepted catch-up and signing rules.
   [Store ownership](../../../docs/runtime/usdc-poc-session.md#what-startup-verifies),
   [canonical recovery](../../../docs/wal.md#12-recovery-algorithm).
3. **Loss or corruption of the Runtime stores.** A backup can resume the same
   run if it restores the original committed head, accepted signatures and
   exact pending outputs with verified continuity. Retain the original-run
   proof and attempt history for inspection as well. A copy with a missing
   or unverified tail permits status inspection and reconciliation while new
   spending is fenced. Chain receipts can establish on-chain effects. Bilateral
   state and accepted but unpublished work require original XLN evidence.
   [Original-run proof](../../../docs/runtime/usdc-poc-execution.md#spending-bounds-and-recovery),
   [inspection with a missing WAL](../../../docs/runtime/usdc-poc-execution.md#inspect-a-stopped-or-completed-run).

For PoC acceptance, demonstrate a fresh browser and a replacement or restarted
server process using the intact original Runtime storage. An off-host backup
can be a consistent copy of that canonical state and evidence. Treat a full
storage-loss restore as a separate proof with an explicit recovery point.

The user needs access to the original MetaMask account for those PoC cases.
Independent exit after permanent storage loss requires a separate proof using
the applicable Account and dispute evidence, signing authority and on-chain
conditions. The existing encrypted backup depends on its Runtime identity and
seed. A MetaMask-only adaptation requires its own restore and exit proof.
[Account evidence](../../../docs/recovery-watchtower-protocol.md#account-recovery-bundle),
[existing encrypted recovery format](../../../docs/runtime/recovery.md#what-it-does).
