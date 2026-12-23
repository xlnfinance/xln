// SPDX-License-Identifier: UNLICENSED
pragma solidity ^0.8.24;

import {console} from "forge-std/Test.sol";
import {XlnFixture, XlnHanko} from "../helpers/XlnFixture.sol";
import "../../../solidity/Types.sol";
import "../../../solidity/HashLadder.sol";
import {ClauseEvaluator} from "../../../solidity/ClauseEvaluator.sol";

/// Real signed starts/finalizations with a hard transaction allowance, not gas estimates.
abstract contract DisputeGasFixture is XlnFixture {
  uint256 internal constant BUDGET = 5_000_000;
  /// Mirrors the private ClauseEvaluator.TARGET_OPEN_SECONDS: a Pull names no time, so a Target
  /// Pull's reveal window opens with the dispute and ends three days later.
  uint256 internal constant TARGET_OPEN_SECONDS = 3 days;
  uint256 internal budget = BUDGET;

  uint16 internal pullRatio = 65535;
  uint256 internal chunkSize = 8;
  bool internal maximalStarter;
  bool internal irrelevantFills;
  bytes internal hostileStarter;
  uint256 internal savingsCount;
  bool internal wideSavings;

  function setUp() public { _deployXln(); }

  function _submitBudget(uint256 actor, Batch memory batch) internal returns (uint256 used) {
    bytes memory encoded = abi.encode(batch);
    uint256 nonce = dep.entityNonces(entity[actor]) + 1;
    bytes memory signature = _hanko(actor, XlnHanko.batchHash(dep.DOMAIN_SEPARATOR(), address(dep), entity[actor], encoded, nonce));
    bytes memory data = abi.encodeCall(dep.processBatch, (entity[actor], encoded, signature, nonce));
    // Treat even zero bytes as nonzero. EIP-7623 is a FLOOR, not an
    // additional execution charge: max(intrinsic + execution, calldata floor).
    uint256 overhead = 21_000 + data.length * 16;
    uint256 floor = 21_000 + data.length * 40;
    require(overhead < budget, "calldata exceeds gas budget");
    vm.cool(address(dep));
    vm.cool(address(ep));
    vm.cool(address(clauseEvaluator));
    uint256 before = gasleft();
    (bool ok,) = address(dep).call{gas: budget - overhead}(data);
    used = before - gasleft() + overhead;
    if (used < floor) used = floor;
    assertTrue(ok, "signed dispute must execute within its budget including calldata");
    assertLt(used, budget, "total dispute budget");
  }

  function _ladder(uint256 index) internal view returns (bytes32 fullHash, bytes32 root, HashLadderWitness memory witness) {
    witness.fullSecret = keccak256(abi.encode(index, "full"));
    witness.fillRatio = pullRatio;
    fullHash = HashLadder.hashFullSecret(witness.fullSecret);
    if (pullRatio == 65535) return (fullHash, keccak256(abi.encode(index, "root")), witness);
    for (uint8 i; i < 4; i++) {
      bytes32 base = keccak256(abi.encode(index, "nib", i));
      witness.reveals[i] = HashLadder.revealForNibble(base, HashLadder.nibbleAt(pullRatio, i));
    }
    root = HashLadder.partialRootFromReveals(pullRatio, witness.reveals);
  }

  function _reveal(uint256 payments, uint256 pulls) internal {
    for (uint256 i; i < payments; i++) dep.revealSecret(_paymentSecret(i));
    if (pulls == 0) return;
    Batch memory reveal = XlnHanko.emptyBatch();
    reveal.hashLadderRegistrations = new HashLadderRegistration[](pulls);
    for (uint256 i; i < pulls; i++) {
      (bytes32 fullHash, bytes32 root, HashLadderWitness memory witness) = _ladder(i);
      reveal.hashLadderRegistrations[i] = HashLadderRegistration(fullHash, root, witness);
    }
    console.log("reveal total conservative gas", _submitBudget(0, reveal));
  }

  function _paymentSecret(uint256 index) internal pure returns (bytes32) { return keccak256(abi.encode(index, "payment")); }

  function _body(uint256 tokens, uint256 payments, uint256 swaps, uint256 pulls, bool wide) internal view returns (ProofBody memory pb, bytes memory arguments) {
    pb.watchSeed = keccak256("gas-admission");
    pb.leftResponseSeconds = LEFT_RESPONSE_SECONDS;
    pb.rightResponseSeconds = RIGHT_RESPONSE_SECONDS;
    pb.tokenIds = new uint256[](tokens);
    pb.offdeltas = new Int512[](tokens);
    for (uint256 i; i < tokens; i++) {
      pb.tokenIds[i] = i + 1;
      // Exercise cold debt creation; wide values require both Uint512 limbs.
      pb.offdeltas[i] = wide ? Int512(1, 1) : Int512(1, 0);
    }
    uint256 clauses = (payments + chunkSize - 1) / chunkSize + (swaps + chunkSize - 1) / chunkSize + (pulls + chunkSize - 1) / chunkSize + (savingsCount + chunkSize - 1) / chunkSize;
    pb.transformers = new TransformerClause[](clauses);
    bytes[] memory args = new bytes[](clauses);
    uint256 clause;
    for (uint256 kind; kind < 4; kind++) {
      uint256 count = kind == 0 ? payments : kind == 1 ? swaps : kind == 2 ? pulls : savingsCount;
      for (uint256 offset; offset < count; offset += chunkSize) {
        uint256 n = count - offset < chunkSize ? count - offset : chunkSize;
        ClauseEvaluator.Batch memory b;
        b.payment = new ClauseEvaluator.Payment[](kind == 0 ? n : 0);
        b.swap = new ClauseEvaluator.Swap[](kind == 1 ? n : 0);
        b.pull = new ClauseEvaluator.Pull[](kind == 2 ? n : 0);
        b.loans = new ClauseEvaluator.TermLoan[](kind == 3 ? n : 0);
        ClauseEvaluator.Arguments memory a;
        a.swapFills = new ClauseEvaluator.SwapFill[](kind == 1 ? n : 0);
        for (uint256 i; i < n; i++) {
          if (kind == 0) {
            b.payment[i] = ClauseEvaluator.Payment(i % tokens, SignedAmount(false, 1), block.timestamp + DISPUTE_WINDOW_SECONDS + 100, keccak256(abi.encode(_paymentSecret(offset + i))));
          } else if (kind == 1) {
            a.swapFills[i] = ClauseEvaluator.SwapFill(1, 1);
            b.swap[i] = ClauseEvaluator.Swap(1, i % tokens, 1, (i + 1) % tokens, 1);
          } else if (kind == 2) {
            (bytes32 fullHash, bytes32 root,) = _ladder(offset + i);
            b.pull[i] = ClauseEvaluator.Pull(i % tokens, SignedAmount(false, 10000), false, fullHash, root);
          } else {
            uint256 principal = wideSavings ? type(uint256).max / 2 : 10000;
            // Principal plus both term and late coupons remains a full-width
            // uint256 claim. A half-width coupon doubled here would be invalid
            // at admission, so it cannot represent a signed production state.
            uint256 rateBps = wideSavings ? 5000 : 100;
            b.loans[i] = ClauseEvaluator.TermLoan(i % tokens, i % 2 == 0, principal, rateBps, 0, 0, 0, 0, 86400000, 86400000);
          }
        }
        Allowance[] memory allowances = new Allowance[](tokens);
        for (uint256 i; i < tokens; i++) {
          uint256 allowance = wideSavings ? type(uint256).max : 1000000;
          allowances[i] = Allowance(i, allowance, allowance);
        }
        pb.transformers[clause] = TransformerClause(address(clauseEvaluator), abi.encode(b), allowances);
        args[clause++] = abi.encode(a);
      }
    }
    arguments = clauses == 0 ? bytes("") : abi.encode(args);
  }

  function _exercise(uint256 tokens, uint256 payments, uint256 swaps, uint256 pulls, bool wide) internal {
    (ProofBody memory pb, bytes memory args) = _body(tokens, payments, swaps, pulls, wide);
    bytes memory starter = args;
    if (maximalStarter) {
      starter = new bytes(64 * 1024);
      for (uint256 offset; offset < starter.length; offset += 32) {
        assembly ("memory-safe") { mstore(add(add(starter, 32), offset), not(0)) }
      }
      for (uint256 i; i < args.length; i++) starter[i] = args[i];
    }
    if (irrelevantFills) {
      ClauseEvaluator.Arguments memory noise;
      noise.swapFills = new ClauseEvaluator.SwapFill[](1000);
      for (uint256 i; i < noise.swapFills.length; i++) noise.swapFills[i] = ClauseEvaluator.SwapFill(i, i);
      bytes[] memory clauses = new bytes[](1);
      clauses[0] = abi.encode(noise);
      starter = abi.encode(clauses);
    }
    // No secret is revealed, so the payments also hold the dispute open to their deadline.
    if (hostileStarter.length > 0) (starter, args) = (hostileStarter, bytes(""));
    bytes32 hash = keccak256(abi.encode(pb));
    bool proposerIsLeft = entity[1] < entity[0];
    Batch memory start = XlnHanko.emptyBatch();
    start.disputeStarts = new InitialDisputeProof[](1);
    start.disputeStarts[0] = InitialDisputeProof(entity[1], 1, proposerIsLeft, hash, pb, pb.watchSeed,
      _hanko(1, XlnHanko.disputeProofHash(address(dep), XlnHanko.accountKey(entity[0], entity[1]), 1, proposerIsLeft, hash, pb.watchSeed)), starter, "", bytes32(0));
    console.log("start total conservative gas", _submitBudget(0, start));
    _reveal(hostileStarter.length > 0 ? 0 : payments, pulls);
    // A Pull names no time: its window opens with the dispute, so a Target Pull holds finalization
    // until TARGET_OPEN_SECONDS after the start even past the dispute timeout. An unrevealed
    // payment keeps the dispute open for 100 seconds more.
    uint256 hold = DISPUTE_WINDOW_SECONDS;
    if (pulls > 0 && TARGET_OPEN_SECONDS > hold) hold = TARGET_OPEN_SECONDS;
    vm.warp(block.timestamp + hold + (hostileStarter.length > 0 ? 101 : 1));
    Batch memory finish = XlnHanko.emptyBatch();
    finish.disputeFinalizations = new FinalDisputeProof[](1);
    finish.disputeFinalizations[0] = FinalDisputeProof(entity[0], 1, 1, proposerIsLeft, hash, pb, starter, args, "", entity[0] < entity[1], false);
    console.log("finalize total conservative gas", _submitBudget(1, finish));
  }

}

