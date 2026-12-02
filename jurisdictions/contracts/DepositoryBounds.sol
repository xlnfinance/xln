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

  function _requireLiveAccountNonce(uint256 nonce) private pure {
    if (nonce >= JS_SAFE_NONCE_MAX) revert E10();
  }

  function _validateProofBody(ProofBody memory proofbody) private pure returns (bytes32 bodyHash) {
    if (uint256(proofbody.leftResponseSeconds) + uint256(proofbody.rightResponseSeconds) > MAX_DISPUTE_SECONDS) {
      revert E10();
    }
    if (proofbody.tokenIds.length != proofbody.offdeltas.length) revert E8();
    if (proofbody.tokenIds.length > MAX_DISPUTE_PROOF_TOKENS) revert E10();
    if (proofbody.transformers.length > MAX_DISPUTE_TRANSFORMERS) revert E10();
    for (uint256 i = 0; i < proofbody.tokenIds.length; i++) {
      if (i > 0 && proofbody.tokenIds[i - 1] >= proofbody.tokenIds[i]) revert E8();
    }
    bytes memory encodedProofbody = abi.encode(proofbody);
    if (encodedProofbody.length > MAX_DISPUTE_PROOF_BODY_BYTES) revert E10();
    bodyHash = keccak256(encodedProofbody);
  }

  function _validateInitialDisputeProof(InitialDisputeProof memory params) private pure {
    if (_validateProofBody(params.initialProofbody) != params.proofbodyHash) revert IDepositoryDelegateErrorAbi.E9();
    if (params.initialProofbody.watchSeed != params.watchSeed) revert IDepositoryDelegateErrorAbi.E9();
    if (
      params.starterInitialArguments.length + params.starterCounterArguments.length
        > MAX_DISPUTE_STARTER_ARGUMENT_BYTES
    ) revert E10();
  }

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

    for (uint256 i = 0; i < batch.disputeStarts.length; i++) {
      _requireLiveAccountNonce(batch.disputeStarts[i].nonce);
      _validateInitialDisputeProof(batch.disputeStarts[i]);
    }
    for (uint256 i = 0; i < batch.counterDisputes.length; i++) {
      _requireLiveAccountNonce(batch.counterDisputes[i].initialNonce);
      _requireLiveAccountNonce(batch.counterDisputes[i].counterNonce);
      _validateProofBody(batch.counterDisputes[i].counterProofbody);
    }
    for (uint256 i = 0; i < batch.disputeFinalizations.length; i++) {
      _requireLiveAccountNonce(batch.disputeFinalizations[i].initialNonce);
      _requireLiveAccountNonce(batch.disputeFinalizations[i].finalNonce);
      _validateProofBody(batch.disputeFinalizations[i].finalProofbody);
      if (
        batch.disputeFinalizations[i].starterArguments.length > MAX_DISPUTE_STARTER_ARGUMENT_BYTES ||
        batch.disputeFinalizations[i].otherArguments.length > MAX_DISPUTE_STARTER_ARGUMENT_BYTES
      ) revert E10();
    }
  }

  function computeBatchHankoHash(
    bytes32 domainSep,
    bytes memory encodedBatch,
    uint256 nonce
  ) external view returns (bytes32) {
    return keccak256(HankoEncoding.encodeBatch(
      domainSep,
      block.chainid,
      address(this),
      encodedBatch,
      nonce
    ));
  }
}
