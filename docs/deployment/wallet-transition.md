# Wallet transition after public network launch

This is a design decision for the release following 0.2. It adds no reader, schema or migration path. The launch authority and the owner of each signing device retain separate decisions.

## What happens on first open

1. Until the owner approves the exact network and client release, open the last selected test network. Keep its pending operations and recovery tools available.
2. After activation, an updated wallet verifies the approved network identity, chain, deployment addresses and release against its trusted distribution channel. A host name, discovery response or price quote cannot select a real network. Missing, conflicting or stale information leaves the previous selection intact.
3. Open the approved network automatically as a new, clearly labelled view. Reuse the local unlock and recovery workflow. Keep the old test view selectable. Never import a demo seed as a funded identity or send secret material to a remote operator.
4. Resolve the user's verified identity and board membership independently on the destination. If no member matches, show setup or recovery. Show balances only after reading the destination. A missing result is unknown. Demo balances, reserves, offers, pending transfers, limits, approvals, hub choices and fee permissions stay on the test network.
5. Let the user inspect the destination, back up access and confirm any new authority or transaction explicitly. An automatic view change cannot sign, fund, grant credit or submit a claim. A link from another network opens there or reports the mismatch.

## Recovery and reversal

Keep each network's state, cursors, receipts and queued operations scoped to its identity. Repeated starts and offline resumes must preserve the chosen profile. A user who restores a mnemonic or BrainVault must recover the same verified seat on a second device without replacing a board member. A rollback changes the default view and preserves all network records. It never replays a pending request into another network, discards a funded profile or rolls back a settled transaction.

## Acceptance evidence

Exercise both wallets with a returning member, a new user, a demo profile and a missing seat. Include offline start, conflicting chain configuration, an interrupted first open, an outstanding test payment, a stale payment link and a second-device recovery. For each case compare destination balances against the destination ledger and verify zero automatic signatures or transfers. Retain only redacted identifiers, client revision, network identity and results. Activation requires separate approval.
