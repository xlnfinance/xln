# Review packet: TS == Solidity dispute differential (base `e426837e6`)

Base: `e426837e6` (`origin/main`).
No Solidity contracts (`jurisdictions/solidity/**/*.sol`), `frozen-core.json`, or TS protocol code were modified.

## Findings

**No TS != Solidity divergence found.** 107 tests ran on `e426837e6`: 79 Hardhat tests against compiled `Depository` / `Court` / `EntityRegistry` / `HankoVerifier` / `ClauseEvaluator`, plus 28 pure-TS property tests. Every tested TS accept/reject verdict and payout matched the chain verdict.

Known intentional asymmetries documented in source, **not exercised** here (see Gaps):

- ERC-1271 member signatures. TS rejects them (`core/hanko/claims.ts:236`). The chain accepts bounded member signatures (`HankoVerifier.sol:32-35`, `Court.sol` / `HankoVerifier.sol`).
- The previous-board grace window. TS mirrors it via `allowPreviousBoard` (`core/hanko/signing.ts:759-777`); on chain it lives inside `_disputeStart` (`Court.sol:1704-1736`).

### Alignment with `e426837e6`

- `bd90577a2`: `JBatch.settlements[].forgiveDebts` replaces `forgiveDebtsInTokenIds`.
- `c66430809` / `51fffb6b5`: `Depository.processBatch(entityId, encodedBatch, hankoData, nonce)` with renamed `Court`, `EntityRegistry`, and `ClauseEvaluator`.
- `d16cd1bd9`: selected-counter finalization enforces `nonStarterGrace` (`Court.sol:659,665,787-802`; `core/entity/tx/handlers/dispute/finalize.ts:77-105`), so when `fixture.left` starts a dispute and `fixture.right` has a selected counter-proof (`RESPONSE = { left: 40, right: 60 }`), starter finalization awaits `T + 60` (`E2` at `T-2`, `T`, and `T+59`; `accepted` at `T+60`). Account B retains unilateral timeout finalization at `T`.
- Complementary multi-token / reserve / prior-FIFO-debt entitlement parity already on `e426837e6`: `jurisdictions/test/dispute/DisputeEntitlementParity.test.ts` (not part of this PR diff).

### Side finding (documentation only, not modified)

`core/hanko/signing.ts:759-767` comments still reference removed `Account.sol:1063`, `Account.sol:894`, and `Account.sol:790`. On `e426837e6` the corresponding anchors are `Court.sol:1704-1736` (previous-board grace), `Court.sol:1530` (cooperative settlement `verifyCurrentHankoSignature`), and `Court.sol:1255` (C2R `verifyCurrentHankoSignature`).

## Parity matrix

Mode: `differential` means production TS and live EVM ran on the same neutral vector, and the test asserted that their verdicts and values are equal. `evm-only` means a chain rule that has no exported TS judge. `ts-only` means a property over production TS outputs.

### P: payout (`jurisdictions/test/dispute/differential/DeriveDeltaPayoutParity.test.ts`)

| # | Vector set | TS side | Chain side | Mode | Result |
|---|---|---|---|---|---|
| P1 | 19 `DELTA_VECTORS` (`core/__tests__/security/dispute/parity/parity-vectors.ts:35-55`) × {LEFT, RIGHT} starter | `deriveDelta` `core/account/utils.ts:138`, `buildAccountProofBody` `core/protocol/dispute/proof-builder.ts:555`, `createDisputeProofHashWithNonce` `:671` | `processBatch` `Depository.sol:359` → `_disputeStart` `Court.sol:1665`; finalize at `disputeTimeout` → `prepareDisputeFinalization` `Court.sol:581` → `_applyAccountDelta` `Depository.sol:969` | differential | 38/38 equal `{leftReserve, rightReserve, leftDebt, rightDebt, collateral=0}` |
| P2 | Credit limits 7 / 2^200 vs 0 over all 19 vectors | `deriveDelta` payout fields invariant | n/a | ts-only | 1/1 |

