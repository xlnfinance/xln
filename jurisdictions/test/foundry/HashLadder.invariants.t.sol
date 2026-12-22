// SPDX-License-Identifier: UNLICENSED
pragma solidity ^0.8.24;

import {Test, console} from "forge-std/Test.sol";
import {XlnFixture} from "./helpers/XlnFixture.sol";
import {XlnHanko} from "./helpers/XlnHanko.sol";
import {HashLadderHandler} from "./handlers/HashLadderHandler.sol";
import "../../solidity/Types.sol";

/// @notice Task C4, target 5: permissionless hash-ladder reveal slots.
///
/// The registry slot is (ladderHash, deadline). Anyone holding a valid witness
/// may write it, so safety rests on two properties only: a slot never falls, and
/// nothing changes it after its deadline.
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
  ///         proved in time, whatever the writers, their order and retries.
  function invariant_slotsHoldHighestTimelyRatio() public view {
    assertEq(handler.checkSlots(), 0, "slot differs from the highest timely ratio");
    assertEq(handler.loweredSlots(), 0, "a write lowered a slot");
  }

  /// @notice INVARIANT 5b (final at the deadline). Late evidence changes nothing.
  ///         The standalone call reverts and the batch survives.
  function invariant_lateEvidenceIsInert() public view {
    assertEq(handler.lateWrites(), 0, "slot changed after its deadline");
    assertEq(handler.wrongLateOutcomes(), 0, "late call succeeded or late batch reverted");
  }

  /// @notice INVARIANT 5c. Valid timely evidence is publishable by anyone,
  ///         independently of disputes and of what is already recorded.
  function invariant_timelyEvidenceIsAlwaysAccepted() public view {
    assertEq(handler.timelyRejected(), 0, "valid timely evidence rejected");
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

  function _slot(uint256 bucket, uint256 deadline) internal view returns (uint16) {
    return dep.hashLadderReveals(handler.ladderOf(bucket), deadline);
  }

  /// @notice CONTROL: a griefer who ports a lower derived ratio first cannot
  ///         block the full fill, and one who ports it later cannot reduce it.
  function test_control_lowerRatioNeverHurts() public {
    uint256 deadline = vm.getBlockTimestamp() + 100;
    handler.writeReveal(3, 0x0123, 0, deadline, true, false);
    assertEq(_slot(0, deadline), 0x0123, "first timely write missing");
    handler.writeReveal(1, type(uint16).max, 0, deadline, true, false);
    assertEq(_slot(0, deadline), type(uint16).max, "a lower first write blocked the fill");
    handler.writeReveal(3, 0x0123, 0, deadline, true, false);
    handler.writeReveal(3, 0x0fff, 0, deadline, false, false);
    assertEq(_slot(0, deadline), type(uint16).max, "a lower later write reduced the fill");
    assertEq(handler.keptSlots(), 2, "control: lower retries were not accepted as no-ops");
  }

  /// @notice CONTROL: evidence counts at the deadline itself and never after it.
  function test_control_deadlineIsInclusiveAndFinal() public {
    uint256 deadline = vm.getBlockTimestamp() + 100;
    vm.warp(deadline);
    handler.writeReveal(0, 0x1111, 1, deadline, false, false);
    assertEq(_slot(1, deadline), 0x1111, "write at the deadline rejected");
    vm.warp(deadline + 1);
    handler.writeReveal(0, 0x2222, 1, deadline, false, false);
    handler.writeReveal(0, 0x2222, 1, deadline, true, false);
    assertEq(_slot(1, deadline), 0x1111, "late evidence replaced timely evidence");
    assertEq(handler.lateAttempts(), 2, "control: late writes were not attempted");
    this.invariant_lateEvidenceIsInert();
  }

  /// @notice CONTROL: the deadline separates the legs of one ladder.
  function test_control_deadlinesAreIsolated() public {
    uint256 source = vm.getBlockTimestamp() + 100;
    uint256 target = source + 3600;
    handler.writeReveal(0, 0x1234, 2, source, false, false);
    assertEq(_slot(2, source), 0x1234, "Source slot missing");
    assertEq(_slot(2, target), 0, "Source write leaked into the Target slot");
  }

  /// @notice CONTROL: disputes, their windows and their end never gate a reveal.
  function test_control_disputesDoNotGatePublication() public {
    uint256 deadline = vm.getBlockTimestamp() + 1000;
    handler.openDispute(0, 1, 7);
    assertEq(handler.disputesStarted(), 1, "control: dispute did not start");
    assertEq(handler.checkWindowSides(), 0, "control: windows on wrong sides");
    // t = S+60: inside RIGHT's 70s window, outside LEFT's 50s window.
    handler.advance(1, 60);
    handler.writeReveal(0, 0x1111, 0, deadline, false, false);
    handler.writeReveal(1, 0x2222, 1, deadline, false, false);
    handler.closeDispute(0, 1);
    assertEq(handler.disputesClosed(), 1, "control: dispute did not close");
    handler.writeReveal(2, 0x3333, 2, deadline, false, false);
    assertEq(_slot(0, deadline), 0x1111, "LEFT window blocked evidence");
    assertEq(_slot(1, deadline), 0x2222, "RIGHT window blocked evidence");
    assertEq(_slot(2, deadline), 0x3333, "closed dispute blocked evidence");
    assertEq(handler.timelyRejected(), 0, "oracle flagged the correct control");
  }

  /// @notice Rehearsal proving every oracle branch is reachable.
  function test_rehearsalHashLadderReveal() public {
    uint256 deadline = vm.getBlockTimestamp() + 100;
    handler.openDispute(0, 1, 42);
    handler.writeReveal(0, 100, 0, deadline, false, false);
    handler.writeReveal(1, 200, 0, deadline, true, false);
    handler.writeReveal(2, 100, 0, deadline, true, false);
    handler.writeReveal(2, 300, 0, deadline, true, true);
    vm.warp(deadline + 1);
    handler.writeReveal(2, 300, 0, deadline, true, false);
    assertEq(handler.raisedSlots(), 2, "rehearsal failed to raise a slot");
    assertEq(handler.keptSlots(), 1, "rehearsal failed to keep a slot");
    assertEq(handler.invalidWitnessAttempts(), 1, "rehearsal failed to forge a witness");
    assertEq(handler.lateAttempts(), 1, "rehearsal failed to write late");
    this.invariant_slotsHoldHighestTimelyRatio();
    this.invariant_lateEvidenceIsInert();
    this.invariant_timelyEvidenceIsAlwaysAccepted();
    this.invariant_windowsAndWitnessesAreSound();
  }

  // ═══════════════ coverage report ═══════════════

  function invariant_callSummary() public view {
    console.log("disputes opened      ", handler.disputesStarted());
    console.log("disputes closed      ", handler.disputesClosed());
    console.log("slots raised         ", handler.raisedSlots());
    console.log("slots kept           ", handler.keptSlots());
    console.log("-- late attempts     ", handler.lateAttempts());
    console.log("-- invalid witness   ", handler.invalidWitnessAttempts());
  }
}
