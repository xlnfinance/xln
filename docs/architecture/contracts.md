# Jurisdiction J-Modules: On-Chain Architecture

[← Index](../readme.md) | [Unified Financial Theory](../core/uft.md) | [Hanko Signatures](hanko.md)

**Role:** Canonical specification of the Solidity Jurisdiction contracts (`jurisdictions/solidity/`), batch ceilings, `BatchScratch` netting, and `BCD` governance

---

## 1. Module topology and bytecode ceilings

On EVM and native TRON Jurisdictions, the J-machine is split into stateless linked libraries and two state-owning contracts so custody, wide-integer settlement, share governance, and dispute evaluation stay below EIP-170's `24,576`-byte deployed bytecode limit on EVM and within TVM contract-size and Energy ceilings on native TRON:

```mermaid
flowchart LR
  USER["Entity / Hub / Watchtower"] -->|"processBatch / reveals / watchtower / enforceDebts"| DEP["Depository.sol<br/>Reserves · Collaterals · FIFO Debts · Reveals"]
  USER -->|"registerNumberedEntity / proposeBoard / activateBoard"| ER["EntityRegistry.sol<br/>ERC-1155 Control and Dividend Shares · Board Epochs"]
  DEP -->|"DELEGATECALL"| CT["Court.sol<br/>R2C · C2R · Settlements · 2-Tx Disputes · enforceDebts"]
  DEP -->|"Linked Library"| DB["DepositoryOps.sol<br/>Batch Limits · Token Transfers · Dispute Evidence"]
  DEP -->|"verifyCurrentHankoSignature"| ER
  CT -->|"verifyCurrentHankoSignature / verifyDisputeProofHanko"| ER
  ER -->|"DELEGATECALL (Library)"| HV["HankoVerifier.sol<br/>65B EOA Shortcut · Packed R,S,V · ERC-1271 · DAG"]
  DEP -->|"Library"| HLR["HashLadderRegistry.sol<br/>4-Nibble Fill-Ratio Witness Verifier"]
  CT -->|"STATICCALL (gas-reserved)"| CE["ClauseEvaluator.sol<br/>Stateless Payment · Swap · Pull · TermLoan"]
  CE -.->|"Read-only STATICCALL (reveals)"| DEP
```

| Module (`jurisdictions/solidity/`) | Role |
|---|---|
| [`Depository.sol`](../../jurisdictions/solidity/Depository.sol) | Custody root holding `_reserves`, `_accounts`, `_collaterals`, FIFO `_debts`, `secretReveals`, and `hashLadderReveals` |
| [`DepositoryOps.sol`](../../jurisdictions/solidity/DepositoryOps.sol) | Batch limits and signing digest, ERC-20/721/1155 transfers, governance reserve history and dispute evidence |
| [`Court.sol`](../../jurisdictions/solidity/Court.sol) | Linked `DELEGATECALL` library for `R2C`, `C2R`, cooperative `Settlement`, 2-tx disputes, and `enforceDebts` |
| [`EntityRegistry.sol`](../../jurisdictions/solidity/EntityRegistry.sol) | `ERC1155` contract for fixed-supply Control and Dividend shares, numbered Entity boards, and token listing |
| [`ClauseEvaluator.sol`](../../jurisdictions/solidity/ClauseEvaluator.sol) | Stateless evaluator computing bounded `Int768[]` delta updates during dispute finalization |
| [`HankoVerifier.sol`](../../jurisdictions/solidity/HankoVerifier.sol) | Unpacks `64N + ceil(N/8)` signature arrays (`HankoCodec`, `HankoEncoding`) and verifies `uint16`-weighted and nested board quorums |
| [`HashLadderRegistry.sol`](../../jurisdictions/solidity/HashLadderRegistry.sol) | Verifies base-16 nibble preimage witnesses (`HashLadder.sol`) from any sender and keeps the highest `uint16` cross-jurisdiction fill ratio per ladder and deadline |
| [`math/WideMath.sol`](../../jurisdictions/solidity/math/WideMath.sol) | `SignedAmount`, `Int512`, `Uint512`, `Int768`, and `Uint768` arithmetic across the `uint256` token domain |

Entry points on `Depository.sol`: `processBatch` (`encodedBatch <= 256 KiB`, `hanko <= 64 KiB`), `registerHashLadderReveal`, `watchtowerCounterDispute`, and `enforceDebts`. Local test helpers `mintToReserve` and `adminRegisterExternalToken` revert outside local test chain IDs `31337` and `31338`.

Per-batch ceilings in `DepositoryOps.sol`:

