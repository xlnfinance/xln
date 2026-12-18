// SPDX-License-Identifier: UNLICENSED
pragma solidity ^0.8.24;

import {Vm} from "forge-std/Vm.sol";
import {XlnFixture} from "../helpers/XlnFixture.sol";
import {XlnHanko} from "../helpers/XlnHanko.sol";
import "../../../solidity/HashLadder.sol";
import "../../../solidity/HashLadderRegistry.sol";
import "../../../solidity/Types.sol";

/// @notice Hardening tests for standalone Source hash-ladder reveal, permissionless
///         secret reveal, and zero-reserve debt-sweep skip in `_settleShortfall`.
contract DepositoryHardeningTest is XlnFixture {
  event SecretRevealed(bytes32 indexed hashlock, bytes32 indexed revealer, bytes32 secret);

  bytes32 private constant SOURCE_HASH_LADDER_REVEAL_DOMAIN =
    keccak256("XLN_SOURCE_HASH_LADDER_REVEAL");

  uint256 private constant FIRST_TS = 1_700_000_000;

  function setUp() public {
    vm.warp(FIRST_TS);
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

    dep.registerSourceHashLadderReveal(entity[0], reg, hanko);
    (uint16 ratio, uint256 revealedAt) = dep.getHashLadderReveal(entity[0], entity[1], ladderHash, false);
    assertEq(ratio, type(uint16).max);
    assertEq(revealedAt, FIRST_TS);

    // Exact replay after time advances preserves the original first-seen timestamp.
    vm.warp(FIRST_TS + 30);
    dep.registerSourceHashLadderReveal(entity[0], reg, hanko);
    (ratio, revealedAt) = dep.getHashLadderReveal(entity[0], entity[1], ladderHash, false);
    assertEq(ratio, type(uint16).max);
    assertEq(revealedAt, FIRST_TS);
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

    vm.expectEmit(true, true, false, true, address(dep));
    emit SecretRevealed(hashlock, revealer, secret);
    vm.prank(signer[2]);
    dep.revealSecret(secret);

    assertEq(dep.secretReveals(hashlock), FIRST_TS);

    // Duplicate reveal by another caller later preserves first-seen timestamp
    // and suppresses duplicate SecretRevealed logs.
    vm.warp(FIRST_TS + 42);
    vm.recordLogs();
    vm.prank(signer[3]);
    dep.revealSecret(secret);
    Vm.Log[] memory logs = vm.getRecordedLogs();
    assertEq(logs.length, 0, "duplicate revealSecret must not re-emit SecretRevealed");

    assertEq(dep.secretReveals(hashlock), FIRST_TS);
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

    // O(1) _settleShortfall does NOT sweep senior FIFO debts when reserve <= debtOutstanding:
    // it pays 0 and queues the new shortfall at index 2.
    dep.mintToReserve(entity[0], TOKEN_ERC20, 120);
    _openShortfallDebt(0, 3, 50, "third");
    assertEq(dep._reserves(entity[1], TOKEN_ERC20), 0, "first FIFO debt unswept during shortfall");
    assertEq(dep._reserves(entity[2], TOKEN_ERC20), 0, "second FIFO debt unswept during shortfall");
    assertEq(dep._reserves(entity[3], TOKEN_ERC20), 0, "new shortfall queued without paying");
    assertEq(dep._reserves(entity[0], TOKEN_ERC20), 120, "debtor reserve untouched by O(1) shortfall");
    assertEq(dep._debtIndex(entity[0], TOKEN_ERC20), 0);
    assertEq(dep.activeDebts(entity[0]), 3);
    (uint256 hi2, uint256 mid2, uint256 lo2) = dep.debtOutstanding(entity[0], TOKEN_ERC20);
    assertEq(hi2, 0);
    assertEq(mid2, 0);
    assertEq(lo2, 225);

    // Explicit enforceDebts sweeps the senior FIFO queue as expected.
    dep.enforceDebts(entity[0], TOKEN_ERC20, 32);
    assertEq(dep._reserves(entity[1], TOKEN_ERC20), 100, "first FIFO debt settled");
    assertEq(dep._reserves(entity[2], TOKEN_ERC20), 20, "second FIFO debt partially paid");
    assertEq(dep._reserves(entity[3], TOKEN_ERC20), 0, "new shortfall remains queued behind FIFO");
    assertEq(dep._reserves(entity[0], TOKEN_ERC20), 0);
    assertEq(dep._debtIndex(entity[0], TOKEN_ERC20), 1);
  }

  // ── Hermetic Statutory Anti-Dilution Lock regressions ──

  uint256 private constant GOV_BOARD_PK = uint256(keccak256("xln.hardening.gov.board"));

  function _signForEntity(bytes32 entId, uint256 signerPk, bytes32 digest) private view returns (bytes memory) {
    (uint8 v, bytes32 r, bytes32 s) = vm.sign(signerPk, digest);
    return XlnHanko.encodeSingleSignerHanko(entId, v, r, s);
  }

  function _registerGovEntityWithReleasedControl()
    private
    returns (uint256 entityNum, bytes32 entityId, uint256 ctrlId, uint256 total)
  {
    entityNum = ep.registerNumberedEntity(XlnHanko.encodeSingleSignerBoard(vm.addr(GOV_BOARD_PK)));
    entityId = bytes32(entityNum);
    total = ep.TOTAL_CONTROL_SUPPLY();
    uint256 nonce = ep.entityActionNonces(entityId) + 1;
    bytes32 h = ep.computeReleaseControlSharesHankoHash(
      entityNum, address(dep), total, 0, "hardening-seed", nonce
    );
    ep.releaseControlShares(
      entityNum, address(dep), total, 0, "hardening-seed", _signForEntity(entityId, GOV_BOARD_PK, h)
    );
    ctrlId = ep.syncControlReserveToken(entityId, address(dep));
  }

  function _buildR2RBatch(bytes32 toEntity, uint256 tokenId, uint256 amount)
    private
    pure
    returns (Batch memory b)
  {
    b = XlnHanko.emptyBatch();
    b.reserveToReserve = new ReserveToReserve[](1);
    b.reserveToReserve[0] = ReserveToReserve({
      receivingEntity: toEntity,
      tokenId: tokenId,
      amount: amount
    });
  }

  function _submitGovBatch(bytes32 entityId, Batch memory b) private {
    bytes memory enc = abi.encode(b);
    uint256 nonce = dep.entityNonces(entityId) + 1;
    bytes32 h = XlnHanko.batchHash(dep.DOMAIN_SEPARATOR(), address(dep), entityId, enc, nonce);
    dep.processBatch(entityId, enc, _signForEntity(entityId, GOV_BOARD_PK, h), nonce);
  }

  function _expectGovBatchRevert(bytes32 entityId, Batch memory b, bytes4 selector) private {
    bytes memory enc = abi.encode(b);
    uint256 nonce = dep.entityNonces(entityId) + 1;
    bytes32 h = XlnHanko.batchHash(dep.DOMAIN_SEPARATOR(), address(dep), entityId, enc, nonce);
    bytes memory hanko = _signForEntity(entityId, GOV_BOARD_PK, h);
    vm.expectRevert(selector);
    dep.processBatch(entityId, enc, hanko, nonce);
  }

  function _investorWithdrawAndApprove(uint256 ctrlId, uint256 amount) private {
    Batch memory w = XlnHanko.emptyBatch();
    w.reserveToExternalToken = new ReserveToExternalToken[](1);
    w.reserveToExternalToken[0] = ReserveToExternalToken({
      receivingEntity: bytes32(uint256(uint160(signer[0]))),
      tokenId: ctrlId,
      amount: amount
    });
    assertTrue(_submit(0, w));
    vm.prank(signer[0]);
    ep.setApprovalForAll(address(dep), true);
  }

  function _investorDepositControl(
    uint256 entityNum,
    uint256 ctrlId,
    bytes32 creditEntity,
    uint256 amount
  ) private {
    Batch memory d = XlnHanko.emptyBatch();
    d.externalTokenToReserve = new ExternalTokenToReserve[](1);
    d.externalTokenToReserve[0] = ExternalTokenToReserve({
      entity: creditEntity,
      contractAddress: address(ep),
      externalTokenId: entityNum,
      tokenType: TypeERC1155,
      internalTokenId: ctrlId,
      amount: amount
    });
    bytes memory enc = abi.encode(d);
    uint256 nonce = dep.entityNonces(entity[0]) + 1;
    bytes32 h = XlnHanko.batchHash(dep.DOMAIN_SEPARATOR(), address(dep), entity[0], enc, nonce);
    bytes memory hanko = _hanko(0, h);
    vm.prank(signer[0]);
    dep.processBatch(entity[0], enc, hanko, nonce);
  }

  /// (a) EOA holds shares at T-1, returns them to entity reserve in block T, Board tries R2R -> reverts E4().
  function test_antiDilution_sameBlockFlashReturnAfterHoldingAtTMinus1RevertsR2R() public {
    (uint256 entityNum, bytes32 entityId, uint256 ctrlId, uint256 total) =
      _registerGovEntityWithReleasedControl();
    uint256 share = total / 10;
    _submitGovBatch(entityId, _buildR2RBatch(entity[0], ctrlId, share));
    _investorWithdrawAndApprove(ctrlId, share);

    vm.warp(FIRST_TS + 10);
    _investorDepositControl(entityNum, ctrlId, entityId, share);
    _expectGovBatchRevert(entityId, _buildR2RBatch(entity[1], ctrlId, 1), E4.selector);
  }

  /// (b) Investor deposits EOA shares into Depository in block T, Board backruns with R2R -> reverts E4().
  function test_antiDilution_investorDepositBackrunByBoardR2RReverts() public {
    (uint256 entityNum, bytes32 entityId, uint256 ctrlId, uint256 total) =
      _registerGovEntityWithReleasedControl();
    uint256 share = total / 10;
    _submitGovBatch(entityId, _buildR2RBatch(entity[0], ctrlId, share));
    _investorWithdrawAndApprove(ctrlId, share);

    vm.warp(FIRST_TS + 10);
    _investorDepositControl(entityNum, ctrlId, entity[0], share);
    _expectGovBatchRevert(entityId, _buildR2RBatch(entity[1], ctrlId, 1), E4.selector);
  }

  /// (c) Rogue Board finalizes a counterfactual shortfall dispute in its own CONTROL token with
  ///     a Colluder while external CONTROL circulates -> 0 shares seized, full shortfall booked as Debt.
  function test_antiDilution_counterfactualShortfallInOwnControlBooksDebtWithoutSeizingShares() public {
    (, bytes32 entityId, uint256 ctrlId, uint256 total) =
      _registerGovEntityWithReleasedControl();
    uint256 share = total / 10;
    _submitGovBatch(entityId, _buildR2RBatch(entity[0], ctrlId, share));
    vm.warp(FIRST_TS + 10);

    uint256 expectedReserve = total - share;
    uint256 shortfall = 5000;
    bool govIsLeft = entityId < entity[1];
    int256 offdelta = govIsLeft ? -int256(shortfall) : int256(shortfall);

    ProofBody memory pb;
    pb.watchSeed = keccak256("anti-dilution-shortfall");
    pb.leftResponseSeconds = LEFT_RESPONSE_SECONDS;
    pb.rightResponseSeconds = RIGHT_RESPONSE_SECONDS;
    pb.tokenIds = new uint256[](1);
    pb.tokenIds[0] = ctrlId;
    pb.offdeltas = new Int512[](1);
    pb.offdeltas[0] = WideMath.fromInt(offdelta);
    bytes32 pbHash = keccak256(abi.encode(pb));
    bytes memory key = XlnHanko.accountKey(entityId, entity[1]);

    Batch memory start = XlnHanko.emptyBatch();
    start.disputeStarts = new InitialDisputeProof[](1);
    start.disputeStarts[0] = InitialDisputeProof({
      counterentity: entity[1],
      nonce: 1,
      proposerIsLeft: !govIsLeft,
      proofbodyHash: pbHash,
      initialProofbody: pb,
      watchSeed: pb.watchSeed,
      sig: _hanko(1, XlnHanko.disputeProofHash(address(dep), key, 1, !govIsLeft, pbHash, pb.watchSeed)),
      starterInitialArguments: "",
      starterCounterArguments: "",
      starterCounterProofCommitment: bytes32(0)
    });
    _submitGovBatch(entityId, start);

    Batch memory fin = XlnHanko.emptyBatch();
    fin.disputeFinalizations = new FinalDisputeProof[](1);
    fin.disputeFinalizations[0] = FinalDisputeProof({
      counterentity: entityId,
      initialNonce: 1,
      finalNonce: 1,
      proposerIsLeft: !govIsLeft,
      initialProofbodyHash: pbHash,
      finalProofbody: pb,
      starterArguments: "",
      otherArguments: "",
      sig: "",
      startedByLeft: govIsLeft,
      cooperative: false
    });
    assertTrue(_submit(1, fin));

    assertEq(dep._reserves(entityId, ctrlId), expectedReserve, "own locked CONTROL must not be seized");
    assertEq(dep._reserves(entity[1], ctrlId), 0, "colluder must receive 0 locked CONTROL shares");
    (uint256 hi, uint256 mid, uint256 lo) = dep.debtOutstanding(entityId, ctrlId);
    assertEq(hi, 0);
    assertEq(mid, 0);
    assertEq(lo, shortfall);

    // Public enforceDebts also leaves locked own CONTROL untouched.
    dep.enforceDebts(entityId, ctrlId, 32);
    assertEq(dep._reserves(entityId, ctrlId), expectedReserve, "enforceDebts must not seize locked CONTROL");
    assertEq(dep._reserves(entity[1], ctrlId), 0);
  }

  /// (d) Negative cooperative settlement outflow in own CONTROL token while external CONTROL circulates -> reverts E4().
  function test_antiDilution_negativeSettlementOutflowInOwnControlReverts() public {
    (, bytes32 entityId, uint256 ctrlId, uint256 total) =
      _registerGovEntityWithReleasedControl();
    uint256 share = total / 10;
    _submitGovBatch(entityId, _buildR2RBatch(entity[0], ctrlId, share));
    vm.warp(FIRST_TS + 10);

    bool govIsLeft = entityId < entity[1];
    bytes32 leftE = govIsLeft ? entityId : entity[1];
    bytes32 rightE = govIsLeft ? entity[1] : entityId;
    bytes memory key = XlnHanko.accountKey(leftE, rightE);

    SettlementDiff[] memory diffs = new SettlementDiff[](1);
    diffs[0] = SettlementDiff({
      tokenId: ctrlId,
      leftDiff: SignedAmount(govIsLeft, 100),
      rightDiff: SignedAmount(!govIsLeft, 100),
      collateralDiff: SignedAmount(false, 0),
      ondeltaDiff: SignedAmount(false, 0)
    });
    DebtForgiveness[] memory emptyForgive = new DebtForgiveness[](0);
    bytes32 coopHash = XlnHanko.cooperativeUpdateHash(address(dep), key, 1, diffs, emptyForgive);

    Batch memory b = XlnHanko.emptyBatch();
    b.settlements = new Settlement[](1);
    b.settlements[0] = Settlement({
      leftEntity: leftE,
      rightEntity: rightE,
      diffs: diffs,
      forgiveDebts: emptyForgive,
      sig: _hanko(1, coopHash),
      nonce: 1
    });
    _expectGovBatchRevert(entityId, b, E4.selector);
  }
}
