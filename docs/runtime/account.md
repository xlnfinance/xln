# Account Machine

[Up: entity machine](./entity.md) | [Transactions](./account-transactions.md) | [Protocol primitives](./protocol.md) | [Dispute arguments](../security/dispute-two-arguments-spec.md)

The A-machine is bilateral state between two entities. `leftEntity` is always the lexicographically lower ID. A frame may carry an ACK plus an optional new proposal; frame Hanko and optional dispute Hanko are separate commitments.

## Source

- [`core/account/consensus/index.ts`](../../core/account/consensus/index.ts) - bilateral validation and commit facade.
- [`core/account/consensus/`](../../core/account/consensus) - proposal, frame, deadline, flush, and dispute policies.
- [`core/account/tx/apply.ts`](../../core/account/tx/apply.ts) - account transaction dispatcher.
- [`core/account/tx/handlers/`](../../core/account/tx/handlers) - payments, HTLC, pulls, swaps, settlement.
- [`core/account/commitment/state-root.ts`](../../core/account/commitment/state-root.ts) - canonical account-state commitment.

## Main Methods

- `proposeAccountFrame(env, account, jHeight)` - executes mempool txs and signs a new frame.
- `applyAccountInput(env, account, input, context)` - validates ACK/proposal and commits locally.
- `validateAccountFrame(frame)` / `createFrameHash(frame)` - canonical frame checks and hash.
- `getIncomingAccountDeadlineViolation(...)` - receiver-local financial deadline preflight.
- `applyAccountTx(account, tx, context)` - deterministic financial state transition.
- `computeAccountStateRoot(account)` - commits bilateral state, excluding mempool and signatures.

## Invariant

The receiver validates against local entity time and finalized J-height where financial enforcement windows matter. Counterparty-controlled frame time is ordering metadata, not authority over local deadlines.

An `htlc_lock` is the exception: only its signed frame clock can refuse it. A lock that is too late for the receiver costs the receiver nothing, so it is ACKed and then cancelled unrevealed with `deadline_unsafe`; the payer refunds its upstream. A final recipient reveals only while `timelock > now + reserve + one hop delta`, the same rule as a forward.

A forwarded payment must also end before a dispute that its payer starts now: `timelock + reserve <= now + leftResponseSeconds + rightResponseSeconds` of the payer's Account. A dispute returns an unrevealed payment for good, so behind a shorter window a payer and a recipient in collusion take the amount from the Hub between them.

A frame that a receiver clock has refused for good (`ACCOUNT_CLOCK_BACKDATED_FOR_TERMS`, `REBALANCE_POLICY_NOTICE_TOO_SHORT`) is withdrawn, not left pending. The receiver signs the unchanged committed state at the refused proof nonce plus one and sends it as a `dispute` input; with that proof the proposer drops the frame, queues its transactions again and signs a fresh one. Such transactions never share a frame with any other kind, so a refused frame never takes a payment or a settlement Hanko with it.

A signed frame is dropped only by its signer, and only with a peer Hanko that beats it on chain. So RIGHT, which refuses a frame of LEFT while its own frame is pending, keeps that frame and sends it again behind the refusal. The kept frame is now below a Hanko that RIGHT signed: no ACK commits it, and only a LEFT Hanko above the refusal ends it, either in a fresh frame of LEFT or in LEFT's own refusal. Nobody signs a refusal above a settlement Hanko of its own. A repeated old frame meets the same refusal again, at the same nonce. See `core/account/consensus/incoming/refused-frame.ts`.

Every peer proof obeys three limits. It names the side that proposed the frame, because the side decides at an equal nonce. It moves the Account nonce by at most 1,000, so one message can never spend the range. Outside a frame it covers the committed state and beats the proof we hold.

The originator of an HTLC never signs its timeout. The next hop refuses one while its own downstream lock is live, and cancels by its own wake once that lock is gone.
