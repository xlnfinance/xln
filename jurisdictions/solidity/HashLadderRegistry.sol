// SPDX-License-Identifier: UNLICENSED
pragma solidity ^0.8.24;

import "./Types.sol";
import "./HashLadder.sol";

/// @dev One storage word. `raisedAt` is the second of the last raise: a Source Pull does not count a late one. The block
///      tells a carrier where the event with the witness is, so that it asks for one block and never searches the
///      history of the chain. No payout reads the block.
struct HashLadderSlot {
  uint16 fillRatio;
  uint48 raisedAt;
  uint48 raisedInBlock;
}

/// @notice Highest fill ratio proven for each hash ladder.
/// @dev Linked library calls execute by DELEGATECALL, so writes and events stay
///      in the owning Depository. A witness opens the hub's own commitment, so
///      knowing it is the only authority a writer needs. Open writing is safe,
///      because a slot only rises: nobody can lower a payout.
///      A slot has no deadline. The time a reveal has starts with the dispute that
///      reads it (ClauseEvaluator.applyPull), so an order may rest forever.
library HashLadderRegistry {
  error E1();
  error E9();

  event HashLadderRevealRegistered(
    bytes32 indexed ladderHash,
    uint256 raisedAt,
    uint16 fillRatio,
    bytes32 fullSecret,
    bytes32[4] reveals
  );

  function registerReveal(
    mapping(bytes32 => HashLadderSlot) storage slots,
    HashLadderRegistration memory registration
  ) external {
    HashLadderWitness memory witness = registration.witness;
    if (witness.fillRatio == 0) revert E1();
    if (witness.fillRatio == type(uint16).max) {
      if (!HashLadder.verifyFull(registration.fullHash, witness.fullSecret)) revert E9();
    } else if (!HashLadder.verifyPartial(registration.partialRoot, witness.fillRatio, witness.reveals)) {
      revert E9();
    }

    bytes32 ladderHash = keccak256(abi.encodePacked(registration.fullHash, registration.partialRoot));
    if (witness.fillRatio <= slots[ladderHash].fillRatio) return;
    slots[ladderHash] = HashLadderSlot(witness.fillRatio, uint48(block.timestamp), uint48(block.number));
    emit HashLadderRevealRegistered(
      ladderHash,
      block.timestamp,
      witness.fillRatio,
      witness.fullSecret,
      witness.reveals
    );
  }
}
