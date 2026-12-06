# Local watcher and WAL probe with the browser closed

Can the host persist verified J observations while the wallet is unavailable,
replay the same WAL, and credit the original deposit once when authorization
returns? This throwaway probe uses Anvil (`31337`), the canonical receipt and
header authenticator, and the Runtime WAL. The browser reads the fixture's
server status through a read-only page.

## Run

Use Bun, Anvil, and Playwright Chromium from the repository root.

```sh
bun run stand:status
bun run stand:run --reason 'local closed-tab watcher and WAL probe' -- bun .scratch/usdc-poc-metamask-only/watcher-prototype/run.ts
```

The runner uses temporary storage and releases the only WAL writer between
processes. It starts with a certified reserve of `1` atomic USDC unit and takes
a canonical checkpoint before the 1 USDC deposit. The deposit uses the current
native adapter and a fixture signer. The pending scan and WAL replay processes
have no user financial key. A separate final control process uses the fixture
key to certify the original J prefix. The browser status URL uses one fixture
run ID in both Chrome contexts. SIWE and EIP-712 certification are tracked by
the PoC specification and [signature task](../issues/07-metamask-eip712-xln-signatures.md).

## Observed result

Base `d3f82671d`. The 1 USDC deposit was mined at block `30`. Its transaction
hash was `0xc18b093131125ff99550dae5f13fa4dae69ecb05661dbcfd992a380c7114205c`.
The runner closed the original Chrome context before scanning and mined three
more blocks. It reproduced two failures in the current code:

