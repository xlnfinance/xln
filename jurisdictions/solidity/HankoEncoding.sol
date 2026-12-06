// SPDX-License-Identifier: UNLICENSED
pragma solidity ^0.8.24;

import "./Types.sol";

library HankoEncoding {
  function encodeBatch(
    bytes32 domainSeparator,
    uint256 chainId,
    address contractAddress,
    bytes32 entityId,
    bytes memory encodedBatch,
    uint256 nonce
  ) internal pure returns (bytes memory) {
    return abi.encodePacked(domainSeparator, chainId, contractAddress, entityId, encodedBatch, nonce);
  }

  function encodeCooperativeUpdate(
    uint256 chainId,
    address contractAddress,
    bytes memory accountKey,
    uint256 nonce,
    SettlementDiff[] memory diffs,
    DebtForgiveness[] memory forgiveDebts
  ) internal pure returns (bytes memory) {
    return abi.encode(
      MessageType.CooperativeUpdate,
      chainId,
      contractAddress,
      accountKey,
      nonce,
      diffs,
      forgiveDebts
    );
  }

  function encodeDisputeProof(
    uint256 chainId,
    address contractAddress,
    bytes memory accountKey,
    uint256 nonce,
    bool proposerIsLeft,
    bytes32 proofbodyHash,
    bytes32 watchSeed
  ) internal pure returns (bytes memory) {
    return abi.encode(
      MessageType.DisputeProof,
      chainId,
      contractAddress,
      accountKey,
      nonce,
      proposerIsLeft,
      proofbodyHash,
      watchSeed
    );
  }

  function encodeFinalDisputeProof(
    uint256 chainId,
    address contractAddress,
    bytes memory accountKey,
    uint256 finalNonce
  ) internal pure returns (bytes memory) {
    return abi.encode(
      MessageType.FinalDisputeProof,
      chainId,
      contractAddress,
      accountKey,
      finalNonce
    );
  }

  function encodeCooperativeDisputeProof(
    uint256 chainId,
    address contractAddress,
    bytes memory accountKey,
    uint256 nonce,
    bytes32 proofbodyHash,
    bytes32 starterInitialArgumentsHash
  ) internal pure returns (bytes memory) {
    return abi.encode(
      MessageType.CooperativeDisputeProof,
      chainId,
      contractAddress,
      accountKey,
      nonce,
      proofbodyHash,
      starterInitialArgumentsHash
    );
  }

  function encodeWatchtowerCounterDispute(
    bytes32 domainSeparator,
    uint256 chainId,
    address contractAddress,
    address tower,
    bytes32 entityId,
    bytes32 counterentity,
    uint256 finalNonce,
    bytes32 finalProofbodyHash,
    uint256 lastResortWindowSeconds,
    uint256 appointmentSequence
  ) internal pure returns (bytes memory) {
    return abi.encode(
      domainSeparator,
      chainId,
      contractAddress,
      tower,
      entityId,
      counterentity,
      finalNonce,
      finalProofbodyHash,
      lastResortWindowSeconds,
      appointmentSequence
    );
  }

  function encodeWatchtowerStartDispute(
    bytes32 domainSeparator,
    uint256 chainId,
    address contractAddress,
    address tower,
    bytes32 entityId,
    bytes32 counterentity,
    uint256 nonce,
    bytes32 proofbodyHash,
    bytes32 starterInitialArgumentsHash,
    uint256 expiryWindowSeconds,
    uint256 appointmentSequence
  ) internal pure returns (bytes memory) {
    return abi.encode(
      domainSeparator,
      chainId,
      contractAddress,
      tower,
      entityId,
      counterentity,
      nonce,
      proofbodyHash,
      starterInitialArgumentsHash,
      expiryWindowSeconds,
      appointmentSequence
    );
  }

  function encodeEntityTransfer(
    uint256 chainId,
    address contractAddress,
    uint256 entityNumber,
    uint256 boardEpoch,
    address to,
    uint256 tokenId,
    uint256 amount,
    uint256 actionNonce
  ) internal pure returns (bytes memory) {
    return abi.encodePacked(
      "ENTITY_TRANSFER",
      chainId,
      contractAddress,
      entityNumber,
      boardEpoch,
      to,
      tokenId,
      amount,
      actionNonce
    );
  }

  function encodeReleaseControlShares(
    uint256 chainId,
    address contractAddress,
    uint256 entityNumber,
    uint256 boardEpoch,
    address depository,
    uint256 controlAmount,
    uint256 dividendAmount,
    string memory purpose,
    uint256 actionNonce
  ) internal pure returns (bytes memory) {
    return abi.encodePacked(
      "RELEASE_CONTROL_SHARES",
      chainId,
      contractAddress,
      entityNumber,
      boardEpoch,
      depository,
      controlAmount,
      dividendAmount,
      keccak256(bytes(purpose)),
      actionNonce
    );
  }

  function encodeCancelEntityRegistryAction(
    uint256 chainId,
    address contractAddress,
    uint256 entityNumber,
    uint256 boardEpoch,
    uint256 actionNonce,
    bytes32 cancelledActionHash,
    uint8 cancelledActionKind
  ) internal pure returns (bytes memory) {
    return abi.encodePacked(
      "CANCEL_ENTITY_PROVIDER_ACTION",
      chainId,
      contractAddress,
      entityNumber,
      boardEpoch,
      actionNonce,
      cancelledActionHash,
      cancelledActionKind
    );
  }

  function encodeBoardProposal(
    bytes32 domainSeparator,
    uint256 chainId,
    address contractAddress,
    bytes32 entityId,
    uint256 boardEpoch,
    bytes32 newBoardHash,
    uint8 authority,
    uint256 actionNonce
  ) internal pure returns (bytes memory) {
    return abi.encode(
      domainSeparator,
      chainId,
      contractAddress,
      entityId,
      boardEpoch,
      newBoardHash,
      authority,
      actionNonce
    );
  }

  function encodeBoardProposalCancel(
    bytes32 domainSeparator,
    uint256 chainId,
    address contractAddress,
    bytes32 entityId,
    uint256 boardEpoch,
    bytes32 proposedBoardHash,
    uint8 proposedBy,
    uint8 cancelledBy,
    uint256 actionNonce
  ) internal pure returns (bytes memory) {
    return abi.encode(
      domainSeparator,
      chainId,
      contractAddress,
      entityId,
      boardEpoch,
      proposedBoardHash,
      proposedBy,
      cancelledBy,
      actionNonce
    );
  }

  function encodeWatchtowerMinSequence(
    uint256 chainId,
    address contractAddress,
    uint256 entityNumber,
    uint256 boardEpoch,
    uint256 newMinimum,
    uint256 actionNonce
  ) internal pure returns (bytes memory) {
    return abi.encodePacked(
      "WATCHTOWER_MIN_SEQUENCE",
      chainId,
      contractAddress,
      entityNumber,
      boardEpoch,
      newMinimum,
      actionNonce
    );
  }

  function encodeWatchtowerPairMinSequence(
    uint256 chainId,
    address contractAddress,
    uint256 entityNumber,
    uint256 boardEpoch,
    bytes32 counterentity,
    uint256 newMinimum,
    uint256 actionNonce
  ) internal pure returns (bytes memory) {
    return abi.encodePacked(
      "WATCHTOWER_PAIR_MIN_SEQUENCE",
      chainId,
      contractAddress,
      entityNumber,
      boardEpoch,
      counterentity,
      newMinimum,
      actionNonce
    );
  }
}
