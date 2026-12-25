// SPDX-License-Identifier: UNLICENSED
pragma solidity ^0.8.24;

import {console} from "forge-std/Test.sol";
import {MessageHashUtils} from "@openzeppelin/contracts/utils/cryptography/MessageHashUtils.sol";
import {XlnFixture, XlnHanko} from "../helpers/XlnFixture.sol";
import "../../../solidity/EntityRegistry.sol";
import "../../../solidity/EntityTypes.sol";
import "../../../solidity/xlnc/XLNCGovernance.sol";

/// @title XLNCGovernanceAuditTest
/// @notice Concrete Foundry audit & coverage suite for A16 findings
///         (XLNC-3, XLNC-6, XLNC-9). Uses real EntityRegistry, Depository,
///         and XLNCGovernance with zero mocks.
contract XLNCGovernanceAuditTest is XlnFixture {
  bytes32 private constant FOUNDATION = bytes32(uint256(1));
  uint256 private constant ALT_BOARD_PK = uint256(keccak256("xln.xlnc.audit.altboard"));

  XLNCGovernance private gov;

  uint256 private genesisOpPk = uint256(keccak256("xln.xlnc.op.0"));
  uint256 private genesisValPk = uint256(keccak256("xln.xlnc.val.0"));

  function setUp() public {
    vm.warp(1_700_000_000);
    vm.roll(100);
    _deployXln();
    gov = new XLNCGovernance(ep, vm.addr(genesisOpPk), vm.addr(genesisValPk));
  }

  function _opPk(uint256 idx) private pure returns (uint256) {
    return uint256(keccak256(abi.encode("xln.xlnc.op", idx)));
  }

  function _valPk(uint256 idx) private pure returns (uint256) {
    return uint256(keccak256(abi.encode("xln.xlnc.val", idx)));
  }

  function _sortedSeats(uint256[] memory opPks, uint256[] memory valPks)
    private
    pure
    returns (XLNCGovernance.Seat[] memory result, uint256[] memory sortedOpPks, uint256[] memory sortedValPks)
  {
    uint256 n = opPks.length;
    sortedOpPks = new uint256[](n);
    sortedValPks = new uint256[](n);
    address[] memory valAddrs = new address[](n);
    for (uint256 i = 0; i < n; i++) {
      sortedOpPks[i] = opPks[i];
      sortedValPks[i] = valPks[i];
      valAddrs[i] = vm.addr(valPks[i]);
    }
    for (uint256 i = 1; i < n; i++) {
      address keyAddr = valAddrs[i];
      uint256 keyOp = sortedOpPks[i];
      uint256 keyVal = sortedValPks[i];
      uint256 j = i;
      while (j > 0 && valAddrs[j - 1] > keyAddr) {
        valAddrs[j] = valAddrs[j - 1];
        sortedOpPks[j] = sortedOpPks[j - 1];
        sortedValPks[j] = sortedValPks[j - 1];
        j--;
      }
      valAddrs[j] = keyAddr;
      sortedOpPks[j] = keyOp;
      sortedValPks[j] = keyVal;
    }
    result = new XLNCGovernance.Seat[](n);
    for (uint256 i = 0; i < n; i++) {
      result[i] = XLNCGovernance.Seat({ operator: vm.addr(sortedOpPks[i]), validator: valAddrs[i] });
    }
  }

  function _foundationHanko(uint256 signerPk, bytes32 digest) private view returns (bytes memory) {
    (uint8 v, bytes32 r, bytes32 s) = vm.sign(signerPk, digest);
    return XlnHanko.encodeSingleSignerHanko(FOUNDATION, v, r, s);
  }

  function _eip191Sign(uint256 signerPk, bytes32 digest) private pure returns (bytes memory) {
    (uint8 v, bytes32 r, bytes32 s) = vm.sign(signerPk, MessageHashUtils.toEthSignedMessageHash(digest));
    return abi.encodePacked(r, s, v);
  }

  function _singleBoard(address member) private pure returns (bytes memory) {
    bytes32[] memory members = new bytes32[](1);
    members[0] = bytes32(uint256(uint160(member)));
    uint16[] memory powers = new uint16[](1);
    powers[0] = 1;
    return abi.encode(Board(1, members, powers, 0, 0, 0));
  }

  function _propose(uint256 boardPk, XLNCGovernance.Seat[] memory next) private returns (uint256 expires, uint256 afterBlock) {
    expires = block.timestamp + 4 days;
    bytes32 digest = gov.proposalHash(next, expires);
    gov.propose(next, expires, _foundationHanko(boardPk, digest));
    (,, afterBlock,) = gov.pending();
  }

  function _buildHandover(
    uint256[] memory quorumOpPks,
    uint256[] memory consentOpPks,
    uint256[] memory nextValPks,
    uint256 height
  ) private view returns (bytes[] memory approvals, bytes[] memory ready) {
    bytes32 voteChallenge = gov.challenge(height, false);
    bytes32 serverChallenge = gov.challenge(height, true);
    approvals = new bytes[](quorumOpPks.length + consentOpPks.length);
    for (uint256 i = 0; i < quorumOpPks.length; i++) {
      approvals[i] = _eip191Sign(quorumOpPks[i], voteChallenge);
    }
    for (uint256 i = 0; i < consentOpPks.length; i++) {
      approvals[quorumOpPks.length + i] = _eip191Sign(consentOpPks[i], voteChallenge);
    }
    ready = new bytes[](nextValPks.length);
    for (uint256 i = 0; i < nextValPks.length; i++) {
      ready[i] = _eip191Sign(nextValPks[i], serverChallenge);
    }
  }

  function _seatSet1To4()
    private
    view
    returns (XLNCGovernance.Seat[] memory seats4, uint256[] memory opPks4, uint256[] memory valPks4)
  {
    uint256[] memory rawOps = new uint256[](4);
    uint256[] memory rawVals = new uint256[](4);
    rawOps[0] = genesisOpPk;
    rawVals[0] = genesisValPk;
    for (uint256 i = 1; i < 4; i++) {
      rawOps[i] = _opPk(10 + i);
      rawVals[i] = _valPk(10 + i);
    }
    return _sortedSeats(rawOps, rawVals);
  }

  function _activate1To4(uint256 boardPk)
    private
    returns (XLNCGovernance.Seat[] memory seats4, uint256[] memory opPks4, uint256[] memory valPks4)
  {
    (seats4, opPks4, valPks4) = _seatSet1To4();
    (, uint256 afterBlock) = _propose(boardPk, seats4);
    vm.roll(afterBlock + 1);
    uint256[] memory quorum = new uint256[](1);
    quorum[0] = genesisOpPk;
    uint256[] memory consent = new uint256[](3);
    uint256 cIdx;
    for (uint256 i = 0; i < 4; i++) {
      if (opPks4[i] != genesisOpPk) consent[cIdx++] = opPks4[i];
    }
    (bytes[] memory approvals, bytes[] memory ready) = _buildHandover(quorum, consent, valPks4, afterBlock);
    gov.activate(seats4, afterBlock, approvals, ready);
  }

  function _controlElectFoundationBoard(address newMember) private {
    uint256 nonce = ep.entityActionNonces(FOUNDATION) + 1;
    bytes32 relHash = ep.computeReleaseControlSharesHankoHash(1, address(dep), 100, 0, "xlnc-ctrl", nonce);
    ep.releaseControlShares(1, address(dep), 100, 0, "xlnc-ctrl", _foundationHanko(FOUNDATION_PK, relHash));
    uint256 ctrlId = ep.syncControlReserveToken(FOUNDATION, address(dep));

    Batch memory b = XlnHanko.emptyBatch();
    b.reserveToReserve = new ReserveToReserve[](1);
    b.reserveToReserve[0] = ReserveToReserve({ receivingEntity: entity[0], tokenId: ctrlId, amount: 100 });
    bytes memory enc = abi.encode(b);
    uint256 bn = dep.entityNonces(FOUNDATION) + 1;
    dep.processBatch(
      FOUNDATION,
      enc,
      _foundationHanko(FOUNDATION_PK, XlnHanko.batchHash(dep.DOMAIN_SEPARATOR(), address(dep), FOUNDATION, enc, bn)),
      bn
    );
    vm.warp(block.timestamp + 10);

    bytes memory newBoard = _singleBoard(newMember);
    uint256 cn = ep.controlActionNonces(FOUNDATION) + 1;
    bytes32 pHash = ep.computeBoardProposalHash(FOUNDATION, keccak256(newBoard), ProposerType.CONTROL, cn);
    bytes[] memory auths = new bytes[](1);
    auths[0] = _hanko(0, pHash);
    ep.proposeBoard(FOUNDATION, newBoard, ProposerType.CONTROL, auths);
    vm.warp(block.timestamp + 1 days + 1);
    ep.activateBoard(FOUNDATION);
  }

  // ─────────── XLNC-3: challenge() signs expired / superseded proposals ───────────

  function test_XLNC3_challengeReturnsDigestForExpiredAndSupersededProposals() public {
    (XLNCGovernance.Seat[] memory seats4, uint256[] memory opPks4, uint256[] memory valPks4) = _seatSet1To4();
    (uint256 expires, uint256 afterBlock) = _propose(FOUNDATION_PK, seats4);

    uint256 snap = vm.snapshotState();

    // Case A: expired proposal still yields non-zero challenge digest while activate() reverts BadWindow.
    vm.roll(afterBlock + 1);
    vm.warp(expires + 1);
    assertTrue(gov.challenge(afterBlock, false) != bytes32(0), "expired proposal still returns challenge");
    uint256[] memory q = new uint256[](1);
    q[0] = genesisOpPk;
    uint256[] memory c = new uint256[](3);
    uint256 ci;
    for (uint256 i = 0; i < 4; i++) if (opPks4[i] != genesisOpPk) c[ci++] = opPks4[i];
    (bytes[] memory approvals, bytes[] memory ready) = _buildHandover(q, c, valPks4, afterBlock);
    vm.expectRevert(XLNCGovernance.BadWindow.selector);
    gov.activate(seats4, afterBlock, approvals, ready);

    // Case B: superseded boardEpoch still yields non-zero challenge digest while activate() reverts BadWindow.
    vm.revertToState(snap);
    _controlElectFoundationBoard(vm.addr(ALT_BOARD_PK));
    vm.roll(afterBlock + 1);
    assertTrue(gov.challenge(afterBlock, false) != bytes32(0), "superseded-epoch proposal still returns challenge");
    (approvals, ready) = _buildHandover(q, c, valPks4, afterBlock);
    vm.expectRevert(XLNCGovernance.BadWindow.selector);
    gov.activate(seats4, afterBlock, approvals, ready);
  }

  // ─────────── XLNC-9a: C-elected Board operates XLNCGovernance; stale epoch rejected ───────────

  function test_XLNC9a_controlElectedBoardOperatesGovernanceAndOldBoardCannotWithdraw() public {
    _controlElectFoundationBoard(vm.addr(ALT_BOARD_PK));
    (XLNCGovernance.Seat[] memory seats4,,) = _seatSet1To4();
    _propose(ALT_BOARD_PK, seats4);

    // Old Board cannot withdraw under stale boardEpoch.
    uint256 wExp = block.timestamp + 1 days;
    bytes memory oldWithdrawSig = _foundationHanko(FOUNDATION_PK, gov.withdrawHash(wExp));
    vm.expectRevert(XLNCGovernance.BadVote.selector);
    gov.withdraw(wExp, oldWithdrawSig);

    // C-elected Board publishes and cancels a release.
    bytes32 manifest = keccak256("xlnc-release-v1");
    uint256 pExp = block.timestamp + 1 days;
    gov.publish(manifest, pExp, _foundationHanko(ALT_BOARD_PK, gov.publicationHash(manifest, pExp)));
    (uint64 seq, bytes32 m,,, bool cancelled) = gov.release();
    assertEq(seq, 1);
    assertEq(m, manifest);
    assertFalse(cancelled);
    uint256 cExp = block.timestamp + 1 days;
    gov.cancel(cExp, _foundationHanko(ALT_BOARD_PK, gov.cancellationHash(cExp)));
    (,,,, cancelled) = gov.release();
    assertTrue(cancelled);
  }

  // ─────────── XLNC-9b: All 4 combinations of 3-of-4 old-operator quorum ───────────

  function test_XLNC9b_allFourCombinationsOfThreeOfFourQuorumSucceed() public {
    (, uint256[] memory opPks4, uint256[] memory valPks4) = _activate1To4(FOUNDATION_PK);

    uint256[] memory rawOps5 = new uint256[](5);
    uint256[] memory rawVals5 = new uint256[](5);
    for (uint256 i = 0; i < 4; i++) {
      rawOps5[i] = opPks4[i];
      rawVals5[i] = valPks4[i];
    }
    rawOps5[4] = _opPk(50);
    rawVals5[4] = _valPk(50);
    (XLNCGovernance.Seat[] memory seats5,, uint256[] memory sortedVals5) = _sortedSeats(rawOps5, rawVals5);
    (, uint256 afterBlock) = _propose(FOUNDATION_PK, seats5);
    vm.roll(afterBlock + 1);

    uint256 snap = vm.snapshotState();
    for (uint256 skip = 0; skip < 4; skip++) {
      vm.revertToState(snap);
      uint256[] memory quorum = new uint256[](3);
      uint256 qIdx;
      for (uint256 i = 0; i < 4; i++) {
        if (i != skip) quorum[qIdx++] = opPks4[i];
      }
      uint256[] memory consent = new uint256[](1);
      consent[0] = rawOps5[4];
      (bytes[] memory approvals, bytes[] memory ready) = _buildHandover(quorum, consent, sortedVals5, afterBlock);
      gov.activate(seats5, afterBlock, approvals, ready);
      assertEq(gov.setEpoch(), 2);
    }
  }

  // ─────────── XLNC-9c: Retained operator in quorum rotating server key ───────────

  function test_XLNC9c_quorumOperatorRotatingServerKeyNeedsSeparateAcceptance() public {
    (, uint256[] memory opPks4, uint256[] memory valPks4) = _activate1To4(FOUNDATION_PK);

    uint256 rotatedValPk = _valPk(99);
    uint256[] memory rawOps = new uint256[](4);
    uint256[] memory rawVals = new uint256[](4);
    for (uint256 i = 0; i < 4; i++) {
      rawOps[i] = opPks4[i];
      rawVals[i] = i == 0 ? rotatedValPk : valPks4[i];
    }
    (XLNCGovernance.Seat[] memory nextSeats,, uint256[] memory nextValPks) = _sortedSeats(rawOps, rawVals);
    (, uint256 afterBlock) = _propose(FOUNDATION_PK, nextSeats);
    vm.roll(afterBlock + 1);

    uint256[] memory quorum = new uint256[](3);
    quorum[0] = opPks4[0];
    quorum[1] = opPks4[1];
    quorum[2] = opPks4[2];

    (bytes[] memory missing, bytes[] memory ready) = _buildHandover(quorum, new uint256[](0), nextValPks, afterBlock);
    vm.expectRevert(XLNCGovernance.BadApproval.selector);
    gov.activate(nextSeats, afterBlock, missing, ready);

    uint256[] memory extraConsent = new uint256[](2);
    extraConsent[0] = opPks4[0];
    extraConsent[1] = opPks4[0];
    (bytes[] memory extra,) = _buildHandover(quorum, extraConsent, nextValPks, afterBlock);
    vm.expectRevert(XLNCGovernance.BadApproval.selector);
    gov.activate(nextSeats, afterBlock, extra, ready);

    uint256[] memory exactConsent = new uint256[](1);
    exactConsent[0] = opPks4[0];
    (bytes[] memory okApprovals,) = _buildHandover(quorum, exactConsent, nextValPks, afterBlock);
    gov.activate(nextSeats, afterBlock, okApprovals, ready);
    assertEq(gov.setEpoch(), 2);
  }

  // ─────────── XLNC-9d: 1->4 solo rotation rejected, 9->4 shrink rejected, 4->9 & 31-seat gas ───────────

  function test_XLNC9d_boundsShrinkCombined4To9And31SeatGas() public {
    uint256[] memory badOps = new uint256[](4);
    uint256[] memory badVals = new uint256[](4);
    badOps[0] = genesisOpPk;
    badVals[0] = _valPk(777);
    for (uint256 i = 1; i < 4; i++) {
      badOps[i] = _opPk(20 + i);
      badVals[i] = _valPk(20 + i);
    }
    (XLNCGovernance.Seat[] memory badSet,,) = _sortedSeats(badOps, badVals);
    uint256 exp = block.timestamp + 4 days;
    bytes memory badSig = _foundationHanko(FOUNDATION_PK, gov.proposalHash(badSet, exp));
    vm.expectRevert(XLNCGovernance.BadSet.selector);
    gov.propose(badSet, exp, badSig);

    (XLNCGovernance.Seat[] memory seats4, uint256[] memory opPks4, uint256[] memory valPks4) = _activate1To4(FOUNDATION_PK);

    uint256[] memory rawOps9 = new uint256[](9);
    uint256[] memory rawVals9 = new uint256[](9);
    for (uint256 i = 0; i < 4; i++) {
      rawOps9[i] = opPks4[i];
      rawVals9[i] = i == 0 ? _valPk(100) : valPks4[i];
    }
    for (uint256 i = 4; i < 9; i++) {
      rawOps9[i] = _opPk(100 + i);
      rawVals9[i] = _valPk(100 + i);
    }
    (XLNCGovernance.Seat[] memory seats9, uint256[] memory opPks9, uint256[] memory valPks9) = _sortedSeats(rawOps9, rawVals9);
    (, uint256 afterBlock9) = _propose(FOUNDATION_PK, seats9);
    vm.roll(afterBlock9 + 1);
    uint256[] memory q4 = new uint256[](3);
    q4[0] = opPks4[1];
    q4[1] = opPks4[2];
    q4[2] = opPks4[3];
    uint256[] memory consent9 = new uint256[](6);
    uint256 cIdx;
    for (uint256 i = 0; i < 9; i++) {
      bool incumbent;
      for (uint256 j = 0; j < 4; j++) {
        if (opPks9[i] == opPks4[j] && valPks9[i] == valPks4[j]) incumbent = true;
      }
      if (!incumbent) consent9[cIdx++] = opPks9[i];
    }
    (bytes[] memory app9, bytes[] memory rdy9) = _buildHandover(q4, consent9, valPks9, afterBlock9);
    gov.activate(seats9, afterBlock9, app9, rdy9);
    assertEq(gov.setEpoch(), 2);

    uint256 expShrink = block.timestamp + 4 days;
    bytes memory shrinkSig = _foundationHanko(FOUNDATION_PK, gov.proposalHash(seats4, expShrink));
    vm.expectRevert(XLNCGovernance.BadSet.selector);
    gov.propose(seats4, expShrink, shrinkSig);

    uint256[] memory rawOps31 = new uint256[](31);
    uint256[] memory rawVals31 = new uint256[](31);
    for (uint256 i = 0; i < 9; i++) {
      rawOps31[i] = opPks9[i];
      rawVals31[i] = valPks9[i];
    }
    for (uint256 i = 9; i < 31; i++) {
      rawOps31[i] = _opPk(200 + i);
      rawVals31[i] = _valPk(200 + i);
    }
    (XLNCGovernance.Seat[] memory seats31, uint256[] memory opPks31, uint256[] memory valPks31) = _sortedSeats(rawOps31, rawVals31);
    uint256 gPropBefore = gasleft();
    (, uint256 afterBlock31) = _propose(FOUNDATION_PK, seats31);
    uint256 propGas = gPropBefore - gasleft();
    vm.roll(afterBlock31 + 1);
    uint256[] memory q9 = new uint256[](6);
    for (uint256 i = 0; i < 6; i++) q9[i] = opPks9[i];
    uint256[] memory consent31 = new uint256[](22);
    cIdx = 0;
    for (uint256 i = 0; i < 31; i++) {
      bool incumbent;
      for (uint256 j = 0; j < 9; j++) {
        if (opPks31[i] == opPks9[j] && valPks31[i] == valPks9[j]) incumbent = true;
      }
      if (!incumbent) consent31[cIdx++] = opPks31[i];
    }
    (bytes[] memory app31, bytes[] memory rdy31) = _buildHandover(q9, consent31, valPks31, afterBlock31);
    uint256 gActBefore = gasleft();
    gov.activate(seats31, afterBlock31, app31, rdy31);
    uint256 actGas = gActBefore - gasleft();
    console.log("XLNC 9->31 propose gas:", propGas);
    console.log("XLNC 9->31 activate gas:", actGas);
    assertEq(gov.getValidators().length, 31);
    assertLt(actGas, 10_000_000, "31-seat activation must fit XLNC 10M block cap");
  }

  // ─────────── XLNC-6: Irrevocable first-vote gas limit after Board replacement ───────────

  function test_XLNC6_firstVoteGasLimitPersistsAfterControlBoardReplacement() public {
    uint48 boundary = uint48(gov.GAS_INTERVAL());
    uint208 newLimit = 10_500_000;
    uint256 exp = block.timestamp + 1 days;
    gov.voteGasLimit(boundary, newLimit, exp, _foundationHanko(FOUNDATION_PK, gov.gasVoteHash(boundary, newLimit, exp)));
    assertEq(gov.gasLimitAt(boundary), newLimit);

    _controlElectFoundationBoard(vm.addr(ALT_BOARD_PK));
    assertEq(gov.gasLimitAt(boundary), newLimit);
    uint256 exp2 = block.timestamp + 1 days;
    bytes memory altSig = _foundationHanko(ALT_BOARD_PK, gov.gasVoteHash(boundary, 10_400_000, exp2));
    vm.expectRevert(XLNCGovernance.BadLimit.selector);
    gov.voteGasLimit(boundary, 10_400_000, exp2, altSig);
  }
}