1. Replaying the pre-checkpoint WAL frame containing native Entity
   certification without its signer returned `MISSING_SIGNER_KEY` before the
   watcher started. Replay entered the normal Entity proposal signing path.
   [Entity signing](../../../core/entity/consensus/proposal/start.ts#L319)
2. After opening the later canonical checkpoint without the signer, the
   stock watcher read the range containing the deposit. It tried to sign a
   J-prefix attestation before enqueueing the verified observations and
   exited with `watcher.fatal_exit` and `MISSING_SIGNER_KEY`. The restart
   still saw WAL frame `5` before the probe applied the two observation pages.
   [Watcher ingress](../../../core/jurisdiction/adapter/events/history-ingress.ts#L266)

| Stage | WAL frame | Authenticated scan | Entity-certified block | Reserve in atomic units |
| --- | ---: | ---: | ---: | ---: |
| Canonical checkpoint | 5 | 28 | 28 | 1 |
| Two verified `observeJRange` pages while Chrome is closed | 7 | 33 | 28 | 1 |
| New process replays the same WAL without the signer | 7 | 33 | 28 | 1 |
| Fixture signer certifies the original range and the same attestation is retried | 9 | 33 | 30 | 1000001 |

The two persisted WAL inputs contained the exact authenticated scan tips, with
the matching on-chain `ReserveUpdated` transaction in the deposit page and no
Entity inputs. A fresh browser context read the same run ID and reserve from the
host. It made zero requests outside the status URL. The duplicate attestation
left the credited reserve at `1000001`.

The scan uses a small prototype driver for authenticated observations and the
existing Runtime reducer. The result supports separating scan and certification
in the hosted watcher. The production path also needs exact external signing
evidence that replay can consume without invoking the user's signer again.

## Hosted observation via the RPC watcher

```sh
bun run stand:status
bun run stand:run --reason ticket08-hosted-observation --timeout-ms 180000 -- bun .scratch/usdc-poc-metamask-only/watcher-prototype/run.ts --hosted-observation
```

The fixture establishes the Entity, checkpoints the Runtime, and submits a
local 1 USDC deposit. It closes the browser before polling. A separate process
sets the hosted signer binding and calls the production RPC watcher's
`pollNow`. The process has no wallet key. Anvil mines the second page after
the deposit page is durable. The probe checks the deposit event and both
authenticated page tips in the persisted `observeJRange` WAL inputs.

On base `d3f82671d`, the deposit mined at block `30` in transaction
`0x364261bde522d43a8a1eb965e1db9a4158eac374a0fb7a6814f4d9f23c2d6b10`.
The original assertion failed with `MISSING_SIGNER_KEY` at WAL frame `5`.
After the ingress fix, the same assertions passed.

| Stage | WAL frame | Authenticated scan | Entity-certified block | Reserve in atomic units |
| --- | ---: | ---: | ---: | ---: |
| Established Entity checkpoint | 5 | 28 | 28 | 1 |
| Deposit page committed | 6 | 30 | 28 | 1 |
| Later page committed | 7 | 33 | 28 | 1 |
| Replacement process replays the original WAL | 7 | 33 | 28 | 1 |

This run covers observation intake and replay of the two unsigned observation
frames. A separate [certified deposit run](#commit-and-replay-the-metamask-certified-deposit)
covers wallet certification and replay across the certified frame.

## Pending J-prefix after restart

The same runner now checks the authenticated hosted wallet endpoint
`POST /api/hosted-wallet/j-prefix/prepare`. The client signs SIWE with the
fixture wallet outside the Runtime process. Each query uses a fresh session.
The response contains the original `runId`, both committed heights, and the
unsigned canonical attestation with its current protocol hash. The requested
range ends at the first event beyond the certified height.

On local Anvil, WAL frames `6` and `7` advanced the authenticated scan from
`28` through `30` to `33`. The attestation retained base `28`, headers
`29–30`, target Entity height `2`, and the same parent frame. A replacement
process reopened that WAL at checkpoint `5` and returned the same request
with Runtime delivery fenced. The wallet key was absent from both processes.
The deposit remained pending Entity certification.

| Identifier | Value |
| --- | --- |
| Run ID | `30245430-869d-41b6-abec-5b4a891e6fcd` |
| Deposit transaction | `0x130a312652394776c30c6eeecb80d12849667d7be2f1088c71094221d09c6155` |
| Attestation hash | `0x7095e59727fd060de167b715e2f27e00d2a721fec35280927a9a458f12539df2` |

## Sign the restored J-prefix and J-event

```sh
bun run stand:status
bun run stand:run --reason ticket08-metamask-j-typed-data --timeout-ms 180000 -- bun .scratch/usdc-poc-metamask-only/watcher-prototype/run.ts --hosted-observation /path/to/unpacked/extension
```

The probe uses a separate ephemeral wallet and technical Runtime identity.
After the hosted worker persists the deposit and later page, the replacement
opens the same WAL without the wallet key. The probe checks that the two
prepared payloads remain equal before and after the later scan and restart.
MetaMask `13.59.0.0` signs both returned payloads with `eth_signTypedData_v4`
on Anvil chain `31337`. The probe verifies the EIP-712 digests with the
Runtime's digest-signature verifier and checks the exact type schemas.

The two signatures reject 15 substitutions across chain, Depository, Entity,
range, validator, proposer, round, parent, block hash and proof purpose.
The scan remains at block `33`, Entity certification at `28`, and the
request covers blocks `29–30`. The signing step publishes zero EVM
transactions. The deposit awaits certified Entity admission.

| Message | EIP-712 digest |
| --- | --- |
| `JPrefixAttestation` | `0xabec9a31aec23172d0b040952f96902597499ad14c8473bb18454792cf685f48` |
| `JEventRange` | `0xaeec066ff6d1042ac8fe50e16cc8914d1885d9cf1dcfd42192d9c1f37818c882` |

All 139 focused tests and `bun run check` passed.

## Commit the MetaMask J-prefix vote

```sh
bun run stand:status
bun run stand:run --reason ticket08-metamask-j-prefix-admission --timeout-ms 180000 -- bun .scratch/usdc-poc-metamask-only/watcher-prototype/run.ts --hosted-observation /path/to/unpacked/extension --admit-j-prefix
```

The seedless hosted process reopens the original WAL and submits the signature
returned by MetaMask to the authenticated `j-prefix/attest` endpoint with
Runtime delivery fenced. The Runtime commits exactly one signed vote in
frame `8`. The round's certificate selects the deposit at block `30`. The
receipt is `awaitingJEventSignature`. The authenticated scan remains at
`33`, the certified height at `28`, and the Runtime reserve at its baseline
of one atomic USDC unit.

The probe rejects the `JEventRange` signature on the attestation endpoint
and rejects an unmatched digest. Replacement processes with 1 and 4
TypeScript workers reopen the same WAL at checkpoint `5`. Verified frames
`6–8` match in state, replica metadata and ordered outbox digests. Both exact
retries return the original receipt with WAL height `8`.

The verified run used run ID `6aba25d2-5ddc-4a54-9ad7-482027248420`
and recorded the attestation digest
`0xf9f94cc48345f3b1ded45dfc0dc114fb36c85e5e980acf6a9151ff3f983b7325`.
The 183 focused tests include a valid signed vote rejected after the
authenticated history changes.

## Prepare the Entity frame from the MetaMask J-event

```sh
bun run stand:status
bun run stand:run --reason ticket08-metamask-j-event --timeout-ms 180000 -- bun .scratch/usdc-poc-metamask-only/watcher-prototype/run.ts --hosted-observation /path/to/unpacked/extension --admit-j-event
```

After the vote commits in WAL frame `8`, replacement processes reopen the
original WAL from checkpoint `5` with 1 and 4 TypeScript workers. The hosted
prepare endpoint returns the original run ID and restores the same
`JEventRange` digest from the committed certificate. The request covers
blocks `29–30`, while the authenticated scan is at `33` and the certified
height is at `28`.

With delivery fenced and the wallet key absent, both processes accept the
MetaMask range proof through the normal Entity proposal precheck and return
the same Entity frame `2` and `EntityFrameCertificate` signing request.
The exact retry returns the same draft. The endpoint rejects a J-prefix vote
signature, a substituted digest, a stale target height, and a substituted
parent. The draft keeps the exact normalized MetaMask proof in its sole
`j_event`. WAL remains at frame `8` and the reserve stays at one atomic
USDC unit until the Entity frame is signed and committed.

| Evidence | Value |
| --- | --- |
| Run ID | `f3b80f06-6b4e-41dc-8ff5-3b2fa3c03925` |
| JEventRange digest | `0x24e3d9d7c8445e03438a5020e41b816b72bf3de0576f03f5992cb7abe3f2835d` |
| Entity frame hash | `0xaa57b7b83450d5f7affe366b61ba1081ace68cfea0f49f092896c4b90998b736` |

The 201 focused tests, 17 real-process crash recovery tests, and
`bun run check` passed.

## Commit and replay the MetaMask-certified deposit

```sh
bun run stand:status
bun run stand:run --reason ticket08-metamask-entity-credit --timeout-ms 180000 -- bun .scratch/usdc-poc-metamask-only/watcher-prototype/run.ts --hosted-observation /path/to/unpacked/extension --commit-j-event
```

MetaMask `13.59.0.0` signs the manifest's `EntityFrameCertificate`. With
delivery fenced and the wallet key absent, the replacement Runtime submits
the signed frame through the authenticated commit endpoint. The original
WAL records one certified Entity input in frame `9`, including the exact
normalized Entity and proposer signatures. Entity frame `2` certifies J
through block `30` while the authenticated scan stays at `33`. The reserve
increases from `1` to `1000001` atomic USDC units. The signed frame includes
one `ReserveUpdated` for the original deposit transaction.

An exact retry returns the original receipt in the same session and in
fresh sessions after restart. A substituted certificate signature is
rejected. The wallet certificate publishes zero EVM transactions, and the
retries add zero WAL frames and zero reserve credit.

From checkpoint `5`, seedless replay with 1 and 4 workers matches the live
Runtime, Entity and Account roots and ordered event, effect and outbox
digests for each of the four WAL frames `6–9`. The credit frame records one
Entity event and zero Runtime effects. The probe's Entity has an empty
Account tree.

| Evidence | Value |
| --- | --- |
| Run ID | `5dcb5422-b983-4962-8092-b9f94fbcac6a` |
| Deposit transaction | `0x54e4a0b6319e728c71f89605251761cd8a51095967db03aa0baa0bc6aef84d8a` |
| Entity frame hash | `0x6722460a3acf4e457743b51f3a273408cc9d0de130ab5ad3250562124972efed` |

The `--pending-after-credit` variant adds a second real Anvil deposit at
block `31` to the authenticated page through `33`. The first Entity frame
still credits exactly 1 USDC at block `30`. The prepare endpoint returns
the second deposit's unsigned J-prefix request with Entity frame `2` as
its parent, both immediately and after seedless restart. The variant
replays the same four WAL frames. Two concurrent submissions return the
same receipt with one WAL input and one reserve credit.

The final variant run ID is `93a7b6b8-fabb-4d20-afcc-dfd469998b29`.
All 238 focused tests and `bun run check` passed.

## Reorg after signing the Entity frame

```sh
bun run stand:status
bun run stand:run --reason ticket08-metamask-anvil-reorg --timeout-ms 180000 -- bun .scratch/usdc-poc-metamask-only/watcher-prototype/run.ts --hosted-observation /path/to/unpacked/extension --reorg-before-commit
```

On `testnets_deploy` at `d3f82671d` with local changes, MetaMask `13.59.0.0`
signed the J-prefix, J-event range and Entity frame `2` for a 1 USDC deposit
in Anvil block `30`. Before the frame submission, the probe reverted the Anvil
snapshot taken before the deposit, confirmed the original receipt was gone,
and mined a replacement deposit of `999999` atomic USDC units at the same
height. Runtime delivery stayed fenced from frame preparation through the
replacement vote. The probe invoked the authenticated hosted wallet handlers
directly and reused the original Runtime WAL across processes.

| Stage | WAL frame | Authenticated scan | Certified J height | Runtime reserve (atomic USDC) |
| --- | ---: | ---: | ---: | ---: |
| Checkpoint | 5 | 28 | 28 | 1 |
| Original vote committed and Entity frame signed | 8 | 33 | 28 | 1 |
| Keyless RPC watcher commits `rewindJHistory` | 9 | 28 | 28 | 1 |
| Keyless RPC watcher commits `observeJRange` with the replacement deposit | 10 | 33 | 28 | 1 |
| All three stale submissions rejected | 10 | 33 | 28 | 1 |
| Replacement J-prefix vote committed and retried | 11 | 33 | 28 | 1 |

The probe read both watcher inputs from the persisted WAL and matched the
replacement `ReserveUpdated` event to its exact block and transaction hashes.
The old J-prefix, J-event range and Entity frame submissions all returned HTTP
`409` with `HOSTED_J_PREFIX_VOTE_STALE`, `HOSTED_J_EVENT_STALE` and
`HOSTED_FRAME_STALE`, respectively. The Entity height and parent were unchanged.
The three rejected requests added zero WAL frames.

The prepare handler returned the same run ID, round and parent with the
replacement block hash and two new EIP-712 digests. The keyless Runtime reopened
the WAL and admitted the new MetaMask vote through `j-prefix/attest`. The vote
and selected certificate both reference the replacement block. The receipt was
`awaitingJEventSignature`. An exact retry returned the same receipt at WAL `11`.

| Evidence | Value |
| --- | --- |
| Run ID | `517141b6-403e-4100-90e9-bc734783c519` |
| Original block hash | `0xcf11c12bb590adaaf0e57d965dfe9ede9097124086e3fa0fb2817fb265cef7cf` |
| Original deposit transaction | `0x3055fabe16d2b6a87f9ac46c2d3217956744ac0095e1b59e8bc0e34266762fd2` |
| Signed Entity frame hash | `0x26b6ddd555f346ebb46d46d11f9925e661f10023e3cb277c2757ba44e29ba190` |
| Replacement block hash | `0xdd5f98d751ac5e614685ec162d7984361e97b8af4e4a178a470f0d1945366010` |
| Replacement deposit transaction | `0xb50b4f3dd7e13705e19ee9ad6fef289d4b83b6af2c1351e27dd51193d3ece688` |
| Replacement J-prefix digest | `0x0dfc3fd136fc0a1046c7e2ee95dc7811f016e6c22511fcc938f3fd1cf48c2068` |

`bun run check` passed all 3 short and 38 source gates on the same working
tree. The rerun used process access outside the sandbox and disabled Git
commit signing in the command environment for temporary test repositories.

## Pending J recovery with new spending fenced

```sh
bun run stand:status
bun run stand:run --reason ticket08-hosted-spending-fence --timeout-ms 180000 -- bun .scratch/usdc-poc-metamask-only/watcher-prototype/run.ts --hosted-observation /path/to/unpacked/extension --spending-fence --commit-j-event
```

In run `312a8fe7-4cb8-4ddf-bcb8-31b7ca10847e`, an authenticated hosted
session prepared a control E2R command with the Runtime ready. With the
canonical `j-catchup` barrier closed, a fresh E2R intent for 1 USDC returned
HTTP `503` and `RUNTIME_COMMAND_NOT_READY:j-catchup`. WAL stayed at frame
`7`, the mempool was unchanged, and the reserve stayed at one atomic USDC
unit. The authenticated scan was at `33` and certification at `28`.

The same session could still request the original pending J-prefix proof.
MetaMask signed its digest
`0x371a7452df0930aa70c0c1d1954780079286b2d1df806ef0e11c2fbdad3d05de`.
The keyless Runtime committed the vote at WAL `8`, then credited the
original 1 USDC deposit at WAL `9` through the signed Entity frame. Exact
retries returned the first receipt. Replay of frames `6–9` matched with 1
and 4 workers. The hosted command tests also cover refusal of a signed
draft after the fence closes and retrieval of an already committed receipt.

The fixture controls the existing Runtime readiness barrier.
All 268 focused tests and all 41 top-level `bun run check` gates passed.

## Hosted HTTP restart with the J catch-up barrier

```sh
bun run stand:status
bun run stand:run --reason ticket08-hosted-http-wallet-wait --timeout-ms 180000 -- bun .scratch/usdc-poc-metamask-only/watcher-prototype/run.ts --hosted-observation /path/to/unpacked/extension --hosted-startup --hold-hosted-wallet
```

The probe closes the browser and stops the observation worker after the
deposit page and the later page commit. It starts the standalone hosted HTTP
server over the original WAL with its technical Runtime seed. The session
reconnects over HTTP, returns the same run and pending J-prefix request, and
rejects a fresh E2R intent while catch-up is pending.

The server closes delivery before starting the Runtime loop. It opens
delivery after the watchers for the hosted bindings authenticate their
startup targets, queued observations reach the WAL, and due Entity
certification completes. The startup wait allows the hosted signer to
authorize the pending range and preserves the stall deadline for RPC or
other consensus progress.

Run `6522180e-58f7-438d-aa09-b2bbebb3dbfc` held the wallet signature for
`65,006 ms`. During the wait, real HTTP calls returned the original
J-prefix request and rejected fresh E2R with HTTP `503`. MetaMask then
authorized the original range and signed Entity frame `2`. The server
committed the deposit once at WAL `10` and returned the same receipt on
retry. After release, E2R preparation returned HTTP `200`.

A replacement process without the wallet key reopened the WAL and verified
the exact committed signatures and single deposit event. Certified J height
was `30`, authenticated scan height was `33`, and the reserve was
`1000001` atomic USDC units. WAL ended at frame `10`.

All 300 focused tests and all 41 top-level `bun run check` gates passed.
