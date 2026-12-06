# MetaMask-only browser USDC Cross-J PoC

Design agreed. Technical verification is pending.

Source baseline `d3f82671d29dc481ebd7f6abf9049f9b55d8a786`.
The [headless PoC](../ts-usdc-cross-j-poc/spec.md) supplies the financial path and acceptance baseline.
The [Wayfinder map](map.md) links the accepted hosting and recovery decisions.
Use the [XLN glossary](../../docs/glossary.md) for Runtime, Entity, Account, Hanko, WAL, and payout terms.

## Outcome

Build a standalone React frontend for one public testnet journey. The same
MetaMask EOA contributes exactly **1 USDC** on Ethereum Sepolia (`11155111`) and
receives the net external payout on Arbitrum Sepolia (`421614`). The whole source
amount executes through canonical TypeScript Cross-J. The inherited PoC floor is
**0.850000 USDC**, with native gas accounted for separately. Use the registered
six-decimal USDC on each verified stack.

The first environment is one pinned MetaMask Extension release in Chrome Desktop,
with the XLN RPC gateway manually selected for both networks. The same `runId`
must resume after reopening the site in a fresh browser profile with the same
MetaMask EOA, or after replacing the server process with the original Runtime
storage intact. Full storage-loss recovery and independent exit require a
separate proof.

## Decisions

| Concern | Decision |
| --- | --- |
| User signer | One MetaMask account provides every user financial signature, including both EVM and XLN signatures. MetaMask holds the user's mnemonic and private signing key. |
| Entity identity | Two distinct single-signer lazy Entities use that same EOA. Ethereum Sepolia uses weight `1` and threshold `1`. Arbitrum Sepolia uses weight `2` and threshold `2`. Each Entity has one validator and requires one validator signature. |
| User Runtime | The server owns the user's Runtime, one authoritative WAL, and outbox. The Runtime and both watchers run with the backend and stay active between transfers. React reads committed views and requests MetaMask signatures. |
| Browser session | Sign-In with Ethereum binds a narrow application session to the EOA. The server resolves that EOA to one Runtime and two verified stack/Entity bindings. The PoC allows one active run per wallet binding. |
| Technical key | Scope technical credentials to Runtime identity, peer authentication, and transport encryption. Financial admission verifies the user authority supplied by MetaMask. |
| Operators | The server hosts Hub and MM Runtimes, authenticated relay, and the RPC gateway. Hub and MM retain their own signing authority. Hub signs and funds the target cover. |
| Signing scheme | EIP-712 is the selected candidate for user financial messages. The testnet work may adapt Runtime admission and contract verification as required. The exact typed schema and compatible verifiers remain to be proven. |
| Confirmation UX | The current transaction split gives four user EVM transactions and one Hub EVM transaction. Measure the actual MetaMask windows for login, EVM transactions, and internal XLN signatures. |

The weighted [single-signer Hanko test](../../core/__tests__/security/hanko/authority/single-signer-weighted-board.test.ts)
demonstrates different Entity IDs and valid Hanko for the same signing key. The
current [PoC authority check](../../jurisdictions/scripts/usdc-cross-j-preflight/execution/authority.ts)
expects the standard weight-`1`, threshold-`1` Entity on both networks. Admission
must verify the agreed board and its chain binding for each Entity.

## Browser and server flow

