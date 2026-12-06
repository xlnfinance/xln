# Support MetaMask EIP-712 signatures for XLN Account frames and batches

Type: implementation
Category: enhancement
Completed: yes
Status: ready-for-agent
Blocked by: None

## Context

The [local prototype](../signature-prototype/readme.md#observed-result) obtained
three valid EIP-712 signatures from MetaMask. Canonical Account admission
rejected the proposal and ACK. Depository rejected the batch Hanko with `E4`.
The native digest controls committed successfully at all three entry points.
The wallet and current XLN verifiers derive different digests.

## Accepted Account certificate

The owner selected a shared Account certificate for proposal, ACK, and Board
Hanko refresh. Use the EIP-712 domain `XLN`, version `1`, the configured
jurisdiction's `chainId`, and its Depository as `verifyingContract`. Derive the
domain from trusted stack configuration. [EIP-712](https://eips.ethereum.org/EIPS/eip-712)

```solidity
AccountFrameCertificate(bytes32 entityId,bytes32 counterpartyEntityId,uint256 height,bytes32 frameHash)
```

`entityId` is the signing Entity and `counterpartyEntityId` is its peer.
`frameHash` is the existing canonical `AccountFrame.stateHash`. Each side signs
its own certificate for that frame. The Hanko verifier checks signers and
board authority over the EIP-712 digest. Canonical admission checks the
proposal, ACK, or refresh context, including the exact pending frame for an
ACK and the existing per-path board rules. The wallet request describes
signing an Account state. [Current frame fields](../../../core/types/account.ts#L355),
[Board Hanko refresh](../../../core/account/consensus/incoming/board-hanko-refresh.ts#L142).

## Accepted Depository batch format

The owner selected `processBatch(bytes,bytes,uint256)` for the PoC, with
selector `0x7a4ef025`. Encode the first argument with
`abi.encode(entityId, batch)`, where `entityId` is `bytes32` and `batch` is the
existing `Batch` operations tuple. The updated Depository decodes
`(bytes32, Batch)`. The local ABI comparison preserved the selector and added
32 bytes to the calldata for the tested batch.

The batch message uses the same EIP-712 domain shape as the Account
certificate. Depository derives its chain and address from `block.chainid`
and `address(this)`.

```solidity
DepositoryBatch(bytes32 entityId,uint256 nonce,bytes32 encodedBatchHash)
```

Set `encodedBatchHash` to `keccak256(encodedBatch)` over the entire first
argument and bind the Entity's next nonce. Runtime recomputes the canonical
bytes from `JTx.entityId` and the operations. Depository builds the digest from
the decoded Entity, verifies that the current-board Hanko certifies that same
Entity, and checks its next nonce before executing the batch. Use the same
digest in TypeScript and `HankoBatchProcessed`. Verify
the updated contract on local Anvil before using the format on public testnets.
[Current Depository batch](../../../jurisdictions/contracts/Depository.sol#L353),
[Compact and full Hanko verification](../../../jurisdictions/contracts/HankoVerifier.sol#L63).

## Accepted Entity frame and dispute proof formats

The owner approved EIP-712 for the Entity frame and the Account dispute proof
that accompany the Account certificate. The Entity certificate uses the
off-chain domain `XLN`, version `1`. Its frame hash commits the canonical
state and the board authority root, including the configured stack.

```solidity
EntityFrameCertificate(bytes32 entityId,uint256 height,bytes32 frameHash)
AccountDisputeProof(bytes accountKey,uint256 nonce,bool proposerIsLeft,bytes32 proofBodyHash,bytes32 watchSeed)
```

The dispute proof uses the Account's chain ID and Depository in its `XLN`
version `1` domain. Preserve the existing dispute nonce, role and board rules.
The [Entity manifest](../../../core/entity/consensus/input/hanko-witness.ts)
places the Entity certificate first. The [contract encoder](../../../jurisdictions/contracts/HankoEncoding.sol)
and TypeScript agree on the dispute signature digest.

## Accepted Entity profile certificate

The board signs the profile certificate in the off-chain EIP-712 domain
`XLN`, version `1`. The `descriptorHash` is the existing Keccak-256 hash of
the canonical descriptor, including the advertised jurisdiction stack.

```solidity
EntityProfileCertificate(bytes32 entityId,bytes32 descriptorHash)
```

Entity admission and the gossip verifier use this certificate digest for
the profile Hanko under the existing current-board rules.

## Accepted Runtime route certificate

The current proposer signs the exact Runtime route in the off-chain
EIP-712 domain `XLN`, version `1`.

```solidity
EntityRuntimeRoute(bytes32 entityId,string runtimeId,string runtimeEncPubKey,bytes32 routeHash)
```

`routeHash` preserves the existing canonical route hash over the Entity,
descriptor hash, Runtime identity and encryption key, timestamp, endpoint,
relays and mirrors. The verified profile and signature use the existing
gossip store. Republishing the same saved profile reuses its signature.

## Accepted Entity command format

The command uses the off-chain EIP-712 domain `XLN`, version `1`. Its
`stackKey` commits the chain ID, Depository and EntityProvider from the
Entity's trusted configuration. The command keeps the current canonical
transaction encoding for `txsHash` and binds the exact author and board slot.

```solidity
EntityCommand(uint8 version,bytes32 entityId,bytes32 stackKey,bytes32 boardHash,uint256 boardEpoch,string authorSignerId,address authorSigner,uint256 nonce,bytes32 txsHash)
```

The [command builder](../../../core/entity/command/index.ts#L342) can prepare
the unsigned body without the author key. Use the
[canonical typed data](../../../core/entity/command/command-codec.ts) for
`eth_signTypedData_v4`. Convert the wallet's recovery byte to the canonical
`0/1` representation before submitting the signed command. Admission
revalidates the stack, current board, EOA, nonce, and canonical transactions.

## Acceptance criteria

- The pinned MetaMask signs all three messages through `eth_signTypedData_v4`.
  The browser and hosted Runtime use the wallet's returned signatures for user
  financial authority.
- The real TypeScript Account admission commits a valid proposal and ACK.
- The updated Depository on local Anvil accepts a MetaMask-signed E2R batch
  through selector `0x7a4ef025` and credits exactly 1 USDC at the authorized
  Entity nonce. A second execution at the consumed Entity nonce is rejected.
- Account admission enforces the owning transition's role and frame checks.
  An exact retry reuses its recorded proof. Board Hanko refresh verifies the
  same frame using its current authority rules.
- The same EOA can authorize its two configured lazy Entities (`1/1` and `2/2`).
  Each verifier rejects the other Entity's proof and rejects altered chain,
  stack, signer, frame, batch, or nonce fields and expired authority where
  applicable. The signature digests distinguish Account certification from
  batch authorization. Rejected submissions leave committed state unchanged.
- A committed signature and its exact signed payload are reusable from WAL on
  replay. A retry of the same committed operation preserves the original result.
- The design records the remaining signing requirements for J-prefix
  certification, Entity frames, and cooperative settlement. This ticket's first
  verification slice covers the three proofs above.

See the [signature specification](../spec.md#external-xln-signatures) and the
[PoC acceptance checks](../spec.md#verification-and-acceptance).

## Comments

### Hosted command and route

On Anvil `31337`, MetaMask `13.59.0.0` signed the Entity frame and dispute
proof. Their digests matched TypeScript and the deployed `HankoCodec`.
Dispute verification rejected a raw frame hash, the other Entity and a
changed nonce. The wallet published zero transactions.

The hosted `openAccount` round trip resumed the same run in another tab.
Reusing the login signature returned `401`. An exact command retry returned
the same draft and ordered manifest with `awaitingFrameSignatures`. Before
commit the WAL remained at frame `1` with two replica imports and zero outbox
entries. A Runtime without the wallet key
committed the four wallet signatures, one Entity input and one Account
proposal outbox entry at WAL `2`. Entity height and command nonce reached `1`.
Concurrent and later exact retries returned the same receipt. An incomplete
bundle returned `400`, and reordered signatures returned `403`.

Replay from checkpoint `1` matched the Runtime, Entity, authority and
Account roots and ordered event, effect and outbox digests with 1 and 4
workers. The exact certified input returned `COMMIT_ALREADY_APPLIED` with
zero additional outputs. All 27 source database files kept their checksums.

| Identifier              | Value                                                                |
| ----------------------- | -------------------------------------------------------------------- |
| Runtime post-state hash | `0x9ac20840afe8f0c4512630eeadacb4c4daf128b57f1189011952d1730a7a998f` |
| Ordered outbox digest   | `0x65ae902be14ff66883e87c0992aec9024a824db3139052901989b1d5924a8553` |

The raw route signed by the technical key returned `runtime_signature_invalid`
and published zero profiles. MetaMask returned `-32601` for `eth_sign`. With
the typed route proof, a second authenticated Runtime verified the profile via
the relay and received the proposal over its direct socket. The API rejected
an unrelated wallet with `403`. The verifier rejected changes to the Runtime ID
and encryption key. The host restored and reannounced the same route at WAL
`2`, and a fresh wallet session returned `routeSigned`. The committed outbox
waits for publication and sends the original bytes.

### Hosted ACK and restart

The peer committed the opening proposal and its `ack_frame` at WAL `3`.
The hosted Runtime committed the peer packet and all four wallet signatures
at WAL `3`. The peer accepted the reply in WAL `4`. Both Accounts reached
height `2` with no pending frame and head
`0x64b88db9724afd55243b5ee6d2b033b4a3568628b12bebef26e3fb9d3ccf2994`.
Replay from checkpoint `1` matched with 1 and 4 workers. A forged manifest
signature returned `403`.

After restart and a fresh wallet sign-in, exact packets returned the same
receipts for the command at Runtime `2` / Entity `1` and the ACK at Runtime
`3` / Entity `2`. The old cookie returned `401`. A changed operation digest
or commit endpoint returned `409`. Reordered signatures returned `403`.

In the separate `SIGKILL` run, the replacement reopened hosted WAL `2` before
any ACK signature existed. The peer republished the original ACK at WAL `4`.
The replacement returned the same packet, digest, frame hash and ordered
manifest. After MetaMask signed, hosted WAL `3` committed the packet and the
peer accepted the reply at WAL `6`. Both Accounts reached height `2` and head
`0xe21f8484bd605665667c8acdec55d1c899ff5ef0708d31259c20eb8fc65ee07c`,
with zero pending frames. Exact retry returned the same receipt and replay
matched with 1 and 4 workers. In the control with the relay in the killed
process, the peer lost its session and preparation stayed at `HOSTED_ACK_NOT_READY`.

### Second local jurisdiction

On Anvil `31338`, the same EOA authorized its `2/2` Entity. After a restart
before ACK signing, the host recovered the packet and manifest and committed
the ACK at WAL `3`. Both Accounts reached height `2` with the same head and
zero pending frames. Replay matched with 1 and 4 workers. For the
[two-stack E2R receipts](../batch-prototype/readme.md#mined-e2r-on-two-local-stacks),
MetaMask returned `4100` after a chain switch on an already connected origin.
Connecting a second local origin to the same account let both sends complete.

### Acceptance audit

| Criterion                                      | Result                                                                                                                                                                                                                                                               |
| ---------------------------------------------- | -------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| 1. MetaMask proofs provide financial authority | The hosted Account runs and the [hosted 2/2 E2R run](../batch-prototype/readme.md#hosted-22-e2r-through-wal) used the exact returned wallet signatures. The host had no wallet key.                                                                                  |
| 2. Canonical Account proposal and ACK          | Both hosted runs reached Account height `2` through TypeScript admission.                                                                                                                                                                                            |
| 3. E2R receipt and nonce                       | The [two Anvil receipts](../batch-prototype/readme.md#mined-e2r-on-two-local-stacks) each credited 1 USDC through `0x7a4ef025` at nonce `1`. Reuse returned `E2`.                                                                                                    |
| 4. Retry and board authority                   | The [canonical Account probe](../account-certificate-prototype/readme.md#canonical-admission-result) covers exact retry, Account hydration and Board Hanko refresh.                                                                                                  |
| 5. Signing domains and authority isolation     | The `1/1` and `2/2` runs, Account rejection and expiry tests, and contract Board grace and substitution checks cover the respective authorities.                                                                                                                     |
| 6. Exact committed inputs and WAL replay       | The [Account WAL run](../account-certificate-prototype/readme.md#runtime-wal-replay) and [hosted E2R restart](../batch-prototype/readme.md#hosted-22-e2r-through-wal) matched with 1 and 4 workers. Exact retries returned the original receipt or transaction hash. |
| 7. Remaining signing requirements              | Recorded in the [signing design](../spec.md#external-xln-signatures), [wallet signing pauses](02-hosted-user-runtime-availability.md#user-signing-pauses), and [ticket 08](08-watcher-and-wal-replay-without-wallet-key.md#scope).                                   |

The format audit migrated nine TypeScript dispute fixtures and checked the
batch golden vector, 42 `encodeJBatch` and 19 `decodeJBatch` call sites.
All 84 focused TypeScript and 112 contract tests passed. The wider fixture
run passed 39 of 40 tests. The standalone watcher board audit recorded zero
`eth_getProof` calls at its expected audit height, including on an isolated
rerun. The final hosted E2R candidate passed 108 focused tests and all 41
`bun run check` gates.
