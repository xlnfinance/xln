// SPDX-License-Identifier: UNLICENSED
pragma solidity ^0.8.24;

import "./Types.sol";
import "./HashLadder.sol";

/// @dev One storage word (208/256 bits). Partial and full (`0xFFFF`) reveals
///      track independent timestamps and blocks so:
///      1. A late `0xFFFF` raise never voids a timely partial reveal on Source.
///      2. Partial is strictly single-shot (`partialRatio == 0 && fullRaisedAt == 0`):
///         allowing a second partial ratio on the 4-nibble ladder would let anyone
///         recombine digits across two reveals (e.g. `0x0FFF + 0x1000 -> 0x1FFF`).
///      3. `fullSecret` is independent of the 4 nibble chains, so partial -> 0xFFFF
///         cannot forge any intermediate ratio.
struct HashLadderSlot {
  uint16 partialRatio;
  uint48 partialRaisedAt;
  uint48 partialRaisedInBlock;
  uint48 fullRaisedAt;
  uint48 fullRaisedInBlock;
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
    bytes32 ladderHash = keccak256(abi.encodePacked(registration.fullHash, registration.partialRoot));
    HashLadderSlot storage slot = slots[ladderHash];
    if (witness.fillRatio == type(uint16).max) {
      if (!HashLadder.verifyFull(registration.fullHash, witness.fullSecret)) revert E9();
      if (slot.fullRaisedAt != 0) return;
      slot.fullRaisedAt = uint48(block.timestamp);
      slot.fullRaisedInBlock = uint48(block.number);
    } else {
      if (!HashLadder.verifyPartial(registration.partialRoot, witness.fillRatio, witness.reveals)) {
        revert E9();
      }
      // Single-shot partial: reject any second partial ratio (silent return keeps
      // unrelated batch operations safe) so independent nibble chains can never be mixed.
      if (slot.partialRatio != 0 || slot.fullRaisedAt != 0) return;
      slot.partialRatio = witness.fillRatio;
      slot.partialRaisedAt = uint48(block.timestamp);
      slot.partialRaisedInBlock = uint48(block.number);
    }
    emit HashLadderRevealRegistered(
      ladderHash,
      block.timestamp,
      witness.fillRatio,
      witness.fullSecret,
      witness.reveals
    );
  }
}
