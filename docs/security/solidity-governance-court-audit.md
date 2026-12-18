# Solidity & FinTS Governance/Court Security Audit

Date: 2026-12-19
Scope: All production Solidity files under `jurisdictions/solidity/`, `jurisdictions/scripts/compile-tron.cjs`, `prepare-tron-graph.cjs`, `deploy-chain-matrix.cjs`, `hardhat.config.ts`, `foundry.toml`, `core/jurisdiction/adapter/stack-manager/artifacts.ts`, `core/scripts/checks/contracts/check-contract-governance-scan.ts`, and existing Foundry/Halmos suites. Read-only audit; zero contracts modified in the v1 testnet release candidate.

> Deployment gate note: `artifacts.ts:19-20` enforces `EIP170_BYTES = 24_576` minus `MIN_RUNTIME_MARGIN = 500`, so the effective soft release gate is **24,076 B**. `build-tron/` and `artifacts/solidity/` currently have identical byte lengths.

## 1. Runtime Bytecode Headroom

| Contract | Runtime Bytes | Hard EIP-170 (`24,576`) | Soft Gate (`24,076`) | Initcode Bytes |
|---|---:|---:|---:|---:|
| `EntityRegistry` | 23,965 B | 611 B | **111 B** | 28,727 B |
| `Depository` | 23,933 B | 643 B | **143 B** | 24,447 B |
| `Court` | 23,907 B | 669 B | **169 B** | 23,939 B |
| `ClauseEvaluator` | 8,573 B | 16,003 B | 15,503 B | 8,599 B |
| `HankoVerifier` | 8,345 B | 16,231 B | 15,731 B | 8,375 B |
| `DepositoryOps` | 7,318 B | 17,258 B | 16,758 B | 7,350 B |
| `HankoCodec` | 4,360 B | 20,216 B | 19,716 B | 4,386 B |
| `HashLadderRegistry` | 1,266 B | 23,310 B | 22,810 B | 1,298 B |

Opcode scan (`build-tron` and `artifacts` identical today):
- `EntityRegistry`: `PUSH0=178`, `MCOPY=1`
- `Depository`: `PUSH0=12`, `MCOPY=0`
- `Court`: `PUSH0=571`, `MCOPY=3`
- `ClauseEvaluator`: `PUSH0=112`, `MCOPY=1`
- `HankoVerifier`: `PUSH0=156`, `MCOPY=1`
- `DepositoryOps`: `PUSH0=79`, `MCOPY=2`
- `TLOAD`, `TSTORE`, `CLZ`, `BLOBHASH`, `BLOBBASEFEE`, `SELFDESTRUCT`: all `0`.

## 2. Verified Findings

### CRITICAL — Retired-Board 7-Day Grace Global Reserve Drain & `2^511` Debt
- **Locations:** `Court.sol:1702-1825` (`_disputeStart`), `Court.sol:552-574` (`verifyDisputeProofHanko`), `Court.sol:1455-1464` (`_registerCounterDisputeValidated`), `Court.sol:690-710` (`prepareDisputeFinalization`, `params.sig.length > 0`), `Depository.sol:524-578` (`_processBatch`), `Depository.sol:896-939` (`_applyAccountDelta` / `_settleShortfall`).
- **Mechanism:**
  - `verifyHankoSignature` accepts `previousBoardHash` and `previousBoardHash2` for `BOARD_GRACE_PERIOD = 7 days` (`EntityRegistry.sol:127, 708-712`).
  - `_disputeStart` accepts virgin accounts (`nonce == 0`, zero collateral), throwaway EOAs, `leftResponseSeconds = rightResponseSeconds = 0` (`timeout = block.timestamp`), and `ProofBody.offdeltas` typed as `Int512[]` (`Types.sol:190`).
  - `_processBatch` executes `disputeStarts -> counterDisputes -> disputeFinalizations -> reserveToExternalToken` atomically in one transaction.
  - `_settleShortfall` drains 100% of `_spendableReserve(V, tokenId)` across up to `128` tokens and books up to **`2^511` permanent `Debt` per token** (not merely `2^255`).
  - The same retired-board acceptance reaches `_registerCounterDisputeValidated` and `prepareDisputeFinalization` (`params.sig.length > 0`, which skips timeout entirely!).
- **Why `responseSeconds >= 1 day` or `nonce > 0` alone fails:**
  - Counter-disputing requires a Hanko from `params.counterentity` (the throwaway EOA), and choosing `nonce = JS_SAFE_NONCE_MAX - 1` prevents any higher live nonce anyway.
  - Any colluding historical zero-collateral partner (`nonce > 0, col == 0`) still drains 100% of global reserves and books `2^511` Debt.
