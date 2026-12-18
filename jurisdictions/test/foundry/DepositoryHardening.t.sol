// SPDX-License-Identifier: UNLICENSED
pragma solidity ^0.8.24;

import {XlnFixture} from "./helpers/XlnFixture.sol";
import {XlnHanko} from "./helpers/XlnHanko.sol";
import "../../solidity/HashLadder.sol";
import "../../solidity/HashLadderRegistry.sol";
import "../../solidity/Types.sol";

/// @notice Hardening tests for standalone Source hash-ladder reveal, permissionless
///         secret reveal, and zero-reserve debt-sweep skip in `_settleShortfall`.
contract DepositoryHardeningTest is XlnFixture {
  event SecretRevealed(bytes32 indexed hashlock, bytes32 indexed revealer, bytes32 secret);

  bytes32 private constant SOURCE_HASH_LADDER_REVEAL_DOMAIN =
    keccak256("XLN_SOURCE_HASH_LADDER_REVEAL");

  function setUp() public {
    vm.warp(1_700_000_000);
    _deployXln();
  }

  function _sourceRevealDigest(
    bytes32 sourceHub,
    HashLadderRegistration memory reg
  ) private view returns (bytes32) {
    return keccak256(abi.encode(
      SOURCE_HASH_LADDER_REVEAL_DOMAIN, block.chainid, address(dep), sourceHub, reg
    ));
  }

  function _buildFullSourceReg(
    bytes32 counterparty,
    bytes32 fullSecret,
    bytes32 partialRoot,
    bool targetRole
  ) private pure returns (HashLadderRegistration memory) {
    return HashLadderRegistration({
      counterpartyEntity: counterparty,
      targetRole: targetRole,
      fullHash: HashLadder.hashFullSecret(fullSecret),
      partialRoot: partialRoot,
      witness: HashLadderWitness({
        fillRatio: type(uint16).max,
        fullSecret: fullSecret,
        reveals: [bytes32(0), bytes32(0), bytes32(0), bytes32(0)]
      })
    });
  }

  function _buildPartialSourceReg(
    bytes32 counterparty,
    bytes32 fullHash,
    bytes32 partialRoot,
    uint16 fillRatio,
    bytes32[4] memory reveals
  ) private pure returns (HashLadderRegistration memory) {
    return HashLadderRegistration({
      counterpartyEntity: counterparty,
      targetRole: false,
      fullHash: fullHash,
      partialRoot: partialRoot,
      witness: HashLadderWitness({
        fillRatio: fillRatio,
        fullSecret: bytes32(0),
        reveals: reveals
      })
    });
  }

  function test_registerSourceHashLadderReveal_validAndReplaySafe() public {
    bytes32 fullSecret = keccak256("src-full-secret");
    bytes32 partialRoot = keccak256("src-partial-root");
    HashLadderRegistration memory reg = _buildFullSourceReg(entity[1], fullSecret, partialRoot, false);
    bytes32 ladderHash = keccak256(abi.encodePacked(reg.fullHash, reg.partialRoot));
    bytes memory hanko = _hanko(0, _sourceRevealDigest(entity[0], reg));

    uint256 firstTs = block.timestamp;
    dep.registerSourceHashLadderReveal(entity[0], reg, hanko);
    (uint16 ratio, uint256 revealedAt) = dep.getHashLadderReveal(entity[0], entity[1], ladderHash, false);
    assertEq(ratio, type(uint16).max);
    assertEq(revealedAt, firstTs);

    // Exact replay after time advances preserves the original first-seen timestamp.
    vm.warp(firstTs + 30);
    dep.registerSourceHashLadderReveal(entity[0], reg, hanko);
    (ratio, revealedAt) = dep.getHashLadderReveal(entity[0], entity[1], ladderHash, false);
    assertEq(ratio, type(uint16).max);
    assertEq(revealedAt, firstTs);
  }

  function test_registerSourceHashLadderReveal_rejectsWrongRoleWrongSignerAndConflict() public {
    bytes32 fullSecret = keccak256("src-reject-secret");
    bytes32 fullHash = HashLadder.hashFullSecret(fullSecret);
    uint16 partialRatio = 1000;
    bytes32[4] memory reveals;
    for (uint8 i = 0; i < 4; i++) {
      bytes32 base = keccak256(abi.encode("src-reject-nib", i));
      reveals[i] = HashLadder.revealForNibble(base, HashLadder.nibbleAt(partialRatio, i));
    }
    bytes32 partialRoot = HashLadder.partialRootFromReveals(partialRatio, reveals);

    // 1. targetRole == true must revert E1().
    HashLadderRegistration memory wrongRole = _buildFullSourceReg(entity[1], fullSecret, partialRoot, true);
    bytes memory wrongRoleHanko = _hanko(0, _sourceRevealDigest(entity[0], wrongRole));
    vm.expectRevert(E1.selector);
    dep.registerSourceHashLadderReveal(entity[0], wrongRole, wrongRoleHanko);

    // 2. Wrong signer (entity[1] signing for sourceHub = entity[0]) must revert E4().
    HashLadderRegistration memory validReg = _buildFullSourceReg(entity[1], fullSecret, partialRoot, false);
    bytes memory wrongSignerHanko = _hanko(1, _sourceRevealDigest(entity[0], validReg));
    vm.expectRevert(E4.selector);
    dep.registerSourceHashLadderReveal(entity[0], validReg, wrongSignerHanko);

    // 3. Zero sourceHub must revert E4().
    bytes memory zeroEntityHanko = _hanko(0, _sourceRevealDigest(bytes32(0), validReg));
    vm.expectRevert(E4.selector);
    dep.registerSourceHashLadderReveal(bytes32(0), validReg, zeroEntityHanko);

    // 4. Register valid full reveal, then conflicting valid partial reveal on same ladder -> E12().
    bytes memory validHanko = _hanko(0, _sourceRevealDigest(entity[0], validReg));
    dep.registerSourceHashLadderReveal(entity[0], validReg, validHanko);

    HashLadderRegistration memory conflictPart = _buildPartialSourceReg(
      entity[1], fullHash, partialRoot, partialRatio, reveals
    );
    bytes memory conflictHanko = _hanko(0, _sourceRevealDigest(entity[0], conflictPart));
    vm.expectRevert(HashLadderRegistry.E12.selector);
    dep.registerSourceHashLadderReveal(entity[0], conflictPart, conflictHanko);
  }

  function test_revealSecret_permissionlessAndIdempotent() public {
    bytes32 secret = keccak256("permissionless-htlc-secret");
    bytes32 hashlock = keccak256(abi.encode(secret));
    bytes32 revealer = bytes32(uint256(uint160(signer[2])));

    assertEq(dep.secretReveals(hashlock), 0);

    uint256 firstTs = block.timestamp;
    vm.expectEmit(true, true, false, true, address(dep));
    emit SecretRevealed(hashlock, revealer, secret);
    vm.prank(signer[2]);
    dep.revealSecret(secret);

    assertEq(dep.secretReveals(hashlock), firstTs);

    // Duplicate reveal by another caller later preserves first-seen timestamp.
    vm.warp(firstTs + 42);
    bytes32 secondRevealer = bytes32(uint256(uint160(signer[3])));
    vm.expectEmit(true, true, false, true, address(dep));
    emit SecretRevealed(hashlock, secondRevealer, secret);
    vm.prank(signer[3]);
    dep.revealSecret(secret);

    assertEq(dep.secretReveals(hashlock), firstTs);
  }

  function _openShortfallDebt(uint256 debtorIdx, uint256 creditorIdx, uint256 debtAmount, bytes32 tag) internal {
    bool debtorIsLeft = entity[debtorIdx] < entity[creditorIdx];
    int256 offdelta = debtorIsLeft ? -int256(debtAmount) : int256(debtAmount);
    ProofBody memory pb;
    pb.watchSeed = keccak256(abi.encode("hardening-shortfall", tag, debtorIdx, creditorIdx));
    pb.leftResponseSeconds = LEFT_RESPONSE_SECONDS;
    pb.rightResponseSeconds = RIGHT_RESPONSE_SECONDS;
    pb.tokenIds = new uint256[](1);
    pb.tokenIds[0] = TOKEN_ERC20;
    pb.offdeltas = new Int512[](1);
    pb.offdeltas[0] = WideMath.fromInt(offdelta);
    bytes32 pbHash = keccak256(abi.encode(pb));
    bytes memory key = XlnHanko.accountKey(entity[debtorIdx], entity[creditorIdx]);

    Batch memory start = XlnHanko.emptyBatch();
    start.disputeStarts = new InitialDisputeProof[](1);
    start.disputeStarts[0] = InitialDisputeProof({
      counterentity: entity[creditorIdx],
      nonce: 1,
      proposerIsLeft: entity[creditorIdx] < entity[debtorIdx],
      proofbodyHash: pbHash,
      initialProofbody: pb,
      watchSeed: pb.watchSeed,
      sig: _hanko(creditorIdx, XlnHanko.disputeProofHash(address(dep), key, 1, entity[creditorIdx] < entity[debtorIdx], pbHash, pb.watchSeed)),
      starterInitialArguments: "",
      starterCounterArguments: "",
      starterCounterProofCommitment: bytes32(0)
    });
    assertTrue(_submit(debtorIdx, start));

    Batch memory fin = XlnHanko.emptyBatch();
    fin.disputeFinalizations = new FinalDisputeProof[](1);
    fin.disputeFinalizations[0] = FinalDisputeProof({
      counterentity: entity[debtorIdx],
      initialNonce: 1,
      finalNonce: 1,
      proposerIsLeft: entity[creditorIdx] < entity[debtorIdx],
      initialProofbodyHash: pbHash,
      finalProofbody: pb,
      starterArguments: "",
      otherArguments: "",
      sig: "",
      startedByLeft: debtorIsLeft,
      cooperative: false
    });
    assertTrue(_submit(creditorIdx, fin));
  }

  function test_settleShortfall_zeroReserveSkipsDebtSweepCleanly() public {
    assertEq(dep._reserves(entity[0], TOKEN_ERC20), 0);

    // Create two sequential shortfall debts while debtor reserve is strictly 0.
    _openShortfallDebt(0, 1, 100, "first");
    assertEq(dep.activeDebts(entity[0]), 1);
    assertEq(dep.inActiveDebts(entity[1]), 1);
    assertEq(dep._debtIndex(entity[0], TOKEN_ERC20), 0);

    _openShortfallDebt(0, 2, 75, "second");
    assertEq(dep._reserves(entity[0], TOKEN_ERC20), 0);
    assertEq(dep._reserves(entity[1], TOKEN_ERC20), 0);
    assertEq(dep._reserves(entity[2], TOKEN_ERC20), 0);
    assertEq(dep.activeDebts(entity[0]), 2);
    assertEq(dep.inActiveDebts(entity[1]), 1);
    assertEq(dep.inActiveDebts(entity[2]), 1);
    assertEq(dep._debtIndex(entity[0], TOKEN_ERC20), 0);
    (uint256 hi, uint256 mid, uint256 lo) = dep.debtOutstanding(entity[0], TOKEN_ERC20);
    assertEq(hi, 0);
    assertEq(mid, 0);
    assertEq(lo, 175);

    // Positive control: once debtor holds a positive reserve, `_settleShortfall` still
    // enforces FIFO debts before settling the new shortfall.
    dep.mintToReserve(entity[0], TOKEN_ERC20, 120);
    _openShortfallDebt(0, 3, 50, "third");
    assertEq(dep._reserves(entity[1], TOKEN_ERC20), 100, "first FIFO debt settled");
    assertEq(dep._reserves(entity[2], TOKEN_ERC20), 20, "second FIFO debt partially paid");
    assertEq(dep._reserves(entity[3], TOKEN_ERC20), 0, "new shortfall queued behind FIFO");
    assertEq(dep._reserves(entity[0], TOKEN_ERC20), 0);
    assertEq(dep._debtIndex(entity[0], TOKEN_ERC20), 1);
  }
}
