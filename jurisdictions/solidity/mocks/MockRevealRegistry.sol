// SPDX-License-Identifier: MIT
pragma solidity ^0.8.24;

import "../ClauseEvaluator.sol";

/// @notice Test stand-in for the Depository reveal registries. Forwards
/// applyBatch so msg.sender inside the transformer is a registry-backed
/// contract, and lets tests set arbitrary records.
contract MockRevealRegistry is IHashLadderRevealRegistry, ISecretRevealRegistry {
  mapping(bytes32 => mapping(uint256 => uint16)) public hashLadderReveals;
  mapping(bytes32 => uint256) public secretReveals;

  function revealSecret(bytes32 secret) external {
    bytes32 hashlock = keccak256(abi.encode(secret));
    if (secretReveals[hashlock] == 0) {
      secretReveals[hashlock] = block.timestamp;
    }
  }

  function setReveal(bytes32 ladderHash, uint256 deadline, uint16 fillRatio) external {
    hashLadderReveals[ladderHash][deadline] = fillRatio;
  }

  function applyBatchViaRegistry(
    ClauseEvaluator transformer,
    Int768[] calldata deltas,
    uint[] calldata tokenIds,
    bytes calldata encodedBatch,
    bytes calldata leftArguments,
    bytes calldata rightArguments,
    uint leftArgumentsTimestamp,
    uint rightArgumentsTimestamp,
    bytes32 leftEntity,
    bytes32 rightEntity,
    uint256 disputeStartTimestamp,
    uint256 disputeTimeout,
    uint32 leftResponseSeconds,
    uint32 rightResponseSeconds
  ) external view returns (Int768[] memory) {
    return transformer.applyBatch(
      deltas,
      tokenIds,
      encodedBatch,
      leftArguments,
      rightArguments,
      leftArgumentsTimestamp,
      rightArgumentsTimestamp,
      leftEntity,
      rightEntity,
      disputeStartTimestamp,
      disputeTimeout,
      leftResponseSeconds,
      rightResponseSeconds
    );
  }
}
