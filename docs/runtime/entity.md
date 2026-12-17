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

Before registration the creator collects a short-lived [seat consent](../../ui/src/runtime/financial/board-consent.ts) from every other signer. The QR carries public board details or a signature. Consent is checked by the wallet. It cannot authorize a payment, change the charter or certify a frame. A registered two-device board must stay unfunded until its first frame has a real quorum.

The creator derives a separate initial encryption seed for each new numbered registration, including 1/1 in both wallets. Existing registrations retain their original seeds. Its scope includes the registry, chain, name, ordered seats, weights and threshold. Renewing an invitation preserves the registration intent. The Runtime stores this input for replay, derives the Entity key with the assigned ID and includes it in encrypted recovery. The creator’s signing key stays local.

### Manual key rotation proposal

Cross-device signing and rotation are pending. Do not send a personal vault, a Runtime snapshot or a plaintext Entity secret to another signer.

1. Each incoming device proves control of a signing address and binds its own encryption public key to it. Before a first joint frame the devices must also agree on the same registration and initial public key.
2. For a change, an authorized member generates a fresh Entity secret locally. Deliver it separately to each retained device in an authenticated encrypted envelope. Each device checks the derived public key and confirms receipt. Bind confirmations to the network, registry, Entity ID, current board epoch, previous key, next key and activation height.
3. The **current** board certifies one transition through ordinary frame consensus. Never count replacement keys toward that quorum. Consensus sees public commitments only. Reject stale epochs, mismatched keys, missing receipts and replay. A text resolution alone cannot change the key.
4. Activate at the committed height, publish the new signed profile and refresh encrypted backups. Keep prior decryption material only for pending messages and authorized history. Removing a signer cannot revoke knowledge of earlier data.
5. Before enabling this flow, test two independent devices, single-signature refusal, interruption before and after commit, lost acknowledgements, cold recovery, old-key rejection and identical frame hashes on both engines. Without the current quorum there is no manual override.
