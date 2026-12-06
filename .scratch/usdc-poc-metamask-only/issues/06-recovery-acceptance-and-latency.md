# Recovery acceptance and latency

Type: grilling
Label: wayfinder:grilling
Status: resolved
Owner: Codex
Blocked by: 03, 04, 05

## Question

What reconnect latency and recovery cases qualify the hosted PoC? Define timing
from reopening to showing the last durable step, and separately to readiness for
the next valid signature. Require evidence for resuming the original `runId`
after the tab closes between durable deposit and the next user signature. Decide
which server interruptions must be demonstrated. Keep the exact transaction,
Account, and payout evidence from the [public acceptance criteria](../spec.md#verification-and-acceptance).

Use the results of [Reconnect and sign the same run](03-reconnect-and-sign-the-same-run.md),
[WAL before MetaMask publication](04-wal-before-metamask-publication.md), and
[Availability of recovery evidence](05-availability-of-recovery-evidence.md).

## Answer

The owner accepted these testnet PoC checks and latency targets.

1. **Warm reopen.** With the hosted Runtime and both watchers current, the
   same EOA connected and the wallet session valid, time from page navigation
   to the first rendered committed status for the original `runId`, and to
   the first eligible, validated MetaMask request. The targets are
   **2 seconds** and **5 seconds** respectively in each of **five** warm
   reopens of the same paused run. At the second marker the user can open the
   correct request. Record human wallet interaction and chain confirmation
   separately. In a fresh profile also record time from completion of SIWE,
   with setup and login reported separately. These targets are unmeasured.
2. **Publication and restart.** Use real pinned MetaMask for the
   [accepted publication checks](04-wal-before-metamask-publication.md#answer).
   Exercise the cuts before WAL commit, after commit before publication, and
   after upstream acceptance before reply in a controlled technical proof.
   Confirm wallet submission through the selected XLN RPC on both testnets.
   Restart or replace the server on intact original storage while an XLN
   signature is pending. Use a 60-second stop for a controlled measurement.
   Record the saved and confirmed heights per chain, WAL replay time, per-chain
   catch-up time, and the first time a validated recovery signature and new
   spending become available. A verified pending J observation can already be
   signed while new spending is fenced. Require correct recovery and ordering.
   Report cold timings without assigning a cold latency limit in this PoC.
   [Restart behavior](02-hosted-user-runtime-availability.md#server-restart-during-a-wallet-prompt).
3. **One authorized public journey.** After E2R is submitted, close the tab and
   observe server-side J scan progress beyond the deposit before the required
   user certification. Resume and commit the reserve credit. After that
   commit, close the tab before signing R2C. Use the warm reopens and a fresh
   browser with the original EOA, then finish the same `runId`. Show that XLN
   reads the hosted status and has no J catch-up workload in the browser.
   Keep exactly one 1-USDC deposit, five successful receipts with the
   current payers, both certified Account closes, zero remainder, zero open
   Pulls, zero pending Account ACKs, and an exact external payout of at least
   **0.850000 USDC** to the original EOA on Arbitrum Sepolia. Record native gas
   separately and count all MetaMask prompts. Preserve the existing signature
   verification at the TS and contract boundaries.
   [Public acceptance baseline](../spec.md#verification-and-acceptance),
   [receipt and payout evidence](../../../jurisdictions/scripts/usdc-cross-j-preflight/execution/flow/receipt-report.ts#L116).

Record the executable candidate SHA, pinned browser and wallet versions,
configured RPC bindings, the WAL frames, exact receipt hashes and separate
latency marks. Use the [owning verification profile](../../../AGENTS.md#verification-scope).
Keep the public journey within its explicit testnet authority.
