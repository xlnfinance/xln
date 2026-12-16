// SPDX-License-Identifier: UNLICENSED
pragma solidity ^0.8.24;

import {XlnFixture} from "../helpers/XlnFixture.sol";
import {XlnHanko} from "../helpers/XlnHanko.sol";
import {ClauseEvaluator} from "../../../solidity/ClauseEvaluator.sol";
import "../../../solidity/EntityTypes.sol";
import "../../../solidity/HankoVerifier.sol";
import "../../../solidity/HashLadder.sol";
import "../../../solidity/HashLadderRegistry.sol";
import "../../../solidity/Types.sol";

/// @notice Explicit adversarial boundary vectors for Hanko, HashLadder, Debt FIFO, and Dispute deadlines.
contract AdversarialVectorsTest is XlnFixture {
  uint256 internal constant SECP256K1_N =
    0xFFFFFFFFFFFFFFFFFFFFFFFFFFFFFFFEBAAEDCE6AF48A03BBFD25E8CD0364141;

  function setUp() public {
    _deployXln();
  }

  function _expectSubmitReverts(uint256 actorIndex, Batch memory batch) internal {
    bytes memory encoded = abi.encode(batch);
    uint256 nonce = dep.entityNonces(entity[actorIndex]) + 1;
    bytes32 h = XlnHanko.batchHash(dep.DOMAIN_SEPARATOR(), address(dep), entity[actorIndex], encoded, nonce);
    bytes memory hanko = _hanko(actorIndex, h);
    vm.expectRevert();
    dep.processBatch(entity[actorIndex], encoded, hanko, nonce);
  }

  function test_hankoRejectsDuplicateSignerIndex() public view {
    bytes32 hash = keccak256("dup-signer");
    (uint8 v, bytes32 r, bytes32 s) = vm.sign(pk[0], hash);
    bytes32[] memory members = new bytes32[](2);
    members[0] = bytes32(uint256(uint160(signer[0])));
    members[1] = bytes32(uint256(uint160(signer[0])));
    uint16[] memory powers = new uint16[](2);
    powers[0] = 1;
    powers[1] = 1;
    bytes32 entityId = keccak256(abi.encode(Board(2, members, powers, 0, 0, 0)));

    uint256[] memory indexes = new uint256[](2);
    indexes[0] = 0;
    indexes[1] = 0;
    uint256[] memory weights = new uint256[](2);
    weights[0] = 1;
    weights[1] = 1;
    HankoVerifier.HankoClaim[] memory claims = new HankoVerifier.HankoClaim[](1);
    claims[0] = HankoVerifier.HankoClaim(entityId, indexes, weights, 2, 0, 0, 0);

    bytes memory hanko = abi.encode(HankoVerifier.HankoBytes(
      new bytes32[](0),
      XlnHanko.packSignature(v, r, s),
      claims,
      new bytes[](0)
    ));
    try ep.verifyCurrentHankoSignature(hanko, hash) returns (bytes32, bool ok) {
      assertFalse(ok, "duplicate signer index satisfied quorum");
    } catch {}
  }

  function test_hankoRejectsOutOfRangeIndex() public view {
    bytes32 hash = keccak256("oob-index");
    (uint8 v, bytes32 r, bytes32 s) = vm.sign(pk[0], hash);
    bytes32[] memory members = new bytes32[](1);
    members[0] = bytes32(uint256(uint160(signer[0])));
    uint16[] memory powers = new uint16[](1);
    powers[0] = 1;
    bytes32 entityId = keccak256(abi.encode(Board(1, members, powers, 0, 0, 0)));

    uint256[] memory indexes = new uint256[](1);
    indexes[0] = 5; // out of range (only 1 signature at index 0)
    uint256[] memory weights = new uint256[](1);
    weights[0] = 1;
    HankoVerifier.HankoClaim[] memory claims = new HankoVerifier.HankoClaim[](1);
    claims[0] = HankoVerifier.HankoClaim(entityId, indexes, weights, 1, 0, 0, 0);

    bytes memory hanko = abi.encode(HankoVerifier.HankoBytes(
      new bytes32[](0),
      XlnHanko.packSignature(v, r, s),
      claims,
      new bytes[](0)
    ));
    try ep.verifyCurrentHankoSignature(hanko, hash) returns (bytes32, bool ok) {
      assertFalse(ok, "out-of-range index satisfied quorum");
    } catch {}
  }

  function test_hankoRejectsZeroWeightQuorum() public view {
    bytes32 hash = keccak256("zero-weight");
    (uint8 v, bytes32 r, bytes32 s) = vm.sign(pk[0], hash);
    bytes32[] memory members = new bytes32[](1);
    members[0] = bytes32(uint256(uint160(signer[0])));
    uint16[] memory powers = new uint16[](1);
    powers[0] = 0;
    bytes32 entityId = keccak256(abi.encode(Board(1, members, powers, 0, 0, 0)));

    uint256[] memory indexes = new uint256[](1);
    indexes[0] = 0;
    uint256[] memory weights = new uint256[](1);
    weights[0] = 0;
    HankoVerifier.HankoClaim[] memory claims = new HankoVerifier.HankoClaim[](1);
    claims[0] = HankoVerifier.HankoClaim(entityId, indexes, weights, 1, 0, 0, 0);

    bytes memory hanko = abi.encode(HankoVerifier.HankoBytes(
      new bytes32[](0),
      XlnHanko.packSignature(v, r, s),
      claims,
      new bytes[](0)
    ));
    try ep.verifyCurrentHankoSignature(hanko, hash) returns (bytes32, bool ok) {
      assertFalse(ok, "zero-weight signature satisfied threshold");
    } catch {}
  }

  function test_hankoRejectsHighSMalleability() public view {
    bytes32 hash = keccak256("high-s");
    (uint8 v, bytes32 r, bytes32 s) = vm.sign(pk[0], hash);
    uint256 malleatedS = SECP256K1_N - uint256(s);
    uint8 malleatedV = v == 27 ? 28 : 27;
    bytes memory hanko = XlnHanko.encodeSingleSignerHanko(entity[0], malleatedV, r, bytes32(malleatedS));
    try ep.verifyCurrentHankoSignature(hanko, hash) returns (bytes32, bool ok) {
      assertFalse(ok, "high-s malleated ECDSA signature accepted");
    } catch {}
  }

  function test_hankoAcceptsValidSingleAndTwoOfTwoBoard() public view {
    bytes32 singleHash = keccak256("valid-single");
    (uint8 v0, bytes32 r0, bytes32 s0) = vm.sign(pk[0], singleHash);
    bytes memory singleHanko = XlnHanko.encodeSingleSignerHanko(entity[0], v0, r0, s0);
    (bytes32 verifiedSingle, bool okSingle) = ep.verifyCurrentHankoSignature(singleHanko, singleHash);
    assertTrue(okSingle, "valid single-signer hanko failed");
    assertEq(verifiedSingle, entity[0]);

    bytes32 multiHash = keccak256("valid-2of2");
    (uint8 mv0, bytes32 mr0, bytes32 ms0) = vm.sign(pk[0], multiHash);
    (uint8 mv1, bytes32 mr1, bytes32 ms1) = vm.sign(pk[1], multiHash);
    bytes32[] memory members = new bytes32[](2);
    members[0] = bytes32(uint256(uint160(signer[0])));
    members[1] = bytes32(uint256(uint160(signer[1])));
    uint16[] memory powers = new uint16[](2);
    powers[0] = 1;
    powers[1] = 1;
    bytes32 entityId = keccak256(abi.encode(Board(2, members, powers, 0, 0, 0)));

    uint256[] memory indexes = new uint256[](2);
    indexes[0] = 0;
    indexes[1] = 1;
    uint256[] memory weights = new uint256[](2);
    weights[0] = 1;
    weights[1] = 1;
    HankoVerifier.HankoClaim[] memory claims = new HankoVerifier.HankoClaim[](1);
    claims[0] = HankoVerifier.HankoClaim(entityId, indexes, weights, 2, 0, 0, 0);

    uint8 bits = (mv0 == 28 ? uint8(1) : uint8(0)) | (mv1 == 28 ? uint8(2) : uint8(0));
    bytes memory sigs = abi.encodePacked(mr0, ms0, mr1, ms1, bytes1(bits));
    bytes memory multiHanko = abi.encode(HankoVerifier.HankoBytes(new bytes32[](0), sigs, claims, new bytes[](0)));
    (bytes32 verifiedMulti, bool okMulti) = ep.verifyCurrentHankoSignature(multiHanko, multiHash);
    assertTrue(okMulti, "valid 2-of-2 board hanko failed");
    assertEq(verifiedMulti, entityId);
  }

  function test_hashLadderRejectsConflictingRetryBothRoles() public {
    bytes32 fullSecret = keccak256("hl-adv-secret");
    bytes32 fullHash = HashLadder.hashFullSecret(fullSecret);
    uint16 partialRatio = 1000;
    bytes32[4] memory reveals;
    for (uint8 i = 0; i < 4; i++) {
      bytes32 base = keccak256(abi.encode("hl-adv-nib", i));
      reveals[i] = HashLadder.revealForNibble(base, HashLadder.nibbleAt(partialRatio, i));
    }
    bytes32 partialRoot = HashLadder.partialRootFromReveals(partialRatio, reveals);

    ProofBody memory pb;
    pb.watchSeed = keccak256("hl-adv-watch");
    pb.leftResponseSeconds = LEFT_RESPONSE_SECONDS;
    pb.rightResponseSeconds = RIGHT_RESPONSE_SECONDS;
    pb.tokenIds = new uint256[](1);
    pb.tokenIds[0] = TOKEN_ERC20;
    pb.offdeltas = new Int512[](1);
    pb.offdeltas[0] = WideMath.fromInt(0);
    bytes32 pbHash = keccak256(abi.encode(pb));
    bytes memory key = XlnHanko.accountKey(entity[0], entity[1]);
    Batch memory start = XlnHanko.emptyBatch();
    start.disputeStarts = new InitialDisputeProof[](1);
    start.disputeStarts[0] = InitialDisputeProof({
      counterentity: entity[1],
      nonce: 1,
      proposerIsLeft: entity[1] < entity[0],
      proofbodyHash: pbHash,
      initialProofbody: pb,
      watchSeed: pb.watchSeed,
      sig: _hanko(1, XlnHanko.disputeProofHash(address(dep), key, 1, entity[1] < entity[0], pbHash, pb.watchSeed)),
      starterInitialArguments: "",
      starterCounterArguments: "",
      starterCounterProofCommitment: bytes32(0)
    });
    assertTrue(_submit(0, start));

    HashLadderWitness memory wPartial = HashLadderWitness({
      fillRatio: partialRatio,
      fullSecret: bytes32(0),
      reveals: reveals
    });
    HashLadderWitness memory wFull = HashLadderWitness({
      fillRatio: type(uint16).max,
      fullSecret: fullSecret,
      reveals: [bytes32(0), bytes32(0), bytes32(0), bytes32(0)]
    });
    HashLadderRegistration memory regSrc = HashLadderRegistration({
      counterpartyEntity: entity[1],
      targetRole: false,
      fullHash: fullHash,
      partialRoot: partialRoot,
      witness: wPartial
    });
    Batch memory bSrc = XlnHanko.emptyBatch();
    bSrc.hashLadderRegistrations = new HashLadderRegistration[](1);
    bSrc.hashLadderRegistrations[0] = regSrc;
    assertTrue(_submit(0, bSrc));

    // Conflicting valid-witness Source ratio on same ladder must revert (E12)
    regSrc.witness = wFull;
    Batch memory bSrcBad = XlnHanko.emptyBatch();
    bSrcBad.hashLadderRegistrations = new HashLadderRegistration[](1);
    bSrcBad.hashLadderRegistrations[0] = regSrc;
    bytes memory badSrcEncoded = abi.encode(bSrcBad);
    uint256 badSrcNonce = dep.entityNonces(entity[0]) + 1;
    bytes memory badSrcHanko = _hanko(
      0,
      XlnHanko.batchHash(dep.DOMAIN_SEPARATOR(), address(dep), entity[0], badSrcEncoded, badSrcNonce)
    );
    vm.expectRevert(HashLadderRegistry.E12.selector);
    dep.processBatch(entity[0], badSrcEncoded, badSrcHanko, badSrcNonce);

    // Independent ladder accepts clean full Source reveal (proves Source path is live, not universally reverting)
    bytes32 cleanFullSecret = keccak256("hl-adv-clean-full");
    Batch memory bSrcClean = XlnHanko.emptyBatch();
    bSrcClean.hashLadderRegistrations = new HashLadderRegistration[](1);
    bSrcClean.hashLadderRegistrations[0] = HashLadderRegistration({
      counterpartyEntity: entity[1],
      targetRole: false,
      fullHash: HashLadder.hashFullSecret(cleanFullSecret),
      partialRoot: keccak256("hl-adv-clean-partial"),
      witness: HashLadderWitness({
        fillRatio: type(uint16).max,
        fullSecret: cleanFullSecret,
        reveals: [bytes32(0), bytes32(0), bytes32(0), bytes32(0)]
      })
    });
    assertTrue(_submit(0, bSrcClean));

    // Target role: accept partial, then conflicting valid-witness full must revert (E12)
    HashLadderRegistration memory regTgt = HashLadderRegistration({
      counterpartyEntity: entity[0],
      targetRole: true,
      fullHash: fullHash,
      partialRoot: partialRoot,
      witness: wPartial
    });
    bytes32 tgtDigest = keccak256(abi.encode(
      keccak256("XLN_TARGET_HASH_LADDER_REVEAL"), block.chainid, address(dep), entity[1], regTgt
    ));
    dep.registerTargetHashLadderReveal(entity[1], regTgt, _hanko(1, tgtDigest));

    regTgt.witness = wFull;
    bytes32 tgtBadDigest = keccak256(abi.encode(
      keccak256("XLN_TARGET_HASH_LADDER_REVEAL"), block.chainid, address(dep), entity[1], regTgt
    ));
    bytes memory badTargetSig = _hanko(1, tgtBadDigest);
    vm.expectRevert(HashLadderRegistry.E12.selector);
    dep.registerTargetHashLadderReveal(entity[1], regTgt, badTargetSig);
  }

  function _openShortfallDebt(uint256 debtorIdx, uint256 creditorIdx, uint256 debtAmount) internal {
    bool debtorIsLeft = entity[debtorIdx] < entity[creditorIdx];
    int256 offdelta = debtorIsLeft ? -int256(debtAmount) : int256(debtAmount);
    ProofBody memory pb;
    pb.watchSeed = keccak256(abi.encode("debt-fifo", debtorIdx, creditorIdx));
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

  function test_debtFifoOrderEnforcedAcrossPartialRefills() public {
    _openShortfallDebt(0, 1, 100);
    _openShortfallDebt(0, 2, 100);

    dep.mintToReserve(entity[0], TOKEN_ERC20, 60);
    dep.enforceDebts(entity[0], TOKEN_ERC20, 64);
    assertEq(dep._reserves(entity[1], TOKEN_ERC20), 60, "first FIFO creditor must get first partial refill");
    assertEq(dep._reserves(entity[2], TOKEN_ERC20), 0, "second FIFO creditor must wait while first debt unpaid");

    dep.mintToReserve(entity[0], TOKEN_ERC20, 80);
    dep.enforceDebts(entity[0], TOKEN_ERC20, 64);
    assertEq(dep._reserves(entity[1], TOKEN_ERC20), 100, "first FIFO creditor must be paid in full");
    assertEq(dep._reserves(entity[2], TOKEN_ERC20), 40, "second FIFO creditor gets remainder after first settles");
  }

  /// Actor 0 starts a dispute with actor 1's signature; the result closes it from actor 0's side.
  function _startDispute(ProofBody memory pb) internal returns (Batch memory fin, uint256 disputeTimeout) {
    bytes32 pbHash = keccak256(abi.encode(pb));
    bytes memory key = XlnHanko.accountKey(entity[0], entity[1]);
    bool proposerIsLeft = entity[1] < entity[0];

    Batch memory start = XlnHanko.emptyBatch();
    start.disputeStarts = new InitialDisputeProof[](1);
    start.disputeStarts[0] = InitialDisputeProof({
      counterentity: entity[1],
      nonce: 1,
      proposerIsLeft: proposerIsLeft,
      proofbodyHash: pbHash,
      initialProofbody: pb,
      watchSeed: pb.watchSeed,
      sig: _hanko(1, XlnHanko.disputeProofHash(address(dep), key, 1, proposerIsLeft, pbHash, pb.watchSeed)),
      starterInitialArguments: "",
      starterCounterArguments: "",
      starterCounterProofCommitment: bytes32(0)
    });
    assertTrue(_submit(0, start));

    (, disputeTimeout, , , , , , , , , , , , , ) = dep._accounts(key);
    fin = XlnHanko.emptyBatch();
    fin.disputeFinalizations = new FinalDisputeProof[](1);
    fin.disputeFinalizations[0] = FinalDisputeProof({
      counterentity: entity[1],
      initialNonce: 1,
      finalNonce: 1,
      proposerIsLeft: proposerIsLeft,
      initialProofbodyHash: pbHash,
      finalProofbody: pb,
      starterArguments: "",
      otherArguments: "",
      sig: "",
      startedByLeft: entity[0] < entity[1],
      cooperative: false
    });
  }

  function _proofBody(string memory seed) internal pure returns (ProofBody memory pb) {
    pb.watchSeed = keccak256(bytes(seed));
    pb.leftResponseSeconds = LEFT_RESPONSE_SECONDS;
    pb.rightResponseSeconds = RIGHT_RESPONSE_SECONDS;
    pb.tokenIds = new uint256[](1);
    pb.tokenIds[0] = TOKEN_ERC20;
    pb.offdeltas = new Int512[](1);
    pb.offdeltas[0] = WideMath.fromInt(0);
  }

  function test_disputeFinalizeAtDeadlineMinusOneRevertsThenSucceedsAtExactDeadline() public {
    (Batch memory fin, uint256 disputeTimeout) = _startDispute(_proofBody("deadline-boundary"));

    vm.warp(disputeTimeout - 1);
    _expectSubmitReverts(0, fin);

    vm.warp(disputeTimeout);
    assertTrue(_submit(0, fin));
  }

  /// A Hub (actor 0) forwarded a payment of actor 1 and learns the secret only near its deadline. Closing
  /// before it would return the payment to its payer, and the Hub would have paid the recipient alone.
  function test_payerCannotCloseBeforeTheHubCanRevealAForwardedPayment() public {
    uint256 amount = 70;
    bytes32 secret = keccak256("forwarded");
    uint256 deadline = vm.getBlockTimestamp() + DISPUTE_WINDOW_SECONDS + 100;
    ClauseEvaluator.Batch memory clauses;
    clauses.payment = new ClauseEvaluator.Payment[](1);
    clauses.payment[0] =
      ClauseEvaluator.Payment(0, SignedAmount(entity[1] < entity[0], amount), deadline, keccak256(abi.encode(secret)));
    Allowance[] memory allowances = new Allowance[](1);
    allowances[0] = Allowance(0, amount, amount);
    ProofBody memory pb = _proofBody("forwarded-payment");
    pb.transformers = new TransformerClause[](1);
    pb.transformers[0] = TransformerClause(address(clauseEvaluator), abi.encode(clauses), allowances);
    dep.mintToReserve(entity[1], TOKEN_ERC20, amount);

    (Batch memory fin, uint256 disputeTimeout) = _startDispute(pb);
    Batch memory payerFin = abi.decode(abi.encode(fin), (Batch));
    payerFin.disputeFinalizations[0].counterentity = entity[0];
    _expectSubmitReverts(1, payerFin);
    vm.warp(disputeTimeout);
    _expectSubmitReverts(1, payerFin);

    vm.warp(deadline);
    _expectSubmitReverts(1, payerFin);
    Batch memory reveal = XlnHanko.emptyBatch();
    reveal.revealSecrets = new SecretReveal[](1);
    reveal.revealSecrets[0] = SecretReveal(address(clauseEvaluator), secret);
    assertTrue(_submit(0, reveal));

    vm.warp(deadline + 1);
    assertTrue(_submit(1, payerFin));
    assertEq(dep._reserves(entity[0], TOKEN_ERC20), amount, "the Hub is paid what it forwarded");
  }
}
