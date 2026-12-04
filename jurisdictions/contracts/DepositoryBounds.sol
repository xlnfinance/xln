// SPDX-License-Identifier: UNLICENSED
pragma solidity ^0.8.24;

import "./Types.sol";
import "./HankoEncoding.sol";

/// @notice Gas/liveness bounds, proof-shape checks, and batch Hanko hashing for Depository.
/// @dev Linked to keep Depository and Account well below EIP-170 while retaining
///      fail-loud validation before the first financial mutation.
library DepositoryBounds {
  uint256 private constant MAX_BATCH_SETTLEMENTS = 32;
  uint256 private constant MAX_BATCH_DISPUTE_STARTS = 8;
  uint256 private constant MAX_BATCH_COUNTER_DISPUTES = 8;
  uint256 private constant MAX_BATCH_DISPUTE_FINALIZATIONS = 1;
  uint256 private constant MAX_BATCH_SECRET_REVEALS = 32;
  uint256 private constant MAX_BATCH_HASH_LADDER_REGISTRATIONS = 32;
  uint256 private constant MAX_BATCH_TOTAL_OPS = 50;
  uint256 private constant MAX_RESERVE_TO_COLLATERAL_PAIRS = 64;
  uint256 private constant MAX_BATCH_RESERVE_TO_COLLATERAL_PAIRS_TOTAL = 256;

  // Dispute ProofBody and nonce bounds are enforced once inside Account so
  // processBatch and watchtowerCounterDispute share a single validation pass.
  function assertBatch(Batch memory batch) external pure {
    if (
      batch.reserveToReserve.length +
      batch.reserveToCollateral.length +
      batch.collateralToReserve.length +
      batch.settlements.length +
      batch.disputeStarts.length +
      batch.counterDisputes.length +
      batch.disputeFinalizations.length +
      batch.externalTokenToReserve.length +
      batch.reserveToExternalToken.length +
      batch.revealSecrets.length +
      batch.hashLadderRegistrations.length > MAX_BATCH_TOTAL_OPS
    ) revert E10();

    if (batch.settlements.length > MAX_BATCH_SETTLEMENTS) revert E10();
    if (batch.disputeStarts.length > MAX_BATCH_DISPUTE_STARTS) revert E10();
    if (batch.counterDisputes.length > MAX_BATCH_COUNTER_DISPUTES) revert E10();
    if (batch.disputeFinalizations.length > MAX_BATCH_DISPUTE_FINALIZATIONS) revert E10();
    if (batch.revealSecrets.length > MAX_BATCH_SECRET_REVEALS) revert E10();
    if (batch.hashLadderRegistrations.length > MAX_BATCH_HASH_LADDER_REGISTRATIONS) revert E10();

    uint256 pairCountTotal;
    for (uint256 i = 0; i < batch.reserveToCollateral.length; i++) {
      uint256 pairCount = batch.reserveToCollateral[i].pairs.length;
      if (pairCount > MAX_RESERVE_TO_COLLATERAL_PAIRS) revert E10();
      pairCountTotal += pairCount;
    }
    if (pairCountTotal > MAX_BATCH_RESERVE_TO_COLLATERAL_PAIRS_TOTAL) revert E10();
  }

  function computeBatchHankoHash(
    bytes32 domainSep,
    bytes32 entityId,
    bytes memory encodedBatch,
    uint256 nonce
  ) external view returns (bytes32) {
    return keccak256(HankoEncoding.encodeBatch(
      domainSep,
      block.chainid,
      address(this),
      entityId,
      encodedBatch,
      nonce
    ));
  }
}