contract DisputeGasAdmissionTest is DisputeGasFixture {
  function test_budget5m_coldDebts22() public { _exercise(22, 0, 0, 0, false); }
  function test_budget5m_wideColdDebts22() public { _exercise(22, 0, 0, 0, true); }
  function test_budget5m_payments32() public { _exercise(2, 32, 0, 0, false); }
  function test_budget5m_swaps32() public { _exercise(2, 0, 32, 0, false); }
  function test_budget5m_mixed32() public { _exercise(2, 16, 16, 0, false); }
  function test_budget5m_revealedPulls18() public { _exercise(2, 0, 0, 18, true); }
  function test_budget5m_mixedWithRevealedPulls() public { _exercise(3, 8, 8, 14, true); }

  function test_budget5m_irrelevantFills() public { irrelevantFills = true; chunkSize = 32; _exercise(7, 32, 0, 0, true); }

  /// The 5M charge prices the signed body. Hostile evidence is extra, but it must
  /// never push the finalization past one transaction (EIP-7825), or the Account is locked.
  function test_transactionCap_aliasedArguments() public {
    budget = 16_777_216;
    chunkSize = 16;
    ClauseEvaluator.Arguments memory noise;
    noise.swapFills = new ClauseEvaluator.SwapFill[](1015);
    for (uint256 i; i < noise.swapFills.length; i++) noise.swapFills[i] = ClauseEvaluator.SwapFill(i, i);
    bytes memory blob = abi.encode(noise);
    // Both bytes[] offsets share one tail, so 64 KiB of calldata is charged twice.
    hostileStarter = abi.encodePacked(uint256(0x20), uint256(2), uint256(0x40), uint256(0x40), blob.length, blob);
    _exercise(5, 32, 0, 0, true);
  }

  function test_budget5m_maxStarterTenDebts() public { maximalStarter = true; _exercise(10, 0, 0, 0, true); }
  function test_budget5m_maxStarterMmFrontier() public { maximalStarter = true; _exercise(5, 0, 32, 18, true); }

  function test_budget5m_partialPulls18() public { pullRatio = 65534; _exercise(5, 0, 32, 18, true); }

  function test_budget5m_mmFrontier() public { _exercise(5, 0, 32, 18, true); }

  function test_budget5m_savings80MaxStarter() public {
    maximalStarter = true;
    savingsCount = 80;
    chunkSize = 19;
    _exercise(1, 0, 0, 0, true);
  }

  function test_budget5m_savingsMixedMaxStarter() public {
    maximalStarter = true;
    savingsCount = 20;
    chunkSize = 19;
    _exercise(3, 8, 8, 8, true);
  }

  function test_budget5m_fullWidthSavings18MaxStarter() public {
    maximalStarter = true;
    wideSavings = true;
    savingsCount = 18;
    chunkSize = 1;
    _exercise(1, 0, 0, 0, true);
  }

  function testFuzz_budget5m_combinedStockFrontier(uint8 tokenSeed, uint8 paymentSeed, uint8 swapSeed, uint8 pullSeed) public {
    uint256 tokens = bound(uint256(tokenSeed), 1, 10);
    uint256 payments = bound(uint256(paymentSeed), 0, 32);
    uint256 swaps = bound(uint256(swapSeed), 0, 32);
    uint256 pulls = bound(uint256(pullSeed), 0, 18);
    uint256 charge = 3_000_000 + tokens * 200_000 + (10_000 + 50_000 + tokens * 4_000) * (payments + swaps + pulls);
    vm.assume(charge <= BUDGET && payments + swaps + pulls <= 32);
    maximalStarter = true;
    chunkSize = 1; // Full-width allowances may force one condition per clause.
    _exercise(tokens, payments, swaps, pulls, true);
  }
}
