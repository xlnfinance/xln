// SPDX-License-Identifier: UNLICENSED
pragma solidity ^0.8.24;

import "./Types.sol";
import "./HankoEncoding.sol";
import "./IEntityRegistry.sol";

/// @notice Gas/liveness bounds, proof-shape checks, and batch Hanko hashing for Depository.
/// @dev Linked to keep Depository and Account well below EIP-170 while retaining
///      fail-loud validation before the first financial mutation.
library DepositoryBounds {
  event DisputeFinalized(
    bytes32 indexed sender,
    bytes32 indexed counterentity,
    uint indexed nonce,
    bytes32 finalProofbodyHash,
    bytes32 finalizationEvidenceHash,
    bytes proofbody,
    DisputeFinalizationData finalization
  );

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

  /// @notice Verify delegated watchtower dispute start authorization and retired-board expiry window.
  function verifyWatchtowerStartDispute(
    bytes32 domainSep,
    address tower,
    bytes32 entityId,
    bytes calldata encodedInitialProof,
    bytes32 retiredBoardHash,
    uint256 expiryWindowSeconds,
    uint256 appointmentSequence,
    bytes calldata ownerAuthorizationHanko,
    address entityRegistry
  ) external view returns (bytes32 counterentity, uint256 nonce) {
    InitialDisputeProof memory params = abi.decode(encodedInitialProof, (InitialDisputeProof));
    if (params.starterCounterArguments.length != 0 || params.starterCounterProofCommitment != bytes32(0)) {
      revert E2();
    }
    if (params.sig.length == 0) revert E4();
    IEntityRegistry reg = IEntityRegistry(entityRegistry);
    if (
      appointmentSequence < reg.watchtowerMinSequence(entityId) ||
      appointmentSequence < reg.watchtowerPairMinSequence(entityId, params.counterentity)
    ) revert E2();
    uint256 validUntil = reg.retiredBoardValidUntil(params.counterentity, retiredBoardHash);
    if (validUntil == 0 || block.timestamp >= validUntil) revert E2();
    if (
      expiryWindowSeconds == 0 ||
      expiryWindowSeconds > 7 days ||
      block.timestamp + expiryWindowSeconds < validUntil
    ) revert E2();

    bytes memory acctKey = entityId < params.counterentity
      ? abi.encodePacked(entityId, params.counterentity)
      : abi.encodePacked(params.counterentity, entityId);
    bytes32 proofHash = keccak256(HankoEncoding.encodeDisputeProof(
      block.chainid,
      address(this),
      acctKey,
      params.nonce,
      params.proposerIsLeft,
      params.proofbodyHash,
      params.initialProofbody.watchSeed
    ));
    (bytes32 curEntity, bool curValid) = reg.verifyCurrentHankoSignature(params.sig, proofHash);
    if (curValid && curEntity == params.counterentity) revert E2();

    bytes32 ownerHash = keccak256(HankoEncoding.encodeWatchtowerStartDispute(
      domainSep,
      block.chainid,
      address(this),
      tower,
      entityId,
      params.counterentity,
      params.nonce,
      params.proofbodyHash,
      keccak256(params.starterInitialArguments),
      expiryWindowSeconds,
      appointmentSequence
    ));
    (bytes32 recoveredEntity, bool valid) = reg.verifyCurrentHankoSignature(ownerAuthorizationHanko, ownerHash);
    if (!valid || recoveredEntity != entityId) revert E4();
    return (params.counterentity, params.nonce);
  }

  /// @notice Emit DisputeFinalized from the linked library via delegatecall to keep Depository under EIP-170.
  function emitDisputeFinalized(
    bytes32 entityId,
    FinalDisputeProof memory params,
    uint256 eventInitialNonce,
    bytes32 finalProofbodyHash,
    bool bodyEmitted
  ) external {
    bytes32 initialProofbodyHash = params.initialProofbodyHash;
    uint256 finalNonce = params.finalNonce;
    bool proposerIsLeft = params.proposerIsLeft;
    bool startedByLeft = params.startedByLeft;
    bytes32 starterArgumentsHash = keccak256(params.starterArguments);
    bytes32 otherArgumentsHash = keccak256(params.otherArguments);
    bytes32 sigHash = keccak256(params.sig);
    bytes32 finalizationEvidenceHash;
    // Exactly abi.encode of seven static words, written directly so finality
    // authentication does not add a second generic encoder to runtime bytecode.
    assembly ("memory-safe") {
      let ptr := mload(0x40)
      mstore(ptr, initialProofbodyHash)
      mstore(add(ptr, 0x20), finalNonce)
      mstore(add(ptr, 0x40), proposerIsLeft)
      mstore(add(ptr, 0x60), startedByLeft)
      mstore(add(ptr, 0x80), starterArgumentsHash)
      mstore(add(ptr, 0xa0), otherArgumentsHash)
      mstore(add(ptr, 0xc0), sigHash)
      finalizationEvidenceHash := keccak256(ptr, 0xe0)
    }

    bytes memory proofbody = bodyEmitted ? bytes("") : abi.encode(params.finalProofbody);
    emit DisputeFinalized(
      entityId,
      params.counterentity,
      eventInitialNonce,
      finalProofbodyHash,
      finalizationEvidenceHash,
      proofbody,
      DisputeFinalizationData(params.initialProofbodyHash, params.finalNonce,
        params.proposerIsLeft, params.startedByLeft,
        starterArgumentsHash, params.otherArguments, params.sig)
    );
  }
}