- **Canonical Fix (`retiredBoardMask` + Recourse Policy):**
  - Pack `uint8 retiredBoardMask` in `AccountInfo` Slot 3 (beside `disputeInitialProposerIsLeft`, 0 extra storage slots; verify `eth_getProof` anchors first).
  - Switch all 3 inner dispute proof verification sites to `verifyHankoWithExpiry`; set bit `0` (left) or bit `1` (right) when a retired board authenticates an inner proof; include `retiredBoardMask` in `_encodeDisputeHash` (4 sites), return from `prepareDisputeFinalization`, and clear on finalize.
  - Move `_applyAccountDelta` / `_settleShortfall` into `DepositoryOps` (16,758 B free) to stay below `24,076 B`.
  - **Owner policy fork:** (a) strict collateral cap when debtor retired bit is set (eliminates global drain & `2^511` debt, lets board rotation evade unsecured credit), vs (b) collateral cap plus mandatory `boardChangeDelay >= 7 days` for hubs offering unsecured credit, vs (c) explicit on-chain bilateral credit cap.

### HIGH — `EntityRegistry` ↔ `Depository` CONTROL Anti-Dilution Bypass
- **Locations:** `EntityRegistry.sol:744-756, 1230-1232, 1361-1386, 1428-1439`, `Depository.sol:316-338, 658-679, 703-714`, `Court.sol:1513-1688`.
- **Mechanism:** `ControlAuthorityRequired()` guards only `entityTreasury(N)`. `releaseControlShares` credits the issuer's own Depository reserve `_reserves[entityId][internalTokenId]`. Depository imposes zero restriction on outbound transfers (`reserveToReserve`, `reserveToExternalToken`, `reserveToCollateral`, or `settlements`), allowing an outgoing Board during `controlDelay` to move CONTROL shares to a sybil and cancel its own removal 1 second later via `sameTierControlCancel` (`block.timestamp - 1`).
- **Canonical Fix:** Gate outbound issuer-own Depository CONTROL share transfers once `_hasExternalCirculatingControl(entityNumber)` is true (single staticcall gated by `GovReserveCheckpoints.isGovShareToken(tokenId)` so non-gov tokens pay zero extra gas).

### HIGH — `AccountCollateral` Governance Deadlock & Denominator Inflation
- **Locations:** `EntityRegistry.sol:1022-1045, 1612-1617`, `Court.sol:1186, 1209-1211`.
- **Mechanism:** `reserveToCollateral` moves CONTROL shares from `_reserves` into `AccountCollateral` without leaving `Depository`. `_requireReserveControlMajority` computes `circulating = TOTAL_CONTROL_SUPPLY - (treasury + ownReserve)`, so collateralized shares remain in `circulating` while returning `0` from `reserveBalanceAt`. >=50% collateralized external CONTROL permanently deadlocks `ProposerType.CONTROL`; issuer self-collateralizing own reserve CONTROL inflates `circulating`.
- **Canonical Fix:** Disallow `reserveToCollateral` on gov share tokens (`if (GovReserveCheckpoints.isGovShareToken(tokenId)) revert E11();`), or track/subtract unvotable collateral from `circulating`.

### MEDIUM — `DIVIDEND` Governance Disenfranchises Depository Reserves, Collateral, ERC-1271 & Lazy Entities
- **Locations:** `EntityRegistry.sol:913-974`.
- **Mechanism:** Voters must be 65-byte EOA sigs or numbered entity treasuries read from ERC-1155 `_dividendCheckpoints`, while external holders' Depository reserves, `AccountCollateral`, ERC-1271 smart wallets, and lazy entities stay in `circulating` with zero voting weight.
- **Canonical Fix:** Unify both share classes behind a single `GovReserveCheckpoints`-based majority helper in `HankoVerifier` (frees bytecode in `EntityRegistry`).

### MEDIUM — NEW-1: `compile-tron.cjs` Hardcodes `evmVersion: 'cancun'` vs `osaka` in Hardhat/Foundry
- **Locations:** `jurisdictions/scripts/compile-tron.cjs:64`, `hardhat.config.ts:40`, `foundry.toml:15`.
- **Mechanism:** Currently `CLZ` count is `0`, so bytecodes match today. Future `solc` emitting `CLZ` (`0x1e`) would silently diverge EVM vs TVM. Downgrading `Court` to `shanghai` would expand 571 `PUSH0`s (+571 B) past the `24,076 B` soft gate.
- **Canonical Fix:** Pin all 3 compilers to the same `evmVersion` and add a post-compile opcode allowlist + EIP-3860 initcode check (`EntityRegistry` is 28,727 B).

### MEDIUM — NEW-2: Gas-Capped `try/catch` Argument Decoding Silently Drops Valid Fills/Secrets
- **Locations:** `ClauseEvaluator.sol:322-328` (`25_000 + encoded.length * 10`), `Court.sol:1074-1078` (`500_000` fixed).
- **Mechanism:** On genuinely valid 64 KiB payloads (especially TVM with dynamic energy multipliers), hitting the fixed subcall gas cap converts OOG into `_emptyArguments()` / `new bytes[](0)` instead of reverting budget failure.
- **Canonical Fix:** Distinguish OOG from ABI decode revert and revert explicitly on decode-budget exhaustion (or remove fixed subcall cap in favor of outer `gasleft()` check).

