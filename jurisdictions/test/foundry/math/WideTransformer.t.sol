// SPDX-License-Identifier: UNLICENSED
pragma solidity ^0.8.24;

import {Test} from "forge-std/Test.sol";
import "../../../solidity/ClauseEvaluator.sol";
import "../../../solidity/math/WideMath.sol";

contract WideTransformerTest is Test {
  ClauseEvaluator internal transformer;
  uint256 internal constant MAX = type(uint256).max;

  function setUp() public {
    transformer = new ClauseEvaluator();
  }

  function test_unrepresentableLoanInterestRejectsCovenant() public {
    ClauseEvaluator.Batch memory batch;
    batch.loans = new ClauseEvaluator.TermLoan[](1);
    batch.loans[0] = ClauseEvaluator.TermLoan(0, true, MAX, 10000, 0, 0, 0, 0, 1000, 1000);
    uint256[] memory tokens = new uint256[](1);
    tokens[0] = 1;
    vm.expectRevert(ClauseEvaluator.InvalidLendingCovenant.selector);
    transformer.applyBatch(
      new Int768[](1), tokens, abi.encode(batch), "", "",
      bytes32(uint256(1)), bytes32(uint256(2)), 2, 3, 0, 0
    );
  }

  /// This test is the caller, so it is the reveal registry.
  mapping(bytes32 => uint256) public secretReveals;

  /// A caller with no registry cannot prove a secret unrevealed: the payment fails loud.
  function test_paymentWithoutRevealRegistryFailsLoud() public {
    vm.warp(11);
    ClauseEvaluator.Batch memory batch;
    batch.payment = new ClauseEvaluator.Payment[](1);
    batch.payment[0] = ClauseEvaluator.Payment(0, SignedAmount(false, 1), 10, bytes32("no-registry"));
    batch.swap = new ClauseEvaluator.Swap[](0);
    batch.pull = new ClauseEvaluator.Pull[](0);
    Int768[] memory deltas = new Int768[](1);
    uint256[] memory tokenIds = new uint256[](1);
    tokenIds[0] = 1;
    bytes memory encodedBatch = abi.encode(batch);
    address noRegistry = address(0xBEEF);
    vm.expectRevert(abi.encodeWithSelector(ClauseEvaluator.PullRevealRegistryUnavailable.selector, noRegistry));
    vm.prank(noRegistry);
    transformer.applyBatch(
      deltas, tokenIds, encodedBatch, "", "",
      bytes32(uint256(1)), bytes32(uint256(2)), 0, 0, 0, 0
    );
  }

  function _assertDelta(Int768 memory actual, int256 high, uint256 middle, uint256 low) internal pure {
    assertEq(actual.high, high, "signed high limb");
    assertEq(actual.middle, middle, "middle limb");
    assertEq(actual.low, low, "low limb");
  }

  function _oppositePayments(bool positiveRevealed, bool negativeRevealed, uint256 revealedAt)
    internal returns (Int768 memory)
  {
    bytes32 positiveHash = keccak256("wide-positive");
    bytes32 negativeHash = keccak256("wide-negative");
    secretReveals[positiveHash] = positiveRevealed ? revealedAt : 0;
    secretReveals[negativeHash] = negativeRevealed ? revealedAt : 0;
    ClauseEvaluator.Batch memory batch;
    batch.payment = new ClauseEvaluator.Payment[](2);
    batch.payment[0] = ClauseEvaluator.Payment(0, SignedAmount(false, MAX), 10, positiveHash);
    batch.payment[1] = ClauseEvaluator.Payment(0, SignedAmount(true, MAX), 10, negativeHash);
    batch.swap = new ClauseEvaluator.Swap[](0);
    batch.pull = new ClauseEvaluator.Pull[](0);
    Int768[] memory deltas = new Int768[](1);
    deltas[0] = WideMath.expand(WideMath.fromInt(7));
    uint256[] memory tokenIds = new uint256[](1);
    tokenIds[0] = 1;
    return transformer.applyBatch(
      deltas, tokenIds, abi.encode(batch), "", "",
      bytes32(uint256(1)), bytes32(uint256(2)), 0, 0, 0, 0
    )[0];
  }

  /// Each hash grants one signed movement. Revealing only one must preserve
  /// its full amount, even though revealing both cancels their net effect.
  function test_oppositeFullUint256HtlcsPreserveIndependentOutcomes() public {
    vm.warp(11);
    _assertDelta(_oppositePayments(false, false, 1), 0, 0, 7);
    _assertDelta(_oppositePayments(true, false, 1), 0, 1, 6);
    _assertDelta(_oppositePayments(false, true, 1), -1, MAX, 8);
    _assertDelta(_oppositePayments(true, true, 1), 0, 0, 7);
  }

  function test_lateSecretsDoNotApplyEitherFullWidthHtlc() public {
    vm.warp(11);
    _assertDelta(_oppositePayments(true, false, 11), 0, 0, 7);
    _assertDelta(_oppositePayments(false, true, 11), 0, 0, 7);
  }

  /// A forwarded payment is paid downstream until its deadline: nobody may settle it as unpaid before.
  function test_unrevealedHtlcBlocksUntilItsDeadlineHasPassed() public {
    vm.warp(10);
    vm.expectRevert(abi.encodeWithSelector(ClauseEvaluator.RevealWindowActive.selector, 10));
    this.oppositePayments(true, false, 1);
    _assertDelta(_oppositePayments(true, true, 1), 0, 0, 7);
    vm.warp(11);
    _assertDelta(_oppositePayments(true, false, 1), 0, 1, 6);
  }

  function oppositePayments(bool positiveRevealed, bool negativeRevealed, uint256 revealedAt)
    external returns (Int768 memory)
  {
    return _oppositePayments(positiveRevealed, negativeRevealed, revealedAt);
  }

  function test_unrevealedHtlcRejectsNegativeZeroAndPreservesPositiveZero() public {
    vm.warp(11);
    ClauseEvaluator.Batch memory batch;
    batch.payment = new ClauseEvaluator.Payment[](1);
    batch.payment[0] = ClauseEvaluator.Payment(0, SignedAmount(false, 0), 10, bytes32("unrevealed-zero"));
    batch.swap = new ClauseEvaluator.Swap[](0);
    batch.pull = new ClauseEvaluator.Pull[](0);
    Int768[] memory deltas = new Int768[](1);
    deltas[0] = Int768(0, 1, 7);
    uint256[] memory tokenIds = new uint256[](1);
    tokenIds[0] = 1;
    Int768[] memory result = transformer.applyBatch(
      deltas, tokenIds, abi.encode(batch), "", "",
      bytes32(uint256(1)), bytes32(uint256(2)), 0, 0, 0, 0
    );
    _assertDelta(result[0], 0, 1, 7);

    batch.payment[0].amount.negative = true;
    vm.expectRevert(WideMath.NonCanonicalSign.selector);
    transformer.applyBatch(
      deltas, tokenIds, abi.encode(batch), "", "",
      bytes32(uint256(1)), bytes32(uint256(2)), 0, 0, 0, 0
    );
  }

  function test_fullUint256SwapPartialFillPreservesExactOppositeLegs() public view {
    ClauseEvaluator.Batch memory batch;
    batch.payment = new ClauseEvaluator.Payment[](0);
    batch.swap = new ClauseEvaluator.Swap[](1);
    batch.swap[0] = ClauseEvaluator.Swap(1, 0, MAX, 1, MAX);
    batch.pull = new ClauseEvaluator.Pull[](0);
    uint256 expected = 57896928055670665928733867960092856710703453994410772906766553944782138277888;
    ClauseEvaluator.Arguments memory counterparty;
    counterparty.swapFills = new ClauseEvaluator.SwapFill[](1);
    counterparty.swapFills[0] = ClauseEvaluator.SwapFill(expected, expected);
    uint256[] memory tokenIds = new uint256[](2);
    tokenIds[0] = 1;
    tokenIds[1] = 2;
    Int768[] memory result = transformer.applyBatch(
      new Int768[](2), tokenIds, abi.encode(batch), "", abi.encode(counterparty),
      bytes32(uint256(1)), bytes32(uint256(2)), 0, 0, 0, 0
    );
    _assertDelta(result[0], -1, MAX, MAX - expected + 1);
    _assertDelta(result[1], 0, 0, expected);
  }
}