### L: lifecycle (`jurisdictions/test/dispute/differential/DisputeLifecycleParity.test.ts`)

| # | Case | TS judge | Chain rule | Mode | Observed TS / chain |
|---|---|---|---|---|---|
| L1 | start: timeout = start + left + right response | — | `Court.sol:1769-1770` | evm-only | 100 s (40 + 60) |
| L2 | starter counters own dispute | — (`core/entity/tx/j-events.ts`) | `Court.sol:1410` E2 | evm-only | E2 |
| L3 | equal-initial-nonce RIGHT counter vs RIGHT initial | — | `Court.sol:1416` E2 | evm-only | E2 |
| L4 | counter signed by submitter / over wrong nonce | — | `Court.sol:1427` E4 | evm-only | E4, E4 |
| L5 | `COUNTER_SEQUENCE` (8 steps, `parity-vectors.ts:71-80`) | `batchAddCounterDispute` `core/jurisdiction/machine/batch/index.ts:846` | `_registerCounterDispute` `Court.sol:1388` | differential | Matches on all 8 verdicts & selected `(nonce, proposerIsLeft, bodyHash)` (`:1402-1408` E9 initial, `:1434` E2 role, `:1431` E2 nonce, `:1437` E9 conflict) |
| L6 | finality freezes trading | `canProcessAccountTxForDisputeStatus` `core/account/consensus/dispute/policy.ts:92` | `_settleDiffs` while `disputeHash != 0`: `Court.sol:1493` E6 | differential | false (disputed, dispute_preparing) / E6 |
| L7 | strict `< deadline` registration | — | `Court.sol:1400` | evm-only | counter n4 at T-1 applied; n5 at T E2 |
| L8 | starter selected-counter finalize at T-2 | `classifyFinalizationChainTimeGate` `core/jurisdiction/adapter/rpc/write/rpc-submission.ts:94` | `Court.sol:659,665` E2 | differential | AWAITING_CHAIN_TIME / E2 |
| L9 | starter selected-counter finalize at T and T+nonStarterGrace-1 (`T+59`) | `classifyFinalizationChainTimeGate` + `resolveFinalizeSubmitNotBefore` `core/entity/tx/handlers/dispute/finalize.ts:77-105` | `Court.sol:659,665,787-802` E2 | differential | AWAITING_CHAIN_TIME / E2 at both `T` and `T+59` |
| L10 | starter selected-counter finalize at `T+nonStarterGrace` (`T+60`) | same | `Court.sol:659,665`, `_applyAccountDelta` `Depository.sol:969` | differential | gate null / accepted; payout == `deriveDelta(counter body b)` ≠ initial |
| L11 | post-finality settlement nonce | `getNextSettlementNonce` `core/protocol/settlement/operations.ts:51` | `Court.sol:1512` E2, `Depository.sol:862-864` | differential | next-1 E2; next accepted; chain nonce == next (`ACCOUNT_NONCE_EPOCH_BITS = 40` at `Types.sol:35` not directly asserted) |
| L12 | post-finality re-start | `getDisputeHankoRequirementError` `core/account/consensus/dispute/hanko.ts:232` | `Court.sol:1685` E2 | differential | ALREADY_FINALIZED / E2 at jNonce; undefined / accepted at jNonce+1 |
| L13 | identity mismatch × 3 (account B) at T | `classifyFinalizationChainTimeGate` | `Court.sol:619` (initialNonce E2), `:620` (body E9), `:621` (startedByLeft E9) | differential | CHAIN_IDENTITY_MISMATCH / E2, E9, E9 |
| L14 | unilateral starter timeout finalize at T-1 / T (account B) | `classifyFinalizationChainTimeGate` | `Court.sol:721-736` | differential | AWAITING / E2; null / accepted, payout == `deriveDelta(initial)`, nonce consumed |

### H: Hanko (`jurisdictions/test/dispute/differential/HankoVerdictParity.test.ts`)

