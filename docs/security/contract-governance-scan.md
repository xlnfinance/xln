# Contract Governance And Access-Control Scan

## Manual review for authorized reviewers

Use the same clean SHA and chain configuration as the
[consensus review](consensus-hanko-scan.md). Record compiler settings, linked
bytecode hashes and the address of each deployed component. The checks below
use Hardhat and local test keys. Native TRON and production evidence belong in
the [release gate](../mainnet-acceptance-gate.md).

| Boundary | Check on the candidate | Evidence to retain |
| --- | --- | --- |
| [Depository](../../jurisdictions/solidity/Depository.sol) | The Depository production write path is `processBatch()` for signed batches. Verify current-board authority, `entityNonces + 1`, batch bounds and atomic rollback. Local-dev helpers are chain-gated to 31337/31338 and require the immutable admin. | Recovered entity, nonce before/after, `HankoBatchProcessed`, balances, debt rows and revert code for rejected batches. |
| [EntityRegistry](../../jurisdictions/solidity/EntityRegistry.sol) | Distinguish one-time `bindShareDepository` by the deployment signer from subsequent Foundation actions. Foundation listings require a replay-protected Hanko. Check the exact action, arguments, registry and Foundation nonce for listing, entity registration and adding a Depository. | Binding, registered token, signer board and action nonce. Minority ownership alone grants no listing power. |
| Board rotation and [HankoVerifier](../../jurisdictions/solidity/HankoVerifier.sol) | Verify preimage commitment, threshold reachability and the eight ERC-1271 signature limit across the entire proof, including nested claims. Check activation delay, epoch increment, the single retired slot, and unconditional `BoardGracePeriodActive` enforcement during the seven-day grace window. Direct spending and tower authorization require the current board. Historical dispute proofs expire at the seven-day boundary for new submissions. | Each claim's board and expiry, activation timestamp, accepted historical dispute and refused direct spend. Record any quorum that cannot be represented. |
| CONTROL and DIVIDEND | Check strict majority of circulating shares, treasury exclusions and custody bounds. Proposal and cancellation each sample `block.timestamp - 1` at their own execution. Cancellation binds the pending proposal nonce. Verify the CONTROL nonce lane separately. | Both checkpoints, support, denominator, proposer, canceller and epoch. Equality at 50% fails. |
| [Court](../../jurisdictions/solidity/Court.sol) and [ClauseEvaluator](../../jurisdictions/solidity/ClauseEvaluator.sol) | Trace a disputed swap from the signed body through the counterparty's positional fill to collateral, reserves and FIFO debt. Run both maker orientations. A fill of 99,999 out of 100,000 rounds to 65,535. A GTC ask leaves one unit in the TS book, a FOK ask with the same ratio cannot partially execute. | Proof hash, exact token amounts, finalization block, both reserve balances, released collateral, debt amount, creditor and row index for each token. |

No `tx.origin`, `selfdestruct`, `Ownable`, or `onlyOwner` usage is permitted
by the source check in the five contracts it scans. Inspect linked libraries
separately, including [DepositoryOps](../../jurisdictions/solidity/DepositoryOps.sol).
Confirm that a delegated tower can only exercise its appointed action, pair,
sequence and time window. Check existing dispute finalization after board expiry
separately from admission of a new proof.

Run from the repository root with the matching compiled artifacts. Use the
standard contract build first if the artifacts are absent or their hashes differ.

```sh
bun run security:contract-governance
bun run stand:status
bun run stand:run --reason entitlement-and-governance --timeout-ms 60000 -- sh -c '
  cd jurisdictions && bunx hardhat test --no-compile \
    test/dispute/DisputeEntitlementParity.test.ts \
    test/governance/BoardRotationAuthority.test.ts \
    test/governance/BoardRotationGrace.test.ts \
    test/governance/HankoAuthorization.test.ts \
    test/governance/HankoMembers.test.ts \
    test/governance/FoundationRegistry.test.ts'
```

Record the printed entitlement seed, cases and mismatch count. Compare the
[Foundry voting tests](../../jurisdictions/test/foundry/governance/EntityGovernanceAdversarial.t.sol)
with the checkpoint logic before signing the [review report](review-brief.md).
