# Why programmable EVM jurisdictions first

[← Index](../readme.md) | [J-Modules](contracts.md) | [J / E / A Machines](../core/jea-machines.md)

**Role:** Jurisdiction VM requirements, EVM/TVM launch boundary, and post-launch compact node parameters (`XLNC`)

---

## 1. Required Jurisdiction interface

An executable xln Jurisdiction (`J`) must provide five deterministic capabilities:

1. Verify Entity registration, recursive `Hanko` witnesses, sequential nonces, and co-signed `ProofBody` envelopes.
2. Hold multi-asset Entity `_reserves` and dedicated 2-of-2 Account `_collaterals`.
3. Evaluate stateless `Clauses` (`Payment`, `Pull`, `Swap`, `TermLoan`) inside signed `Allowances` during disputed exits.
4. Settle net diffs atomically (`BatchScratch`) and sweep per-token FIFO `_debts` before subsequent debtor outflows.
5. Expose verifiable block timestamps, reveal registries (`secretReveals`, `hashLadderReveals`), and finality depth to Runtime watchers ([jadapter.md](../runtime/jadapter.md)).

Credit underwriting stays off-chain between counterparties; `J` enforces signed obligations rather than running an on-chain credit-policy engine.

---

## 2. EVM and native TRON at launch

Ethereum and native TRON are the required v1 launch Jurisdictions ([contracts.md](contracts.md)). Compatible EVM networks can share the same Solidity `J-modules` and adapter boundary once their finality depth, storage-proof support, and withdrawal mechanics are independently verified.

Sharing Solidity bytecode does not imply identical chain physics: native TRON (`TVM`) uses distinct address encoding, energy/bandwidth metering, and solidified-block finality (`tron-rpc-attested` observation vs. Ethereum `eth_getProof` storage anchors; see [TRON smart contract documentation](https://developers.tron.network/docs/smart-contract-development)). Two EVM simulators never substitute for native TVM verification.

---

## 3. Alternative VMs and institutional ledgers

Using Solidity first is an engineering scope choice, not a claim that other execution models cannot express `J`:

- **Central-bank programmable ledgers:** Research prototypes such as [BIS / New York Fed Project Pine](https://www.bis.org/project/pine) explore tokenized wholesale reserve operations; if central banks expose programmable custody and signature verification, they fit the `J` layer without changing `Entity` or `Account` transitions.
- **UTXO and parallel-execution VMs:** Multi-input UTXO transactions ([Cardano transactions](https://developers.cardano.org/docs/developers/curriculum/fundamentals/core-concepts/transactions/)) and account-locking parallel pipelines ([Solana transaction pipeline](https://solana.com/docs/core/transactions/transaction-pipeline)) can express atomic collateral splits and debt queues, but require dedicated contract implementations and formal equivalence proofs.
- **Asset identity:** Wrapped tokens and bridged claims carry issuer and bridge risks distinct from native `J` assets; `AccountState` binds `(chainId, depositoryAddress, tokenId)`, never ticker labels.

---

## 4. Post-launch compact EVM target (`XLNC`)

`XLNC` is a post-launch compact EVM Jurisdiction design dedicated to Entity registration, net rebalancing, and dispute adjudication while routine payments and swaps remain off-chain on `A`. Reducing block gas capacity (~`6M` vs. `60M` reference blocks) bounds stateful full-node verification cost on consumer hardware without introducing ZK circuits, while requiring tighter per-Account dispute-gas admission caps below compact block limits ([clauses-and-books.md §2](../core/clauses-and-books.md#2-sequential-group-allowances-and-dispute-gas-budget)).
