// SPDX-License-Identifier: UNLICENSED
pragma solidity ^0.8.24;

import {console} from "forge-std/Test.sol";
import {XlnFixture} from "../helpers/XlnFixture.sol";
import {XlnHanko} from "../helpers/XlnHanko.sol";
import "../../../solidity/EntityRegistry.sol";
import "../../../solidity/EntityTypes.sol";
import "../../../solidity/Types.sol";

/// @title GovernanceAuditRegressionsTest
/// @notice Executable Foundry characterization tests for A12 (A12-01..A12-06)
///         and A16/XLNC-2 (issuer own-CONTROL collateral outflow lock).
/// @dev All tests pass against unmodified HEAD bytecode and document exact
///      exploitable behaviors requiring owner decisions before `.sol` edits.
contract GovernanceAuditRegressionsTest is XlnFixture {
  uint256 internal constant BOARD_PK = uint256(keccak256("xln.audit.gov.board"));
  uint256 internal constant ALT_FOUNDATION_PK = uint256(keccak256("xln.audit.gov.altfoundation"));

  address internal boardSigner;
  address internal altFoundationSigner;

  function setUp() public {
    vm.warp(1_700_000_000);
    _deployXln();
    boardSigner = vm.addr(BOARD_PK);
    altFoundationSigner = vm.addr(ALT_FOUNDATION_PK);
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

  function _signHanko(bytes32 entityId, uint256 signerPk, bytes32 digest) private view returns (bytes memory) {
    (uint8 v, bytes32 r, bytes32 s) = vm.sign(signerPk, digest);
    return XlnHanko.encodeSingleSignerHanko(entityId, v, r, s);
  }

  function _sortedSingle(bytes memory hanko) private pure returns (bytes[] memory arr) {
    arr = new bytes[](1);
    arr[0] = hanko;
  }

  function _registerEntity() private returns (uint256 entityNum, bytes32 entityId) {
    entityNum = ep.registerNumberedEntity(_singleBoard(boardSigner));
    entityId = bytes32(entityNum);
  }

  function _releaseShares(uint256 entityNum, uint256 controlAmt, uint256 divAmt)
    private
    returns (uint256 internalCtrlId, uint256 internalDivId)
  {
    bytes32 entityId = bytes32(entityNum);
    (uint256 ctrlExtId, uint256 divExtId) = ep.getTokenIds(entityNum);
    if (divAmt > 0) {
      bytes32 fId = bytes32(uint256(1));
      uint256 fNonce = ep.entityActionNonces(fId) + 1;
      bytes32 actionHash = ep.computeFoundationActionHash(
        ep.FOUNDATION_REGISTER_TOKEN(),
        keccak256(abi.encode(address(dep), uint8(2), address(ep), divExtId)),
        fNonce
      );
      internalDivId = ep.foundationRegisterExternalToken(
        address(dep), 2, address(ep), divExtId, _signHanko(fId, FOUNDATION_PK, actionHash), fNonce
      );
    }
    uint256 nonce = ep.entityActionNonces(entityId) + 1;
    bytes32 h = ep.computeReleaseControlSharesHankoHash(
      entityNum, address(dep), controlAmt, divAmt, "audit-seed", nonce
    );
    ep.releaseControlShares(entityNum, address(dep), controlAmt, divAmt, "audit-seed", _signHanko(entityId, BOARD_PK, h));
    if (controlAmt > 0) {
      internalCtrlId = ep.syncControlReserveToken(entityId, address(dep));
      assertGt(ctrlExtId, 0);
    }
  }

  function _r2r(bytes32 fromId, uint256 fromPk, bytes32 toId, uint256 tokenId, uint256 amount) private {
    Batch memory b = XlnHanko.emptyBatch();
    b.reserveToReserve = new ReserveToReserve[](1);
    b.reserveToReserve[0] = ReserveToReserve({ receivingEntity: toId, tokenId: tokenId, amount: amount });
    bytes memory encoded = abi.encode(b);
    uint256 nonce = dep.entityNonces(fromId) + 1;
    bytes32 h = XlnHanko.batchHash(dep.DOMAIN_SEPARATOR(), address(dep), fromId, encoded, nonce);
    dep.processBatch(fromId, encoded, _signHanko(fromId, fromPk, h), nonce);
  }

  function _r2c(bytes32 fromId, uint256 fromPk, bytes32 receivingEntity, bytes32 counterparty, uint256 tokenId, uint256 amount) private {
    Batch memory b = XlnHanko.emptyBatch();
    b.reserveToCollateral = new ReserveToCollateral[](1);
    EntityAmount[] memory pairs = new EntityAmount[](1);
    pairs[0] = EntityAmount({ entity: counterparty, amount: amount });
    b.reserveToCollateral[0] = ReserveToCollateral({
      tokenId: tokenId,
      receivingEntity: receivingEntity,
      pairs: pairs
    });
    bytes memory encoded = abi.encode(b);
    uint256 nonce = dep.entityNonces(fromId) + 1;
    bytes32 h = XlnHanko.batchHash(dep.DOMAIN_SEPARATOR(), address(dep), fromId, encoded, nonce);
    dep.processBatch(fromId, encoded, _signHanko(fromId, fromPk, h), nonce);
  }

  // ─────────── A12-01: Zero-delay releaseControlSharesByControl & extendFoundationDelay(0) ───────────

  /// @notice Characterizes A12-01: an ex-shareholder who sold 100% of CONTROL at
  ///         timestamp t can, in the exact same second t (with zero timelock and
  ///         bypassing `articles.controlDelay = 1 days`), both drain unissued C+D
  ///         treasury shares directly to its own reserve AND permanently renounce
  ///         Foundation rescue (`foundationDelay = 0`).
  function test_A12_01_exShareholderSameSecondDrainAndRenounceFoundationDelay() public {
    uint256 entityNum = ep.registerNumberedEntityWithDelay(_singleBoard(boardSigner), uint32(60 days));
    bytes32 entityId = bytes32(entityNum);
    vm.warp(vm.getBlockTimestamp() + 10);
    (uint256 ctrlId,) = _releaseShares(entityNum, 100, 0);
    _r2r(entityId, BOARD_PK, entity[0], ctrlId, 100);
    vm.warp(vm.getBlockTimestamp() + 10);

    // At exit timestamp t, actor 0 sells all 100 C shares to actor 1.
    _r2r(entity[0], pk[0], entity[1], ctrlId, 100);
    assertEq(dep._reserves(entity[0], ctrlId), 0, "seller now holds zero live C");
    assertEq(dep._reserves(entity[1], ctrlId), 100, "buyer now holds 100% live C");

    // Same second t: ex-shareholder drains 1,000,000 C + 500,000 D from treasury with zero delay.
    uint256 cNonce = ep.controlActionNonces(entityId) + 1;
    bytes32 releaseDigest = keccak256(abi.encode(
      ep.CONTROL_RELEASE_SHARES_DOMAIN(),
      block.chainid,
      address(ep),
      entityNum,
      ep.boardEpochs(entityId),
      address(dep),
      entity[0],
      uint256(1_000_000),
      uint256(500_000),
      keccak256(bytes("exit-drain")),
      cNonce
    ));
    ep.releaseControlSharesByControl(
      entityNum,
      address(dep),
      entity[0],
      1_000_000,
      500_000,
      "exit-drain",
      _sortedSingle(_hanko(0, releaseDigest))
    );
    // Owner-approved fix: releaseControlSharesByControl queues behind controlDelay (1 day).
    assertEq(dep._reserves(entity[0], ctrlId), 0, "ex-shareholder cannot drain treasury C immediately");

    // Same second t: ex-shareholder can still renounce foundationDelay (separate ruling).
    uint256 dNonce = ep.controlActionNonces(entityId) + 1;
    bytes32 delayDigest = keccak256(abi.encode(
      ep.EXTEND_FOUNDATION_DELAY_DOMAIN(),
      block.chainid,
      address(ep),
      entityId,
      ep.boardEpochs(entityId),
      uint32(0),
      dNonce
    ));
    ep.extendFoundationDelay(entityId, 0, _sortedSingle(_hanko(0, delayDigest)));
    (,,,,,,, EntityArticles memory articles) = ep.entities(entityId);
    assertEq(articles.foundationDelay, 0, "ex-shareholder permanently renounced Foundation rescue in exit second");

    // Next block: new majority owner (actor 1) cancels the queued release before controlDelay expires.
    bytes32 cancelDigest = keccak256(abi.encode(
      ep.CONTROL_RELEASE_SHARES_DOMAIN(),
      "CANCEL",
      block.chainid,
      address(ep),
      entityId,
      cNonce,
      releaseDigest
    ));
    vm.warp(vm.getBlockTimestamp() + 10);
    ep.cancelControlShareRelease(entityNum, _sortedSingle(_hanko(1, cancelDigest)));
    vm.warp(vm.getBlockTimestamp() + 2 days);
    vm.expectRevert(EntityRegistryOps.NoPendingControlShareRelease.selector);
    ep.executeControlShareRelease(entityNum);
    assertEq(dep._reserves(entity[0], ctrlId), 0, "cancelled release credits nothing");
  }

  // ─────────── A12-02: AccountCollateral deadlocks CONTROL & inflates circulating ───────────

  /// @notice Characterizes A12-02: moving external CONTROL into AccountCollateral
  ///         removes voting weight (`reserveBalanceAt == 0`) while keeping the shares
  ///         in `circulating`, deadlocking CONTROL governance.
  function test_A12_02_collateralizedControlDeadlocksGovernance() public {
    (uint256 entityNum, bytes32 entityId) = _registerEntity();
    vm.warp(vm.getBlockTimestamp() + 10);
    (uint256 ctrlId,) = _releaseShares(entityNum, 100, 0);
    _r2r(entityId, BOARD_PK, entity[0], ctrlId, 100);
    vm.warp(vm.getBlockTimestamp() + 10);

    _r2c(entity[0], pk[0], entity[0], entity[1], ctrlId, 100);
    vm.warp(vm.getBlockTimestamp() + 10);

    assertEq(dep.reserveBalanceAt(entity[0], ctrlId, uint48(vm.getBlockTimestamp() - 1)), 0);
    assertTrue(ep.hasExternalCirculatingControl(entityNum));

    bytes memory newBoard = _singleBoard(signer[2]);
    uint256 nextNonce = ep.controlActionNonces(entityId) + 1;
    bytes32 digest = ep.computeBoardProposalHash(entityId, keccak256(newBoard), ProposerType.CONTROL, nextNonce);
    vm.expectRevert(EntityRegistry.ShareSupporterHasNoShares.selector);
    ep.proposeBoard(entityId, newBoard, ProposerType.CONTROL, _sortedSingle(_hanko(0, digest)));
  }

  /// @notice Verifies Owner Ruling #2: issuer may move its own CONTROL shares
  ///         into Account collateral (for trading / instant IPO), which locks
  ///         unilateral Board dilution (`hasExternalCirculatingControl == true`),
  ///         while EntityRegistryOps still blocks issuer self-voting (`TreasuryCannotVote`).
  function test_A12_02_issuerSelfCollateralizationInflatesCirculatingAndLocksBoard() public {
    (uint256 entityNum, bytes32 entityId) = _registerEntity();
    vm.warp(vm.getBlockTimestamp() + 10);
    (uint256 ctrlId,) = _releaseShares(entityNum, 100, 0);
    assertFalse(ep.hasExternalCirculatingControl(entityNum));

    Batch memory b = XlnHanko.emptyBatch();
    b.reserveToCollateral = new ReserveToCollateral[](1);
    EntityAmount[] memory pairs = new EntityAmount[](1);
    pairs[0] = EntityAmount({ entity: entity[0], amount: 100 });
    b.reserveToCollateral[0] = ReserveToCollateral({
      tokenId: ctrlId,
      receivingEntity: entityId,
      pairs: pairs
    });
    bytes memory encoded = abi.encode(b);
    uint256 batchNonce = dep.entityNonces(entityId) + 1;
    bytes32 batchHash = XlnHanko.batchHash(dep.DOMAIN_SEPARATOR(), address(dep), entityId, encoded, batchNonce);
    dep.processBatch(entityId, encoded, _signHanko(entityId, BOARD_PK, batchHash), batchNonce);

    assertEq(dep._reserves(entityId, ctrlId), 0);
    assertTrue(ep.hasExternalCirculatingControl(entityNum));

    // Unilateral Board treasury release is blocked once shares leave issuer reserve.
    uint256 nonce = ep.entityActionNonces(entityId) + 1;
    bytes32 h = ep.computeReleaseControlSharesHankoHash(entityNum, address(dep), 1, 0, "blocked", nonce);
    vm.expectRevert(EntityRegistry.ControlAuthorityRequired.selector);
    ep.releaseControlShares(entityNum, address(dep), 1, 0, "blocked", _signHanko(entityId, BOARD_PK, h));

    // Issuer still cannot self-vote with its own CONTROL shares.
    vm.warp(vm.getBlockTimestamp() + 10);
    bytes memory newBoard = _singleBoard(signer[2]);
    uint256 cNonce = ep.controlActionNonces(entityId) + 1;
    bytes32 propDigest = ep.computeBoardProposalHash(entityId, keccak256(newBoard), ProposerType.CONTROL, cNonce);
    vm.expectRevert(EntityRegistry.TreasuryCannotVote.selector);
    ep.proposeBoard(entityId, newBoard, ProposerType.CONTROL, _sortedSingle(_signHanko(entityId, BOARD_PK, propDigest)));
  }

  // ─────────── A16 / XLNC-2: Issuer own-CONTROL outflow lock & treasury consolidation ───────────

  /// @notice Characterizes A16/XLNC-2: once 1 external CONTROL share circulates,
  ///         the issuer's own CONTROL reserve reverts E4() for R2C, R2R, and
  ///         non-treasury R2E; only statutory consolidation back to 20-byte
  ///         `entityTreasury(entityNum)` succeeds.
  function test_XLNC2_issuerOwnControlOutflowLockedExceptTreasuryConsolidation() public {
    (uint256 entityNum, bytes32 entityId) = _registerEntity();
    vm.warp(vm.getBlockTimestamp() + 10);
    (uint256 ctrlId,) = _releaseShares(entityNum, 100, 0);
    // Distribute 1 share externally; 99 remain in issuer's own Depository reserve.
    _r2r(entityId, BOARD_PK, entity[0], ctrlId, 1);
    assertTrue(ep.hasExternalCirculatingControl(entityNum));

    // R2C of own CONTROL reserve reverts E4().
    Batch memory bR2c = XlnHanko.emptyBatch();
    bR2c.reserveToCollateral = new ReserveToCollateral[](1);
    EntityAmount[] memory pairs = new EntityAmount[](1);
    pairs[0] = EntityAmount({ entity: entity[1], amount: 1 });
    bR2c.reserveToCollateral[0] = ReserveToCollateral({ tokenId: ctrlId, receivingEntity: entityId, pairs: pairs });
    bytes memory enc1 = abi.encode(bR2c);
    uint256 n1 = dep.entityNonces(entityId) + 1;
    bytes32 h1 = XlnHanko.batchHash(dep.DOMAIN_SEPARATOR(), address(dep), entityId, enc1, n1);
    vm.expectRevert(E4.selector);
    dep.processBatch(entityId, enc1, _signHanko(entityId, BOARD_PK, h1), n1);

    // R2R of own CONTROL reserve to buyer reverts E4().
    Batch memory bR2r = XlnHanko.emptyBatch();
    bR2r.reserveToReserve = new ReserveToReserve[](1);
    bR2r.reserveToReserve[0] = ReserveToReserve({ receivingEntity: entity[1], tokenId: ctrlId, amount: 1 });
    bytes memory enc2 = abi.encode(bR2r);
    uint256 n2 = dep.entityNonces(entityId) + 1;
    bytes32 h2 = XlnHanko.batchHash(dep.DOMAIN_SEPARATOR(), address(dep), entityId, enc2, n2);
    vm.expectRevert(E4.selector);
    dep.processBatch(entityId, enc2, _signHanko(entityId, BOARD_PK, h2), n2);

    // R2E to non-treasury address reverts E4().
    Batch memory bBadR2e = XlnHanko.emptyBatch();
    bBadR2e.reserveToExternalToken = new ReserveToExternalToken[](1);
    bBadR2e.reserveToExternalToken[0] = ReserveToExternalToken({
      receivingEntity: bytes32(uint256(uint160(signer[1]))),
      tokenId: ctrlId,
      amount: 1
    });
    bytes memory enc3 = abi.encode(bBadR2e);
    uint256 n3 = dep.entityNonces(entityId) + 1;
    bytes32 h3 = XlnHanko.batchHash(dep.DOMAIN_SEPARATOR(), address(dep), entityId, enc3, n3);
    vm.expectRevert(E4.selector);
    dep.processBatch(entityId, enc3, _signHanko(entityId, BOARD_PK, h3), n3);

    // R2E back to 20-byte statutory `entityTreasury(entityNum)` succeeds.
    address treasury = entityTreasury(entityNum);
    uint256 treasuryBefore = ep.balanceOf(treasury, entityNum);
    Batch memory bGoodR2e = XlnHanko.emptyBatch();
    bGoodR2e.reserveToExternalToken = new ReserveToExternalToken[](1);
    bGoodR2e.reserveToExternalToken[0] = ReserveToExternalToken({
      receivingEntity: bytes32(uint256(uint160(treasury))),
      tokenId: ctrlId,
      amount: 99
    });
    bytes memory enc4 = abi.encode(bGoodR2e);
    uint256 n4 = dep.entityNonces(entityId) + 1;
    bytes32 h4 = XlnHanko.batchHash(dep.DOMAIN_SEPARATOR(), address(dep), entityId, enc4, n4);
    dep.processBatch(entityId, enc4, _signHanko(entityId, BOARD_PK, h4), n4);
    assertEq(ep.balanceOf(treasury, entityNum) - treasuryBefore, 99);
    assertEq(dep._reserves(entityId, ctrlId), 0);
  }

  // ─────────── A12-03: DIVIDEND disenfranchises Depository reserves ───────────

  /// @notice Characterizes A12-03: external DIVIDEND shares held in Depository
  ///         count in circulating supply yet carry zero voting power in
  ///         `proposeBoard(..., ProposerType.DIVIDEND, ...)`.
  function test_A12_03_dividendGovernanceDisenfranchisesDepositoryReserves() public {
    (uint256 entityNum, bytes32 entityId) = _registerEntity();
    vm.warp(vm.getBlockTimestamp() + 10);
    (, uint256 divId) = _releaseShares(entityNum, 0, 100);
    _r2r(entityId, BOARD_PK, entity[0], divId, 100);
    vm.warp(vm.getBlockTimestamp() + 10);

    (, uint256 divExtId) = ep.getTokenIds(entityNum);
    assertEq(ep.balanceOf(address(dep), divExtId), 100);
    assertEq(ep.balanceOf(signer[0], divExtId), 0);

    bytes memory newBoard = _singleBoard(signer[2]);
    uint256 nextNonce = ep.boardActionNonces(entityId) + 1;
    bytes32 digest = ep.computeBoardProposalHash(entityId, keccak256(newBoard), ProposerType.DIVIDEND, nextNonce);
    // Owner-approved fix: Depository-held Class D holders can now propose via either
    // lazy-entity Hanko or raw 65-byte EOA signature (no double counting).
    ep.proposeBoard(entityId, newBoard, ProposerType.DIVIDEND, _sortedSingle(_hanko(0, digest)));
    (, , bytes32 propAfter, ) = ep.getEntityInfo(entityId);
    assertEq(propAfter, keccak256(newBoard), "Depository-held Class D voter succeeded");
  }

  // ─────────── A12-04: Aliased calldata offsets in HankoVerifier.abi.decode ───────────

  /// @notice Verifies A12-04 fix: aliasing 512 `memberSignatures` offsets inside a
  ///         compact (< 64 KiB) ABI-encoded `HankoBytes` payload reverts loudly
  ///         in pre-decode bounds checks instead of burning 5M gas in `abi.decode`.
  function test_A12_04_aliasedHankoMemberSignaturesAmplifiesDecodeGas() public view {
    uint256 n = 512;
    uint256 sliceLen = 4096;
    bytes memory memberOffsets = new bytes(n * 32);
    uint256 sharedTailOffset = 32 * n;
    for (uint256 i = 0; i < n; i++) {
      assembly ("memory-safe") {
        mstore(add(add(memberOffsets, 32), mul(i, 32)), sharedTailOffset)
      }
    }
    bytes memory singleSlice = new bytes(sliceLen);
    bytes memory placeholders = abi.encodePacked(n, new bytes(n * 32));
    uint256 placeholdersOff = 0x80;
    uint256 packedOff = placeholdersOff + placeholders.length;
    uint256 claimsOff = packedOff + 32;
    uint256 memberSigsOff = claimsOff + 32;

    bytes memory payload = abi.encodePacked(
      uint256(0x20),
      placeholdersOff,
      packedOff,
      claimsOff,
      memberSigsOff,
      placeholders,
      uint256(0),
      uint256(0),
      n,
      memberOffsets,
      sliceLen,
      singleSlice
    );
    assertLt(payload.length, 64 * 1024, "payload stays well under MAX_HANKO_BYTES");

    bytes memory callData = abi.encodeCall(ep.verifyHankoSignature, (payload, keccak256("a12-04")));
    uint256 before = gasleft();
    (bool ok, bytes memory ret) = address(ep).staticcall{gas: 5_000_000}(callData);
    uint256 gasUsed = before - gasleft();
    assertFalse(ok, "pre-decode bounds guard must reject aliased payload");
    assertEq(bytes4(ret), HankoVerifier.HankoProofTooLarge.selector, "reverts HankoProofTooLarge before abi.decode");
    assertLt(gasUsed, 100_000, "pre-decode rejection stays cheap");
  }

  // ─────────── A12-05: computeFoundationActionHash omits boardEpochs[1] ───────────

  function _rotateFoundationBoard(uint256 currentPk, address nextMember) private {
    bytes32 fId = bytes32(uint256(1));
    bytes memory nextBoard = _singleBoard(nextMember);
    uint256 nonce = ep.boardActionNonces(fId) + 1;
    bytes32 propHash = ep.computeBoardProposalHash(fId, keccak256(nextBoard), ProposerType.BOARD, nonce);
    ep.proposeBoard(fId, nextBoard, ProposerType.BOARD, _sortedSingle(_signHanko(fId, currentPk, propHash)));
    vm.warp(vm.getBlockTimestamp() + 1 days + 1);
    ep.activateBoard(fId);
  }

  /// @notice Verifies A12-05 fix: `computeFoundationActionHash` binds
  ///         `boardEpochs[FOUNDATION_ENTITY]`, so an epoch-0 action signature
  ///         cannot replay after F0 -> F1 -> F0 rotation (epoch 2).
  function test_A12_05_foundationActionDigestChangesAcrossEpochRotation() public {
    bytes32 fId = bytes32(uint256(1));
    uint256 epoch0 = ep.boardEpochs(fId);
    uint256 actionNonce = ep.entityActionNonces(fId) + 1;
    bytes memory customBoard = _singleBoard(signer[3]);
    EntityArticles memory arts = EntityArticles(1 days, 3 days, 10 days);
    bytes32 argsHash = keccak256(abi.encode(keccak256(customBoard), arts));
    bytes32 digestEpoch0 = ep.computeFoundationActionHash(ep.FOUNDATION_REGISTER_ENTITY(), argsHash, actionNonce);
    bytes memory staleSig = _signHanko(fId, FOUNDATION_PK, digestEpoch0);

    // Rotate F0 -> F1, then past 7-day grace F1 -> F0 (epoch 2).
    _rotateFoundationBoard(FOUNDATION_PK, altFoundationSigner);
    vm.warp(vm.getBlockTimestamp() + ep.BOARD_GRACE_PERIOD() + 1);
    _rotateFoundationBoard(ALT_FOUNDATION_PK, vm.addr(FOUNDATION_PK));
    assertEq(ep.boardEpochs(fId), epoch0 + 2);

    bytes32 digestEpoch2 = ep.computeFoundationActionHash(ep.FOUNDATION_REGISTER_ENTITY(), argsHash, actionNonce);
    assertNotEq(digestEpoch2, digestEpoch0, "foundation digest must bind boardEpochs[1]");

    vm.expectRevert(EntityRegistry.InvalidFoundationAuthorization.selector);
    ep.foundationRegisterEntity(customBoard, arts, staleSig, actionNonce);
  }

  // ─────────── A12-06: foundationRegisterEntity bypasses delay floor ───────────

  /// @notice Verifies A12-06 fix: every registration path enforces `foundationDelay == 0 || >= OPT_IN_FOUNDATION_DELAY`.
  function test_A12_06_foundationRegisterEntityEnforcesFoundationDelayFloor() public {
    bytes memory board = _singleBoard(boardSigner);
    vm.expectRevert(EntityRegistry.InvalidFoundationDelay.selector);
    ep.registerNumberedEntityWithDelay(board, 1);

    bytes32 fId = bytes32(uint256(1));
    uint256 nonce = ep.entityActionNonces(fId) + 1;
    EntityArticles memory weakArticles = EntityArticles(0, 0, 1);
    bytes32 digest = ep.computeFoundationActionHash(
      ep.FOUNDATION_REGISTER_ENTITY(),
      keccak256(abi.encode(keccak256(board), weakArticles)),
      nonce
    );
    vm.expectRevert(EntityRegistry.InvalidFoundationDelay.selector);
    ep.foundationRegisterEntity(board, weakArticles, _signHanko(fId, FOUNDATION_PK, digest), nonce);

    uint32 optInDelay = 60 days;
    EntityArticles memory validArticles = EntityArticles(0, 0, optInDelay);
    bytes32 validDigest = ep.computeFoundationActionHash(
      ep.FOUNDATION_REGISTER_ENTITY(),
      keccak256(abi.encode(keccak256(board), validArticles)),
      nonce
    );
    uint256 entityNum = ep.foundationRegisterEntity(board, validArticles, _signHanko(fId, FOUNDATION_PK, validDigest), nonce);
    (,,,,,,, EntityArticles memory stored) = ep.entities(bytes32(entityNum));
    assertEq(stored.foundationDelay, optInDelay);
  }

  function _queueBatchFee(uint16 tokenId, uint88 amount) private returns (uint48 effectiveAt) {
    bytes32 fId = bytes32(uint256(1));
    uint256 fNonce = ep.entityActionNonces(fId) + 1;
    bytes32 digest = ep.computeFoundationActionHash(
      ep.FOUNDATION_SET_BATCH_FEE(),
      keccak256(abi.encode(address(dep), tokenId, amount)),
      fNonce
    );
    ep.foundationQueueBatchFee(address(dep), tokenId, amount, _signHanko(fId, FOUNDATION_PK, digest), fNonce);
    (,,,, effectiveAt) = dep.batchFeeConfig();
  }

  uint88 private constant BATCH_FEE = 10_000;
  bytes32 private constant FEE_RECIPIENT = bytes32(uint256(1));

  function _activateBatchFee() private {
    vm.warp(_queueBatchFee(uint16(TOKEN_ERC20), BATCH_FEE));
  }

  function _transfers(uint256 count) private view returns (Batch memory b) {
    b = XlnHanko.emptyBatch();
    b.reserveToReserve = new ReserveToReserve[](count);
    for (uint256 i = 0; i < count; i++) {
      b.reserveToReserve[i] = ReserveToReserve(entity[1], TOKEN_ERC20, 1);
    }
  }

  function _submitWithDeposit(Batch memory b, uint256 actorIndex, uint256 amount) private {
    vm.prank(address(this));
    erc20.transfer(signer[actorIndex], amount);
    vm.prank(signer[actorIndex]);
    erc20.approve(address(dep), amount);
    b.externalTokenToReserve = new ExternalTokenToReserve[](1);
    b.externalTokenToReserve[0] = ExternalTokenToReserve({
      entity: entity[actorIndex],
      contractAddress: address(erc20),
      externalTokenId: 0,
      tokenType: 0,
      internalTokenId: TOKEN_ERC20,
      amount: amount
    });
    vm.startPrank(signer[actorIndex]);
    _submit(actorIndex, b);
    vm.stopPrank();
  }

  function _depositErc20(uint256 actorIndex, uint256 amount) private {
    _submitWithDeposit(XlnHanko.emptyBatch(), actorIndex, amount);
  }

  function test_batchFee_testnetUses60sWhileMainnetAndLocalKeep7d() public {
    uint256 tokenId = TOKEN_ERC20;
    _depositErc20(0, 1_000_000);

    // Mainnet (chainid 1) keeps the full 7-day hike timelock.
    vm.chainId(1);
    uint256 t0 = vm.getBlockTimestamp();
    assertEq(_queueBatchFee(uint16(tokenId), 10_000), uint48(t0 + 7 days));

    // Local dev (chainid 31337) also keeps the full 7-day timelock.
    vm.chainId(31337);
    assertEq(_queueBatchFee(uint16(tokenId), 10_000), uint48(t0 + 7 days));

    // Sepolia uses a 60-second delay. The first qualifying batch materializes the fee.
    vm.chainId(11155111);
    uint48 testnetEffective = _queueBatchFee(uint16(tokenId), 10_000);
    assertEq(testnetEffective, uint48(t0 + 60));

    vm.warp(t0 + 60);
    // E2R stays strictly free even after the batch fee is active.
    uint256 beforeE2R = dep._reserves(entity[0], tokenId);
    _depositErc20(0, 50_000);
    assertEq(dep._reserves(entity[0], tokenId), beforeE2R + 50_000);

    _assertTransferFee(6, BATCH_FEE);
  }

  function _assertTransferFee(uint256 count, uint256 expectedFee) private {
    uint256 tokenId = TOKEN_ERC20;
    uint256 payerBefore = dep._reserves(entity[0], tokenId);
    uint256 peerBefore = dep._reserves(entity[1], tokenId);
    uint256 foundationBefore = dep._reserves(FEE_RECIPIENT, tokenId);
    _submit(0, _transfers(count));
    assertEq(dep._reserves(entity[0], tokenId), payerBefore - count - expectedFee);
    assertEq(dep._reserves(entity[1], tokenId), peerBefore + count);
    assertEq(dep._reserves(FEE_RECIPIENT, tokenId), foundationBefore + expectedFee);
  }

  function test_batchFee_countsOnlyRowsOfThisBatchAndChargesOnce() public {
    _depositErc20(0, 100_000);
    _activateBatchFee();
    _assertTransferFee(0, 0);
    _assertTransferFee(1, 0);
    _assertTransferFee(5, 0);
    _assertTransferFee(6, BATCH_FEE);
    _assertTransferFee(7, BATCH_FEE);
    _assertTransferFee(12, BATCH_FEE);
    _assertTransferFee(5, 0);
  }

  function test_batchFee_fiveTransfersPlusDepositOrWithdrawalRemainFree() public {
    _activateBatchFee();
    _submitWithDeposit(_transfers(5), 0, 50_000);
    assertEq(dep._reserves(entity[0], TOKEN_ERC20), 49_995);
    assertEq(dep._reserves(FEE_RECIPIENT, TOKEN_ERC20), 0);

    Batch memory b = _transfers(5);
    b.reserveToExternalToken = new ReserveToExternalToken[](1);
    b.reserveToExternalToken[0] = ReserveToExternalToken(bytes32(uint256(uint160(signer[0]))), TOKEN_ERC20, 10);
    _submit(0, b);
    assertEq(erc20.balanceOf(signer[0]), 10);
    assertEq(dep._reserves(entity[0], TOKEN_ERC20), 49_980);
    assertEq(dep._reserves(entity[1], TOKEN_ERC20), 10);
    assertEq(dep._reserves(FEE_RECIPIENT, TOKEN_ERC20), 0);
  }

  function test_batchFee_foundationMaySpendItsEntireReserveAcrossSixRows() public {
    _depositErc20(0, 6);
    _activateBatchFee();
    _r2r(entity[0], pk[0], FEE_RECIPIENT, TOKEN_ERC20, 6);
    bytes memory encoded = abi.encode(_transfers(6));
    uint256 nonce = dep.entityNonces(FEE_RECIPIENT) + 1;
    bytes32 h = XlnHanko.batchHash(dep.DOMAIN_SEPARATOR(), address(dep), FEE_RECIPIENT, encoded, nonce);
    dep.processBatch(FEE_RECIPIENT, encoded, _signHanko(FEE_RECIPIENT, FOUNDATION_PK, h), nonce);
    assertEq(dep._reserves(FEE_RECIPIENT, TOKEN_ERC20), 0);
    assertEq(dep._reserves(entity[1], TOKEN_ERC20), 6);
  }

  // Actor 1 signs a withdrawal of one unit of actor 0's collateral.
  function _withdrawOne(uint256 nonce) private view returns (CollateralToReserve memory) {
    bool left = entity[0] < entity[1];
    SettlementDiff[] memory diffs = new SettlementDiff[](1);
    diffs[0] = SettlementDiff({
      tokenId: TOKEN_ERC20,
      leftDiff: SignedAmount(false, left ? 1 : 0),
      rightDiff: SignedAmount(false, left ? 0 : 1),
      collateralDiff: SignedAmount(true, 1),
      ondeltaDiff: SignedAmount(left, left ? 1 : 0)
    });
    bytes32 h = XlnHanko.cooperativeUpdateHash(
      address(dep), XlnHanko.accountKey(entity[0], entity[1]), nonce, diffs, new DebtForgiveness[](0)
    );
    return CollateralToReserve(entity[1], TOKEN_ERC20, 1, nonce, _hanko(1, h));
  }

  function _payThirdPeerOne() private view returns (Settlement memory s) {
    bool left = entity[0] < entity[3];
    s.leftEntity = left ? entity[0] : entity[3];
    s.rightEntity = left ? entity[3] : entity[0];
    s.nonce = 1;
    s.forgiveDebts = new DebtForgiveness[](0);
    s.diffs = new SettlementDiff[](1);
    s.diffs[0] = SettlementDiff({
      tokenId: TOKEN_ERC20,
      leftDiff: SignedAmount(left, 1),
      rightDiff: SignedAmount(!left, 1),
      collateralDiff: SignedAmount(false, 0),
      ondeltaDiff: SignedAmount(false, 0)
    });
    bytes32 h = XlnHanko.cooperativeUpdateHash(
      address(dep), XlnHanko.accountKey(s.leftEntity, s.rightEntity), s.nonce, s.diffs, s.forgiveDebts
    );
    s.sig = _hanko(3, h);
  }

  function _assertMixedFee(uint256 transfers, uint256 expectedFee) private {
    _depositErc20(0, 50_000);
    _r2c(entity[0], pk[0], entity[0], entity[1], TOKEN_ERC20, 1);
    _activateBatchFee();
    Batch memory b = _transfers(transfers);
    b.collateralToReserve = new CollateralToReserve[](1);
    b.collateralToReserve[0] = _withdrawOne(1);
    b.settlements = new Settlement[](1);
    b.settlements[0] = _payThirdPeerOne();
    EntityAmount[] memory pairs = new EntityAmount[](2);
    pairs[0] = EntityAmount(entity[1], 1);
    pairs[1] = EntityAmount(entity[2], 1);
    b.reserveToCollateral = new ReserveToCollateral[](1);
    b.reserveToCollateral[0] = ReserveToCollateral(TOKEN_ERC20, entity[0], pairs);
    _submit(0, b);

    // C2R returns one unit, settlement pays one, and the single R2C row locks two.
    assertEq(dep._reserves(entity[0], TOKEN_ERC20), 49_999 - transfers - 2 - expectedFee);
    assertEq(dep._reserves(entity[1], TOKEN_ERC20), transfers);
    assertEq(dep._reserves(entity[3], TOKEN_ERC20), 1);
    assertEq(dep._reserves(FEE_RECIPIENT, TOKEN_ERC20), expectedFee);
  }

  function test_batchFee_twoPairsInOneR2cStillMakeFiveMixedRows() public {
    _assertMixedFee(2, 0);
  }

  function test_batchFee_sixMixedRowsAcrossAllFourFamiliesPayOnce() public {
    _assertMixedFee(3, BATCH_FEE);
  }

  // Finalize an unsecured balance with actor 3 while actor 0 has no reserve.
  function _bookSevenUnitsOfDebt() private {
    bool debtorIsLeft = entity[0] < entity[3];
    ProofBody memory proof;
    proof.watchSeed = keccak256("batch-fee-debt");
    proof.leftResponseSeconds = LEFT_RESPONSE_SECONDS;
    proof.rightResponseSeconds = RIGHT_RESPONSE_SECONDS;
    proof.tokenIds = new uint256[](1);
    proof.tokenIds[0] = TOKEN_ERC20;
    proof.offdeltas = new Int512[](1);
    proof.offdeltas[0] = WideMath.fromInt(debtorIsLeft ? -int256(7) : int256(7));
    proof.transformers = new TransformerClause[](0);
    bytes32 bodyHash = keccak256(abi.encode(proof));
    bytes32 h = XlnHanko.disputeProofHash(
      address(dep), XlnHanko.accountKey(entity[0], entity[3]), 1, !debtorIsLeft, bodyHash, proof.watchSeed
    );
    Batch memory start = XlnHanko.emptyBatch();
    start.disputeStarts = new InitialDisputeProof[](1);
    start.disputeStarts[0] = InitialDisputeProof({
      counterentity: entity[3], nonce: 1, proposerIsLeft: !debtorIsLeft, proofbodyHash: bodyHash,
      initialProofbody: proof, watchSeed: proof.watchSeed, sig: _hanko(3, h),
      starterInitialArguments: "", starterCounterArguments: "", starterCounterProofbodyHash: bytes32(0)
    });
    _submit(0, start);
    vm.warp(vm.getBlockTimestamp() + DISPUTE_WINDOW_SECONDS);
    Batch memory finish = XlnHanko.emptyBatch();
    finish.disputeFinalizations = new FinalDisputeProof[](1);
    finish.disputeFinalizations[0] = FinalDisputeProof({
      counterentity: entity[0], initialNonce: 1, finalNonce: 1, proposerIsLeft: !debtorIsLeft,
      initialProofbodyHash: bodyHash, finalProofbody: proof, starterArguments: "", otherArguments: "",
      sig: "", startedByLeft: debtorIsLeft, cooperative: false
    });
    _submit(3, finish);
    _assertSevenUnitsOfDebt();
  }

  function _assertSevenUnitsOfDebt() private view {
    (uint256 high, uint256 middle, uint256 low) = dep.debtOutstanding(entity[0], TOKEN_ERC20);
    assertEq(high, 0);
    assertEq(middle, 0);
    assertEq(low, 7);
    assertEq(dep.activeDebts(entity[0]), 1);
  }

  function test_batchFee_insufficientAfterDebtRollsBackThenExactSpendableFeeSucceeds() public {
    _depositErc20(0, 6);
    _r2c(entity[0], pk[0], entity[0], entity[1], TOKEN_ERC20, 6);
    _bookSevenUnitsOfDebt();
    _activateBatchFee();
    _depositErc20(0, BATCH_FEE);

    // C2R only credits reserves. With six units back, seven remain owed to actor 3.
    // Spendable reserve is one unit short even though the nominal balance exceeds the fee.
    Batch memory b = XlnHanko.emptyBatch();
    b.collateralToReserve = new CollateralToReserve[](6);
    for (uint256 i = 0; i < 6; i++) b.collateralToReserve[i] = _withdrawOne(i + 1);
    bytes memory encoded = abi.encode(b);
    uint256 nonce = dep.entityNonces(entity[0]) + 1;
    bytes32 h = XlnHanko.batchHash(dep.DOMAIN_SEPARATOR(), address(dep), entity[0], encoded, nonce);
    bytes memory sig = _hanko(0, h);
    vm.expectRevert(E3.selector);
    dep.processBatch(entity[0], encoded, sig, nonce);

    bytes memory key = XlnHanko.accountKey(entity[0], entity[1]);
    (uint256 collateral,) = dep._collaterals(key, TOKEN_ERC20);
    assertEq(collateral, 6);
    assertEq(dep.entityNonces(entity[0]), nonce - 1);
    assertEq(dep._reserves(entity[0], TOKEN_ERC20), BATCH_FEE);
    assertEq(dep._reserves(FEE_RECIPIENT, TOKEN_ERC20), 0);
    _assertSevenUnitsOfDebt();

    // The same six signed account nonces must still be usable after the revert.
    _depositErc20(0, 1);
    _submit(0, b);
    (collateral,) = dep._collaterals(key, TOKEN_ERC20);
    assertEq(collateral, 0);
    assertEq(dep._reserves(entity[0], TOKEN_ERC20), 7);
    assertEq(dep._reserves(FEE_RECIPIENT, TOKEN_ERC20), BATCH_FEE);
    _assertSevenUnitsOfDebt();
  }
}