The disputeStart cases (H1) use a lazy 2-of-3 quorum counterentity.

| # | Case | TS judge | Chain judge | Mode | Observed TS / chain |
|---|---|---|---|---|---|
| H1a | valid-quorum-2-of-3 | `validateCounterpartyDisputeHanko` `core/account/consensus/dispute/hanko.ts:114` → `verifyHankoForHash` `core/hanko/signing.ts:661` | `_disputeStart` `Court.sol:1695-1736` → `EntityRegistry.verifyHankoSignature` `EntityRegistry.sol:818` | differential | valid / accepted |
| H1b | insufficient-quorum-1-of-2-of-3 | same | same | differential | HANKO_INVALID (QUORUM_INSUFFICIENT) / E4 |
| H1c | forged-signer | same | same | differential | HANKO_INVALID (BOARD_AUTHORITY_INVALID) / E4 |
| H1d | wrong-entity: starter self-signed | same | same | differential | HANKO_INVALID (TARGET_MISMATCH) / E4 |
| H1e | wrong-chain-domain (`chainId+1`) | same | `_disputeProofHankoHash` `Court.sol:531` | differential | HASH_MISMATCH / E4 |
| H1f | wrong-depository-domain | same | same (`address(this)`) | differential | HASH_MISMATCH / E4 |
| H1g | wrong-proposer-side | same | same | differential | HASH_MISMATCH / E4 |
| H1h | wrong-proof-body | same | same | differential | HASH_MISMATCH / E4 |
| H2a | valid 1-of-1 / 2-of-3 / 3-of-3 | `verifyCanonicalHanko` `core/hanko/claims.ts:203` | `HankoVerifier.verify` `HankoVerifier.sol:71` via `EntityRegistry.verifyHankoSignature` | differential | accept / accept ×3 |
| H2b | insufficient-quorum | same | `HankoVerifier.sol:122` | differential | QUORUM_INSUFFICIENT / success=false |
| H2c | forged-signature | same | `_boardMatches` `HankoVerifier.sol:119,346` | differential | BOARD_AUTHORITY_INVALID / success=false |
| H2d | wrong-digest | same | same | differential | BOARD_AUTHORITY_INVALID / success=false |
| H2e | wrong-target-claim | same | caller entity check (`HankoVerifier.sol:82`) | differential | TARGET_MISMATCH / entity-mismatch |
| H2f | high-s (malleated twin) | codec `SIGNATURE_NON_CANONICAL` | `HankoVerifier.sol` canonical ECDSA | differential | reject / success=false |
| H2g | unused-extra-signature | `UNUSED_SIGNATURE` | `HankoVerifier.sol:383` revert | differential | reject / UnusedHankoSignature |
| H2h | placeholder-equals-signer | `NON_CANONICAL_PLACEHOLDER_SIGNER` | `HankoVerifier.sol:266,299` revert | differential | reject / NonCanonicalHankoPlaceholder |
| H2i | threshold-exceeds-board-power | `core/hanko/claims.ts:160` | `HankoVerifier.sol:122` | differential | reject / success=false |
| H2j | duplicate-signer | codec `DUPLICATE_SIGNER` | `HankoVerifier.sol:262` revert | differential | reject / DuplicateHankoSigner |

### T: pure-TS properties (`core/__tests__/security/dispute/parity/dispute-parity-adversarial.test.ts`)

