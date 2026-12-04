// SPDX-License-Identifier: MIT
pragma solidity ^0.8.24;

import "../DeltaTransformer.sol";

/// @notice Test stand-in for the Depository reveal registry. Forwards
/// applyBatch so msg.sender inside the transformer is a registry-backed
/// contract, and lets tests set arbitrary Account-scoped records.
contract MockRevealRegistry is IHashLadderRevealRegistry, ISecretRevealRegistry {
  mapping(bytes32 => mapping(bytes32 => mapping(bytes32 => mapping(bool => uint256)))) public packed;
  mapping(bytes32 => uint256) public secretReveals;

  function revealSecret(bytes32 secret) external {
    bytes32 hashlock = keccak256(abi.encode(secret));
    if (secretReveals[hashlock] == 0) {
      secretReveals[hashlock] = block.timestamp;
    }
  }

  function getHashLadderReveal(
    bytes32 ownerEntity,
    bytes32 counterpartyEntity,
    bytes32 ladderHash,
    bool targetRole
  )
    external
    view
    returns (uint16 fillRatio, uint256 revealedAt)
  {
    uint256 record = packed[ownerEntity][counterpartyEntity][ladderHash][targetRole];
    if (record == 0) return (0, 0);
    return (uint16(record), record >> 16);
  }

  function setReveal(
    bytes32 ownerEntity,
    bytes32 counterpartyEntity,
    bytes32 ladderHash,
    bool targetRole,
    uint16 fillRatio,
    uint256 revealedAt
  ) external {
    packed[ownerEntity][counterpartyEntity][ladderHash][targetRole] =
      (revealedAt << 16) | uint256(fillRatio);
  }

  function applyBatchViaRegistry(
    DeltaTransformer transformer,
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
