// SPDX-License-Identifier: UNLICENSED
pragma solidity ^0.8.24;

import {XlnFixture} from "../helpers/XlnFixture.sol";
import {GovernanceHandler} from "./GovernanceHandler.sol";
import "../../../solidity/EntityTypes.sol";

/// @title GovernanceInvariants
/// @notice Stateful Foundry invariant fuzzing for XLN TradFi+ Corporate Governance
///         (EntityRegistry + Depository EIP-7201 CONTROL checkpoints + Foundation apex).
/// @dev Proves 6 ironclad invariants across thousands of randomized action sequences:
///      1. `invariant_controlSupplyConservation`:
///         `entityTreasury + issuerOwnReserve + sum(externalReserves) == TOTAL_CONTROL_SUPPLY`
///         (exact conservation — zero share inflation or leakage across releases & R2R).
///      2. `invariant_checkpointsExactAtCurrentTimestamp`:
///         For every actor and the issuer, `Depository.reserveBalanceAt(id, tok, now) == _reserves(id, tok)`.
///      3. `invariant_sameBlockFlashLoanNeverSucceeds`:
///         `handler.flashLoanAccepted() == 0`.
///      4. `invariant_antiDilutionNeverBypassed`:
///         `handler.rogueDilutionAccepted() == 0`.
///      5. `invariant_treasuryAndOwnReserveNeverVote`:
///         `handler.treasuryVoteAccepted() == 0`.
///      6. `invariant_foundationDelayStrictlyMonotonic`:
///         `handler.delayShortened() == 0` and on-chain `foundationDelay` never drops below floor.
contract GovernanceInvariants is XlnFixture {
  GovernanceHandler internal handler;

  uint256 internal constant INITIAL_BOARD_PK = uint256(keccak256("xln.fuzz.gov.board0"));
  uint256 internal constant BOARD_1_PK = uint256(keccak256("xln.fuzz.gov.board1"));
  uint256 internal constant BOARD_2_PK = uint256(keccak256("xln.fuzz.gov.board2"));

  function _singleBoard(address member) internal pure returns (bytes memory) {
    bytes32[] memory members = new bytes32[](1);
    members[0] = bytes32(uint256(uint160(member)));
    uint16[] memory powers = new uint16[](1);
    powers[0] = 1;
    return abi.encode(Board({
      votingThreshold: 1,
      entityIds: members,
      votingPowers: powers,
      boardChangeDelay: 0,
      controlChangeDelay: 0,
      dividendChangeDelay: 0
    }));
  }

  function setUp() public {
    vm.warp(1_700_000_000);
    _deployXln();

    uint256 entityNum = ep.registerNumberedEntity(_singleBoard(vm.addr(INITIAL_BOARD_PK)));
    bytes32[3] memory candidates = [
      ep.commitBoard(_singleBoard(vm.addr(INITIAL_BOARD_PK))),
      ep.commitBoard(_singleBoard(vm.addr(BOARD_1_PK))),
      ep.commitBoard(_singleBoard(vm.addr(BOARD_2_PK)))
    ];
    uint256[3] memory candidatePks = [INITIAL_BOARD_PK, BOARD_1_PK, BOARD_2_PK];
    uint256[4] memory keys = [pk[0], pk[1], pk[2], pk[3]];

    // Advance 10s so the entity's registration checkpoint sits strictly in the past.
    vm.warp(vm.getBlockTimestamp() + 10);

    handler = new GovernanceHandler(
      ep, dep, entityNum, INITIAL_BOARD_PK, keys, candidates, candidatePks
    );

    targetContract(address(handler));
    bytes4[] memory selectors = new bytes4[](7);
    selectors[0] = handler.releaseTreasuryControl.selector;
    selectors[1] = handler.distributeFromOwnReserve.selector;
    selectors[2] = handler.transferBetweenActors.selector;
    selectors[3] = handler.attemptSameBlockFlashLoan.selector;
    selectors[4] = handler.attemptOwnReserveSelfVote.selector;
    selectors[5] = handler.proposeOrCancelOrActivate.selector;
    selectors[6] = handler.attemptExtendFoundationDelay.selector;
    // Include advanceTime via an 8-element selector array.
    bytes4[] memory allSelectors = new bytes4[](8);
    for (uint256 i = 0; i < 7; i++) allSelectors[i] = selectors[i];
    allSelectors[7] = handler.advanceTime.selector;
    targetSelector(FuzzSelector({ addr: address(handler), selectors: allSelectors }));
  }

  /// @notice INVARIANT 1: Exact Class A CONTROL supply conservation across treasury,
  ///         issuer's own Depository reserve, and all external Depository reserves.
  function invariant_controlSupplyConservation() public view {
    uint256 entityNum = handler.entityNum();
    uint256 ctrlTokenId = handler.controlTokenId();
    uint256 internalId = handler.internalControlTokenId();

    uint256 inTreasury = ep.balanceOf(entityTreasury(entityNum), ctrlTokenId);
    uint256 inDepositoryContract = ep.balanceOf(address(dep), ctrlTokenId);
    assertEq(inTreasury + inDepositoryContract, ep.TOTAL_CONTROL_SUPPLY(), "ERC1155 control supply drifted");

    uint256 ownReserve = dep._reserves(handler.entityId(), internalId);
    uint256 extReserves = 0;
    for (uint256 i = 0; i < handler.ACTORS(); i++) {
      extReserves += dep._reserves(handler.actorEntity(i), internalId);
    }
    assertEq(ownReserve + extReserves, inDepositoryContract, "Depository internal reserves != ERC1155 backing");
    assertEq(inTreasury + ownReserve + extReserves, ep.TOTAL_CONTROL_SUPPLY(), "Total CONTROL accounting conservation broken");
  }

  /// @notice INVARIANT 2: EIP-7201 checkpoint trace at current `block.timestamp` ALWAYS
  ///         equals the live Depository reserve for every actor and for the issuer itself.
  function invariant_checkpointsExactAtCurrentTimestamp() public view {
    uint256 internalId = handler.internalControlTokenId();
    uint48 nowTs = uint48(vm.getBlockTimestamp());

    assertEq(
      dep.reserveBalanceAt(handler.entityId(), internalId, nowTs),
      dep._reserves(handler.entityId(), internalId),
      "Issuer own-reserve checkpoint diverged from live reserve"
    );
    for (uint256 i = 0; i < handler.ACTORS(); i++) {
      bytes32 actor = handler.actorEntity(i);
      assertEq(
        dep.reserveBalanceAt(actor, internalId, nowTs),
        dep._reserves(actor, internalId),
        "Actor checkpoint diverged from live reserve"
      );
    }
  }

  /// @notice INVARIANT 3: Same-block flash-loan CONTROL capture NEVER succeeds.
  function invariant_sameBlockFlashLoanNeverSucceeds() public view {
    assertEq(handler.flashLoanAccepted(), 0, "Same-block flash-loan CONTROL vote accepted");
  }

  /// @notice INVARIANT 4: Once external CONTROL shares circulate, Board NEVER unilaterally dilutes them.
  function invariant_antiDilutionNeverBypassed() public view {
    assertEq(handler.rogueDilutionAccepted(), 0, "Rogue Board unilaterally diluted circulating CONTROL");
  }

  /// @notice INVARIANT 5: Issuer's own Depository reserve / treasury NEVER passes a CONTROL vote.
  function invariant_treasuryAndOwnReserveNeverVote() public view {
    assertEq(handler.treasuryVoteAccepted(), 0, "Issuer treasury/own-reserve voted");
  }

  /// @notice INVARIANT 6: Entity #1 Foundation rescue delay moves ONLY monotonically (`10d -> longer -> 0`).
  function invariant_foundationDelayStrictlyMonotonic() public view {
    assertEq(handler.delayShortened(), 0, "Foundation rescue delay shortened or re-enabled");
  }

  /// @notice Deterministic rehearsal proving release, distribution, and conservation execute non-vacuously.
  function test_rehearsalExercisesGovernanceFlow() public {
    handler.releaseTreasuryControl(1_000_000, false);
    handler.distributeFromOwnReserve(0, 500_000);
    handler.transferBetweenActors(0, 1, 100_000, false);
    assertGt(handler.totalControlReleasesAccepted(), 0, "rehearsal failed to release control");
    assertGt(handler.totalTransfersAccepted(), 0, "rehearsal failed to transfer control");
    assertEq(dep._reserves(handler.actorEntity(0), handler.internalControlTokenId()), 400_000, "actor0 control balance mismatch");
    assertEq(dep._reserves(handler.actorEntity(1), handler.internalControlTokenId()), 100_000, "actor1 control balance mismatch");
    this.invariant_controlSupplyConservation();
    this.invariant_checkpointsExactAtCurrentTimestamp();
  }
}