### MEDIUM — NEW-3: `type(uint256).max` Reveal Deadline Overflows `_starterMinFinalizeTime`
- **Locations:** `Court.sol:796-803`, `ClauseEvaluator.sol:438-441`.
- **Mechanism:** Bilaterally signed `revealedUntilTimestamp` / `deadline` near `type(uint256).max` causes checked overflow `0x11` in `_starterMinFinalizeTime`.
- **Canonical Fix:** Reject `revealedUntilTimestamp` / `deadline` `> type(uint64).max` in `ClauseEvaluator.sol:137-151`.

### LOW Findings
- **`_validateBoard` gaps (`EntityRegistry.sol:377-408`):** slot `i >= 1` skips `raw <= nextNumber` (self/future numbered IDs & cycles); 23-byte EIP-7702 `0xef0100` EOAs counted against `MAX_HANKO_MEMBER_SIGNATURES = 8`; counterfactual CREATE2 contracts deployed post-`commitBoard`; `MAX_BOARD_MEMBERS = 255` vs `MAX_HANKO_CLAIMS = 64`.
- **Two-slot retired board grace exhaustion (`EntityRegistry.sol:693-718, 1144-1158`):** `foundationRegisterEntity` allows `controlDelay = 0` -> double rotation in 1 block freezes governance for 7 days (`controlDelay = 1d` freezes for ~6 days). Enforce `controlDelay >= 4 days`.
- **Metadata shadowing (`Depository.sol:645-656`):** when `internalTokenId != 0`, validate `tokenId < _tokens.length` and match metadata against `_tokens[tokenId]`; ensure relayers never hold approvals.
- **Dead fields (`EntityTypes.sol:39-40`):** `controlChangeDelay` / `dividendChangeDelay` are encoded and hashed but unused.
- **Mid-epoch `responseSeconds` lock (`Court.sol:642-645, 1442-1445`):** updating `responseSeconds` mid-epoch makes newer state `N+1` revert `E9()` against stale state `N`.
- **Empty-data `onERC1155Received` (`Depository.sol:951-954`):** tighten to a dedicated `inMoveToken` flag in `BatchScratch`.
- **Unregistered `entityNumber` panic (`EntityRegistry.sol:1055, 1230`):** check `entityNumber > 0 && entityNumber < nextNumber`.
- **`compile-tron.cjs:39` & `DepositoryOps.sol:179, 202`:** naive import regex matches comments; `30_000` energy cap on `totalSupply()` may be tight under TVM dynamic energy.

## 3. Clean Subsystems Verified
- `WideMath.sol`: all `Int512`/`Int768`/`Uint512`/`Uint768` helpers and `mul512` CRT math exact.
- `HashLadder.sol` & `HashLadderRegistry.sol`: nibble reconstruction, domain separation, immutability, role separation exact.
- `DepositoryOps.moveToken`: TRC-20 silent-`false`/void handling via exact pre/post balance diffs safe.
- `BatchScratch`: initiator-only, zero-debt-gated, repaid before batch end, checkpoint-consistent.
- `ClauseEvaluator.applySwap` / `applyTermLoan`: 512-bit cross-multiplication, `FoK`, bounded remainder carry exact.
- `HankoVerifier.sol`: `_signatureCount`, low-`s`, uniqueness, bottom-up DAG order, unstripped `0x41` rejection exact.

## 4. Single-Redeploy Grouping & Verification Roadmap
1. Free headroom first: move `_validateBoard` + majority tally to `HankoVerifier` (~1.5–2.5 KB freed in `EntityRegistry`) and `_applyAccountDelta` / `_settleShortfall` to `DepositoryOps` (~1.5–2.5 KB freed in `Depository`).
2. Add Foundry counterexamples: `RetiredBoardDrain.t.sol`, `ControlAntiDilutionBypass.t.sol`, `DividendAndValidationGaps.t.sol`.
3. Add Medusa/Echidna stateful invariant campaign over unified `FullStackHandler` (`EntityRegistry + Depository + Court + ClauseEvaluator + 2 Depositories`): `inv_noRetiredBoardGlobalDrain`, `inv_controlMajorityUnbreakableDuringDelay`, `inv_governanceAlwaysLivenessReachable`, `inv_dividendAndControlSupplyConservation`, `inv_noOogSilentArgDrop`, `inv_debtAccountingMirror`.
4. Extend `HalmosLemmas.t.sol`: `WideMath` round-trip, `fill`/`fillUp` monotonicity, `TermLoan` interest bound, `applySwap` limit price, `retiredBoardMask` persistence.
5. Extend differential TS ↔ Rust ↔ Solidity fuzzing (`fast-check` / `proptest`): extreme `Int512` limbs, mixed transformer clauses, `Hanko` expiry/EIP-7702/8-vs-9 ERC-1271 boundaries, live `java-tron` 64 KiB dynamic-energy test.