| Operation | Ceiling per `processBatch` |
|---|---|
| Total batch operation structs | `<= 50` (one `ReserveToCollateral` struct counts as `1` op) |
| Cooperative `settlements` | `<= 32` |
| `disputeStarts` / `counterDisputes` | `<= 8` each |
| `disputeFinalizations` | `<= 1` |
| `revealSecrets` / `hashLadderRegistrations` | `<= 32` each |
| `R2C` pairs | `<= 64` per `ReserveToCollateral` struct (`<= 256` pairs total per batch) |

---

## 2. Custody, `BatchScratch` netting, and storage anchors

### 2.1 `processBatch` execution order

An Entity submits a `Batch` signed once by its current Hanko at `entityNonces[entityId] + 1`. Operations execute in fixed order:

```text
externalTokenToReserve → R2R → C2R → settlements → disputeStarts → counterDisputes
  → revealSecrets → hashLadderRegistrations → disputeFinalizations → R2C → reserveToExternalToken
```

Because `C2R` and `settlements` run before `R2C`, hub rebalancing collects net-spender withdrawals before funding net-receiver collateral. When an earlier outflow (`R2R` or an initiator-debiting `Settlement`) runs ahead of a later inflow (`C2R`, `settlements`, or `disputeFinalizations`) in the same batch, `BatchScratch` (`Types.sol`) bridges that intra-batch timing gap:

- If `debtOutstanding[initiator][tokenId] == 0`, the initiator may temporarily overdraw `_reserves[initiator][tokenId]` inside `processBatch`; tokens with unpaid debt cannot overdraw, preventing debtors from bypassing `enforceDebts`.
- Temporary shortfalls accumulate in `scratch.deficit[tokenId]`; later inflows to `initiator` repay the deficit first, and the transaction reverts unless every touched token's deficit closes at zero before `processBatch` returns.

```xln-sim
kind: batch-scratch
```

### 2.2 Storage-slot stability and multi-Jurisdiction observation

- **EVM (`eth_getProof`):** Light verifiers and watchers prove `Depository` and `EntityRegistry` state via Merkle-Patricia storage proofs against immutable anchored slots (`ENTITY_REGISTRY_SLOTS` and `Depository` primary mappings). Newer mappings (`inActiveDebts`, `secretReveals`, `debtSeq` in `Depository.sol`; `watchtowerMinSequence`, `watchtowerPairMinSequence`, `_controlTreasuryCheckpoints`, `controlActionNonces`, `_depositoryControlCheckpoints` in `EntityRegistry.sol`) are appended strictly after anchored slots so historical proof offsets never shift.
- **Native TRON (`tron-rpc-attested`):** Watchers ingest events only from solidified TRON blocks (confirmed by `>= 19` of `27` Super Representatives, `~57 s` finality). Entity consensus certifies normalized `j_event_claim` hashes across its validator quorum; conflicting or unsolidified RPC observations fail closed before mutating `EntityState`.

---

## 3. Corporate governance (Board, Control, Dividend)

`EntityRegistry.sol` mints fixed supplies of Class A Control (`controlTokenId = entityNumber`) and Class B Dividend (`dividendTokenId = entityNumber | (1 << 255)`) at registration. Share transfers update voting checkpoints; cash distributions execute as Entity reserve operations. (`Entity.articles` in `EntityTypes.sol` stores `controlDelay`, `dividendDelay`, and `foundationDelay`, while `boardChangeDelay`, `controlChangeDelay`, and `dividendChangeDelay` are committed inside each `Board` hash.)

| Authority tier | Nonce lane | Powers and preemption | Checkpoint rule |
|---|---|---|---|
| Control (Class A) | `controlActionNonces[entity]` | `> 50%` circulating supply proposes Board (`controlDelay`); cancels pending Control, Board, Dividend, or Foundation proposals | `Depository` reserve checkpoints at `t - 1`; excludes treasury and self-held reserves (reverts if `0`) |
| Board (Executive) | `boardActionNonces[entity]` | Signs Hanko batches and Account proofs; proposes Board rotation (`max(controlDelay, boardChangeDelay)`); cancels Dividend or Foundation proposals | `_validateBoard` rejects unreachable quorum thresholds |
| Dividend (Class B) | `boardActionNonces[entity]` | Non-voting in normal course; when enabled, `> 50%` circulating supply proposes Board (`dividendDelay`), cancelling Foundation proposals | Holder checkpoints at `t - 1`; excludes treasury and self-held reserves |
| Foundation (`#1`) | `boardActionNonces[entity]` | When `foundationDelay > 0`, proposes recovery Board (`foundationDelay`, lowest priority); lists external tokens (`entityActionNonces[1]`) | Any Control, Board, or Dividend proposal cancels it; Control can set `foundationDelay = 0` permanently |

