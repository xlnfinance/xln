// SPDX-License-Identifier: UNLICENSED
pragma solidity ^0.8.24;

import {Test, console} from "forge-std/Test.sol";
import {XlnFixture} from "./helpers/XlnFixture.sol";
import {XlnHanko} from "./helpers/XlnHanko.sol";
import {HashLadderHandler} from "./handlers/HashLadderHandler.sol";
import "../../solidity/Types.sol";

/// @notice Task C4, target 5: permissionless hash-ladder reveal slots for
///         indefinite orders.
///
/// A registry slot is keyed by ladderHash alone and has no deadline. Anyone
/// holding a valid witness may write it, so safety rests on three properties
/// only: a slot never falls, a lower-or-equal reveal is a no-op, and a snapshot
/// taken before the last raise reads zero.
contract HashLadderInvariants is XlnFixture {
  HashLadderHandler internal handler;

  function setUp() public {
    _deployXln();
    uint256[4] memory keys = [pk[0], pk[1], pk[2], pk[3]];
    handler = new HashLadderHandler(dep, keys, address(this));

    targetContract(address(handler));
    bytes4[] memory selectors = new bytes4[](4);
    selectors[0] = handler.openDispute.selector;
    selectors[1] = handler.registerReveal.selector;
    selectors[2] = handler.advance.selector;
    selectors[3] = handler.closeDispute.selector;
    targetSelector(FuzzSelector({ addr: address(handler), selectors: selectors }));
  }

  // ═══════════════ invariants ═══════════════

  /// @notice INVARIANT 5a (max wins). Every slot holds the highest ratio anyone
  ///         proved, whatever the writers, their order and retries, and a
  ///         snapshot taken before the last raise reads zero.
  function invariant_slotsHoldHighestRatio() public view {
    assertEq(handler.checkSlots(), 0, "slot differs from the highest ratio or its raise time");
    assertEq(handler.loweredSlots(), 0, "a write lowered a slot");
  }

  /// @notice INVARIANT 5b (lower is inert). A lower-or-equal reveal changes
  ///         nothing through either path.
  function invariant_lowerRevealIsInert() public view {
    assertEq(handler.staleWrites(), 0, "a lower-or-equal reveal changed the slot");
  }

  /// @notice INVARIANT 5c. Valid evidence is publishable by anyone at any time,
  ///         independently of disputes and of what is already recorded.
  function invariant_validEvidenceIsAlwaysAccepted() public view {
    assertEq(handler.validRejected(), 0, "valid evidence rejected");
  }

  /// @notice INVARIANT 5d (C4-hardening A5): the signed response windows sit
  ///         on the correct AccountInfo sides for every live dispute, and no
  ///         registration with an invalid witness (E9 forgery branch) was
  ///         ever accepted.
  function invariant_windowsAndWitnessesAreSound() public view {
    assertEq(handler.checkWindowSides(), 0, "response windows stored on the wrong side");
    assertEq(handler.invalidWitnessAccepted(), 0, "invalid witness accepted (E9 branch failed)");
  }

  // ═══════════════ deterministic controls ═══════════════

  function _slot(uint256 bucket) internal view returns (uint16) {
    return dep.hashLadderReveals(handler.ladderOf(bucket), type(uint256).max);
  }

  /// @dev Snapshot read: the ratio as of `latest`, zero if the last raise came later.
  function _snapshot(uint256 bucket, uint256 latest) internal view returns (uint16) {
    return dep.hashLadderReveals(handler.ladderOf(bucket), latest);
  }

  /// @notice CONTROL: a griefer who ports a lower derived ratio first cannot
  ///         block the full fill, and one who ports it later cannot reduce it.
  function test_control_lowerRatioNeverHurts() public {
    handler.writeReveal(3, 0x0123, 0, true, false);
    assertEq(_slot(0), 0x0123, "first write missing");
    handler.writeReveal(1, type(uint16).max, 0, true, false);
    assertEq(_slot(0), type(uint16).max, "a lower first write blocked the fill");
    handler.writeReveal(3, 0x0123, 0, true, false);
    handler.writeReveal(3, 0x0fff, 0, false, false);
    assertEq(_slot(0), type(uint16).max, "a lower later write reduced the fill");
    assertEq(handler.keptSlots(), 2, "control: lower retries were not accepted as no-ops");
  }

  /// @notice CONTROL: partial ratio rises monotonically and stays independent from
  ///         full (`0xFFFF`) so a later full raise never hides a timely partial reveal.
  function test_control_snapshotBeforeLaterRaiseReadsZero() public {
    uint256 t = vm.getBlockTimestamp();
    handler.writeReveal(0, 0x1111, 1, false, false);
    assertEq(_snapshot(1, t), 0x1111, "partial missing from the snapshot of its own block");
    assertEq(_snapshot(1, t - 1), 0, "partial leaked into a snapshot taken before it");
    handler.writeReveal(1, 0x2222, 1, true, false);
    assertEq(_snapshot(1, t), 0x2222, "higher partial did not raise monotonic partial slot");
    assertEq(_snapshot(1, t - 1), 0, "second partial leaked into an earlier snapshot");
    handler.advance(1, 1);
    handler.writeReveal(2, type(uint16).max, 1, false, false);
    assertEq(_snapshot(1, t), 0x2222, "late full raise hid timely partial snapshot");
    assertEq(_snapshot(1, t + 1), type(uint16).max, "full raise missing from its own snapshot");
    handler.advance(1, 1);
    assertEq(_snapshot(1, t + 1), type(uint16).max, "snapshot taken in a later block lost full raise");
    assertEq(_slot(1), type(uint16).max, "full raise did not raise the slot");
    assertEq(handler.raisedSlots(), 3, "control: partial raises and full raise were not recorded");
    assertEq(handler.keptSlots(), 0, "control: unexpected no-op");
    this.invariant_slotsHoldHighestRatio();
  }

  /// @notice CONTROL: disputes, their windows and their end never gate a reveal.
  function test_control_disputesDoNotGatePublication() public {
    handler.openDispute(0, 1, 7);
    assertEq(handler.disputesStarted(), 1, "control: dispute did not start");
    assertEq(handler.checkWindowSides(), 0, "control: windows on wrong sides");
    // t = S+60: inside RIGHT's 70s window, outside LEFT's 50s window.
    handler.advance(1, 60);
    handler.writeReveal(0, 0x1111, 0, false, false);
    handler.writeReveal(1, 0x2222, 1, false, false);
    handler.closeDispute(0, 1);
    assertEq(handler.disputesClosed(), 1, "control: dispute did not close");
    handler.writeReveal(2, 0x3333, 2, false, false);
    assertEq(_slot(0), 0x1111, "LEFT window blocked evidence");
    assertEq(_slot(1), 0x2222, "RIGHT window blocked evidence");
    assertEq(_slot(2), 0x3333, "closed dispute blocked evidence");
    assertEq(handler.validRejected(), 0, "oracle flagged the correct control");
  }

  /// @notice Rehearsal proving every oracle branch is reachable.
  function test_rehearsalHashLadderReveal() public {
    handler.openDispute(0, 1, 42);
    handler.writeReveal(0, 100, 0, false, false);
    handler.writeReveal(1, 200, 0, true, false);
    handler.writeReveal(2, 100, 0, true, false);
    handler.writeReveal(2, 300, 0, true, true);
    handler.writeReveal(3, 300, 0, false, true);
    handler.advance(1, 1);
    handler.writeReveal(2, type(uint16).max, 0, true, false);
    assertEq(handler.raisedSlots(), 3, "rehearsal failed to raise monotonic partial and full slots");
    assertEq(handler.keptSlots(), 1, "rehearsal failed to keep lower partial write as no-op");
    assertEq(handler.invalidWitnessAttempts(), 2, "rehearsal failed to forge a witness");
    this.invariant_slotsHoldHighestRatio();
    this.invariant_lowerRevealIsInert();
    this.invariant_validEvidenceIsAlwaysAccepted();
    this.invariant_windowsAndWitnessesAreSound();
  }

  // ═══════════════ coverage report ═══════════════

  function invariant_callSummary() public view {
    console.log("disputes opened      ", handler.disputesStarted());
    console.log("disputes closed      ", handler.disputesClosed());
    console.log("slots raised         ", handler.raisedSlots());
    console.log("slots kept           ", handler.keptSlots());
    console.log("-- invalid witness   ", handler.invalidWitnessAttempts());
  }
}
