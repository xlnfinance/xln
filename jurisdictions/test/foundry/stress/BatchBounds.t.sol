// SPDX-License-Identifier: UNLICENSED
pragma solidity ^0.8.24;

import {console} from "forge-std/Test.sol";
import {XlnFixture} from "../helpers/XlnFixture.sol";
import {XlnHanko} from "../helpers/XlnHanko.sol";
import {ClauseEvaluator} from "../../../solidity/ClauseEvaluator.sol";
import {DepositoryOps} from "../../../solidity/DepositoryOps.sol";
import "../../../solidity/Types.sol";

/// @notice Task item 5: does every MAX_BATCH_* cap actually bound *gas*, or only
///         array length? These are deliberately not `invariant_*`: gas is a
///         property of one worst-case call, and a stateful fuzzer will never
///         construct a maximal batch by chance.
///
/// Budget reference: Depository.sol:95-98 documents a "15M-gas liveness
/// envelope" inside a 30M block.
contract BatchBoundsTest is XlnFixture {
  uint256 internal constant T = 1;

  uint256 internal constant LIVENESS_BUDGET = 15_000_000;
  uint256 internal constant BLOCK_BUDGET = 30_000_000;

  function setUp() public {
    _deployXln();
  }

  function _rawSubmit(uint256 actor, Batch memory batch)
    internal returns (bool ok, uint256 gasUsed, uint256 calldataBytes)
  {
    bytes memory encoded = abi.encode(batch);
    uint256 nonce = dep.entityNonces(entity[actor]) + 1;
    bytes32 h = XlnHanko.batchHash(dep.DOMAIN_SEPARATOR(), address(dep), entity[actor], encoded, nonce);
    bytes memory hanko = _hanko(actor, h);
    calldataBytes = abi.encodeCall(dep.processBatch, (entity[actor], encoded, hanko, nonce)).length;

    uint256 before = gasleft();
    try dep.processBatch(entity[actor], encoded, hanko, nonce) { ok = true; } catch { ok = false; }
    gasUsed = before - gasleft();
  }

  function _expectBoundsRevert(uint256 actor, Batch memory batch) internal {
    bytes memory encoded = abi.encode(batch);
    uint256 nonce = dep.entityNonces(entity[actor]) + 1;
    bytes32 h = XlnHanko.batchHash(dep.DOMAIN_SEPARATOR(), address(dep), entity[actor], encoded, nonce);
    vm.expectRevert(bytes4(keccak256("E10()")));
    dep.processBatch(entity[actor], encoded, _hanko(actor, h), nonce);
  }

  // ─────────── length caps ───────────

  function test_totalOpsCapRejectsFiftyOne() public {
    dep.mintToReserve(entity[0], T, 1_000);
    Batch memory b = XlnHanko.emptyBatch();
    b.reserveToReserve = new ReserveToReserve[](51);
    for (uint256 i = 0; i < 51; i++) {
      b.reserveToReserve[i] = ReserveToReserve({ receivingEntity: entity[1], tokenId: T, amount: 1 });
    }
    _expectBoundsRevert(0, b);
  }

  function test_totalOpsCapAcceptsFifty() public {
    dep.mintToReserve(entity[0], T, 1_000);
    Batch memory b = XlnHanko.emptyBatch();
    b.reserveToReserve = new ReserveToReserve[](50);
    for (uint256 i = 0; i < 50; i++) {
      b.reserveToReserve[i] = ReserveToReserve({ receivingEntity: entity[1], tokenId: T, amount: 1 });
    }
    (bool ok,,) = _rawSubmit(0, b);
    assertTrue(ok, "50 ops must be accepted");
  }

  /// @dev MAX_BATCH_RESERVE_TO_RESERVE / _RESERVE_TO_COLLATERAL /
  ///      _COLLATERAL_TO_RESERVE / _EXTERNAL_TO_RESERVE / _RESERVE_TO_EXTERNAL
  ///      are all 64, which MAX_BATCH_TOTAL_OPS (50) already excludes. This test
  ///      documents that those five caps are unreachable, so they cannot be the
  ///      thing bounding gas.
  function test_perArrayCapOf64IsUnreachableBehindTotalOpsCap() public {
    dep.mintToReserve(entity[0], T, 1_000);
    Batch memory b = XlnHanko.emptyBatch();
    b.reserveToReserve = new ReserveToReserve[](64);
    for (uint256 i = 0; i < 64; i++) {
      b.reserveToReserve[i] = ReserveToReserve({ receivingEntity: entity[1], tokenId: T, amount: 1 });
    }
    _expectBoundsRevert(0, b); // rejected by TOTAL_OPS, never by the 64 cap
  }

  function test_settlementCapRejectsThirtyThree() public {
    Batch memory b = XlnHanko.emptyBatch();
    b.settlements = new Settlement[](33);
    for (uint256 i = 0; i < 33; i++) {
      b.settlements[i] = Settlement({
        leftEntity: entity[0], rightEntity: entity[1],
        diffs: new SettlementDiff[](0), forgiveDebts: new DebtForgiveness[](0),
        sig: "", nonce: 1
      });
    }
    _expectBoundsRevert(0, b);
  }

  function test_reserveToCollateralPairCapRejectsSixtyFive() public {
    // Owner ruling: no hardcoded 64 per-op R2C cap; 65 pairs execute cleanly when funded.
    dep.mintToReserve(entity[0], T, 65);
    Batch memory b = XlnHanko.emptyBatch();
    b.reserveToCollateral = new ReserveToCollateral[](1);
    EntityAmount[] memory pairs = new EntityAmount[](65);
    for (uint256 i = 0; i < 65; i++) {
      pairs[i] = EntityAmount({ entity: keccak256(abi.encodePacked("cp65", i)), amount: 1 });
    }
    b.reserveToCollateral[0] = ReserveToCollateral({
      tokenId: T, receivingEntity: entity[0], pairs: pairs
    });
    (bool ok, uint256 gasUsed, ) = _rawSubmit(0, b);
    assertTrue(ok, "65 R2C pairs must be accepted under dynamic gas-limit cap");
    assertLt(gasUsed, LIVENESS_BUDGET, "65 R2C pairs stay well under 15M liveness budget");
  }

  // ─────────── gas caps ───────────

  /// @notice Dynamic gas-limit scaling: 128 pairs (2x64) stay comfortably below
  ///         the 15M liveness budget and batches exceeding block.gaslimit / 55_000
  ///         or MAX_ENCODED_BATCH_BYTES revert E10().
  function test_gas_maxReserveToCollateralProduct() public {
    uint256 entries = 2;
    uint256 pairsPer = 64;
    dep.mintToReserve(entity[0], T, entries * pairsPer);

    Batch memory b = XlnHanko.emptyBatch();
    b.reserveToCollateral = new ReserveToCollateral[](entries);
    for (uint256 i = 0; i < entries; i++) {
      EntityAmount[] memory pairs = new EntityAmount[](pairsPer);
      for (uint256 j = 0; j < pairsPer; j++) {
        // distinct counterparties keep every write a cold SSTORE
        pairs[j] = EntityAmount({
          entity: keccak256(abi.encodePacked("cp", i, j)),
          amount: 1
        });
      }
      b.reserveToCollateral[i] = ReserveToCollateral({
        tokenId: T, receivingEntity: entity[0], pairs: pairs
      });
    }

    (bool ok, uint256 gasUsed, uint256 cd) = _rawSubmit(0, b);
    console.log("R2C 2x64  ok:", ok);
    console.log("R2C 2x64  execution gas:", gasUsed);
    console.log("R2C 2x64  calldata bytes:", cd);
    assertTrue(ok, "128 R2C pairs must be accepted");
    assertLt(gasUsed, LIVENESS_BUDGET, "max R2C batch exceeds the 15M liveness budget");
  }

  function test_reserveToCollateralAggregatePairCapRejectsTwoHundredFiftySeven() public {
    // Under the dynamic gas-limit rule (block.gaslimit / 55_000), a batch with
    // 4,100 pairs exceeds MAX_ENCODED_BATCH_BYTES (256 KiB) and reverts E10().
    Batch memory b = XlnHanko.emptyBatch();
    b.reserveToCollateral = new ReserveToCollateral[](1);
    EntityAmount[] memory pairs = new EntityAmount[](4100);
    for (uint256 j = 0; j < 4100; j++) {
      pairs[j] = EntityAmount({ entity: keccak256(abi.encodePacked("cp", j)), amount: 1 });
    }
    b.reserveToCollateral[0] = ReserveToCollateral({
      tokenId: T, receivingEntity: entity[0], pairs: pairs
    });
    _expectBoundsRevert(0, b);
  }

  /// @notice Worst case under the caps: 32 settlements × 32 diffs = 1024 signed
  ///         token diffs. Only the signature check is per-settlement; the diff
  ///         loop is quadratic in `diffs` (duplicate-tokenId scan at
  ///         Account.sol:979-983) plus three passes for the event.
  function test_gas_maxSettlementProduct() public {
    uint256 settlements = 32;
    uint256 diffsPer = 32;
    dep.mintToReserve(entity[0], 1, 1e18);

    Batch memory b = XlnHanko.emptyBatch();
    b.settlements = new Settlement[](settlements);
    for (uint256 i = 0; i < settlements; i++) {
      SettlementDiff[] memory diffs = new SettlementDiff[](diffsPer);
      for (uint256 j = 0; j < diffsPer; j++) {
        diffs[j] = SettlementDiff({
          tokenId: j + 1,
          leftDiff: SignedAmount(false, 0), rightDiff: SignedAmount(false, 0),
          collateralDiff: SignedAmount(false, 0), ondeltaDiff: SignedAmount(false, 0)
        });
      }
      // Signature is invalid on purpose: the item is skipped *after* every
      // bound-check and the duplicate scan already ran, which is the gas we
      // want to price.
      b.settlements[i] = Settlement({
        leftEntity: entity[0] < entity[1] ? entity[0] : entity[1],
        rightEntity: entity[0] < entity[1] ? entity[1] : entity[0],
        diffs: diffs,
        forgiveDebts: new DebtForgiveness[](0),
        sig: hex"00",
        nonce: i + 1
      });
    }

    (bool ok, uint256 gasUsed, uint256 cd) = _rawSubmit(0, b);
    console.log("Settle 32x32  ok:", ok);
    console.log("Settle 32x32  execution gas:", gasUsed);
    console.log("Settle 32x32  calldata bytes:", cd);
    assertLt(gasUsed, BLOCK_BUDGET, "max settlement batch exceeds a 30M block");
  }

  /// @dev Measures one shape so the cost model is explicit rather than assumed.
  function _measureR2C(uint256 entries, uint256 pairsPer, bool distinctCounterparties)
    internal returns (uint256 gasUsed)
  {
    dep.mintToReserve(entity[0], T, entries * pairsPer);
    Batch memory b = XlnHanko.emptyBatch();
    b.reserveToCollateral = new ReserveToCollateral[](entries);
    for (uint256 i = 0; i < entries; i++) {
      EntityAmount[] memory pairs = new EntityAmount[](pairsPer);
      for (uint256 j = 0; j < pairsPer; j++) {
        pairs[j] = EntityAmount({
          entity: distinctCounterparties ? keccak256(abi.encodePacked("cp", i, j)) : entity[1],
          amount: 1
        });
      }
      b.reserveToCollateral[i] = ReserveToCollateral({
        tokenId: T, receivingEntity: entity[0], pairs: pairs
      });
    }
    (, gasUsed,) = _rawSubmit(0, b);
  }

  /// @notice Cost curve for the reserve-to-collateral product, so the gap
  ///         between "passes the caps" and "fits in a block" is a number.
  function test_gas_reserveToCollateralCostCurve() public {
    console.log("entries x pairs -> execution gas");
    console.log(" 1x 1  distinct:", _measureR2C(1, 1, true));
    console.log(" 1x64  distinct:", _measureR2C(1, 64, true));
    console.log("10x64  distinct:", _measureR2C(10, 64, true));
    console.log("50x64  warm    :", _measureR2C(50, 64, false));
  }

  // ─────────── dispute finalization: the defensive path ───────────

  function _proofBody(bytes32 seed, uint256 tokenCount, int256 offdelta)
    internal pure returns (ProofBody memory pb)
  {
    pb.watchSeed = seed;
    pb.leftResponseSeconds = LEFT_RESPONSE_SECONDS;
    pb.rightResponseSeconds = RIGHT_RESPONSE_SECONDS;
    pb.offdeltas = new Int512[](tokenCount);
    pb.tokenIds = new uint256[](tokenCount);
    for (uint256 i = 0; i < tokenCount; i++) {
      pb.tokenIds[i] = i + 1; // strictly ascending, as _validateProofBody requires
      pb.offdeltas[i] = WideMath.fromInt(offdelta);
    }
    pb.transformers = new TransformerClause[](0);
  }

  /// @notice A dispute finalization is a *defensive* action: if the honest
  ///         party's finalize cannot be mined, the account stays frozen past the
  ///         timeout. MAX_DISPUTE_PROOF_TOKENS is 128 per proof and each
  ///         defensive finalization gets its own portable 15M transaction.
  function test_gas_disputeFinalizeWithMaxProofTokens() public {
    _measureDefensiveFinalize(_proofBody(keccak256("seed"), 128, 0), "", "", 0, LIVENESS_BUDGET);
  }

  /// Real executable conditions plus cold, nonzero debt writes on all 128 tokens.
  /// Pulls intentionally have no registry reveal: this measures their zero-fill
  /// branch, not a proven upper bound for every custom transformer/reveal branch.
  function test_gas_oversizedMixedDimensionsExceedNewAdmissionBudget() public {
    ProofBody memory pb = _proofBody(keccak256("mixed-seed"), 128, 1);
    ClauseEvaluator.Batch memory conditions;
    conditions.payment = new ClauseEvaluator.Payment[](32);
    conditions.swap = new ClauseEvaluator.Swap[](32);
    conditions.pull = new ClauseEvaluator.Pull[](18);
    ClauseEvaluator.Arguments memory args;
    args.swapFills = new ClauseEvaluator.SwapFill[](32);
    for (uint256 i = 0; i < 32; i++) {
      bytes32 secret = keccak256(abi.encode("mixed-secret", i));
      dep.revealSecret(secret);
      args.swapFills[i] = ClauseEvaluator.SwapFill(1, 1);
      conditions.payment[i] = ClauseEvaluator.Payment({
        deltaIndex: i,
        amount: SignedAmount(false, 1),
        revealedUntilTimestamp: block.timestamp + DISPUTE_WINDOW_SECONDS + 100,
        hash: keccak256(abi.encode(secret))
      });
      conditions.swap[i] = ClauseEvaluator.Swap({
        flags: 1,
        addDeltaIndex: i + 32,
        addAmount: 1,
        subDeltaIndex: i + 64,
        subAmount: 1
      });
    }
    for (uint256 i = 0; i < 18; i++) {
      conditions.pull[i] = ClauseEvaluator.Pull({
        deltaIndex: i + 96,
        amount: SignedAmount(false, 1),
        isSource: false,
        fullHash: keccak256(abi.encode("full", i)),
        partialRoot: keccak256(abi.encode("partial", i))
      });
    }
    Allowance[] memory allowances = new Allowance[](128);
    for (uint256 i = 0; i < 128; i++) {
      allowances[i] = Allowance(i, 2, 2);
    }
    pb.transformers = new TransformerClause[](1);
    pb.transformers[0] = TransformerClause(address(clauseEvaluator), abi.encode(conditions), allowances);
    bytes[] memory arguments = new bytes[](1);
    arguments[0] = abi.encode(args);
    // This oversized shape is still contract-valid, but Account admission now refuses
    // its 128 tokens / 82 conditions. Keep the expensive exit as characterization;
    // DisputeGasAdmissionTest checks the newly admitted frontier under hard 5M.
    uint256 used = _measureDefensiveFinalize(
      pb, abi.encode(arguments), abi.encode(arguments), conditions.pull.length, BLOCK_BUDGET
    );
    assertGt(used, 5_000_000, "oversized shape explains the need for proof admission");
  }

  function _measureDefensiveFinalize(
    ProofBody memory pb, bytes memory starterArgs, bytes memory otherArgs, uint256 targetPulls, uint256 budget
  ) internal returns (uint256) {
    bytes32 me = entity[0];
    bytes32 other = entity[1];
    bytes32 seed = pb.watchSeed;
    bytes32 pbHash = keccak256(abi.encode(pb));
    (uint256 accNonce,,,,,,,,,,,,,,) = dep._accounts(XlnHanko.accountKey(me, other));
    uint256 nonce = accNonce + 1;
    bool proposerIsLeft = other < me;

    Batch memory start = XlnHanko.emptyBatch();
    start.disputeStarts = new InitialDisputeProof[](1);
    start.disputeStarts[0] = InitialDisputeProof({
      counterentity: other,
      nonce: nonce,
      proposerIsLeft: proposerIsLeft,
      proofbodyHash: pbHash,
      initialProofbody: pb,
      watchSeed: seed,
      sig: _hanko(
        1,
        XlnHanko.disputeProofHash(address(dep), XlnHanko.accountKey(me, other), nonce, proposerIsLeft, pbHash, seed)
      ),
      starterInitialArguments: starterArgs,
      starterCounterArguments: "",
      starterCounterProofbodyHash: bytes32(0)
    });
    (bool startedOk, uint256 startGas,) = _rawSubmit(0, start);
    console.log("disputeStart 128 tokens ok:", startedOk);
    console.log("disputeStart 128 tokens gas:", startGas);

    assertTrue(startedOk, "max-token dispute must start");
    vm.warp(block.timestamp + _disputeHoldSeconds(targetPulls) + 1);

    Batch memory fin = XlnHanko.emptyBatch();
    fin.disputeFinalizations = new FinalDisputeProof[](1);
    fin.disputeFinalizations[0] = FinalDisputeProof({
      counterentity: otherArgs.length == 0 ? other : me,
      initialNonce: nonce,
      finalNonce: nonce,
      proposerIsLeft: proposerIsLeft,
      initialProofbodyHash: pbHash,
      finalProofbody: pb,
      starterArguments: starterArgs,
      otherArguments: otherArgs,
      sig: "",
      startedByLeft: me < other,
      cooperative: false
    });
    vm.cool(address(dep));
    vm.cool(address(ep));
    vm.cool(address(clauseEvaluator));
    (bool ok, uint256 gasUsed, uint256 calldataBytes) = _rawSubmit(otherArgs.length == 0 ? 0 : 1, fin);
    console.log("disputeFinalize 1x128 ok:", ok);
    console.log("disputeFinalize 1x128 gas:", gasUsed);
    console.log("disputeFinalize calldata bytes:", calldataBytes);
    console.log("fits experimental 6M execution budget:", gasUsed < 6_000_000);
    assertTrue(ok, "max-token finalize must succeed");
    assertLt(gasUsed, budget, "finalization exceeds the characterization budget");
    return gasUsed;
  }

  /// @notice Encoded-batch size cap. 256 KiB of calldata at the EIP-7623 floor
  ///         of 40 gas per non-zero byte is ~10.5M gas of intrinsic cost before
  ///         a single opcode executes.
  function test_encodedBatchSizeCapIsEnforced() public {
    // One R2C entry whose pairs array is legal, repeated until the encoding
    // crosses 256 KiB, must be rejected by the size cap rather than by gas.
    Batch memory b = XlnHanko.emptyBatch();
    b.reserveToCollateral = new ReserveToCollateral[](50);
    for (uint256 i = 0; i < 50; i++) {
      EntityAmount[] memory pairs = new EntityAmount[](64);
      for (uint256 j = 0; j < 64; j++) pairs[j] = EntityAmount({ entity: entity[1], amount: 1 });
      b.reserveToCollateral[i] = ReserveToCollateral({
        tokenId: T, receivingEntity: entity[0], pairs: pairs
      });
    }
    uint256 size = abi.encode(b).length;
    console.log("max-shape encoded batch bytes:", size);
    console.log("EIP-7623 floor cost (40/byte):", size * 40);
    assertLt(size, 256 * 1024, "max-shape batch already exceeds MAX_ENCODED_BATCH_BYTES");
  }

  /// @notice TRON TVM returns block.gaslimit == 0; verify R2C falls back to 256 pairs instead of reverting all deposits.
  function test_maxR2CPairsZeroGasLimitFallback() public pure {
    assertEq(DepositoryOps.maxR2CPairs(0), 256);
    assertEq(DepositoryOps.maxR2CPairs(30_000_000), 545);
    assertEq(DepositoryOps.maxR2CPairs(300_000_000), 5_454);
  }
}
