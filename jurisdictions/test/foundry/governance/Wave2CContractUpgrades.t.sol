// SPDX-License-Identifier: UNLICENSED
pragma solidity ^0.8.24;

import {XlnFixture} from "../helpers/XlnFixture.sol";
import {XlnHanko} from "../helpers/XlnHanko.sol";
import {Vm} from "forge-std/Vm.sol";
import "../../../solidity/EntityRegistry.sol";
import "../../../solidity/EntityTypes.sol";
import "../../../solidity/Types.sol";
import "../../../solidity/ERC20Mock.sol";
import {PostQuantumGuardian1271} from "../../../solidity/custody/PostQuantumGuardian1271.sol";

/// @title Wave2CContractUpgradesTest
/// @notice Focused regression tests for Wave 2C owner-approved contract upgrades:
///         (1) PostQuantumGuardian1271 7-day rotation grace window
///         (2) Retired Board counter-dispute defense past 7-day grace
///         (3) Estate-wide debt freeze across unrelated tokens
///         (4) Class D anti-dilution lock once external Class D shares circulate
///         (5) releaseControlSharesByControl controlDelay timelock maturity
contract Wave2CContractUpgradesTest is XlnFixture {
  uint256 internal constant OLD_BOARD_PK = uint256(keccak256("xln.wave2c.old"));
  uint256 internal constant NEW_BOARD_PK = uint256(keccak256("xln.wave2c.new"));

  function setUp() public {
    vm.warp(1_700_000_000);
    _deployXln();
  }

  function _singleBoard(address member) private pure returns (bytes memory) {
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

  function _hanko(bytes32 entityId, uint256 privKey, bytes32 digest) private pure returns (bytes memory) {
    (uint8 v, bytes32 r, bytes32 s) = vm.sign(privKey, digest);
    return XlnHanko.encodeSingleSignerHanko(entityId, v, r, s);
  }

  function _hashXmssLeaf(bytes32 seed, uint32 leafIndex, bytes32[67] memory pks) private pure returns (bytes32) {
    bytes memory buf = new bytes(2181);
    buf[0] = bytes1(0x00);
    assembly ("memory-safe") {
      mstore(add(buf, 33), seed)
      mstore(add(buf, 65), shl(224, leafIndex))
    }
    for (uint256 i = 0; i < 67; i++) {
      bytes32 pkNode = pks[i];
      assembly ("memory-safe") {
        mstore(add(buf, add(69, mul(i, 32))), pkNode)
      }
    }
    return keccak256(buf);
  }

  function _xmssStep(bytes32 seed, uint32 leafIndex, uint256 chain, uint256 step, bytes32 node)
    private pure returns (bytes32)
  {
    bytes memory buf = new bytes(70);
    assembly ("memory-safe") {
      mstore(add(buf, 32), seed)
      mstore(add(buf, 64), shl(224, leafIndex))
      mstore8(add(buf, 68), chain)
      mstore8(add(buf, 69), step)
      mstore(add(buf, 70), node)
    }
    return keccak256(buf);
  }

  function _xmssNode(bytes32 seed, uint256 level, uint256 parentIdx, bytes32 left, bytes32 right)
    private pure returns (bytes32)
  {
    bytes memory buf = new bytes(105);
    buf[0] = bytes1(0x01);
    assembly ("memory-safe") {
      mstore(add(buf, 33), seed)
      mstore(add(buf, 65), shl(224, level))
      mstore(add(buf, 69), shl(224, parentIdx))
      mstore(add(buf, 73), left)
      mstore(add(buf, 105), right)
    }
    return keccak256(buf);
  }

  function _buildXmssKeyAndSig(
    bytes32 masterSeed,
    bytes32 pubSeed,
    bytes32 digest,
    uint32 leafIndex
  ) private pure returns (bytes32 root, bytes memory sig) {
    uint8 height = 4;
    bytes32[67] memory pks;
    bytes32[67] memory sigNodes;
    uint256 d = uint256(digest);
    uint256 checksum = 960;
    for (uint256 i = 0; i < 64; i++) {
      uint256 nibble = (d >> (252 - i * 4)) & 0x0f;
      checksum -= nibble;
      bytes32 node = keccak256(abi.encode(masterSeed, leafIndex, i));
      for (uint256 s = 0; s < 15; s++) {
        if (s == nibble) sigNodes[i] = node;
        node = _xmssStep(pubSeed, leafIndex, i, s, node);
      }
      if (nibble == 15) sigNodes[i] = node;
      pks[i] = node;
    }
    for (uint256 i = 0; i < 3; i++) {
      uint256 nibble = (checksum >> (8 - i * 4)) & 0x0f;
      uint256 chain = 64 + i;
      bytes32 node = keccak256(abi.encode(masterSeed, leafIndex, chain));
      for (uint256 s = 0; s < 15; s++) {
        if (s == nibble) sigNodes[chain] = node;
        node = _xmssStep(pubSeed, leafIndex, chain, s, node);
      }
      if (nibble == 15) sigNodes[chain] = node;
      pks[chain] = node;
    }
    bytes32 cur = _hashXmssLeaf(pubSeed, leafIndex, pks);
    bytes32[] memory proof = new bytes32[](height);
    uint256 idx = leafIndex;
    for (uint256 level = 0; level < height; level++) {
      bytes32 sib = keccak256(abi.encode("sib", pubSeed, level, idx));
      proof[level] = sib;
      uint256 pIdx = idx >> 1;
      cur = (idx & 1) == 0 ? _xmssNode(pubSeed, level, pIdx, cur, sib) : _xmssNode(pubSeed, level, pIdx, sib, cur);
      idx = pIdx;
    }
    root = cur;
    sig = abi.encodePacked(bytes1(0x01), leafIndex);
    for (uint256 i = 0; i < 67; i++) sig = abi.encodePacked(sig, sigNodes[i]);
    for (uint256 level = 0; level < height; level++) sig = abi.encodePacked(sig, proof[level]);
  }

  function test_pqGuardianRotateEpochKeeps7DayGrace() public {
    bytes32 seed0 = keccak256("xmss-master-0");
    bytes32 pub0 = keccak256("xmss-pub-0");
    bytes32 dummyHash = keccak256("bootstrap");
    (bytes32 root0, ) = _buildXmssKeyAndSig(seed0, pub0, dummyHash, 0);
    PostQuantumGuardian1271 guardian = new PostQuantumGuardian1271(0, root0, pub0, 4, bytes32(0), address(0));

    bytes32 root1 = keccak256("xmss-root-1");
    bytes32 pub1 = keccak256("xmss-pub-1");
    bytes32 rotDigest = guardian.computeRotationDigest(0, 1, root1, pub1, 4, bytes32(0));
    (bytes32 root0Exact, bytes memory rotSig) = _buildXmssKeyAndSig(seed0, pub0, rotDigest, 0);
    assertEq(root0Exact, root0);

    guardian.rotateEpoch(1, root1, pub1, 4, bytes32(0), rotSig);
    assertEq(guardian.epoch(), 1);
    assertEq(guardian.previousEpoch(), 0);
    assertEq(guardian.previousValidUntil(), uint64(block.timestamp + 7 days));

    // Confirm previous epoch digest rejects after 7d + 1s (grace window expiry).
    bytes32 appHash = keccak256("test-msg");
    bytes32 prevErcDigest = guardian.computeErc1271DigestForEpoch(0, appHash);
    (bytes32 rPrev, bytes memory prevAppSig) = _buildXmssKeyAndSig(seed0, pub0, prevErcDigest, 0);
    assertEq(rPrev, root0);
    vm.warp(block.timestamp + 6 days);
    assertEq(guardian.isValidSignature(appHash, prevAppSig), bytes4(0x1626ba7e));
    vm.warp(block.timestamp + 1 days + 1);
    assertEq(guardian.isValidSignature(appHash, prevAppSig), bytes4(0xffffffff));

    // rotateEpoch strictly rejects previous-epoch signatures even during grace.
    bytes32 rot2Digest = guardian.computeRotationDigest(1, 2, keccak256("r2"), keccak256("p2"), 4, bytes32(0));
    (, bytes memory badRotSig) = _buildXmssKeyAndSig(seed0, pub0, rot2Digest, 0);
    vm.expectRevert(PostQuantumGuardian1271.InvalidRotationSignature.selector);
    guardian.rotateEpoch(2, keccak256("r2"), keccak256("p2"), 4, bytes32(0), badRotSig);
  }

  function test_expiredRetiredBoardAllowedOnlyForCounterDisputeDefense() public {
    uint256 entityNum = ep.registerNumberedEntity(_singleBoard(vm.addr(OLD_BOARD_PK)));
    bytes32 hubId = bytes32(entityNum);
    bytes32 userId = entity[0];
    uint256 userPk = pk[0];

    // Rotate hub board and warp 30 days past the 7-day grace window.
    bytes memory nextBoard = _singleBoard(vm.addr(NEW_BOARD_PK));
    uint256 bNonce = ep.boardActionNonces(hubId) + 1;
    bytes32 pHash = ep.computeBoardProposalHash(hubId, keccak256(nextBoard), ProposerType.BOARD, bNonce);
    bytes[] memory auths = new bytes[](1);
    auths[0] = _hanko(hubId, OLD_BOARD_PK, pHash);
    ep.proposeBoard(hubId, nextBoard, ProposerType.BOARD, auths);
    vm.warp(block.timestamp + 1 days);
    ep.activateBoard(hubId);
    vm.warp(block.timestamp + 30 days);

    // Build an old proof (nonce 1, new board) and a newer proof (nonce 2, retired old board).
    ProofBody memory pb = ProofBody({
      watchSeed: bytes32(uint256(1)),
      leftResponseSeconds: LEFT_RESPONSE_SECONDS,
      rightResponseSeconds: RIGHT_RESPONSE_SECONDS,
      offdeltas: new Int512[](0),
      tokenIds: new uint256[](0),
      transformers: new TransformerClause[](0)
    });
    bytes32 bodyHash = keccak256(abi.encode(pb));
    bytes memory acctKey = XlnHanko.accountKey(hubId, userId);
    bool leftIsHub = hubId < userId;

    // Normal verifyHankoSignature rejects retired old board after 30 days.
    bytes32 digest2 = XlnHanko.disputeProofHash(address(dep), acctKey, 2, leftIsHub, bodyHash, pb.watchSeed);
    bytes memory retiredSig = _hanko(hubId, OLD_BOARD_PK, digest2);
    (, bool normalValid) = ep.verifyHankoSignature(retiredSig, digest2);
    assertFalse(normalValid, "normal Hanko verify must reject expired retired board");
    (, bool counterValid) = ep.verifyCounterDisputeHanko(retiredSig, digest2);
    assertTrue(counterValid, "counter-dispute verify must accept expired retired board");

    // Hub opens dispute with nonce 1 signed by user.
    bytes32 digest1 = XlnHanko.disputeProofHash(address(dep), acctKey, 1, !leftIsHub, bodyHash, pb.watchSeed);
    Batch memory start = XlnHanko.emptyBatch();
    start.disputeStarts = new InitialDisputeProof[](1);
    start.disputeStarts[0] = InitialDisputeProof(
      userId, 1, !leftIsHub, bodyHash, pb, pb.watchSeed, _hanko(userId, userPk, digest1), "", "", bytes32(0)
    );
    _submitRaw(hubId, NEW_BOARD_PK, start);

    // Offline depositor counters with nonce 2 signed by expired retired hub board -> SUCCEEDS!
    Batch memory counter = XlnHanko.emptyBatch();
    counter.counterDisputes = new CounterDisputeProof[](1);
    counter.counterDisputes[0] = CounterDisputeProof({
      counterentity: hubId,
      initialNonce: 1,
      initialProofbodyHash: bodyHash,
      counterNonce: 2,
      proposerIsLeft: leftIsHub,
      counterProofbody: pb,
      sig: retiredSig
    });
    _submitRaw(userId, userPk, counter);
  }

  function _proposeNextBoard(bytes32 hubId, uint256 currentPk, uint256 nextPk) private {
    bytes memory nextBoard = _singleBoard(vm.addr(nextPk));
    uint256 nonce = ep.boardActionNonces(hubId) + 1;
    bytes32 proposal = ep.computeBoardProposalHash(hubId, keccak256(nextBoard), ProposerType.BOARD, nonce);
    bytes[] memory auths = new bytes[](1);
    auths[0] = _hanko(hubId, currentPk, proposal);
    ep.proposeBoard(hubId, nextBoard, ProposerType.BOARD, auths);
  }

  function test_counterDisputeKeepsOnlyTheImmediatelyPreviousBoard() public {
    uint256 boardC = uint256(keccak256("xln.wave2c.third"));
    bytes32 hubId = bytes32(ep.registerNumberedEntity(_singleBoard(vm.addr(OLD_BOARD_PK))));
    bytes32 digest = keccak256("xln.wave2c.counter-dispute");
    bytes memory proofA = _hanko(hubId, OLD_BOARD_PK, digest);
    uint256 firstActivation = block.timestamp + 1 days;
    uint256 secondActivation = firstActivation + ep.BOARD_GRACE_PERIOD();

    _proposeNextBoard(hubId, OLD_BOARD_PK, NEW_BOARD_PK);
    vm.warp(firstActivation);
    ep.activateBoard(hubId);
    bytes memory proofB = _hanko(hubId, NEW_BOARD_PK, digest);
    _proposeNextBoard(hubId, NEW_BOARD_PK, boardC);
    vm.warp(secondActivation);
    (, bool previousA) = ep.verifyCounterDisputeHanko(proofA, digest);
    assertTrue(previousA);
    ep.activateBoard(hubId);
    (, bool retiredA) = ep.verifyCounterDisputeHanko(proofA, digest);
    assertFalse(retiredA);

    vm.warp(secondActivation + ep.BOARD_GRACE_PERIOD() + 1);
    (bytes32 currentId, bool currentC) = ep.verifyCounterDisputeHanko(_hanko(hubId, boardC, digest), digest);
    (bytes32 previousId, bool previousB) = ep.verifyCounterDisputeHanko(proofB, digest);
    assertTrue(currentC);
    assertEq(currentId, hubId);
    assertTrue(previousB);
    assertEq(previousId, hubId);
    (, bool historicalA) = ep.verifyCounterDisputeHanko(proofA, digest);
    assertFalse(historicalA);
  }

  function test_estateWideDebtFreezeBlocksUnrelatedTokenOutflows() public {
    // Deploy and register a second ERC20 token (tokenId 2).
    ERC20Mock token2 = new ERC20Mock("Second", "T2", 18, 1e30);
    bytes32 fId = bytes32(uint256(1));
    uint256 fNonce = ep.entityActionNonces(fId) + 1;
    bytes32 actionHash = ep.computeFoundationActionHash(
      ep.FOUNDATION_REGISTER_TOKEN(),
      keccak256(abi.encode(address(dep), uint8(0), address(token2), uint256(0))),
      fNonce
    );
    uint256 t2Id = ep.foundationRegisterExternalToken(
      address(dep), 0, address(token2), 0, _hanko(fId, FOUNDATION_PK, actionHash), fNonce
    );

    // Deposit token2 into entity[0]'s reserve.
    token2.mint(signer[0], 1000);
    vm.startPrank(signer[0]);
    token2.approve(address(dep), 1000);
    Batch memory e2r = XlnHanko.emptyBatch();
    e2r.externalTokenToReserve = new ExternalTokenToReserve[](1);
    e2r.externalTokenToReserve[0] = ExternalTokenToReserve(entity[0], address(token2), 0, 0, t2Id, 1000);
    _submit(0, e2r);
    vm.stopPrank();

    // Deposit TOKEN_ERC20 into entity[0]'s reserve and create unpaid debt owed to entity[1].
    erc20.mint(signer[0], 100);
    vm.startPrank(signer[0]);
    erc20.approve(address(dep), 100);
    Batch memory e2r0 = XlnHanko.emptyBatch();
    e2r0.externalTokenToReserve = new ExternalTokenToReserve[](1);
    e2r0.externalTokenToReserve[0] = ExternalTokenToReserve(entity[0], address(erc20), 0, 0, TOKEN_ERC20, 100);
    _submit(0, e2r0);
    vm.stopPrank();
    bytes memory acctKey = XlnHanko.accountKey(entity[0], entity[1]);
    bool e0Left = entity[0] < entity[1];
    ProofBody memory pb = ProofBody({
      watchSeed: bytes32(uint256(9)),
      leftResponseSeconds: LEFT_RESPONSE_SECONDS,
      rightResponseSeconds: RIGHT_RESPONSE_SECONDS,
      offdeltas: new Int512[](1),
      tokenIds: new uint256[](1),
      transformers: new TransformerClause[](0)
    });
    pb.tokenIds[0] = TOKEN_ERC20;
    pb.offdeltas[0] = WideMath.fromInt(e0Left ? -int256(500) : int256(500));
    bytes32 bodyHash = keccak256(abi.encode(pb));
    bytes32 dHash = XlnHanko.disputeProofHash(address(dep), acctKey, 1, e0Left, bodyHash, pb.watchSeed);

    Batch memory start = XlnHanko.emptyBatch();
    start.disputeStarts = new InitialDisputeProof[](1);
    start.disputeStarts[0] = InitialDisputeProof({
      counterentity: entity[0],
      nonce: 1,
      proposerIsLeft: e0Left,
      proofbodyHash: bodyHash,
      initialProofbody: pb,
      watchSeed: pb.watchSeed,
      sig: _hanko(entity[0], pk[0], dHash),
      starterInitialArguments: "",
      starterCounterArguments: "",
      starterCounterProofbodyHash: bytes32(0)
    });
    _submitRaw(entity[1], pk[1], start);
    vm.warp(block.timestamp + DISPUTE_WINDOW_SECONDS + 1);
    Batch memory fin = XlnHanko.emptyBatch();
    fin.disputeFinalizations = new FinalDisputeProof[](1);
    fin.disputeFinalizations[0] = FinalDisputeProof({
      counterentity: entity[0],
      initialNonce: 1,
      finalNonce: 1,
      proposerIsLeft: e0Left,
      initialProofbodyHash: bodyHash,
      finalProofbody: pb,
      starterArguments: "",
      otherArguments: "",
      sig: "",
      startedByLeft: !e0Left,
      cooperative: false
    });
    _submitRaw(entity[1], pk[1], fin);
    assertGt(dep.activeDebts(entity[0]), 0);

    // Voluntary R2R of unrelated token2 must now revert E3().
    // Build calldata/hanko BEFORE vm.expectRevert so it guards processBatch, not entityNonces().
    Batch memory r2r = XlnHanko.emptyBatch();
    r2r.reserveToReserve = new ReserveToReserve[](1);
    r2r.reserveToReserve[0] = ReserveToReserve(entity[2], t2Id, 100);
    uint256 nR2r = dep.entityNonces(entity[0]) + 1;
    bytes memory encR2r = abi.encode(r2r);
    bytes32 hR2r = XlnHanko.batchHash(dep.DOMAIN_SEPARATOR(), address(dep), entity[0], encR2r, nR2r);
    bytes memory sigR2r = _hanko(entity[0], pk[0], hR2r);
    vm.expectRevert(E3.selector);
    dep.processBatch(entity[0], encR2r, sigR2r, nR2r);

    // Voluntary R2E of unrelated token2 must also revert E3().
    Batch memory r2e = XlnHanko.emptyBatch();
    r2e.reserveToExternalToken = new ReserveToExternalToken[](1);
    r2e.reserveToExternalToken[0] = ReserveToExternalToken(bytes32(uint256(uint160(signer[0]))), t2Id, 100);
    uint256 nR2e = dep.entityNonces(entity[0]) + 1;
    bytes memory encR2e = abi.encode(r2e);
    bytes32 hR2e = XlnHanko.batchHash(dep.DOMAIN_SEPARATOR(), address(dep), entity[0], encR2e, nR2e);
    bytes memory sigR2e = _hanko(entity[0], pk[0], hR2e);
    vm.expectRevert(E3.selector);
    dep.processBatch(entity[0], encR2e, sigR2e, nR2e);

    // Voluntary R2C of unrelated token2 must also revert E3() while indebted.
    Batch memory r2c = XlnHanko.emptyBatch();
    r2c.reserveToCollateral = new ReserveToCollateral[](1);
    EntityAmount[] memory pairs = new EntityAmount[](1);
    pairs[0] = EntityAmount({ entity: entity[2], amount: 100 });
    r2c.reserveToCollateral[0] = ReserveToCollateral({
      tokenId: t2Id,
      receivingEntity: entity[0],
      pairs: pairs
    });
    uint256 nR2c = dep.entityNonces(entity[0]) + 1;
    bytes memory encR2c = abi.encode(r2c);
    bytes32 hR2c = XlnHanko.batchHash(dep.DOMAIN_SEPARATOR(), address(dep), entity[0], encR2c, nR2c);
    bytes memory sigR2c = _hanko(entity[0], pk[0], hR2c);
    vm.expectRevert(E3.selector);
    dep.processBatch(entity[0], encR2c, sigR2c, nR2c);
  }

  function test_classDAntiDilutionAndTimelockedRelease() public {
    uint256 entityNum = ep.registerNumberedEntity(_singleBoard(vm.addr(OLD_BOARD_PK)));
    bytes32 entityId = bytes32(entityNum);
    (, uint256 divExtId) = ep.getTokenIds(entityNum);

    // Release 1000 D shares into Depository reserve and send 100 out -> locks unilateral D release.
    uint256 n1 = ep.entityActionNonces(entityId) + 1;
    bytes32 h1 = ep.computeReleaseControlSharesHankoHash(entityNum, address(dep), 100, 1000, "init", n1);
    ep.releaseControlShares(entityNum, address(dep), 100, 1000, "init", _hanko(entityId, OLD_BOARD_PK, h1));
    uint256 divIntId = dep.getTokensLength() - 1;
    uint256 ctrlIntId = divIntId - 1;
    Batch memory send = XlnHanko.emptyBatch();
    send.reserveToReserve = new ReserveToReserve[](2);
    send.reserveToReserve[0] = ReserveToReserve(entity[0], ctrlIntId, 100);
    send.reserveToReserve[1] = ReserveToReserve(entity[0], divIntId, 100);
    _submitRaw(entityId, OLD_BOARD_PK, send);
    vm.warp(block.timestamp + 10);

    // Unilateral Board D release now reverts ControlAuthorityRequired.
    uint256 n2 = ep.entityActionNonces(entityId) + 1;
    bytes32 h2 = ep.computeReleaseControlSharesHankoHash(entityNum, address(dep), 0, 500, "dilute-d", n2);
    vm.expectRevert(EntityRegistry.ControlAuthorityRequired.selector);
    ep.releaseControlShares(entityNum, address(dep), 0, 500, "dilute-d", _hanko(entityId, OLD_BOARD_PK, h2));

    // Unilateral Board treasury D transfer also reverts ControlAuthorityRequired.
    bytes32 txHash = ep.computeEntityTransferHankoHash(entityNum, signer[2], divExtId, 1, n2);
    vm.expectRevert(EntityRegistry.ControlAuthorityRequired.selector);
    ep.entityTransferTokens(entityNum, signer[2], divExtId, 1, _hanko(entityId, OLD_BOARD_PK, txHash));

    // A queued release may be cancelled or executed. Both receipts refer to the nonce of their own queue entry.
    _cancelDividendRelease(entityNum);
    assertEq(dep._reserves(entity[1], divIntId), 0);
    (uint256 cNonce, bytes32 cDigest) = _queueDividendRelease(entityNum);
    vm.expectRevert(EntityRegistryOps.ControlShareReleaseDelayNotMet.selector);
    ep.executeControlShareRelease(entityNum);
    vm.warp(block.timestamp + 1 days);
    vm.recordLogs();
    ep.executeControlShareRelease(entityNum);
    _assertReleaseLog(EntityRegistry.ControlSharesReleasedByControl.selector, entityId,
      abi.encode(cNonce, cDigest, uint256(0), uint256(500), "approved-d"));
    assertEq(dep._reserves(entity[1], divIntId), 500);
  }

  function _queueDividendRelease(uint256 entityNum) private returns (uint256 cNonce, bytes32 cDigest) {
    bytes32 entityId = bytes32(entityNum);
    cNonce = ep.controlActionNonces(entityId) + 1;
    cDigest = keccak256(abi.encode(
      ep.CONTROL_RELEASE_SHARES_DOMAIN(), block.chainid, address(ep), entityNum, ep.boardEpochs(entityId),
      address(dep), entity[1], uint256(0), uint256(500), keccak256(bytes("approved-d")), cNonce
    ));
    bytes[] memory auths = new bytes[](1);
    auths[0] = _hanko(entity[0], pk[0], cDigest);
    vm.recordLogs();
    ep.releaseControlSharesByControl(entityNum, address(dep), entity[1], 0, 500, "approved-d", auths);
    _assertReleaseLog(EntityRegistry.ControlShareReleaseQueued.selector, entityId,
      abi.encode(cNonce, block.timestamp + 1 days, uint256(0), uint256(500), "approved-d"));
  }

  function _cancelDividendRelease(uint256 entityNum) private {
    (uint256 nonce, bytes32 digest) = _queueDividendRelease(entityNum);
    bytes32 cancel = keccak256(abi.encode(
      ep.CONTROL_RELEASE_SHARES_DOMAIN(), "CANCEL", block.chainid, address(ep), bytes32(entityNum), nonce, digest
    ));
    bytes[] memory auths = new bytes[](1);
    auths[0] = _hanko(entity[0], pk[0], cancel);
    vm.recordLogs();
    ep.cancelControlShareRelease(entityNum, auths);
    _assertReleaseLog(EntityRegistry.ControlShareReleaseCancelled.selector, bytes32(entityNum), abi.encode(nonce, cancel));
  }

  function _assertReleaseLog(bytes32 selector, bytes32 entityId, bytes memory expected) private {
    Vm.Log[] memory logs = vm.getRecordedLogs();
    uint256 matches;
    for (uint256 i = 0; i < logs.length; i++) {
      Vm.Log memory entry = logs[i];
      if (entry.topics.length == 0 || entry.topics[0] != selector) continue;
      assertEq(entry.emitter, address(ep));
      assertEq(entry.topics[1], entityId);
      if (selector == EntityRegistry.ControlShareReleaseCancelled.selector) {
        assertEq(entry.topics.length, 2);
      } else {
        assertEq(entry.topics.length, 4);
        assertEq(entry.topics[2], bytes32(uint256(uint160(address(dep)))));
        assertEq(entry.topics[3], entity[1]);
      }
      assertEq(entry.data, expected);
      matches++;
    }
    assertEq(matches, 1);
  }

  function test_dividendLazyVotersRejectNonAdjacentAndEoaDuplicates() public {
    uint256 entityNum = ep.registerNumberedEntity(_singleBoard(vm.addr(OLD_BOARD_PK)));
    bytes32 entityId = bytes32(entityNum);
    bytes memory nextBoard = _singleBoard(signer[2]);
    bytes32 nextHash = keccak256(nextBoard);
    bytes32 digest = ep.computeBoardProposalHash(entityId, nextHash, ProposerType.DIVIDEND, 1);

    // Non-adjacent lazy duplicate [A, B, A] must revert DuplicateShareSupporter().
    bytes[] memory interleaved = new bytes[](3);
    interleaved[0] = _hanko(entity[0], pk[0], digest);
    interleaved[1] = _hanko(entity[1], pk[1], digest);
    interleaved[2] = _hanko(entity[0], pk[0], digest);
    vm.expectRevert(EntityRegistryOps.DuplicateShareSupporter.selector);
    ep.proposeBoard(entityId, nextBoard, ProposerType.DIVIDEND, interleaved);

    // Raw 65-byte EOA signature + lazy Hanko of the same signer must also revert DuplicateShareSupporter().
    (uint8 v, bytes32 r, bytes32 s) = vm.sign(pk[0], digest);
    bytes[] memory mixed = new bytes[](2);
    mixed[0] = abi.encodePacked(r, s, v);
    mixed[1] = _hanko(entity[0], pk[0], digest);
    vm.expectRevert(EntityRegistryOps.DuplicateShareSupporter.selector);
    ep.proposeBoard(entityId, nextBoard, ProposerType.DIVIDEND, mixed);
  }

  function _submitRaw(bytes32 fromId, uint256 fromPk, Batch memory batch) private {
    uint256 nonce = dep.entityNonces(fromId) + 1;
    bytes memory enc = abi.encode(batch);
    bytes32 bHash = XlnHanko.batchHash(dep.DOMAIN_SEPARATOR(), address(dep), fromId, enc, nonce);
    dep.processBatch(fromId, enc, _hanko(fromId, fromPk, bHash), nonce);
  }
}
