// SPDX-License-Identifier: UNLICENSED
pragma solidity ^0.8.24;

import "./Types.sol";
import "./HashLadder.sol";

/// @dev One storage word. The block tells a carrier where the event with the witness is, so that it asks for one block
///      and never searches the history of the chain. No payout reads it.
struct HashLadderSlot {
  uint16 fillRatio;
  uint48 raisedInBlock;
}

/// @notice Highest fill ratio proven for each (hash ladder, reveal deadline).
/// @dev Linked library calls execute by DELEGATECALL, so writes and events stay
///      in the owning Depository. A witness opens the hub's own commitment, so
///      knowing it is the only authority a writer needs. Three rules make open
///      writing safe:
///      1. A slot only rises, so nobody can lower a payout.
///      2. Nothing is written after the deadline, so evidence is final there.
///      3. The deadline is part of the key, so only a Pull signed with exactly
///         this ladder and deadline reads the slot.
library HashLadderRegistry {
  error E1();
  error E9();

  event HashLadderRevealRegistered(
    bytes32 indexed ladderHash,
    uint256 indexed deadline,
    uint16 fillRatio,
    bytes32 fullSecret,
    bytes32[4] reveals
  );

  /// @return timely False when the deadline has passed and nothing was written.
  function registerReveal(
    mapping(bytes32 => mapping(uint256 => HashLadderSlot)) storage slots,
    HashLadderRegistration memory registration
  ) external returns (bool timely) {
    HashLadderWitness memory witness = registration.witness;
    if (witness.fillRatio == 0) revert E1();
    if (witness.fillRatio == type(uint16).max) {
      if (!HashLadder.verifyFull(registration.fullHash, witness.fullSecret)) revert E9();
    } else if (!HashLadder.verifyPartial(registration.partialRoot, witness.fillRatio, witness.reveals)) {
      revert E9();
    }
    if (block.timestamp > registration.deadline) return false;

    bytes32 ladderHash = keccak256(abi.encodePacked(registration.fullHash, registration.partialRoot));
    if (witness.fillRatio > slots[ladderHash][registration.deadline].fillRatio) {
      slots[ladderHash][registration.deadline] = HashLadderSlot(witness.fillRatio, uint48(block.number));
      emit HashLadderRevealRegistered(
        ladderHash,
        registration.deadline,
        witness.fillRatio,
        witness.fullSecret,
        witness.reveals
      );
    }
    return true;
  }
}