| # | Property | Functions | Tests |
|---|---|---|---|
| T1 | For each of the 19 vectors: left/right perspective symmetry; `left.outCollateral + right.outCollateral == collateral`; debt on at most one side | `deriveDelta` | 19 |
| T2 | `chainId`, `depository`, `nonce`, `proposerIsLeft`, `body`, `watchSeed`, and `account` change the digest; account key ignores orientation | `createDisputeProofHashWithNonce`, `computeAccountKey` | 1 |
| T3 | Over all 12×12 ordered counter pairs: rank never drops, rejections leave batch unchanged, fresher wins, replay is idempotent | `batchAddCounterDispute` | 1 |
| T4 | Counter naming another initial proof is rejected (144 pairs) | `batchAddCounterDispute` | 1 |
| T5 | `COUNTER_SEQUENCE` ends on the chain-selected tuple (L5) | `batchAddCounterDispute` | 1 |
| T6 | Witness nonce ≤ jNonce is ALREADY_FINALIZED, jNonce+1 is not; regression and reuse | `getDisputeHankoRequirementError` | 2 |
| T7 | Next settlement nonce > max(jNonce, own, peer); `MAX_SAFE_INTEGER - 1` throws `AccountNonceExhaustedError` | `getNextSettlementNonce` | 2 |
| T8 | Every non-active status freezes Account txs | `canProcessAccountTxForDisputeStatus` | 1 |

## Commands and observed counts on `e426837e6`

```sh
cd jurisdictions && bunx hardhat test test/dispute/differential/*.test.ts  # 79 passing (0 failing, 4s)
bun test core/__tests__/security/dispute/parity/                             # 28 pass, 0 fail, 796 expect() calls (434ms)
```

Static checks executed cleanly (`exit 0`) on `e426837e6` plus the ported harness:
- `bun run lint` (`ESLINT_RATCHET_OK semantic=0 debt=286`)
- `bun run check:unsafe-types` (`UNSAFE_TYPES_OK files=1212 explicitAny=0 doubleAssertions=0 suppressions=0 nonNullAssertions=590`)
- `bun run check:folder-width` (`FOLDER_WIDTH_OK max=10/10`)
- `bun run check:unused-surface` (`UNUSED_SURFACE_OK runtimeDebt=0 externalRuntime=62 nonRuntimeDebt=0 new=0 stale=0`)
- `bun run check:english-source` (`ENGLISH_SOURCE_OK checked=7218 multilingualAllowlist=11`)
- `bun run check:production-function-size` (`PRODUCTION_FUNCTION_SIZE_OK files=1212 maxFile=3000 over150=0/0`)
- `bun run check:state-machine-size` (`STATE_MACHINE_SIZE_OK files=500 maxFile=3000 over100=0/0 over150=0/0`)
- `bun run check:runtime-types:ts7` (`exit 0`)
- `bun run frozen-core:check` (`FROZEN CORE UNCHANGED root 0x4eccf4492e5d085b24162f86d327e003c36b7e2a90ad527db1653fde391946a7`)
- `git diff --check` (`exit 0`)

## Gaps (not covered, not claimed)

- No Solidity or TS mutation sweep was re-executed in this PR on `e426837e6`.
- Private TS helpers without exported judges (`nextAccountNonceEpoch` `core/entity/tx/j-events.ts:125`, `resolveFinalizeSubmitNotBefore` `core/entity/tx/handlers/dispute/finalize.ts:77`, `resolveCounterProofCandidate` `core/entity/tx/handlers/dispute/finalize-proof.ts:65`, `encodeDisputeHash` `core/node/watchtower/action.ts:573`, `counterSubmissionIsMoot` `core/node/watchtower/action.ts:893`) are covered indirectly via chain/integration paths.
- Watchtower last-resort entry (`Court.sol:1322-1375`, `registerWatchtowerCounterDispute`) is covered by the Watchtower suite rather than this differential packet.
- Hanko surfaces not exercised: registered entities in `EntityRegistry`, board rotation / previous-board grace (`Court.sol:1704-1736`), ERC-1271 `memberSignatures`, nested multi-claim Hankos, and 65-byte compact outer batch Hankos (`prepareSignedBatch`).
- Single-token bilateral proofs only in this packet (see `jurisdictions/test/dispute/DisputeEntitlementParity.test.ts` on `e426837e6` for multi-token proofs, pre-existing reserves/debt shortfalls, and prior FIFO debt sweeping).
- Cooperative finalization (`cooperative: true`) and pull-reveal timing (`Court.sol:729-736`).
