# Entity Machine

[Up: runtime machine](./runtime.md) | [Down: account machine](./account.md) | [Side: jurisdiction machine](./jurisdiction.md) | [Transactions](./entity-transactions.md)

The E-machine is replicated state owned by one entity board. The proposer builds an entity frame; every validator replays the same transactions, rebuilds every emitted secondary hash locally, and signs only an exact manifest match.

## Source

- [`core/entity/consensus/index.ts`](../../core/entity/consensus/index.ts) - public consensus facade.
- [`core/entity/consensus/input/consensus.ts`](../../core/entity/consensus/input/consensus.ts) - proposal, precommit, timeout, and commit-input flow.
- [`core/entity/consensus/frame/application.ts`](../../core/entity/consensus/frame/application.ts) - deterministic committed-frame application.
- [`core/entity/consensus/`](../../core/entity/consensus) - frame hash, input merge, Hanko witness manifest.
- [`core/entity/tx/apply.ts`](../../core/entity/tx/apply.ts) - entity transaction dispatcher.
- [`core/entity/tx/handlers/`](../../core/entity/tx/handlers) - account, dispute, J-event, scheduler, and extension handlers.
- [`core/entity/scheduler/index.ts`](../../core/entity/scheduler/index.ts) - canonical jobs and crontab execution.

## Main Methods

- `applyEntityInput(env, replica, input)` - proposer/validator entrypoint for entity ingress.
- `applyEntityFrame(env, replica, frame)` - replay, verify, and commit a proposed frame.
- `createEntityFrameHash(frame)` - canonical entity-frame commitment.
- `buildEntityHashesToSign(...)` - locally rebuilds the ordered secondary signature manifest.
- `applyEntityTx(state, tx, env)` - pure dispatcher for one entity transaction.
- `mergeEntityInputs(inputs)` - canonical input deduplication and wake ordering.

## Invariant

Validators never sign proposer-supplied secondary hashes blindly. Local replay must emit the same ordered `(type, context, hash)` manifest or the frame fails.

## Registered boards on testnet

Registration chooses the signers. A registered organization may have one signer. A two-device board uses two independent BrainVaults, one vote each and a threshold of two. Advanced boards assign weights explicitly. The same board editor is used for changes in Ownership.

Before registration the creator collects a short-lived [seat consent](../../ui/src/runtime/financial/board-consent.ts) from every other signer. The QR carries public board details or a signature. Consent is checked by the wallet. It cannot authorize a payment, change the charter or certify a frame. A registered two-device board must stay unfunded until both devices have signed its first frame.

The creator derives a separate initial encryption seed for each new numbered registration, including 1/1 in both wallets. Existing registrations retain their original seeds. Its scope includes the registry, chain, name, ordered seats, weights and threshold. Renewing an invitation preserves the registration intent. The Runtime stores this input for replay, derives the Entity key with the assigned ID and includes it in encrypted recovery. The creator’s signing key stays local.

### Connecting the other devices

A member opens Connect devices and shows one [invitation](../../core/runtime/registration/entity-creation/board-invitation.ts) per seat. Before the first frame that member must be the creator. Later any member may invite a device that was lost, a seat of a new board or an observer. The invitation is signed by the member and carries the Entity secret sealed to the Runtime that the invited signer published for itself. That device compares the board with its own certified chain evidence, so only a seat of the board that is active on the chain can join as a member. The chain names no observers: an invited observer trusts the member who signed the invitation, and signs nothing. No other secret leaves the member's device.

### The full state of a seat that is behind

A seat [asks the other seats](../../core/entity/consensus/authority/member-sync.ts) for what it missed. One missing frame is replayed. For more, a member sends the [full state](../../core/entity/consensus/authority/full-state.ts): the Entity state at the last certified frame. The receiver recomputes the state root, checks the frame against the board that its own chain evidence names and never goes to a lower height. A part of the state that no signature covers makes it refuse the whole.

A seat that joined, came back from a backup or sees a new board signs nothing until it has asked every other seat ([rules](../consensus-invariants.md#no-seat-signs-two-frames-at-one-height)). It asks every ten seconds. After six questions, about a minute, it goes on with those that answered if they can sign together. A frame known only to an absent member cannot be found this way.

### Observers and a new board

A future director first joins as an observer. The board names the signer in Ownership, a director shows the invitation, and the device gets the full state and every new decision. It signs nothing. The wallet of the board offers as new directors only the present ones and observers whose device had the same last frame within one day. The contract elects anybody, so the wallet of a control shareholder only warns when it does not know that a proposed person has the full state.

A new board signs its first frame at once when enough devices of the old board confirm that they know no later decision. A member who stays counts as one of them, so a founder who was alone is enough. Otherwise the new board waits one day after the change and goes on from the newest state that its devices have.

- An observer reads everything the organization has. Taking the observer off the list stops new frames and takes nothing back.
- After one day of silence of the old board, frames that only its devices knew are lost.
- A board of strangers whom no old device serves cannot start: nobody of it has the state.

Limits on testnet:

- The invited wallet must have existed when the registration block was mined. A newer wallet has no local evidence of that registration and refuses the invitation.
- A 2-of-2 board stops while either device is away. The other Entities of that wallet keep working.
- A board with spare seats goes on without an absent device. That device catches up when it returns.
- Counterparties reach a board through its first seat. While that device is away, incoming Account messages wait for it.
- The invitation exposes the Entity secret to whoever holds the invited wallet's keys. Every member can read what the organization receives.
- The passphrase alone does not restore an organization. Save a new encrypted wallet backup after joining.

### Manual key rotation proposal

Rotation is pending. Do not send a personal vault, a Runtime snapshot or a plaintext Entity secret to another signer.

1. Each incoming device proves control of a signing address and binds its own encryption public key to it. Before a first joint frame the devices must also agree on the same registration and initial public key.
2. For a change, an authorized member generates a fresh Entity secret locally. Deliver it separately to each retained device in an authenticated encrypted envelope. Each device checks the derived public key and confirms receipt. Bind confirmations to the network, registry, Entity ID, current board epoch, previous key, next key and activation height.
3. The **current** board certifies one transition through ordinary frame consensus. Never count replacement keys toward that quorum. Consensus sees public commitments only. Reject stale epochs, mismatched keys, missing receipts and replay. A text resolution alone cannot change the key.
4. Activate at the committed height, publish the new signed profile and refresh encrypted backups. Keep prior decryption material only for pending messages and authorized history. Removing a signer cannot revoke knowledge of earlier data.
5. Before enabling this flow, test two independent devices, single-signature refusal, interruption before and after commit, lost acknowledgements, cold recovery, old-key rejection and identical frame hashes on both engines. Without the current quorum there is no manual override.
