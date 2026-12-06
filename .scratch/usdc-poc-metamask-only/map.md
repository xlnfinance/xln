# Server-hosted recovery for the MetaMask-only USDC PoC

Label: wayfinder:map
Status: resolved
Source baseline: `d3f82671d29dc481ebd7f6abf9049f9b55d8a786`

## Destination

Agree on a testnet design for resuming the same 1 USDC Cross-J run after the
browser closes. One server Runtime owns the user's authoritative WAL and
verifies both chains. The browser resumes without scanning the missed block
range and requests user financial signatures from MetaMask.

## Notes

- The [agreed PoC specification](spec.md) is the design handoff. Use the
  [domain terms](../../docs/glossary.md) and
  [local tracker lifecycle](../../docs/agents/issue-tracker.md#wayfinding-operations).
- The [headless user Runtime](../../core/scenarios/usdc-poc/user.ts#L63) uses a
  local financial seed today and [catches up both networks](../../jurisdictions/scripts/usdc-cross-j-preflight/execution/flow/operator-barrier.ts#L38)
  before delivery. The [remote adapter](../../core/api/runtime-adapter/server.ts#L154)
  provides a server API precedent. Its administrative command lane does not
  provide MetaMask financial authorization.
- Keep the same MetaMask EOA, two distinct Entities, and the existing 1 USDC
  route and payout acceptance. The server may advance work covered by existing
  authority and must pause at the next missing user financial signature.
- Preserve canonical TS admission, [WAL-before-effect ordering](../../docs/wal.md#9-runtime-frames-and-outbox),
  and exact signed transaction replay. Separate a stalled server watcher from
  a browser reconnect. [Observed server catch-up](../../docs/evidence/ts-usdc-cross-j-poc/rpc-catchup-results.md)
  establishes the cost of a cold backlog for a measured Hub configuration.

## Decisions so far

- [Browser trust in hosted state](issues/01-browser-trust-in-hosted-state.md#answer) gives the hosted Runtime authority over the status shown to the testnet browser.
- [Hosted user Runtime availability](issues/02-hosted-user-runtime-availability.md#answer) keeps the user Runtime and both watchers active for the lifetime of the stand.
- [Reconnect and sign the same run](issues/03-reconnect-and-sign-the-same-run.md#answer) uses the authenticated wallet to recover the active run and its next eligible action.
- [WAL before MetaMask publication](issues/04-wal-before-metamask-publication.md#answer) releases the exact signed wire for publication after the server WAL commit.
- [Availability of recovery evidence](issues/05-availability-of-recovery-evidence.md#answer) requires the original run to resume from a fresh browser and a replacement or restarted server with the same storage.
- [Recovery acceptance and latency](issues/06-recovery-acceptance-and-latency.md#answer) defines warm reconnect targets and the publication, restart and public financial checks.

## Not yet specified

The design decisions are resolved. Record the selected infrastructure and RPC
configuration with the candidate and its measured verification evidence.

## Out of scope

- Implementation, deployment, public spending, and mainnet approval.
- Server custody of user financial keys. MetaMask supplies user financial signatures.
- Independent browser verification of reported Account state and J observations for this PoC.
- Full storage-loss restoration and independent exit acceptance for this PoC.
