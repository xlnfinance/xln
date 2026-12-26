// SPDX-License-Identifier: MIT
pragma solidity ^0.8.24;

import "../ClauseEvaluator.sol";
import {HashLadderSlot} from "../HashLadderRegistry.sol";

/// @notice Test stand-in for the Depository reveal registries. Forwards
/// applyBatch so msg.sender inside the transformer is a registry-backed
/// contract, and lets tests set arbitrary records.
contract MockRevealRegistry is IHashLadderRevealRegistry, ISecretRevealRegistry {
  mapping(bytes32 => HashLadderSlot) private _slots;
  mapping(bytes32 => uint256) public secretReveals;

  function revealSecret(bytes32 secret) external {
    bytes32 hashlock = keccak256(abi.encode(secret));
    if (secretReveals[hashlock] == 0) {
      secretReveals[hashlock] = block.timestamp;
    }
  }

  function setReveal(bytes32 ladderHash, uint48 raisedAt, uint16 fillRatio) external {
    HashLadderSlot storage slot = _slots[ladderHash];
    if (fillRatio == type(uint16).max) {
      slot.fullRaisedAt = raisedAt;
      slot.fullRaisedInBlock = uint48(block.number);
    } else {
      slot.partialRatio = fillRatio;
      slot.partialRaisedAt = raisedAt;
      slot.partialRaisedInBlock = uint48(block.number);
    }
  }

  function hashLadderReveals(bytes32 ladderHash, uint256 latest) external view returns (uint16) {
    HashLadderSlot storage slot = _slots[ladderHash];
    if (slot.fullRaisedAt != 0 && slot.fullRaisedAt <= latest) return type(uint16).max;
    if (slot.partialRatio != 0 && slot.partialRaisedAt <= latest) return slot.partialRatio;
    return 0;
  }

  function applyBatchViaRegistry(
    ClauseEvaluator transformer,
    Int768[] calldata deltas,
    uint[] calldata tokenIds,
    bytes calldata encodedBatch,
    bytes calldata leftArguments,
    bytes calldata rightArguments,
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
      leftEntity,
      rightEntity,
      disputeStartTimestamp,
      disputeTimeout,
      leftResponseSeconds,
      rightResponseSeconds
    );
  }
}