1. Connect MetaMask and authenticate the EOA with
   [Sign-In with Ethereum](https://eips.ethereum.org/EIPS/eip-4361) when a session
   is needed. Resolve the existing hosted Runtime and its two Entity bindings.
   The Runtime establishes both bilateral Accounts with Hub and checks the
   source USDC balance, native gas on both networks, and operator readiness.
2. Resume the existing authorized `runId` or obtain authorization for a new run
   when the prior one has settled. The authorization binds both identities,
   expected calls, nonce slots, limits, and expiry. Runtime checks the executable
   MM quote, signed Hub tariff, and target backing. Show the exact source amount,
   recipient, gas, expiry, expected payout, and payout floor for user confirmation.
3. Runtime prepares the exact signing requests. The browser checks the connected
   EOA and the operation against the approved terms, then opens MetaMask on
   explicit user action. The source EVM steps are
   `approve` for 1 USDC, wallet-to-reserve deposit (E2R), and reserve-to-collateral
   funding (R2C). The Runtime advances when authenticated J observation and the
   required Account commitments establish the source position.
4. Recheck terms and submit the signed Cross-J intent through canonical Runtime
   admission and authenticated XLN transport. Both Account legs must settle with
   zero remainder before target cover. Hub signs the Arbitrum cover under its own
   grant and funds it from its own reserve.
5. Reconcile cover in the user Runtime, agree the target settlement, and have
   MetaMask sign the withdrawal (C2R with R2E continuation) to the same EOA. Show
   the actual transfer amount and explorer reference after chain and Account
   evidence agree.

Use existing [external wallet snapshots](../../docs/external-wallet-state.md) for
balance and allowance checks. Financial progression uses authenticated J
observations and committed Account evidence.

### Hosted Runtime and reconnect

Start the configured user's Runtime and its two watchers with the backend.
For a new wallet, start observation after establishing its Entity bindings.
Keep watching while the browser is closed, while MetaMask is pending, and after
completed transfers. One server process owns the original user WAL at a time.
A replacement process acquires exclusive ownership before restoring that store.

Store authenticated observations through `observeJRange` in the existing WAL.
Prepare each exact J range and Entity signing context outside the Runtime writer
so the next verified range can be recorded while the wallet is pending. Entity
balances advance through canonical certification and admission. The browser can
show network confirmation and waiting for XLN certification as separate states.
[Background scanning decision](issues/02-hosted-user-runtime-availability.md#answer).

On each reconnect, authenticate or reuse the valid EOA session. Read a single
committed view of both legs, the saved step, and the next eligible action for the
original `runId`. For the testnet PoC, the browser trusts the authenticated
Runtime view of Account state and J observation. Use Runtime ticks to refresh
the view. Reject stale responses and reconcile a regressed height or conflicting
frame hash before signing.
When a second tab has already committed the exact action, return its recorded
progress. Revalidate a pending response against its signed payload and owning
round or nonce. Additional blocks leave the original verified range eligible
while its canonical contents and Entity round still match.
[Trust decision](issues/01-browser-trust-in-hosted-state.md#answer),
[reconnect decision](issues/03-reconnect-and-sign-the-same-run.md#answer).

### Hosted command sign-in and return

A hosted user daemon enables `/api/hosted-wallet` with
`XLN_HOSTED_WALLET_ORIGIN`, `XLN_HOSTED_WALLET_EOA`, and
`XLN_HOSTED_WALLET_RUN_ID`. The origin is the exact browser origin, using HTTPS
or HTTP on loopback. The daemon resolves the configured wallet's lazy Entity
boards and their stacks from committed Runtime state.

1. POST `/challenge` with `chainId`. Sign the returned ERC-4361 message with
   MetaMask `personal_sign`, then POST `/login` with `nonce` and `signature`.
   The server consumes the challenge and sets an HTTP-only session cookie.
   GET `/session` resumes the same Runtime, wallet binding and run.
2. POST `/command/prepare` with `entityId`, `targetEntityId`, `tokenId`, and
   `creditAmount` as a decimal string in atomic units. Match the returned
   command to the requested operation and sign the returned `typedData` with
   `eth_signTypedData_v4`. Entity commands use the Runtime's tagged JSON for
   BigInt fields.
3. POST `/command/verify` with the same fields, `digest` and the wallet
   `signature`. Runtime revalidates the prepared command against the current
   board, stack and command nonce. The production proposer returns the
   signed command, unsigned Entity frame and its ordered signature manifest.
   Each entry includes its digest and the exact wallet `typedData` when
   available. `awaitingFrameSignatures` means every entry has a wallet
   request. `frameSigningUnavailable` identifies an incomplete manifest
   through entries with `typedData: null`. The first `openAccount` frame
   requests Entity frame, Account frame, dispute and
   [Entity profile](issues/07-metamask-eip712-xln-signatures.md#accepted-entity-profile-certificate)
   signatures.
   Preparing the frame leaves the Runtime WAL and outbox unchanged.
4. POST `/command/commit` with `entityId`, the command `digest`, `frameHash`,
   and the wallet `signatures` in manifest order. The Runtime checks the
   prepared frame's parent, the current board, each signature, and the
   counterparty route, then applies the certified proposal through Entity
   admission. A `committed` response identifies the Entity frame and its
   Runtime WAL height. The Account proposal is recorded in the outbox at
   commit and delivered separately. Exact retries of committed packets to
   `/command/commit` and `/ack/commit` return the original receipt from the
   retained WAL after the wallet signs in again. The retry checks the
   wallet's Entity and stack, operation digest, frame hash, and exact
   ordered signatures through a read-only WAL lookup.
5. POST `/route/prepare` with `entityId`. For `awaitingRouteSignature`,
   sign the supplied `EntityRuntimeRoute` data with MetaMask and POST
   `/route/publish` with `entityId`, `digest` and `signature`. The current
   proposer certifies the exact profile and Runtime route. The Runtime
   stores the signed profile in its existing gossip database and announces
   it through its authenticated transport. An unchanged certified route
   returns `routeSigned` and can be announced again after restart.

### External XLN signatures

Prepare wallet requests outside the deterministic transition. On return, the
Runtime recomputes the expected digest and checks signer, chain/stack, Entity,
board, message purpose, and exact operation against the current state. An
AccountFrame signature and its ACK bind the exact applicable frame. An on-chain
batch Hanko binds the exact batch and Entity nonce. Reproduce domain separation,
nonce and deadline checks, and the current authority checks at every verifier.
Reject stale or expired requests at admission. The accepted external signature
and its exact signed payload are replay evidence. Recovery of a committed
operation reuses the recorded signature.

Use the shared `AccountFrameCertificate` EIP-712 type for proposal, ACK, and
Board Hanko refresh. The signature certifies Account state, and canonical
admission checks the message's role and exact frame against the live Account.
[Accepted Account format](issues/07-metamask-eip712-xln-signatures.md#accepted-account-certificate).

Keep `processBatch(bytes,bytes,uint256)` for the PoC. Encode its first argument
as `abi.encode(entityId, batch)` and sign an EIP-712 `DepositoryBatch` that binds
the Entity, its nonce, and the hash of those exact bytes. The updated Depository
verifies that Hanko authorizes the Entity inside the batch before executing it.
[Accepted batch format](issues/07-metamask-eip712-xln-signatures.md#accepted-depository-batch-format).

Cover every user financial proof required by the journey, including J-prefix
certification, Entity frames, and cooperative settlement. The AccountFrame
proposal, ACK, and on-chain batch Hanko are the first verification vectors.

The current [Runtime signature path](../../core/account/crypto.ts) signs protocol
digests with a locally available financial key. The [Depository](../../jurisdictions/contracts/Depository.sol)
checks the Hanko over the expected batch digest and has an immutable EntityProvider
binding. Prove that the selected EIP-712 scheme verifies on the owning TypeScript
and Solidity paths. Compatibility with the existing testnet deployments is a
verification outcome. A required Fresh Stack Deployment follows the repository's
deployment and authorization rules.

The [local signature prototype](signature-prototype/readme.md) confirmed that
MetaMask signs all three candidate EIP-712 messages. The current Account
proposal and ACK admission and the current Depository reject those signatures
over their canonical digests. Raw-digest controls reached both Account commits
and an actual Depository batch receipt. [Task 07](issues/07-metamask-eip712-xln-signatures.md)
tracks implementation and verification of the accepted formats.

The current [relay handshake](../../core/network/p2p/auth/hello-auth.ts) recovers
the Runtime ID from the transport signature, and the wallet approval record
requires the payer to match that Runtime ID. Prove the binding among the Runtime,
MetaMask EOA, and technical key before enabling signing. Verify that stale,
replayed, or substituted transport proofs cannot authorize financial input.

### Publication and recovery

Follow the [Runtime WAL rules](../../docs/wal.md#9-runtime-frames-and-outbox).
Bind each attempt to the active `runId`, chain, payer, nonce, exact call and fee
bounds before the browser requests `eth_sendTransaction` from MetaMask. The
selected XLN RPC gateway receives `eth_sendRawTransaction` with the signed
bytes, validates the original attempt and supplies them to the hosted user
Runtime. Runtime commits the exact bytes and hash before the
server-only publisher can send them to the configured upstream RPC. An
`approve` uses its committed approval record. A J batch uses its committed
outbox attempt. Return the hash to the wallet when upstream accepts it or
already knows it. [Publication decision](issues/04-wal-before-metamask-publication.md#answer).

Use the existing [wallet approval record](../../core/runtime/j-submit/evm/wallet-approval.ts),
[WAL commit confirmation](../../core/runtime/mempool/input-completion.ts), and
[J transaction preparation](../../core/runtime/j-submit/preparation-driver.ts)
as integration points. Use the signed fee fields within the approved limits.
An authorized retry uses the same committed bytes and hash.

- Before the WAL commit, the gateway holds publication. If the commit or RPC
  response is uncertain, use committed state and the original hash or verified
  nonce before offering another signature. Hold the affected step on a conflict.
- After browser or server interruption, resume the same `runId` and reuse each
  accepted signature. After server restart, the last committed status can be
  shown during catch-up. Accept an exact recovery signature for a verified J
  observation while new spending waits for readiness and reconciliation.
- Expired authority permits status inspection and requires independent
  authorization for further spending. The accepted deposit stays attached to
  the original run. [Recovery boundary](issues/05-availability-of-recovery-evidence.md#answer).

## Verification and acceptance

1. **First technical proof.** Use a real MetaMask `approve` request in the pinned
   extension. Trace signed RPC ingress, server WAL commit, and upstream
   publication. Interrupt before commit, after commit before publication, and
   after upstream acceptance before reply. Verify zero upstream sends before
   commit and recovery of the same signed bytes and hash afterward. Confirm the
   [selected RPC](https://support.metamask.com/configure/networks/how-to-add-a-custom-network-rpc)
   publication path on both networks with real wallet traffic.
2. **Signature proof.** Use MetaMask for an AccountFrame proposal and ACK and an
   on-chain batch Hanko under [EIP-712](https://eips.ethereum.org/EIPS/eip-712).
   Verify the proofs at their owning TS and Solidity boundaries. Show rejection
   for a different chain, Entity, signer, frame, batch, nonce, or expired authority
   where applicable. Verify same-address control for both distinct Entity IDs.
3. **Public acceptance.** Complete one authorized browser run. Close the tab
   after E2R submission. Verify that the server commits authenticated
   observations beyond the deposit block while XLN awaits the user signature.
   After the deposit is credited to the reserve in the WAL, close the tab again
   before signing R2C. Reopen from a fresh profile with the same EOA and finish
   the same `runId`. Show the browser using the hosted view throughout, with
   zero browser-side XLN J catch-up work. Retain exactly one 1-USDC
   deposit and the five successful receipts for `approve`, E2R, R2C, cover, and
   withdrawal with the current payers. Verify both certified Account closes,
   zero remainder, zero open Pulls, zero pending Account ACKs, and the exact
   ERC-20 withdrawal and matching recipient balance increase of at least
   0.850000 USDC on Arbitrum Sepolia. Count the MetaMask windows seen.
4. **Recovery latency.** In each of five warm reopens of the same paused run
   with a valid session and current server watchers, measure from page
   navigation. Require up to **2 seconds** to render the original committed
   status and up to **5 seconds** before the next eligible MetaMask request can
   open. In a fresh profile, also measure from completion of SIWE. Report
   setup, login, wallet interaction, and chain confirmation separately.
   Restart or replace the server on the original storage while a signature is
   pending, using a **60-second** stop for the controlled case. Record the
   saved and confirmed heights, WAL replay time, and catch-up time per chain,
   plus readiness for recovery signatures and for new spending. Measure cold
   timings and require correct recovery and publication ordering.
   [Acceptance decision](issues/06-recovery-acceptance-and-latency.md#answer).

Apply the owning verification profile and financial authorization rules in
[AGENTS.md](../../AGENTS.md#verification-scope). Record the public execution
candidate SHA, pinned wallet and browser versions, configured RPC bindings, WAL
frames, receipt hashes, signed evidence, and latency marks.
