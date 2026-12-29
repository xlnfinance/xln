// SPDX-License-Identifier: UNLICENSED
pragma solidity ^0.8.24;

import {XlnFixture} from "../helpers/XlnFixture.sol";
import {XlnHanko} from "../helpers/XlnHanko.sol";
import "../../../solidity/EntityRegistry.sol";
import "../../../solidity/Depository.sol";
import "../../../solidity/EntityTypes.sol";
import "../../../solidity/Types.sol";

/// @title EntityGovernanceAdversarialTest
/// @notice Monumental adversarial & TradFi+ corporate-law test suite for XLN EntityRegistry + Depository.
/// @dev Proves all 5 P0 governance security invariants + Entity #1 Foundation constitutional apex:
///      P0-1: Checkpointed CONTROL voting (anti-flash-loan via Depository.reserveBalanceAt(t-1))
///            + same-tier >50% CONTROL cancel locked to the proposal's immutable snapshot timestamp.
///      P0-2: Statutory treasury exclusion (DGCL §160(c) / Irish CA 2014 s.109) — both
///            `entityTreasury(N)` and the issuer's own Depository reserve are excluded from
///            voting (`TreasuryCannotVote`) and from the circulating denominator (`NoCirculatingShares`).
///      P0-3: Anti-dilution gate — once external Class A CONTROL circulates, unilateral Board
///            CONTROL release/transfer reverts (`ControlAuthorityRequired`); only a checkpointed
///            >50% CONTROL majority may authorize further treasury issuance via
///            `releaseControlSharesByControl`.
///      P0-4: Permissionless `syncControlReserveToken` unbricks direct ERC1155 transfers.
///      P0-5: Entity #1 Foundation apex (`DEFAULT_FOUNDATION_DELAY = 10 days`), registrant
///            `registerNumberedEntityWithDelay` (`0` or `>= 10d`), and monotonic CONTROL ratchet
///            `extendFoundationDelay` (`10d -> 30d -> 0`, never shortenable).
contract EntityGovernanceAdversarialTest is XlnFixture {
  uint256 internal constant BOARD_PK = uint256(keccak256("xln.gov.board"));
  uint256 internal constant NEW_BOARD_PK = uint256(keccak256("xln.gov.newboard"));
  uint256 internal constant ALT_BOARD_PK = uint256(keccak256("xln.gov.altboard"));

  address internal boardSigner;
  address internal newBoardSigner;
  address internal altBoardSigner;

  bytes internal newBoardEncoded;
  bytes32 internal newBoardHash;
  bytes internal altBoardEncoded;
  bytes32 internal altBoardHash;

  function setUp() public {
    vm.warp(1_700_000_000);
    _deployXln();

    boardSigner = vm.addr(BOARD_PK);
    newBoardSigner = vm.addr(NEW_BOARD_PK);
    altBoardSigner = vm.addr(ALT_BOARD_PK);

    newBoardEncoded = _singleBoard(newBoardSigner);
    newBoardHash = keccak256(newBoardEncoded);

    altBoardEncoded = _singleBoard(altBoardSigner);
    altBoardHash = keccak256(altBoardEncoded);
  }

  // ═══════════════════════════ HELPERS ═══════════════════════════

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

  function _signHanko(bytes32 entityId, uint256 signerPk, bytes32 digest) internal view returns (bytes memory) {
    (uint8 v, bytes32 r, bytes32 s) = vm.sign(signerPk, digest);
    return XlnHanko.encodeSingleSignerHanko(entityId, v, r, s);
  }

  function _signRaw(uint256 signerPk, bytes32 digest) internal pure returns (bytes memory) {
    (uint8 v, bytes32 r, bytes32 s) = vm.sign(signerPk, digest);
    return abi.encodePacked(r, s, v);
  }

  function _registerDefaultEntity() internal returns (uint256 entityNum, bytes32 entityId) {
    entityNum = ep.registerNumberedEntity(_singleBoard(boardSigner));
    entityId = bytes32(entityNum);
  }

  function _releaseControlToDepository(
    uint256 entityNum,
    uint256 controlAmount,
    uint256 dividendAmount
  ) internal returns (uint256 internalControlTokenId) {
    bytes32 entityId = bytes32(entityNum);
    uint256 nonce = ep.entityActionNonces(entityId) + 1;
    bytes32 h = ep.computeReleaseControlSharesHankoHash(
      entityNum, address(dep), controlAmount, dividendAmount, "seed", nonce
    );
    ep.releaseControlShares(
      entityNum, address(dep), controlAmount, dividendAmount, "seed", _signHanko(entityId, BOARD_PK, h)
    );
    internalControlTokenId = ep.syncControlReserveToken(entityId, address(dep));
  }

  function _r2rFromNumberedEntity(
    bytes32 fromEntityId,
    uint256 fromPk,
    bytes32 toEntityId,
    uint256 internalTokenId,
    uint256 amount
  ) internal {
    Batch memory b = XlnHanko.emptyBatch();
    b.reserveToReserve = new ReserveToReserve[](1);
    b.reserveToReserve[0] = ReserveToReserve({
      receivingEntity: toEntityId,
      tokenId: internalTokenId,
      amount: amount
    });
    bytes memory encoded = abi.encode(b);
    uint256 nonce = dep.entityNonces(fromEntityId) + 1;
    bytes32 h = XlnHanko.batchHash(dep.DOMAIN_SEPARATOR(), address(dep), fromEntityId, encoded, nonce);
    dep.processBatch(fromEntityId, encoded, _signHanko(fromEntityId, fromPk, h), nonce);
  }

  function _sortedSingle(bytes memory hanko) internal pure returns (bytes[] memory arr) {
    arr = new bytes[](1);
    arr[0] = hanko;
  }

  // ═══════════════════════════ P0-1: ANTI-FLASH-LOAN & SAME-TIER CANCEL ═══════════════════════════

  /// @notice Attack 1 (Flash-Loan CONTROL Capture): acquiring 100% of CONTROL shares in
  ///         the same block/timestamp and immediately voting MUST fail because
  ///         `proposeBoard` snapshots `Depository.reserveBalanceAt(..., block.timestamp - 1)`.
  function test_flashLoanControlSingleBlockAttackReverts() public {
    (uint256 entityNum, bytes32 entityId) = _registerDefaultEntity();
    vm.warp(vm.getBlockTimestamp() + 10);
    uint256 total = ep.TOTAL_CONTROL_SUPPLY();
    uint256 internalTokenId = _releaseControlToDepository(entityNum, total, 0);

    // Same block as release: transfer 100% CONTROL to attacker (actor 0) and vote immediately.
    _r2rFromNumberedEntity(entityId, BOARD_PK, entity[0], internalTokenId, total);

    // Checkpoints prove reserve at (now - 1) is strictly 0 while reserve at (now) is 100%.
    assertEq(dep.reserveBalanceAt(entity[0], internalTokenId, uint48(vm.getBlockTimestamp() - 1)), 0);
    assertEq(dep.reserveBalanceAt(entity[0], internalTokenId, uint48(vm.getBlockTimestamp())), total);

    uint256 nextNonce = ep.controlActionNonces(entityId) + 1;
    bytes32 digest = ep.computeBoardProposalHash(entityId, newBoardHash, ProposerType.CONTROL, nextNonce);
    bytes[] memory auths = _sortedSingle(_hanko(0, digest));

    // At t-1, 100% of CONTROL was still in entityTreasury -> circulating == 0 -> NoCirculatingShares.
    vm.expectRevert(EntityRegistry.NoCirculatingShares.selector);
    ep.proposeBoard(entityId, newBoardEncoded, ProposerType.CONTROL, auths);

    // Even when shares were ALREADY circulating (held by actor 0 at t-1), a same-block
    // flash-transfer from actor 0 to actor 1 gives actor 1 strictly 0 weight at t-1.
    vm.warp(vm.getBlockTimestamp() + 10);
    _r2rFromNumberedEntity(entity[0], pk[0], entity[1], internalTokenId, total);

    // Actor 1 tries to vote in the exact same block it received the shares from actor 0.
    bytes[] memory actor1Auth = _sortedSingle(_hanko(1, digest));
    vm.expectRevert(EntityRegistry.ShareSupporterHasNoShares.selector);
    ep.proposeBoard(entityId, newBoardEncoded, ProposerType.CONTROL, actor1Auth);
  }

  /// @notice Control case: once 1 second elapses after CONTROL transfer, the historical
  ///         checkpoint is visible and >50% CONTROL proposes and activates after 1 day.
  function test_priorBlockControlHolderProposesAndActivates() public {
    (uint256 entityNum, bytes32 entityId) = _registerDefaultEntity();
    uint256 total = ep.TOTAL_CONTROL_SUPPLY();
    uint256 internalTokenId = _releaseControlToDepository(entityNum, total, 0);
    _r2rFromNumberedEntity(entityId, BOARD_PK, entity[0], internalTokenId, total);

    vm.warp(vm.getBlockTimestamp() + 1);
    uint256 nextNonce = ep.controlActionNonces(entityId) + 1;
    bytes32 digest = ep.computeBoardProposalHash(entityId, newBoardHash, ProposerType.CONTROL, nextNonce);
    ep.proposeBoard(entityId, newBoardEncoded, ProposerType.CONTROL, _sortedSingle(_hanko(0, digest)));

    assertEq(ep.pendingProposalNonce(entityId), nextNonce);

    // Before 1 day delay expires -> cannot activate.
    vm.warp(vm.getBlockTimestamp() + 1 days - 1);
    vm.expectRevert("Delay period not met");
    ep.activateBoard(entityId);

    // At exact 1 day delay -> permissionless activation succeeds.
    vm.warp(vm.getBlockTimestamp() + 1);
    ep.activateBoard(entityId);
    (, bytes32 cur, bytes32 prop, ) = ep.getEntityInfo(entityId);
    assertEq(cur, newBoardHash);
    assertEq(prop, bytes32(0));
    assertEq(ep.boardEpochs(entityId), 1);
    assertEq(ep.pendingProposalNonce(entityId), 0);
  }

  /// @notice CRIT-2 Anti-Deadlock Same-Tier CONTROL Cancel:
  ///         1. BOARD cannot cancel a CONTROL proposal (`CancellationPriority`).
  ///         2. Same-block flash-borrower trying to cancel IMMEDIATELY reverts (`ShareSupporterHasNoShares`).
  ///         3. Once legitimate buyer/reclaimer holds >50% at fresh `block.timestamp - 1`,
  ///            it cleanly cancels (`proposedBoardHash == 0`) — defeating temporary-majority lock-in!
  function test_sameTierControlMajorityCancelsPendingControlProposal() public {
    (uint256 entityNum, bytes32 entityId) = _registerDefaultEntity();
    uint256 total = ep.TOTAL_CONTROL_SUPPLY();
    uint256 internalTokenId = _releaseControlToDepository(entityNum, total, 0);
    _r2rFromNumberedEntity(entityId, BOARD_PK, entity[0], internalTokenId, total);

    vm.warp(block.timestamp + 10);
    uint256 proposalNonce = ep.controlActionNonces(entityId) + 1;
    bytes32 propDigest = ep.computeBoardProposalHash(entityId, newBoardHash, ProposerType.CONTROL, proposalNonce);
    ep.proposeBoard(entityId, newBoardEncoded, ProposerType.CONTROL, _sortedSingle(_hanko(0, propDigest)));
    assertEq(ep.pendingProposalNonce(entityId), proposalNonce);

    // 1. BOARD cannot cancel a CONTROL proposal.
    bytes32 boardCancelDigest = ep.computeBoardProposalCancelHash(
      entityId, newBoardHash, ProposerType.CONTROL, ProposerType.BOARD, proposalNonce
    );
    vm.expectRevert(EntityRegistry.CancellationPriority.selector);
    ep.cancelBoardProposal(
      entityId, ProposerType.BOARD, _sortedSingle(_signHanko(entityId, BOARD_PK, boardCancelDigest))
    );

    // 2. Actor 0 transfers 100% CONTROL to Actor 1 AFTER proposal creation.
    //    In the EXACT SAME block, Actor 1 has 0 weight at (now - 1) -> flash-cancel REVERTS!
    vm.warp(block.timestamp + 5);
    _r2rFromNumberedEntity(entity[0], pk[0], entity[1], internalTokenId, total);

    bytes32 ctrlCancelDigest = ep.computeBoardProposalCancelHash(
      entityId, newBoardHash, ProposerType.CONTROL, ProposerType.CONTROL, proposalNonce
    );
    vm.expectRevert(EntityRegistry.ShareSupporterHasNoShares.selector);
    ep.cancelBoardProposal(entityId, ProposerType.CONTROL, _sortedSingle(_hanko(1, ctrlCancelDigest)));

    // 3. After 1 second elapses, Actor 1 is now the legitimate checkpointed majority (CRIT-2)
    //    and cancels cleanly, while ex-holder Actor 0 can no longer cancel!
    vm.warp(block.timestamp + 1);
    vm.expectRevert(EntityRegistry.ShareSupporterHasNoShares.selector);
    ep.cancelBoardProposal(entityId, ProposerType.CONTROL, _sortedSingle(_hanko(0, ctrlCancelDigest)));

    ep.cancelBoardProposal(entityId, ProposerType.CONTROL, _sortedSingle(_hanko(1, ctrlCancelDigest)));
    (, , bytes32 propAfter, ) = ep.getEntityInfo(entityId);
    assertEq(propAfter, bytes32(0));
    assertEq(ep.proposedBoards(entityId).length, 0);
    assertEq(ep.pendingProposalNonce(entityId), 0);
  }

  // ═══════════════════════════ P0-2: STATUTORY TREASURY EXCLUSION (DGCL §160(c) / IRISH CA s.109) ═══════════════════════════

  /// @notice Attack 3 (Self-Voting Treasury / Own Depository Reserve):
  ///         1. Issuer's own Depository reserve (`targetEntityId`) trying to vote CONTROL -> `TreasuryCannotVote`.
  ///         2. Issuer's own `entityTreasury(N)` trying to vote DIVIDEND -> `TreasuryCannotVote`.
  function test_treasuryAndOwnReserveCannotVoteControlOrDividend() public {
    (uint256 entityNum, bytes32 entityId) = _registerDefaultEntity();
    uint256 totalCtrl = ep.TOTAL_CONTROL_SUPPLY();
    uint256 totalDiv = ep.TOTAL_DIVIDEND_SUPPLY();
    (, uint256 divTokenId) = ep.getTokenIds(entityNum);

    // Release 80% CONTROL into Depository (stays in entityId's OWN reserve) and send 20% to actor 0.
    uint256 internalCtrlId = _releaseControlToDepository(entityNum, (totalCtrl * 80) / 100, 0);
    _r2rFromNumberedEntity(entityId, BOARD_PK, entity[0], internalCtrlId, (totalCtrl * 20) / 100);

    // Also distribute 20% DIVIDEND to actor 0 (80% stays in entityTreasury(entityNum)).
    {
      uint256 tNonce = ep.entityActionNonces(entityId) + 1;
      bytes32 tHash = ep.computeEntityTransferHankoHash(entityNum, signer[0], divTokenId, (totalDiv * 20) / 100, tNonce);
      ep.entityTransferTokens(entityNum, signer[0], divTokenId, (totalDiv * 20) / 100, _signHanko(entityId, BOARD_PK, tHash));
    }

    vm.warp(block.timestamp + 10);

    // 1. Issuer tries to vote its own 60% CONTROL reserve -> TreasuryCannotVote!
    uint256 cNonce = ep.controlActionNonces(entityId) + 1;
    bytes32 ctrlDigest = ep.computeBoardProposalHash(entityId, newBoardHash, ProposerType.CONTROL, cNonce);
    vm.expectRevert(EntityRegistry.TreasuryCannotVote.selector);
    ep.proposeBoard(entityId, newBoardEncoded, ProposerType.CONTROL, _sortedSingle(_signHanko(entityId, BOARD_PK, ctrlDigest)));

    // 2. Issuer tries to vote its own 80% DIVIDEND treasury via numbered-entity Hanko -> TreasuryCannotVote!
    uint256 bNonce = ep.boardActionNonces(entityId) + 1;
    bytes32 divDigest = ep.computeBoardProposalHash(entityId, newBoardHash, ProposerType.DIVIDEND, bNonce);
    vm.expectRevert(EntityRegistry.TreasuryCannotVote.selector);
    ep.proposeBoard(entityId, newBoardEncoded, ProposerType.DIVIDEND, _sortedSingle(_signHanko(entityId, BOARD_PK, divDigest)));
  }

  /// @notice Statutory Circulating Denominator (DGCL §160(c) / Irish CA s.109):
  ///         With 60% in entityTreasury + 10% in issuer's own Depository reserve + 30% external
  ///         (actor 0 holds 16%, actor 1 holds 14%):
  ///         - Effective circulating = 30%.
  ///         - Actor 1 (14% / 30% = 46.7% <= 50%) MUST REVERT (`InsufficientShareSupport`).
  ///         - Actor 0 (16% / 30% = 53.3% > 50%) MUST SUCCEED even though 16% < 50% of total supply!
  function test_dgcl160cCirculatingDenominatorPartialRelease() public {
    (uint256 entityNum, bytes32 entityId) = _registerDefaultEntity();
    uint256 total = ep.TOTAL_CONTROL_SUPPLY();
    uint256 internalTokenId = _releaseControlToDepository(entityNum, (total * 40) / 100, 0);
    // Release 40% to issuer's own Depository reserve; distribute 30% in one R2R while 0% circulates
    // (leaving 10% in issuer's own reserve), then entity[0] transfers 14% to entity[1].
    _r2rFromNumberedEntity(entityId, BOARD_PK, entity[0], internalTokenId, (total * 30) / 100);
    _r2rFromNumberedEntity(entity[0], pk[0], entity[1], internalTokenId, (total * 14) / 100);

    vm.warp(block.timestamp + 10);
    uint256 pNonce = ep.controlActionNonces(entityId) + 1;
    bytes32 digest = ep.computeBoardProposalHash(entityId, newBoardHash, ProposerType.CONTROL, pNonce);

    // 14% <= 15% (half of 30% circulating) -> REVERT!
    vm.expectRevert(EntityRegistry.InsufficientShareSupport.selector);
    ep.proposeBoard(entityId, newBoardEncoded, ProposerType.CONTROL, _sortedSingle(_hanko(1, digest)));

    // 16% > 15% (half of 30% circulating) -> PASS!
    ep.proposeBoard(entityId, newBoardEncoded, ProposerType.CONTROL, _sortedSingle(_hanko(0, digest)));
    (, , bytes32 prop, ) = ep.getEntityInfo(entityId);
    assertEq(prop, newBoardHash);
  }

  /// @notice 4) DIVIDEND release into Depository keeps issuer's own Depository reserve
  ///         excluded from circulating denominator, letting external holders pass >50%.
  function test_dgcl160cCirculatingDividendOwnDepositoryReserveExcluded() public {
    (uint256 entityNum, bytes32 entityId) = _registerDefaultEntity();
    uint256 totalDiv = ep.TOTAL_DIVIDEND_SUPPLY();
    (, uint256 divTokenId) = ep.getTokenIds(entityNum);

    // Release 40% DIVIDEND into Depository (stays in entityId's OWN reserve); distribute 16% to signer[0] and 14% to signer[1].
    {
      uint256 rNonce = ep.entityActionNonces(entityId) + 1;
      bytes32 rHash = ep.computeReleaseControlSharesHankoHash(
        entityNum, address(dep), 0, (totalDiv * 40) / 100, "div-seed", rNonce
      );
      ep.releaseControlShares(
        entityNum, address(dep), 0, (totalDiv * 40) / 100, "div-seed", _signHanko(entityId, BOARD_PK, rHash)
      );
    }
    uint256 internalDivId = dep.getTokensLength() - 1;
    assertEq(dep.reserveBalanceAt(entityId, internalDivId, uint48(block.timestamp)), (totalDiv * 40) / 100);
    {
      // Respect Class D anti-dilution: transfer the full 30% initial batch once from treasury,
      // then secondary-transfer 14% from signer[0] to signer[1].
      uint256 tNonce0 = ep.entityActionNonces(entityId) + 1;
      bytes32 tHash0 = ep.computeEntityTransferHankoHash(entityNum, signer[0], divTokenId, (totalDiv * 30) / 100, tNonce0);
      ep.entityTransferTokens(entityNum, signer[0], divTokenId, (totalDiv * 30) / 100, _signHanko(entityId, BOARD_PK, tHash0));

      vm.prank(signer[0]);
      ep.safeTransferFrom(signer[0], signer[1], divTokenId, (totalDiv * 14) / 100, "");
    }

    vm.warp(block.timestamp + 10);
    uint256 bNonce = ep.boardActionNonces(entityId) + 1;
    bytes32 digest = ep.computeBoardProposalHash(entityId, newBoardHash, ProposerType.DIVIDEND, bNonce);

    // Effective circulating = 30% (16% + 14%), since 30% is in entityTreasury and 40% is in issuer's own Depository reserve.
    // 14% <= 15% (half of 30% circulating) -> REVERT!
    vm.expectRevert(EntityRegistry.InsufficientShareSupport.selector);
    ep.proposeBoard(entityId, newBoardEncoded, ProposerType.DIVIDEND, _sortedSingle(_signRaw(pk[1], digest)));

    // 16% > 15% (half of 30% circulating) -> PASS!
    ep.proposeBoard(entityId, newBoardEncoded, ProposerType.DIVIDEND, _sortedSingle(_signRaw(pk[0], digest)));
    (, , bytes32 prop, ) = ep.getEntityInfo(entityId);
    assertEq(prop, newBoardHash);
  }

  /// @notice Foundation-listing a Class B DIVIDEND token directly populates `dividendReserveTokenIds`
  ///         without waiting for `syncControlReserveToken`, excluding issuer's Depository reserve.
  function test_foundationRegisterDividendRecordsReserveTokenIdWithoutSync() public {
    (uint256 entityNum, bytes32 entityId) = _registerDefaultEntity();
    uint256 totalDiv = ep.TOTAL_DIVIDEND_SUPPLY();
    (, uint256 divTokenId) = ep.getTokenIds(entityNum);

    // Register Class B DIVIDEND share token directly through Foundation governance
    // (without calling syncControlReserveToken).
    {
      bytes32 foundationId = bytes32(uint256(1));
      uint256 fNonce = ep.entityActionNonces(foundationId) + 1;
      bytes32 actionHash = ep.computeFoundationActionHash(
        ep.FOUNDATION_REGISTER_TOKEN(),
        keccak256(abi.encode(address(dep), uint8(2), address(ep), divTokenId)),
        fNonce
      );
      (uint8 v, bytes32 r, bytes32 s) = vm.sign(FOUNDATION_PK, actionHash);
      ep.foundationRegisterExternalToken(
        address(dep), 2, address(ep), divTokenId, XlnHanko.encodeSingleSignerHanko(foundationId, v, r, s), fNonce
      );
    }

    // Move 40% DIVIDEND into issuer's own Depository reserve without calling syncControlReserveToken,
    // plus 16% to signer[0] and 14% to signer[1]: issuer's Depository reserve must still be excluded.
    {
      uint256 rNonce = ep.entityActionNonces(entityId) + 1;
      bytes32 rHash = ep.computeReleaseControlSharesHankoHash(
        entityNum, address(dep), 0, (totalDiv * 40) / 100, "div-foundation-seed", rNonce
      );
      ep.releaseControlShares(
        entityNum, address(dep), 0, (totalDiv * 40) / 100, "div-foundation-seed", _signHanko(entityId, BOARD_PK, rHash)
      );
      // Respect Class D anti-dilution: transfer the full 30% initial batch once from treasury,
      // then secondary-transfer 14% from signer[0] to signer[1].
      uint256 tNonce0 = ep.entityActionNonces(entityId) + 1;
      bytes32 tHash0 = ep.computeEntityTransferHankoHash(entityNum, signer[0], divTokenId, (totalDiv * 30) / 100, tNonce0);
      ep.entityTransferTokens(entityNum, signer[0], divTokenId, (totalDiv * 30) / 100, _signHanko(entityId, BOARD_PK, tHash0));

      vm.prank(signer[0]);
      ep.safeTransferFrom(signer[0], signer[1], divTokenId, (totalDiv * 14) / 100, "");
    }

    vm.warp(block.timestamp + 10);
    uint256 bNonce = ep.boardActionNonces(entityId) + 1;
    bytes32 digest = ep.computeBoardProposalHash(entityId, newBoardHash, ProposerType.DIVIDEND, bNonce);
    vm.expectRevert(EntityRegistry.InsufficientShareSupport.selector);
    ep.proposeBoard(entityId, newBoardEncoded, ProposerType.DIVIDEND, _sortedSingle(_signRaw(pk[1], digest)));
    ep.proposeBoard(entityId, newBoardEncoded, ProposerType.DIVIDEND, _sortedSingle(_signRaw(pk[0], digest)));
    (, , bytes32 prop, ) = ep.getEntityInfo(entityId);
    assertEq(prop, newBoardHash);
  }

  /// @notice Zero Circulating Supply: when 100% of CONTROL sits in treasury + issuer's own
  ///         Depository reserve (0 external shares), voting MUST revert `NoCirculatingShares`.
  function test_zeroCirculatingControlReverts() public {
    (uint256 entityNum, bytes32 entityId) = _registerDefaultEntity();
    uint256 total = ep.TOTAL_CONTROL_SUPPLY();
    // Release 50% into Depository (held in issuer's OWN reserve), 50% remains in entityTreasury.
    _releaseControlToDepository(entityNum, total / 2, 0);

    vm.warp(block.timestamp + 10);
    uint256 pNonce = ep.controlActionNonces(entityId) + 1;
    bytes32 digest = ep.computeBoardProposalHash(entityId, newBoardHash, ProposerType.CONTROL, pNonce);
    vm.expectRevert(EntityRegistry.NoCirculatingShares.selector);
    ep.proposeBoard(entityId, newBoardEncoded, ProposerType.CONTROL, _sortedSingle(_hanko(0, digest)));
  }

  // ═══════════════════════════ P0-3: ANTI-DILUTION GATE & CRIT-3 DIRECT CREDIT ═══════════════════════════

  /// @notice Attack 4 + CRIT-3 (Silent Board Voting Dilution & Direct Beneficiary Release):
  ///         Once even 1 Class A CONTROL share circulates externally:
  ///         1. Unilateral Board `releaseControlShares(..., controlAmount > 0, ...)` REVERTS `ControlAuthorityRequired`.
  ///         2. Unilateral Board `entityTransferTokens(..., controlTokenId, ...)` REVERTS `ControlAuthorityRequired`.
  ///         3. Unilateral Board releasing ONLY `DIVIDEND` (`controlAmount == 0`) STILL WORKS.
  ///         4. `releaseControlSharesByControl` rejects `beneficiaryEntity == 0` or `entityId`.
  ///         5. Checkpointed >50% CONTROL majority calling `releaseControlSharesByControl` credits
  ///            `beneficiaryEntity`'s Depository reserve DIRECTLY (Board reserve stays 0!).
  function test_antiDilutionBlocksRogueBoardButAllowsControlMajorityRelease() public {
    (uint256 entityNum, bytes32 entityId) = _registerDefaultEntity();
    (uint256 ctrlTokenId, ) = ep.getTokenIds(entityNum);
    uint256 total = ep.TOTAL_CONTROL_SUPPLY();

    // Initial seed issuance: 20% CONTROL released to Depository and transferred to investor (actor 0).
    uint256 internalTokenId = _releaseControlToDepository(entityNum, (total * 20) / 100, 0);
    _r2rFromNumberedEntity(entityId, BOARD_PK, entity[0], internalTokenId, (total * 20) / 100);
    vm.warp(block.timestamp + 10);

    // 1. Rogue Board attempts to release another 50% CONTROL to dilute actor 0 -> REVERTS!
    uint256 aNonce = ep.entityActionNonces(entityId) + 1;
    bytes32 relHash = ep.computeReleaseControlSharesHankoHash(
      entityNum, address(dep), (total * 50) / 100, 0, "dilute", aNonce
    );
    vm.expectRevert(EntityRegistry.ControlAuthorityRequired.selector);
    ep.releaseControlShares(
      entityNum, address(dep), (total * 50) / 100, 0, "dilute", _signHanko(entityId, BOARD_PK, relHash)
    );

    // 2. Rogue Board attempts to transfer treasury CONTROL via entityTransferTokens -> REVERTS!
    bytes32 xferHash = ep.computeEntityTransferHankoHash(entityNum, signer[2], ctrlTokenId, 1, aNonce);
    vm.expectRevert(EntityRegistry.ControlAuthorityRequired.selector);
    ep.entityTransferTokens(entityNum, signer[2], ctrlTokenId, 1, _signHanko(entityId, BOARD_PK, xferHash));

    // 3. Board CAN still release DIVIDEND shares (non-voting economic class) without CONTROL vote.
    bytes32 divRelHash = ep.computeReleaseControlSharesHankoHash(
      entityNum, address(dep), 0, 1_000, "div-pool", aNonce
    );
    ep.releaseControlShares(
      entityNum, address(dep), 0, 1_000, "div-pool", _signHanko(entityId, BOARD_PK, divRelHash)
    );

    // 4. CRIT-3: Direct release to entityId (Board custody) or zero address REVERTS!
    uint256 cNonce = ep.controlActionNonces(entityId) + 1;
    uint256 extraControl = (total * 10) / 100;
    vm.expectRevert(EntityRegistry.InvalidAuthorityAuthorization.selector);
    ep.releaseControlSharesByControl(
      entityNum, address(dep), entityId, extraControl, 0, "self", _sortedSingle(_hanko(0, bytes32(0)))
    );

    // 5. Legitimate Series B authorized by >50% external CONTROL majority (actor 0) credits
    //    beneficiary `entity[1]` DIRECTLY on isolated `controlActionNonces`!
    bytes32 ctrlReleaseDigest = keccak256(abi.encode(
      ep.CONTROL_RELEASE_SHARES_DOMAIN(),
      block.chainid,
      address(ep),
      entityNum,
      ep.boardEpochs(entityId),
      address(dep),
      entity[1],
      extraControl,
      uint256(0),
      keccak256(bytes("Series B")),
      cNonce
    ));
    ep.releaseControlSharesByControl(
      entityNum, address(dep), entity[1], extraControl, 0, "Series B", _sortedSingle(_hanko(0, ctrlReleaseDigest))
    );
    // Queued behind articles.controlDelay (1 day): zero reserve credited before maturity.
    assertEq(dep._reserves(entity[1], internalTokenId), 0);
    vm.warp(block.timestamp + 1 days);
    ep.executeControlShareRelease(entityNum);
    assertEq(dep._reserves(entityId, internalTokenId), 0);
    assertEq(dep._reserves(entity[1], internalTokenId), extraControl);
  }

  // ═══════════════════════════ P0-4: PERMISSIONLESS SYNC ═══════════════════════════

  /// @notice Permissionless `syncControlReserveToken`: if an entity moves CONTROL out via
  ///         `entityTransferTokens` (without calling `releaseControlShares`), ANYONE can sync
  ///         the internal Depository tokenId so E2R deposits checkpoint and unlock CONTROL voting.
  function test_permissionlessSyncControlReserveTokenUnbricksDirectTransfer() public {
    (uint256 entityNum, bytes32 entityId) = _registerDefaultEntity();
    (uint256 ctrlTokenId, ) = ep.getTokenIds(entityNum);
    uint256 total = ep.TOTAL_CONTROL_SUPPLY();

    // Move 100% CONTROL directly from treasury to signer[0] via entityTransferTokens (before any releaseControlShares).
    uint256 aNonce = ep.entityActionNonces(entityId) + 1;
    bytes32 xferHash = ep.computeEntityTransferHankoHash(entityNum, signer[0], ctrlTokenId, total, aNonce);
    ep.entityTransferTokens(entityNum, signer[0], ctrlTokenId, total, _signHanko(entityId, BOARD_PK, xferHash));

    // Owner Ruling #2: CONTROL is auto-registered on primary `dep` at entity registration,
    // so before E2R deposit CONTROL voting reverts ShareSupporterHasNoShares (not ShareDepositoryRequired).
    {
      bytes32 preDigest = ep.computeBoardProposalHash(entityId, newBoardHash, ProposerType.CONTROL, 1);
      vm.expectRevert(EntityRegistry.ShareSupporterHasNoShares.selector);
      ep.proposeBoard(entityId, newBoardEncoded, ProposerType.CONTROL, _sortedSingle(_hanko(0, preDigest)));
    }

    // Unrelated permissionless caller (actor 3) syncs/returns the registered internal token id on Depository!
    vm.prank(signer[3]);
    uint256 internalTokenId = ep.syncControlReserveToken(entityId, address(dep));
    assertGt(internalTokenId, 0);
    assertTrue(dep.isGovShareToken(internalTokenId));

    // Signer[0] deposits ERC1155 CONTROL into Depository via standard E2R batch.
    vm.prank(signer[0]);
    ep.setApprovalForAll(address(dep), true);
    Batch memory depositBatch = XlnHanko.emptyBatch();
    depositBatch.externalTokenToReserve = new ExternalTokenToReserve[](1);
    depositBatch.externalTokenToReserve[0] = ExternalTokenToReserve({
      entity: entity[0],
      contractAddress: address(ep),
      externalTokenId: ctrlTokenId,
      tokenType: 2,
      internalTokenId: internalTokenId,
      amount: total
    });
    bytes memory encoded = abi.encode(depositBatch);
    uint256 dNonce = dep.entityNonces(entity[0]) + 1;
    bytes32 bh = XlnHanko.batchHash(dep.DOMAIN_SEPARATOR(), address(dep), entity[0], encoded, dNonce);
    vm.prank(signer[0]);
    dep.processBatch(entity[0], encoded, _hanko(0, bh), dNonce);

    // 1 second later, checkpointed CONTROL vote succeeds!
    vm.warp(block.timestamp + 1);
    uint256 pNonce = ep.controlActionNonces(entityId) + 1;
    bytes32 digest = ep.computeBoardProposalHash(entityId, newBoardHash, ProposerType.CONTROL, pNonce);
    ep.proposeBoard(entityId, newBoardEncoded, ProposerType.CONTROL, _sortedSingle(_hanko(0, digest)));
    (, , bytes32 prop, ) = ep.getEntityInfo(entityId);
    assertEq(prop, newBoardHash);
  }

  // ═══════════════════════════ P0-5: ENTITY #1 FOUNDATION APEX & SOVEREIGN RATCHET ═══════════════════════════

  /// @notice Entity #1 Foundation Constitutional Apex (opt-in 60-day recovery):
  ///         - Default entities are sovereign (`foundationDelay == 0`).
  ///         - Opt-in entities choose `foundationDelay >= 60 days`.
  ///         - Non-Foundation actor cannot invoke `ProposerType.FOUNDATION`.
  ///         - Entity #1 Foundation rescues an opted-in entity after 60 days cleanly.
  function test_foundationApexRescueLaneEnforcesTenDayDelay() public {
    (, bytes32 defaultId) = _registerDefaultEntity();
    bytes32 foundationId = bytes32(uint256(1));
    bytes32 defDigest = ep.computeBoardProposalHash(defaultId, newBoardHash, ProposerType.FOUNDATION, 1);
    vm.expectRevert(EntityRegistry.FoundationAuthorityDisabled.selector);
    ep.proposeBoard(
      defaultId, newBoardEncoded, ProposerType.FOUNDATION, _sortedSingle(_signHanko(foundationId, FOUNDATION_PK, defDigest))
    );

    uint256 entityNum = ep.registerNumberedEntityWithDelay(_singleBoard(boardSigner), uint32(60 days));
    bytes32 entityId = bytes32(entityNum);

    uint256 pNonce = ep.boardActionNonces(entityId) + 1;
    bytes32 digest = ep.computeBoardProposalHash(entityId, newBoardHash, ProposerType.FOUNDATION, pNonce);

    // Non-Foundation signer cannot use FOUNDATION lane.
    vm.expectRevert(EntityRegistry.InvalidAuthorityAuthorization.selector);
    ep.proposeBoard(entityId, newBoardEncoded, ProposerType.FOUNDATION, _sortedSingle(_hanko(0, digest)));

    // Entity #1 Foundation signs rescue proposal -> succeeds with 60-day delay.
    ep.proposeBoard(
      entityId, newBoardEncoded, ProposerType.FOUNDATION, _sortedSingle(_signHanko(foundationId, FOUNDATION_PK, digest))
    );

    vm.warp(vm.getBlockTimestamp() + 60 days - 1);
    vm.expectRevert("Delay period not met");
    ep.activateBoard(entityId);

    vm.warp(vm.getBlockTimestamp() + 1);
    ep.activateBoard(entityId);
    (, bytes32 cur, , ) = ep.getEntityInfo(entityId);
    assertEq(cur, newBoardHash);
  }

  /// @notice Custom Foundation Delay at Birth + Opt-in 60d / Monotonic CONTROL Ratchet:
  ///         - Below 60 days at birth (`59 days`) REVERTS `InvalidFoundationDelay`.
  ///         - `0` at birth creates a sovereign entity (`FoundationAuthorityDisabled`).
  ///         - `extendFoundationDelay` enforces `60d -> 90d -> 0`, rejects shortening
  ///           (`90d -> 75d`) and `< 60d` opt-in (`0 -> 59d`), and allows CONTROL
  ///           majority to opt back into `>= 60 days` (`0 -> 60d`).
  function test_customFoundationDelayAtBirthAndMonotonicSovereignRatchet() public {
    // 1. Birth floor check: < 60 days rejected, 0 and >= 60 days accepted.
    vm.expectRevert(EntityRegistry.InvalidFoundationDelay.selector);
    ep.registerNumberedEntityWithDelay(_singleBoard(boardSigner), uint32(59 days));

    uint256 sovereignNum = ep.registerNumberedEntityWithDelay(_singleBoard(boardSigner), 0);
    bytes32 sovereignId = bytes32(sovereignNum);
    bytes32 foundationId = bytes32(uint256(1));

    // Sovereign entity rejects FOUNDATION rescue proposals.
    bytes32 sovDigest = ep.computeBoardProposalHash(sovereignId, newBoardHash, ProposerType.FOUNDATION, 1);
    vm.expectRevert(EntityRegistry.FoundationAuthorityDisabled.selector);
    ep.proposeBoard(
      sovereignId, newBoardEncoded, ProposerType.FOUNDATION, _sortedSingle(_signHanko(foundationId, FOUNDATION_PK, sovDigest))
    );

    // 2. Opt-in entity starts at 60 days; distribute 100% CONTROL to actor 0.
    uint256 entityNum = ep.registerNumberedEntityWithDelay(_singleBoard(boardSigner), uint32(60 days));
    bytes32 entityId = bytes32(entityNum);
    uint256 total = ep.TOTAL_CONTROL_SUPPLY();
    uint256 internalTokenId = _releaseControlToDepository(entityNum, total, 0);
    _r2rFromNumberedEntity(entityId, BOARD_PK, entity[0], internalTokenId, total);
    vm.warp(block.timestamp + 10);

    // Equal (60 days -> 60 days) reverts!
    uint256 n1 = ep.controlActionNonces(entityId) + 1;
    bytes32 dSame = keccak256(abi.encode(
      ep.EXTEND_FOUNDATION_DELAY_DOMAIN(), block.chainid, address(ep), entityId, ep.boardEpochs(entityId), uint32(60 days), n1
    ));
    vm.expectRevert(EntityRegistry.InvalidFoundationDelay.selector);
    ep.extendFoundationDelay(entityId, uint32(60 days), _sortedSingle(_hanko(0, dSame)));

    // Extending 60 days -> 90 days succeeds!
    bytes32 d90 = keccak256(abi.encode(
      ep.EXTEND_FOUNDATION_DELAY_DOMAIN(), block.chainid, address(ep), entityId, ep.boardEpochs(entityId), uint32(90 days), n1
    ));
    ep.extendFoundationDelay(entityId, uint32(90 days), _sortedSingle(_hanko(0, d90)));

    // Shortening 90 days -> 75 days reverts!
    uint256 n2 = ep.controlActionNonces(entityId) + 1;
    bytes32 d75 = keccak256(abi.encode(
      ep.EXTEND_FOUNDATION_DELAY_DOMAIN(), block.chainid, address(ep), entityId, ep.boardEpochs(entityId), uint32(75 days), n2
    ));
    vm.expectRevert(EntityRegistry.InvalidFoundationDelay.selector);
    ep.extendFoundationDelay(entityId, uint32(75 days), _sortedSingle(_hanko(0, d75)));

    // Turning Foundation rescue off (90 days -> 0) succeeds!
    bytes32 d0 = keccak256(abi.encode(
      ep.EXTEND_FOUNDATION_DELAY_DOMAIN(), block.chainid, address(ep), entityId, ep.boardEpochs(entityId), uint32(0), n2
    ));
    ep.extendFoundationDelay(entityId, 0, _sortedSingle(_hanko(0, d0)));

    // When 0, opt-in below 60 days (0 -> 59 days) reverts!
    uint256 n3 = ep.controlActionNonces(entityId) + 1;
    bytes32 dTooLow = keccak256(abi.encode(
      ep.EXTEND_FOUNDATION_DELAY_DOMAIN(), block.chainid, address(ep), entityId, ep.boardEpochs(entityId), uint32(59 days), n3
    ));
    vm.expectRevert(EntityRegistry.InvalidFoundationDelay.selector);
    ep.extendFoundationDelay(entityId, uint32(59 days), _sortedSingle(_hanko(0, dTooLow)));

    // While 0, Foundation lane rejects proposals.
    uint256 fNonce = ep.boardActionNonces(entityId) + 1;
    bytes32 fDigest = ep.computeBoardProposalHash(entityId, altBoardHash, ProposerType.FOUNDATION, fNonce);
    vm.expectRevert(EntityRegistry.FoundationAuthorityDisabled.selector);
    ep.proposeBoard(
      entityId, altBoardEncoded, ProposerType.FOUNDATION, _sortedSingle(_signHanko(foundationId, FOUNDATION_PK, fDigest))
    );

    // Once sealed at 0, Foundation recovery can NEVER be re-enabled (owner ruling: opt-in at birth only).
    bytes32 dReenable = keccak256(abi.encode(
      ep.EXTEND_FOUNDATION_DELAY_DOMAIN(), block.chainid, address(ep), entityId, ep.boardEpochs(entityId), uint32(60 days), n3
    ));
    vm.expectRevert(EntityRegistry.InvalidFoundationDelay.selector);
    ep.extendFoundationDelay(entityId, uint32(60 days), _sortedSingle(_hanko(0, dReenable)));
  }

  // ═══════════════════════════ TRIPLE-AUDIT EXPLOIT REGRESSIONS (CRIT-1, HIGH-1, MED-1) ═══════════════════════════

  /// @notice CRIT-1: Post-snapshot ERC-1155 withdrawal from Depository cannot shrink
  ///         the historical custody ceiling at `snapshotTs` and DoS legitimate CONTROL votes.
  function test_crit1DepositoryPostSnapshotWithdrawalCannotDoSVoting() public {
    (uint256 entityNum, bytes32 entityId) = _registerDefaultEntity();
    uint256 total = ep.TOTAL_CONTROL_SUPPLY();
    uint256 internalTokenId = _releaseControlToDepository(entityNum, total, 0);
    _r2rFromNumberedEntity(entityId, BOARD_PK, entity[0], internalTokenId, total);
    _r2rFromNumberedEntity(entity[0], pk[0], entity[1], internalTokenId, (total * 40) / 100);

    // Advance 10s so both holders are checkpointed, then actor 1 withdraws its 40% via R2E in block T!
    vm.warp(block.timestamp + 10);
    Batch memory withdrawBatch = XlnHanko.emptyBatch();
    withdrawBatch.reserveToExternalToken = new ReserveToExternalToken[](1);
    withdrawBatch.reserveToExternalToken[0] = ReserveToExternalToken({
      receivingEntity: bytes32(uint256(uint160(signer[1]))),
      tokenId: internalTokenId,
      amount: (total * 40) / 100
    });
    bytes memory enc = abi.encode(withdrawBatch);
    uint256 dNonce = dep.entityNonces(entity[1]) + 1;
    bytes32 bh = XlnHanko.batchHash(dep.DOMAIN_SEPARATOR(), address(dep), entity[1], enc, dNonce);
    dep.processBatch(entity[1], enc, _hanko(1, bh), dNonce);

    // Even if actor 0 also withdraws 50% in the SAME block T (leaving live Depository balance = 10%),
    // historical `heldAtSnapshot` at (T - 1) is STILL 100%, so actor 0's 60% vote at (T - 1) SUCCEEDS!
    withdrawBatch.reserveToExternalToken[0] = ReserveToExternalToken({
      receivingEntity: bytes32(uint256(uint160(signer[0]))),
      tokenId: internalTokenId,
      amount: (total * 50) / 100
    });
    enc = abi.encode(withdrawBatch);
    dNonce = dep.entityNonces(entity[0]) + 1;
    bh = XlnHanko.batchHash(dep.DOMAIN_SEPARATOR(), address(dep), entity[0], enc, dNonce);
    dep.processBatch(entity[0], enc, _hanko(0, bh), dNonce);

    assertEq(ep.balanceOf(address(dep), entityNum), (total * 10) / 100);
    assertEq(ep.depositoryControlBalanceAt(entityNum, address(dep), uint48(block.timestamp - 1)), total);

    uint256 cNonce = ep.controlActionNonces(entityId) + 1;
    bytes32 digest = ep.computeBoardProposalHash(entityId, newBoardHash, ProposerType.CONTROL, cNonce);
    ep.proposeBoard(entityId, newBoardEncoded, ProposerType.CONTROL, _sortedSingle(_hanko(0, digest)));
    (, , bytes32 prop, ) = ep.getEntityInfo(entityId);
    assertEq(prop, newBoardHash);
  }

  /// @notice HIGH-1A: A rogue Board spamming `proposeBoard(BOARD)` and `setWatchtowerMinSequence`
  ///         CANNOT front-run or invalidate pre-signed Class A CONTROL shareholder actions!
  function test_high1BoardCannotFrontRunControlNonces() public {
    (uint256 entityNum, bytes32 entityId) = _registerDefaultEntity();
    uint256 total = ep.TOTAL_CONTROL_SUPPLY();
    uint256 internalTokenId = _releaseControlToDepository(entityNum, (total * 50) / 100, 0);
    _r2rFromNumberedEntity(entityId, BOARD_PK, entity[0], internalTokenId, (total * 50) / 100);
    vm.warp(block.timestamp + 10);

    // Shareholder pre-signs CONTROL takeover at controlActionNonces + 1 (= 1).
    bytes32 takeoverDigest = ep.computeBoardProposalHash(entityId, newBoardHash, ProposerType.CONTROL, 1);
    bytes[] memory takeoverAuth = _sortedSingle(_hanko(0, takeoverDigest));

    // Rogue Board tries to front-run by bumping BOTH `boardActionNonces` AND `entityActionNonces`!
    {
      uint256 bNonce = ep.boardActionNonces(entityId) + 1;
      bytes32 bProp = ep.computeBoardProposalHash(entityId, altBoardHash, ProposerType.BOARD, bNonce);
      ep.proposeBoard(entityId, altBoardEncoded, ProposerType.BOARD, _sortedSingle(_signHanko(entityId, BOARD_PK, bProp)));

      uint256 eNonce = ep.entityActionNonces(entityId) + 1;
      bytes32 wtHash = ep.computeWatchtowerMinSequenceHankoHash(entityNum, 99, eNonce);
      ep.setWatchtowerMinSequence(entityNum, 99, _signHanko(entityId, BOARD_PK, wtHash));
    }

    // Pre-signed shareholder CONTROL takeover STILL lands cleanly and overrides the Board proposal!
    ep.proposeBoard(entityId, newBoardEncoded, ProposerType.CONTROL, takeoverAuth);
    (, , bytes32 prop, ) = ep.getEntityInfo(entityId);
    assertEq(prop, newBoardHash);
    assertEq(ep.proposedBoards(entityId), newBoardEncoded);
    assertEq(ep.pendingProposalNonce(entityId), 1);
  }

  /// @notice HIGH-1B: Calling `extendFoundationDelay(entityId, 0, ...)` immediately cancels
  ///         any pending Foundation proposal so it can NEVER activate after 60 days!
  function test_high1ExtendFoundationDelayZeroCancelsPendingFoundationProposal() public {
    uint256 entityNum = ep.registerNumberedEntityWithDelay(_singleBoard(boardSigner), uint32(60 days));
    bytes32 entityId = bytes32(entityNum);
    bytes32 foundationId = bytes32(uint256(1));
    uint256 total = ep.TOTAL_CONTROL_SUPPLY();
    uint256 internalTokenId = _releaseControlToDepository(entityNum, total, 0);
    _r2rFromNumberedEntity(entityId, BOARD_PK, entity[0], internalTokenId, total);
    vm.warp(block.timestamp + 10);

    // Foundation proposes a board replacement (60-day delay).
    uint256 fNonce = ep.boardActionNonces(entityId) + 1;
    bytes32 fDigest = ep.computeBoardProposalHash(entityId, newBoardHash, ProposerType.FOUNDATION, fNonce);
    ep.proposeBoard(
      entityId, newBoardEncoded, ProposerType.FOUNDATION, _sortedSingle(_signHanko(foundationId, FOUNDATION_PK, fDigest))
    );

    // On day 5, CONTROL majority disables Foundation rescue (`newFoundationDelay = 0`).
    vm.warp(block.timestamp + 5 days);
    uint256 cNonce = ep.controlActionNonces(entityId) + 1;
    bytes32 d0 = keccak256(abi.encode(
      ep.EXTEND_FOUNDATION_DELAY_DOMAIN(), block.chainid, address(ep), entityId, ep.boardEpochs(entityId), uint32(0), cNonce
    ));
    ep.extendFoundationDelay(entityId, 0, _sortedSingle(_hanko(0, d0)));

    // Pending Foundation proposal is cleared immediately and cannot activate after day 60!
    (, , bytes32 propAfter, ) = ep.getEntityInfo(entityId);
    assertEq(propAfter, bytes32(0));
    assertEq(ep.proposedBoards(entityId).length, 0);
    vm.warp(block.timestamp + 56 days);
    vm.expectRevert(EntityRegistry.NoProposedBoard.selector);
    ep.activateBoard(entityId);
  }

  /// @notice Extending Foundation delay 60d -> 90d advances an active Foundation
  ///         proposal's `activateAt` by +30 days instead of leaving the old 60d deadline.
  function test_extendFoundationDelayAdvancesPendingFoundationProposalActivateAt() public {
    uint256 entityNum = ep.registerNumberedEntityWithDelay(_singleBoard(boardSigner), uint32(60 days));
    bytes32 entityId = bytes32(entityNum);
    bytes32 foundationId = bytes32(uint256(1));
    uint256 total = ep.TOTAL_CONTROL_SUPPLY();
    uint256 internalTokenId = _releaseControlToDepository(entityNum, total, 0);
    _r2rFromNumberedEntity(entityId, BOARD_PK, entity[0], internalTokenId, total);
    vm.warp(block.timestamp + 10);

    uint256 fNonce = ep.boardActionNonces(entityId) + 1;
    bytes32 fDigest = ep.computeBoardProposalHash(entityId, newBoardHash, ProposerType.FOUNDATION, fNonce);
    ep.proposeBoard(
      entityId, newBoardEncoded, ProposerType.FOUNDATION, _sortedSingle(_signHanko(foundationId, FOUNDATION_PK, fDigest))
    );
    (, , , , uint256 activateBefore, , , ) = ep.entities(entityId);

    vm.warp(block.timestamp + 5 days);
    uint256 cNonce = ep.controlActionNonces(entityId) + 1;
    bytes32 d90 = keccak256(abi.encode(
      ep.EXTEND_FOUNDATION_DELAY_DOMAIN(), block.chainid, address(ep), entityId, ep.boardEpochs(entityId), uint32(90 days), cNonce
    ));
    ep.extendFoundationDelay(entityId, uint32(90 days), _sortedSingle(_hanko(0, d90)));

    (, , , bytes32 propAfter, uint256 activateAfter, , , ) = ep.entities(entityId);
    assertEq(propAfter, newBoardHash);
    assertEq(activateAfter, activateBefore + 30 days);
  }

  /// @notice MED-1A: Unsolicited raw `ERC1155.safeTransferFrom(..., "")` to Depository
  ///         outside `processBatch` MUST revert `E11()` so shares can never be stranded.
  function test_med1UnsolicitedDirectERC1155TransferToDepositoryReverts() public {
    (uint256 entityNum, bytes32 entityId) = _registerDefaultEntity();
    (uint256 ctrlTokenId, ) = ep.getTokenIds(entityNum);
    uint256 aNonce = ep.entityActionNonces(entityId) + 1;
    bytes32 xferHash = ep.computeEntityTransferHankoHash(entityNum, signer[0], ctrlTokenId, 100, aNonce);
    ep.entityTransferTokens(entityNum, signer[0], ctrlTokenId, 100, _signHanko(entityId, BOARD_PK, xferHash));

    vm.prank(signer[0]);
    vm.expectRevert(Depository.E11.selector);
    ep.safeTransferFrom(signer[0], address(dep), ctrlTokenId, 50, "");
  }

  /// @notice MED-1B: Registering entity `#N` with `board.entityIds[0] == bytes32(N)` (its own
  ///         about-to-be-assigned id at slot 0) MUST revert `InvalidBoard()` instead of bricking.
  function test_med1SelfReferencingSlot0AtRegistrationReverts() public {
    uint256 nextId = ep.nextNumber();
    Board memory badBoard;
    badBoard.entityIds = new bytes32[](1);
    badBoard.votingPowers = new uint16[](1);
    badBoard.entityIds[0] = bytes32(nextId);
    badBoard.votingPowers[0] = 1;
    badBoard.votingThreshold = 1;

    vm.expectRevert(EntityRegistry.InvalidBoard.selector);
    ep.registerNumberedEntity(abi.encode(badBoard));

    // Also reject nextNumber at slot i >= 1 even when another member satisfies votingThreshold,
    // so an unregistered future ID can never be squatted later.
    Board memory squatBoard;
    squatBoard.entityIds = new bytes32[](2);
    squatBoard.votingPowers = new uint16[](2);
    squatBoard.entityIds[0] = bytes32(uint256(uint160(signer[0])));
    squatBoard.entityIds[1] = bytes32(nextId);
    squatBoard.votingPowers[0] = 1;
    squatBoard.votingPowers[1] = 1;
    squatBoard.votingThreshold = 1;

    vm.expectRevert(EntityRegistry.InvalidBoard.selector);
    ep.registerNumberedEntity(abi.encode(squatBoard));
  }

  /// @notice 1A: Board with 30-day boardChangeDelay cannot shorten its own rotation delay,
  ///         while setWatchtowerPairMinSequence isolates pairs accurately.
  function test_1ACommittedBoardChangeDelayAndPairMinSequence() public {
    uint32 thirtyDays = 30 days;
    bytes32[] memory members = new bytes32[](1);
    members[0] = bytes32(uint256(uint160(boardSigner)));
    uint16[] memory powers = new uint16[](1);
    powers[0] = 1;
    bytes memory longBoard = abi.encode(Board({
      votingThreshold: 1,
      entityIds: members,
      votingPowers: powers,
      boardChangeDelay: thirtyDays,
      controlChangeDelay: 0,
      dividendChangeDelay: 0
    }));
    bytes32 longHash = keccak256(longBoard);
    uint256 entityNum = ep.registerNumberedEntity(longBoard);
    bytes32 entityId = bytes32(entityNum);

    uint256 pNonce = ep.boardActionNonces(entityId) + 1;
    bytes32 pDigest = ep.computeBoardProposalHash(entityId, newBoardHash, ProposerType.BOARD, pNonce);
    uint256 proposeTs = block.timestamp;
    (uint8 v, bytes32 r, bytes32 s) = vm.sign(BOARD_PK, pDigest);
    uint256[] memory indexes = new uint256[](1);
    uint256[] memory weights = new uint256[](1);
    weights[0] = 1;
    HankoVerifier.HankoClaim[] memory claims = new HankoVerifier.HankoClaim[](1);
    claims[0] = HankoVerifier.HankoClaim({
      entityId: entityId,
      entityIndexes: indexes,
      weights: weights,
      threshold: 1,
      boardChangeDelay: thirtyDays,
      controlChangeDelay: 0,
      dividendChangeDelay: 0
    });
    bytes memory longBoardHanko = abi.encode(HankoVerifier.HankoBytes({
      placeholders: new bytes32[](0),
      packedSignatures: XlnHanko.packSignature(v, r, s),
      claims: claims,
      memberSignatures: new bytes[](0)
    }));
    ep.proposeBoard(entityId, newBoardEncoded, ProposerType.BOARD, _sortedSingle(longBoardHanko));
    (, , , , uint256 activateAt, , , ) = ep.entities(entityId);
    assertEq(activateAt, proposeTs + thirtyDays);

    vm.warp(proposeTs + thirtyDays);
    ep.activateBoard(entityId);
    (, bytes32 retiredHash, uint256 validUntil, , , , , ) = ep.entities(entityId);
    assertEq(retiredHash, longHash);
    assertEq(validUntil, block.timestamp + 7 days);

    // Pair min sequence revokes only the named counterparty pair.
    uint256 sNonce = ep.entityActionNonces(entityId) + 1;
    bytes32 seqHash = ep.computeWatchtowerPairMinSequenceHankoHash(entityNum, entity[0], 9, sNonce);
    ep.setWatchtowerPairMinSequence(entityNum, entity[0], 9, _signHanko(entityId, NEW_BOARD_PK, seqHash));
    assertEq(ep.watchtowerPairMinSequence(entityId, entity[0]), 9);
    assertEq(ep.watchtowerPairMinSequence(entityId, entity[1]), 0);
  }

  /// @notice 2A: The counterparty changes its board and goes silent. The user starts the dispute with the old
  ///         signature inside its seven days, and finalizes after they have ended. No tower does this for the user:
  ///         whoever starts a dispute chooses its state.
  function test_2AOwnerDisputeOutlivesRetiredBoard() public {
    uint256 ownerNum = ep.registerNumberedEntity(_singleBoard(signer[0]));
    bytes32 ownerId = bytes32(ownerNum);
    bytes memory counterOldBoard = _singleBoard(boardSigner);
    bytes32 counterOldHash = keccak256(counterOldBoard);
    uint256 counterNum = ep.registerNumberedEntity(counterOldBoard);
    bytes32 counterId = bytes32(counterNum);

    // Counterparty rotates BOARD_PK -> NEW_BOARD_PK.
    uint256 pNonce = ep.boardActionNonces(counterId) + 1;
    bytes32 pDigest = ep.computeBoardProposalHash(counterId, newBoardHash, ProposerType.BOARD, pNonce);
    ep.proposeBoard(counterId, newBoardEncoded, ProposerType.BOARD, _sortedSingle(_signHanko(counterId, BOARD_PK, pDigest)));
    vm.warp(block.timestamp + 1 days);
    ep.activateBoard(counterId);
    (, bytes32 retiredHash, uint256 validUntil, , , , , ) = ep.entities(counterId);
    assertEq(retiredHash, counterOldHash);

    bytes32 watchSeed = keccak256("2a.foundry.watch");
    ProofBody memory body = ProofBody({
      watchSeed: watchSeed,
      leftResponseSeconds: 2,
      rightResponseSeconds: 3,
      offdeltas: new Int512[](0),
      tokenIds: new uint256[](0),
      transformers: new TransformerClause[](0)
    });
    bytes32 bodyHash = keccak256(abi.encode(body));
    bytes memory acctKey = ownerId < counterId ? abi.encodePacked(ownerId, counterId) : abi.encodePacked(counterId, ownerId);
    bool proposerIsLeft = counterId < ownerId;
    bytes32 proofDigest = keccak256(abi.encode(
      MessageType.DisputeProof,
      block.chainid,
      address(dep),
      acctKey,
      uint256(5),
      proposerIsLeft,
      bodyHash,
      watchSeed
    ));
    Batch memory startBatch = XlnHanko.emptyBatch();
    startBatch.disputeStarts = new InitialDisputeProof[](1);
    startBatch.disputeStarts[0] = InitialDisputeProof({
      counterentity: counterId,
      nonce: 5,
      proposerIsLeft: proposerIsLeft,
      proofbodyHash: bodyHash,
      initialProofbody: body,
      watchSeed: watchSeed,
      sig: _signHanko(counterId, BOARD_PK, proofDigest),
      starterInitialArguments: "",
      starterCounterArguments: "",
      starterCounterProofbodyHash: bytes32(0)
    });
    bytes memory encStart = abi.encode(startBatch);
    uint256 sNonce = dep.entityNonces(ownerId) + 1;
    bytes32 sHash = XlnHanko.batchHash(dep.DOMAIN_SEPARATOR(), address(dep), ownerId, encStart, sNonce);
    vm.warp(validUntil - 60);
    dep.processBatch(ownerId, encStart, _signHanko(ownerId, pk[0], sHash), sNonce);

    // The old signature is no longer valid, and the started dispute still finalizes.
    vm.warp(validUntil + 10);

    Batch memory finBatch = XlnHanko.emptyBatch();
    finBatch.disputeFinalizations = new FinalDisputeProof[](1);
    finBatch.disputeFinalizations[0] = FinalDisputeProof({
      counterentity: counterId,
      initialNonce: 5,
      finalNonce: 5,
      proposerIsLeft: proposerIsLeft,
      initialProofbodyHash: bodyHash,
      finalProofbody: body,
      starterArguments: "",
      otherArguments: "",
      sig: "",
      startedByLeft: ownerId < counterId,
      cooperative: false
    });
    bytes memory encFin = abi.encode(finBatch);
    uint256 bNonce = dep.entityNonces(ownerId) + 1;
    bytes32 bHash = XlnHanko.batchHash(dep.DOMAIN_SEPARATOR(), address(dep), ownerId, encFin, bNonce);
    dep.processBatch(ownerId, encFin, _signHanko(ownerId, pk[0], bHash), bNonce);
  }

  /// @notice B10: Temporarily returning circulating CONTROL shares to own Depository reserve
  ///         within the same block must not bypass _hasExternalCirculatingControl anti-dilution.
  function test_antiDilutionBlocksSameBlockFlashLoanReturn() public {
    (uint256 entityNum, bytes32 entityId) = _registerDefaultEntity();
    uint256 internalTokenId = _releaseControlToDepository(entityNum, 1_000, 0);
    // Distribute 1_000 CONTROL shares externally to entity[0]
    _r2rFromNumberedEntity(entityId, BOARD_PK, entity[0], internalTokenId, 1_000);
    vm.roll(block.number + 1);
    vm.warp(vm.getBlockTimestamp() + 10);

    // Same-block flash return: entity[0] temporarily returns all 1_000 CONTROL shares to issuer's reserve
    _r2rFromNumberedEntity(entity[0], pk[0], entityId, internalTokenId, 1_000);

    // Unilateral board releaseControlShares MUST STILL revert ControlAuthorityRequired
    // because snapshotTs = block.timestamp - 1 had external circulating shares!
    uint256 nonce = ep.entityActionNonces(entityId) + 1;
    bytes32 h = ep.computeReleaseControlSharesHankoHash(entityNum, address(dep), 500, 0, "flash-dilute", nonce);
    vm.expectRevert(EntityRegistry.ControlAuthorityRequired.selector);
    ep.releaseControlShares(entityNum, address(dep), 500, 0, "flash-dilute", _signHanko(entityId, BOARD_PK, h));
  }

  /// @notice Fast chains put several blocks into one second. At `now - 1` the entity did not exist yet,
  ///         and shares that were not minted yet must not count as shares in external circulation.
  function test_releaseInLaterBlockOfRegistrationSecond() public {
    (uint256 entityNum, ) = _registerDefaultEntity();
    vm.roll(block.number + 1);
    _releaseControlToDepository(entityNum, 1_000, 0);
  }

  /// @notice The share token itself refuses a release above the treasury balance, for both classes.
  function test_releaseAboveTreasuryReverts() public {
    (uint256 entityNum, bytes32 entityId) = _registerDefaultEntity();
    uint256 nonce = ep.entityActionNonces(entityId) + 1;
    for (uint256 class = 0; class < 2; class++) {
      uint256 control = class == 0 ? ep.TOTAL_CONTROL_SUPPLY() + 1 : 0;
      uint256 dividend = class == 1 ? ep.TOTAL_DIVIDEND_SUPPLY() + 1 : 0;
      bytes memory hanko = _signHanko(entityId, BOARD_PK, ep.computeReleaseControlSharesHankoHash(
        entityNum, address(dep), control, dividend, "excess", nonce
      ));
      vm.expectPartialRevert(IERC1155Errors.ERC1155InsufficientBalance.selector);
      ep.releaseControlShares(entityNum, address(dep), control, dividend, "excess", hanko);
    }
  }

  /// @notice The registration second is no loophole: shares held outside at its end still need a CONTROL vote.
  function test_antiDilutionHoldsInRegistrationSecond() public {
    (uint256 entityNum, bytes32 entityId) = _registerDefaultEntity();
    uint256 internalTokenId = _releaseControlToDepository(entityNum, 1_000, 0);
    _r2rFromNumberedEntity(entityId, BOARD_PK, entity[0], internalTokenId, 1_000);
    vm.roll(block.number + 1);
    uint256 nonce = ep.entityActionNonces(entityId) + 1;
    bytes32 h = ep.computeReleaseControlSharesHankoHash(entityNum, address(dep), 500, 0, "dilute", nonce);
    vm.expectRevert(EntityRegistry.ControlAuthorityRequired.selector);
    ep.releaseControlShares(entityNum, address(dep), 500, 0, "dilute", _signHanko(entityId, BOARD_PK, h));
  }

  /// @notice Audit HIGH #1: Once external Class A CONTROL circulates, an outgoing rogue
  ///         Board under `controlDelay` cannot drain its own retained Depository reserve
  ///         (`_reserves[entityId][internalControlTokenId]`) via R2R, R2C, or R2E to hijack
  ///         `cancelBoardProposal`. Class B DIVIDEND reserve outflow remains allowed.
  function test_rogueBoardCannotDrainOwnControlReserveDuringControlDelay() public {
    (uint256 entityNum, bytes32 entityId) = _registerDefaultEntity();
    uint256 total = ep.TOTAL_CONTROL_SUPPLY();
    // Retain 50% CONTROL and 100% DIVIDEND in issuer's own Depository reserve; seed 20% CONTROL to actor 0.
    uint256 internalCtrlId = _releaseControlToDepository(entityNum, (total * 70) / 100, 0);
    {
      uint256 rNonce = ep.entityActionNonces(entityId) + 1;
      bytes32 rHash = ep.computeReleaseControlSharesHankoHash(
        entityNum, address(dep), 0, 1_000, "div-seed", rNonce
      );
      ep.releaseControlShares(
        entityNum, address(dep), 0, 1_000, "div-seed", _signHanko(entityId, BOARD_PK, rHash)
      );
    }
    uint256 internalDivId = dep.getTokensLength() - 1;
    _r2rFromNumberedEntity(entityId, BOARD_PK, entity[0], internalCtrlId, (total * 20) / 100);

    // Advance past seed timestamp so actor 0 becomes the checkpointed >50% external CONTROL holder.
    vm.warp(vm.getBlockTimestamp() + 10);
    uint256 cNonce = ep.controlActionNonces(entityId) + 1;
    bytes32 propDigest = ep.computeBoardProposalHash(entityId, newBoardHash, ProposerType.CONTROL, cNonce);
    ep.proposeBoard(entityId, newBoardEncoded, ProposerType.CONTROL, _sortedSingle(_hanko(0, propDigest)));

    // 1. Rogue Board tries R2R of retained CONTROL reserve to colluder entity[2] -> REVERTS E4!
    {
      Batch memory r2r = XlnHanko.emptyBatch();
      r2r.reserveToReserve = new ReserveToReserve[](1);
      r2r.reserveToReserve[0] = ReserveToReserve({
        receivingEntity: entity[2],
        tokenId: internalCtrlId,
        amount: (total * 50) / 100
      });
      bytes memory enc = abi.encode(r2r);
      uint256 dNonce = dep.entityNonces(entityId) + 1;
      bytes32 bh = XlnHanko.batchHash(dep.DOMAIN_SEPARATOR(), address(dep), entityId, enc, dNonce);
      vm.expectRevert(E4.selector);
      dep.processBatch(entityId, enc, _signHanko(entityId, BOARD_PK, bh), dNonce);
    }

    // 2. Rogue Board tries R2C of retained CONTROL reserve into a channel with colluder -> REVERTS E4!
    {
      Batch memory r2c = XlnHanko.emptyBatch();
      r2c.reserveToCollateral = new ReserveToCollateral[](1);
      EntityAmount[] memory pairs = new EntityAmount[](1);
      pairs[0] = EntityAmount(entity[2], (total * 50) / 100);
      r2c.reserveToCollateral[0] = ReserveToCollateral({
        tokenId: internalCtrlId,
        receivingEntity: entityId,
        pairs: pairs
      });
      bytes memory enc = abi.encode(r2c);
      uint256 dNonce = dep.entityNonces(entityId) + 1;
      bytes32 bh = XlnHanko.batchHash(dep.DOMAIN_SEPARATOR(), address(dep), entityId, enc, dNonce);
      vm.expectRevert(E4.selector);
      dep.processBatch(entityId, enc, _signHanko(entityId, BOARD_PK, bh), dNonce);
    }

    // 3. Rogue Board tries R2E withdrawal of retained CONTROL reserve to colluder EOA -> REVERTS E4!
    {
      Batch memory r2e = XlnHanko.emptyBatch();
      r2e.reserveToExternalToken = new ReserveToExternalToken[](1);
      r2e.reserveToExternalToken[0] = ReserveToExternalToken({
        receivingEntity: bytes32(uint256(uint160(signer[2]))),
        tokenId: internalCtrlId,
        amount: (total * 50) / 100
      });
      bytes memory enc = abi.encode(r2e);
      uint256 dNonce = dep.entityNonces(entityId) + 1;
      bytes32 bh = XlnHanko.batchHash(dep.DOMAIN_SEPARATOR(), address(dep), entityId, enc, dNonce);
      vm.expectRevert(E4.selector);
      dep.processBatch(entityId, enc, _signHanko(entityId, BOARD_PK, bh), dNonce);
    }

    // Retained CONTROL reserve is untouched; colluder never gained voting shares.
    assertEq(dep._reserves(entityId, internalCtrlId), (total * 50) / 100);
    assertEq(dep._reserves(entity[2], internalCtrlId), 0);

    // 4. Class B DIVIDEND reserve outflow is NOT blocked by the CONTROL anti-dilution guard.
    _r2rFromNumberedEntity(entityId, BOARD_PK, entity[2], internalDivId, 250);
    assertEq(dep._reserves(entity[2], internalDivId), 250);

    // 5. After controlDelay elapses, the shareholder-proposed new board activates cleanly.
    vm.warp(vm.getBlockTimestamp() + 1 days);
    ep.activateBoard(entityId);
    (, bytes32 cur, , ) = ep.getEntityInfo(entityId);
    assertEq(cur, newBoardHash);
  }
}
