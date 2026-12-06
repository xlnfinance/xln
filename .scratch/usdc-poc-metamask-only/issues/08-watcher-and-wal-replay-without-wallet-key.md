# Keep the hosted watcher and WAL replay running without the wallet key

Type: implementation
Category: enhancement
Completed: yes
Status: ready-for-agent
Blocked by: 07

## Context

The [closed-browser Anvil probe](../watcher-prototype/readme.md#observed-result)
reproduced `MISSING_SIGNER_KEY` at two boundaries. The stock watcher tried to
sign a J-prefix attestation before admitting the verified deposit observation.
When replay crossed a previously certified Entity frame, it entered the local
signing path before the watcher started.

With observation intake driven separately in the probe, the original Runtime
persisted two verified pages and replayed them without the wallet key. The
durable scan reached block `33` while Entity certification stayed at `28`.
The original 1 USDC deposit at block `30` credited once after the fixture
supplied a native test signature.

## Scope

Apply the [approved watcher and restart design](02-hosted-user-runtime-availability.md#answer)
to the canonical hosted Runtime for an already established Entity. Keep
authenticated `observeJRange` intake active while certification waits for the
wallet. Reconstruct the pending action from committed history. Replay accepted
Entity frames using their recorded signing evidence. One process owns the
original WAL at a time.

Observation intake can be implemented and verified independently. Acceptance
of restored J-prefix and Entity certification depends on the external-signature
protocol decision in [task 07](07-metamask-eip712-xln-signatures.md). This ticket
covers the J-prefix and Entity signing evidence required by this recovery path.

## Acceptance criteria

- With the browser closed and the wallet key absent from the host, the
  production watcher verifies and commits the deposit page and a later page via
  `observeJRange`. The committed scan height advances past the deposit. Entity
  finality and reserve credit wait for valid certification.
- After a server restart, the replacement opens the same WAL without the
  wallet key. Replay reproduces the pending observation and also crosses a
  signed Entity frame after the selected checkpoint using the recorded signing
  evidence. The R/E/A roots and ordered event, effect, and outbox digests match
  the original recording per frame.
- Reconnect returns the original `runId`, the committed scan and certified
  heights, and the original pending signature request. Its admissibility is
  checked against the exact J range, chain and stack, Entity, signer, round,
  and parent. A newer scan leaves a still-canonical request eligible. A stale
  round or reorg rejects the affected request through canonical admission.
- Valid wallet authorization resumes the original range and credits exactly
  1 USDC once. A duplicate authorization returns the recorded progress. An
  eligible recovery signature remains available while new spending is fenced.
- A focused local Anvil regression exercises the production watcher and the
  original WAL across browser closure, restart while awaiting a signature,
  and replay after certified credit. It records both heights, the credited
  amount, and the replay result.

## Comments

### Hosted J-prefix signing requests

The authenticated prepare endpoint derives the `XLN` version `1` domain
from the verified Entity binding's chain and Depository.

```solidity
JPrefixAttestation(bytes32 entityId,address validatorId,uint256 targetEntityHeight,uint256 baseHeight,uint256 scannedThroughHeight,bytes32 attestationHash)
JEventRange(bytes32 entityId,address proposer,uint256 baseHeight,uint256 scannedThroughHeight,bytes32 rangeDigest)
```

`attestationHash` commits the full validator attestation, including the
parent frame, authenticated headers and exact blocks. `rangeDigest` commits
the proposer and J range, including the tip and event roots. The enclosing
certificate supplies the Entity round and parent for `j_event`. The hosted
board's sole validator determines the candidate range and its completed
certificate consumes that round.

The Runtime writer revalidates the signed vote against committed history
after applying incoming observations or rewinds. Its vote-only phase is
recorded in WAL. `j-prefix/j-event/verify` checks the range, proposer, round
and parent before canonical Entity frame preparation. The commit path
recovers the original receipt by Entity, operation digest, frame hash and
exact signatures. Native and hosted paths use the same typed digests for
these proofs. Testnet records with raw-digest signatures require regeneration.

### Acceptance evidence

| Criterion                           | Verified result                                                                                                                                                                                                                                                                      |
| ----------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------ |
| Observation with the browser closed | The [RPC watcher](../watcher-prototype/readme.md#hosted-observation-via-the-rpc-watcher) wrote WAL `6–7`. Authenticated scan height reached `33` while certified height stayed at `28`.                                                                                              |
| Restart and pending request         | The [restored J-prefix request](../watcher-prototype/readme.md#pending-j-prefix-after-restart) retained its run ID, both heights and exact payload. The [MetaMask probe](../watcher-prototype/readme.md#sign-the-restored-j-prefix-and-j-event) rejected 15 signature substitutions. |
| Replay and one credit               | The [certified deposit run](../watcher-prototype/readme.md#commit-and-replay-the-metamask-certified-deposit) credited 1 USDC once and returned the same receipt on retry. Replay of WAL `6–9` matched every frame with 1 and 4 workers. The deposit at block `31` remained pending.  |
| Reorg                               | The [replacement-block run](../watcher-prototype/readme.md#reorg-after-signing-the-entity-frame) rejected all three stale proofs with `409` and added zero WAL frames for them. The replacement vote committed at WAL `11`.                                                          |
| Server startup and spending fence   | The [hosted HTTP restart](../watcher-prototype/readme.md#hosted-http-restart-with-the-j-catch-up-barrier) kept recovery available and rejected fresh E2R with `503` during the wallet wait. The deposit credited once at WAL `10`. E2R preparation then returned `200`.              |

The observation and request-restore suites passed 142 and 130 focused tests,
respectively. The hosted startup candidate passed 300 focused tests and all
41 `bun run check` gates. A wider native backlog run stopped at Entity
registration with `J_WATCHER_DRAIN_STALLED` and both cursors at `0`. The
native batch crash control recorded the same stall with target block `23`.
