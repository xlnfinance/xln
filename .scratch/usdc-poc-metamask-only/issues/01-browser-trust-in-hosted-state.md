# Browser trust in hosted state

Type: grilling
Label: wayfinder:grilling
Status: resolved
Owner: Codex
Blocked by: None

## Question

Can the testnet browser rely on the authenticated hosted Runtime for committed
Account state and J observation progress, while checking the exact next signing
request against the connected account, intended operation, and approved terms?

For example, if the server labels a deposit as committed before observing it,
its projection alone cannot prove that claim. Decide whether showing that
projection and checking the proposed operation is acceptable for the PoC, or
whether the browser needs independent state evidence before signing. For
independent verification, define the source of freshness and completeness as
well as the claims to verify.

Read [the remote view](../../../core/api/runtime-adapter/read/view-frame.ts#L108),
[bilateral evidence](../../../docs/architecture/bilaterality.md#live-replica-versus-financial-state), and
[the current browser flow](../spec.md#browser-and-server-flow).

## Answer

The owner accepted option A for the testnet PoC. The browser trusts the
authenticated hosted Runtime's view of committed Account state and the
observations from Ethereum Sepolia and Arbitrum Sepolia. The hosted Runtime
verifies those observations and owns the authoritative WAL. On reconnect, the
browser reads the committed view of the existing `runId`.

Before asking MetaMask to sign, the browser checks the connected signer and
compares the actual request with the user's approved operation, including the
chain, contract, amount, and recipient where applicable. MetaMask supplies the
user financial signature. The hosted Runtime applies canonical signature and
state admission before committing the result.

The hosted Runtime is trusted to report accurate and current progress. A host
that misreports or withholds state can mislead or delay the user. This trust
decision applies to the testnet PoC.
