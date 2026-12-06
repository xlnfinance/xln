# Local MetaMask AccountFrameCertificate proof

This probe sends MetaMask-signed Account proposal and ACK certificates through
`applyAccountInput` with the standard `AccountConsensusContext`. The two wallet
digests must match the Account's signing requests for the configured stack,
Entity pair, and exact frame. The probe also exercises retry and Board Hanko
refresh.

## Run

Use Bun, the repository's canonical contract artifacts, Anvil, Playwright
Chromium, and the unpacked MetaMask 13.59.0 release from the
[approval probe](../approve-prototype/readme.md).

```sh
bun run stand:status
bun run stand:run --reason 'local MetaMask AccountFrameCertificate proof' -- bun .scratch/usdc-poc-metamask-only/account-certificate-prototype/run.ts /path/to/unpacked/extension
```

The probe uses one ephemeral EOA and two distinct lazy Entities on the local
stack at chain ID `31337`. MetaMask signs both Account frame certificates.
The runner supplies native fixture signatures for the auxiliary dispute
witnesses. The refresh case supplies a certified board and epoch at the Account
admission boundary. Recovery hydrates a projected Account document and drops
its ACK cache to exercise the retained-proof path. Hosted WAL replay remains
under [task 08](../issues/08-watcher-and-wal-replay-without-wallet-key.md).

## Runtime WAL replay

```sh
bun run stand:status
bun run stand:run --reason ticket07-metamask-account-wal --timeout-ms 180000 -- bun .scratch/usdc-poc-metamask-only/account-certificate-prototype/run.ts /path/to/unpacked/extension --wal
```

The probe delivers two Account inputs with certificates signed by MetaMask to
the owning Runtime transitions. An ephemeral wallet-side fixture prepares the
wire messages and auxiliary dispute signatures. Each receiving Runtime uses a
separate native signer for its own Entity frames. The browser closes before
the inputs are committed and the replay processes receive only their native
host signer. Each process reads the input from its own copy of the original
WAL and checks its digest against the input accepted during the live run.

On 2026-12-05, base `d3f82671d`, MetaMask `13.59.0.0` and Anvil chain `31337`,
the proposal replay crossed Runtime frames `2–3` and the ACK replay crossed
frames `2–4`. All five frames matched between 1 and 4 TypeScript workers for
Runtime post-state, Entity and Account roots, ordered events and effects, and
the outbox digest. Retrying the proposal returned a byte-identical ACK. Both
retries left their Account at height `1` with the original certificate.

| WAL input | Input digest |
| --- | --- |
| Proposal | `0x69c3a9a2b7bbf3b7b89da28ddb3cc1e0ae9754596386020c66d20a7272969f32` |
| ACK | `0x035bcc001370c6fe539e6daa09e62de75eaeaa36c5e8c03c9fdefb7766230bed` |

## Canonical admission result

Working candidate based on `d3f82671d`, MetaMask `13.59.0.0`, Anvil `31337`.
Both replicas committed frame `1` with identical state hashes. Both Account
signing requests matched the MetaMask digests. An exact ACK retry committed
nothing, and proposal retry after hydration rebuilt the original ACK. Board
refresh passed with the fixture's certified epoch. The stock verifier rejected the raw frame signature,
proofs for the other Entity, changes to the frame or typed fields, the wrong
signer and a swapped ACK. The browser published zero chain transactions.

- Frame hash `0x06fe8975b94c9991560858f0fc40cd04f9d78caf3e8f410d5a799caa1df2946f`
- Proposal digest `0x1918dcedb477bdfa129fd55414ad595f7c25b8c228d669e0198a59555c425bf6`
- ACK digest `0x5f473940a7d7101acb038ead6554fb0d7b8cd502e7f36056b62573336dd5e65a`

## Observed result

The initial probe injected a temporary verifier before Account integration.

Base `d3f82671d`, MetaMask `13.59.0.0`, Anvil `31337`.

| Check | Result |
| --- | --- |
| Shared type in both directions | Real MetaMask signatures authorized `1/1` proposal and `2/2` ACK. Both Account replicas committed the same frame at height `1`. |
| Exact ACK retry | Accepted the duplicate with zero new commits and zero signature requests. |
| Proposal retry after Account hydration | Rebuilt the original ACK byte-for-byte from the retained Hanko with zero signature requests. |
| Board Hanko refresh | Accepted the same Account certificate under the supplied certified epoch. An epoch mismatch was rejected. |
| Cross-context checks | Account rejected a substituted Entity or frame and a proposal Hanko supplied as the other Entity's ACK. The typed verifier rejected seven changes to digest fields or the expected signing board. |
| Current verifier control | The unmodified Account context rejected the EIP-712 proposal at its current raw-digest verification boundary. |

The committed frame was
`0x31bed93e317c41a7c399f516e78e4465e66ebfdd3a0e53a431c97c9e17857515`.
The MetaMask proposal digest was
`0x4fa12c027710e1aa885760d727b551cb988dc107ae5d56702bef55dc47cbc3e9`.
The MetaMask ACK digest was
`0x0794a8dc5c652246dbef1b0cfc624d14130e3b3d6631002ba0530ac9ab6be3e0`.
