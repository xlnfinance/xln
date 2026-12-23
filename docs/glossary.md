# xln and UFT glossary

[← Index](readme.md) | [Prev: RJEA Cascade](core/rjea-architecture.md)

Vocabulary reference for Unified Financial Theory (UFT) and the xln engine. TypeScript safety rules live in [fints.md](fints.md); runtime invariants live in [runtime/overview.md](runtime/overview.md).

---

## Part I — Financial ontology (`J / E / A`)

### Term mapping (`TradFi ↔ DeFi ↔ UFT`)

| Traditional finance | Crypto / DeFi | UFT term | Definition |
|---|---|---|---|
| Central bank + RTGS + CSD + court | L1 blockchain / rollup | Jurisdiction (J) | Asset registry, custody, net settlement, and dispute court (`Depository`, `Court`, `EntityRegistry`, `ClauseEvaluator`) |
| Individual, firm, bank, broker, CCP | EOA, multisig, DAO, pool | Entity (E) | Economic principal with internal authority (Hanko), J-reserves, risk policy, and Books |
| Corporate seal, board resolution | ECDSA signature, account abstraction | Hanko | Recursive weighted quorum witness proving an Entity authorized specific bytes ([hanko.md](architecture/hanko.md)) |
| Directors / voting Class A / economic Class B | Governance token / LP share | Board / Control / Dividend | Executive quorum (`Board`), fixed-supply governance shares (`Control`), and fixed-supply economic shares (`Dividend`) ([contracts.md §3](architecture/contracts.md#3-corporate-governance-board-control-dividend)) |
| Deposit, nostro/vostro, margin account | Payment/state channel, escrow | Account (A) | Bilateral signed contract between two Entities (`Left < Right`) governed by `−L_L ≤ Δ ≤ C + L_R` |
| Central-bank reserve balance | Direct vault balance | J-Reserve | Direct asset balance in `Depository._reserves`, spendable net of `debtOutstanding` for that token |
| Initial margin / two-party escrow | Locked channel collateral | Collateral ($C$) | Two-party custody locked in J backing the secured Account interval `[0, C]` |
| Credit line, overdraft | *(absent in channels; opaque in CEXs)* | Credit Limit ($L_L, L_R$) | Maximum unsecured counterparty exposure accepted off-chain ($L_L$: Right lends to Left; $L_R$: Left lends to Right) |
| Judgment lien / bankruptcy claim | *(socialized loss / slashing)* | Enforceable Debt | Unpaid same-token shortfall recorded in `Depository._debts` FIFO queue and swept before subsequent outflows |
| Contract covenant, letter of credit, repo | "Smart contract", HTLC | Clause | Stateless conditional $\Delta$ term inside an Account, evaluated by `ClauseEvaluator.sol` only on dispute |
| Core banking engine, matching book | Router, AMM pool, lending pool | Book | Entity-owned Paybook, Orderbook, or Lendbook coordinating Clauses across Accounts |

### Financial primitives

- RCPAN (Reserve–Credit Provable Account Network): bilateral Account protocol governed by the Reserve–Credit Bound $-L_L \le \Delta \le C + L_R$ ([invariant.md](core/invariant.md)).
- `HashLadder`: single-shot base-16 nibble commitment (`fullHash` + `partialRoot`) used by cross-jurisdiction Pull Clauses to prove a `uint16` fill ratio across two Jurisdictions ([hashladder-registry-spec.md](hashladder-registry-spec.md)).
- `R2C` (`ReserveToCollateral`) and `C2R` (`CollateralToReserve`): `Depository` transfers between an Entity's J-reserve and an Account's 2-of-2 collateral $C$ (`R2C` is unilateral; `C2R` is co-signed).
- `BatchScratch`: per-token intra-batch netting ledger in `Depository.processBatch` allowing temporary intra-batch reserve deficits when `debtOutstanding == 0` provided net deficit closes at zero ([contracts.md §2.1](architecture/contracts.md#21-processbatch-execution-order)).
- `ProofBody`: co-signed Account state payload (`nonce`, sorted `tokenIds`, `offdeltas`, `TransformerClause` groups, response windows) submitted to `Court.sol` during a dispute.
- Watchtower: delegated service authorized to answer a dispute with `watchtowerCounterDispute` on J for an offline user, never to start one, without withdrawal custody ([recovery-watchtower-protocol.md](recovery-watchtower-protocol.md)).
- MML (Roman numeral for 2050): the 2050 mission and `MML edges` value-weighted proxy defined in [intro.md §3](intro.md#3-mission-mml) and [xln1000.md](xln1000.md).

---

## Part II — Engine consensus, shards, and type rules

For the `Runtime / Entity / Account / Jurisdiction` layer matrix (`*Replica`, `*State`, `*Input`, `*Tx`, `*Frame`, `*Output`) and nested input cascade, see [rjea-architecture.md](core/rjea-architecture.md#vocabulary).

### Account wire and scheduling terms

- Proposal: candidate `AccountFrame` sent to the counterparty for bilateral signing.
- ACK: acceptance of the preceding proposal identified by Account-frame height and hash.
- `ack`: `AccountInput` carrying only an ACK (wire tag `1`).
- `ack_frame`: proposal-carrying `AccountInput` (wire tag `0`); applies an optional ACK first, then the new proposal.
- Account proposal work: Stage-3 sharded worker request (`TsAccountWorkerBatchRequest.proposals` alongside `txs` in `core/runtime/workers/account/protocol.ts`).
- Paybook / Orderbook / Lendbook: Entity engines in `core/books/{pay,swap,lend}/` coupling bilateral Clauses across Accounts ([clauses-and-books.md §3](core/clauses-and-books.md#3-entity-books)).
- Crontab: deterministic scheduled work indexed by controlled Runtime-frame timestamp.
- Logical shard: deterministic state partition (`4,096` Account shards) independent of CPU worker count; `Worker` is an execution thread in the shared pool; `JOIN` is the stage barrier ([parallel.md](parallel.md)).
- WAL: ordered write-ahead log paired with the path-keyed checkpoint database ([wal.md](wal.md)).

### Forbidden type synonyms

- Never introduce `channel`, `wave`, `round`, `receipt`, `delivery sequence`, or `projection` as names for Runtime, Entity, or Account state types.
- Use `counterparty` for the other Entity in an Account; reserve `peer` for transport connections, and never place `peer` in `AccountInput` type or field names.
- `inbound` and `outbound` may describe payment or message direction in prose, never replace Runtime, Entity, or Account type names.