### Single-slot historical board grace window and rate-limit tradeoff

`proposeBoard` stores the whole encoded board; `proposedBoards(entityId)` shows it while it waits, and `BoardActivated` carries it, so the chain alone tells every Runtime who sits on the new board. A cancelled or replaced proposal overwrites or deletes the bytes.

Once `block.timestamp >= activateAt` and `block.timestamp >= previousBoardValidUntil`, `activateBoard(entityId)` is callable by anyone (Owner Ruling #1: only one board rotation is allowed per 7-day dispute-evidence grace window):

- Incrementing `boardEpochs[entityId]` revokes the displaced board on all `currentOnly == true` paths (`Depository.processBatch`, `C2R`, cooperative `Settlement`, `watchtower` authorization, and `EntityRegistry.proposeBoard`).
- The displaced board moves into `previousBoardHash` (`validUntil = now + 7 days`) so `Court._verifyDisputeProofHanko` (`Court.sol:433-439`) still accepts pre-rotation Account proofs. This is an explicit asymmetric design: disabling grace would let any hub repudiate 100% of user obligations in one rotation transaction, whereas retaining 7-day grace bounds exposure to a compromised retired quorum colluding with a funded counterparty inside the 7-day window.
- **Three protocol and operational controls govern this 7-day window:**
  1. **On-chain rotation rate-limit:** After a rotation within `7` days, `activateBoard` blocks another rotation unconditionally with `BoardGracePeriodActive()` until `previousBoardValidUntil` expires, and executive self-rotations enforce `max(controlDelay, boardChangeDelay)`.
  2. **Operator suspect-quorum containment gate:** Because ECDSA signatures carry no timestamp and `J` stores no off-chain credit limits ($L_L, L_R$), a compromised retired quorum colluding with an existing counterparty or zero-cost lazy accomplice before `validUntil` could forge a near-max-nonce `ProofBody` with zero response windows—draining `[0, C]` collateral plus spendable reserves (`_settleShortfall`) and injecting unbounded same-token FIFO `_debts[entity][token]` against future `Depository` reserve inflows—or override an unfinalized dispute while `block.timestamp < min(T, validUntil)`. Note that cooperative `Settlement` clears deltas and collateral without advancing the `2^40` dispute epoch (`AccountInfo.nonce` advances to the next epoch only upon dispute **finalization**), and any dispute started before `validUntil` remains exposed until **finalization**. Before activating a rotation triggered by suspected signer compromise, institutional operators sweep unencumbered reserves (`reserveToExternalToken`), run `BoardActivated`-triggered bilateral signature refresh, monitor every active dispute through finalization past `validUntil`, and migrate fresh treasury inflows to a newly registered `Entity` whenever full retired-quorum key compromise cannot be ruled out.
  3. **Counterparty & Watchtower protections:** An Entity revokes compromised Watchtower appointments in `O(1)` via `EntityRegistry.watchtowerMinSequence` / `watchtowerPairMinSequence` (and refreshes its own appointments upon self-rotation, since `ownerAuthorizationHanko` checks `verifyCurrentHankoSignature`), while the counterparty of a rotating Entity that goes silent must be online once before `validUntil` to start its own dispute ([recovery-watchtower-protocol.md §3.2](../recovery-watchtower-protocol.md#32-no-tower-starts-a-dispute)).

### Auto-registered share tokens and instant IPO collateral (Owner Ruling #2)

- `_registerEntity` auto-registers both `CONTROL` and `DIVIDEND` ERC-1155 share tokens on every approved `_shareDepositories` entry at company registration (base ERC-20 catalog tokens are listed before user registrations; `rpc-contract-stack.ts` and `deploy-stack.cjs` assert sequential `1..N` token IDs).
- `Depository` permits an issuer to place its own `CONTROL`/`DIVIDEND` shares directly into `Account(Issuer, Hub)` collateral via `R2C` for instant IPO markets, while preserving `isBlockedGovReserveOutflow` anti-dilution on all issuer reserve outflows once external shares circulate and `TreasuryCannotVote` / `InvalidShareSupportSignature` anti-self-voting in `EntityRegistryOps`.
- **Partial-IPO circulating invariant:** `checkReserveControlMajority` and `checkDividendShareMajority` exclude only `treasury + ownReserve`. Unsold `CONTROL`/`DIVIDEND` shares remaining in `Account(Issuer, Hub)` collateral therefore count toward `circulating` (and cannot be voted by either issuer or hub) until returned to the issuer's `ownReserve` via `C2R`, which is an inflow and remains permitted after external shares circulate.
