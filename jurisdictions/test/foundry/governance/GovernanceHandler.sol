// SPDX-License-Identifier: UNLICENSED
pragma solidity ^0.8.24;

import {CommonBase} from "forge-std/Base.sol";
import {StdCheats} from "forge-std/StdCheats.sol";
import {StdUtils} from "forge-std/StdUtils.sol";
import "../../../solidity/EntityRegistry.sol";
import "../../../solidity/Depository.sol";
import "../../../solidity/EntityTypes.sol";
import "../../../solidity/Types.sol";
import {XlnHanko} from "../helpers/XlnHanko.sol";

/// @title GovernanceHandler
/// @notice Stateful fuzzing driver for EntityRegistry + Depository Class A CONTROL governance.
/// @dev Exercises randomized sequences of:
///      - treasury CONTROL releases (both pre-circulation Board and post-circulation CONTROL majority)
///      - R2R transfers among 4 external actors + issuer's own Depository reserve
///      - time warps (including 0-second same-block steps to hammer flash-loan checkpoints)
///      - adversarial same-block flash-loan CONTROL vote attempts (oracle: `flashLoanAccepted == 0`)
///      - adversarial rogue-Board post-circulation dilution attempts (oracle: `rogueDilutionAccepted == 0`)
///      - adversarial own-reserve / treasury self-vote attempts (oracle: `treasuryVoteAccepted == 0`)
///      - legitimate checkpointed CONTROL proposals, same-tier cancellations, and activations
///      - monotonic `extendFoundationDelay` ratchet steps (`10d -> longer -> 0`)
contract GovernanceHandler is CommonBase, StdCheats, StdUtils {
  uint256 public constant ACTORS = 4;

  EntityRegistry public immutable ep;
  Depository public immutable dep;
  uint256 public immutable entityNum;
  bytes32 public immutable entityId;
  uint256 public immutable controlTokenId;
  uint256 public immutable internalControlTokenId;

  uint256 internal boardPk;
  uint256[ACTORS] internal pk;
  bytes32[ACTORS] public actorEntity;
  bytes[3] public candidateBoards;
  uint256[3] public candidateBoardPks;

  // ── Security Oracles (MUST stay 0 across every fuzzed sequence) ──
  uint256 public flashLoanAccepted;
  uint256 public rogueDilutionAccepted;
  uint256 public treasuryVoteAccepted;
  uint256 public delayShortened;

  // ── Ghost Tracking ──
  uint32 public ghostMinFoundationDelay;
  bool public ghostFoundationLockedZero;
  uint256 public totalProposalsAccepted;
  uint256 public totalCancelsAccepted;
  uint256 public totalActivationsAccepted;
  uint256 public totalControlReleasesAccepted;
  uint256 public totalTransfersAccepted;
  uint256 public totalDelayExtensionsAccepted;

  constructor(
    EntityRegistry _ep,
    Depository _dep,
    uint256 _entityNum,
    uint256 _boardPk,
    uint256[ACTORS] memory _pk,
    bytes[3] memory _candidateBoards,
    uint256[3] memory _candidateBoardPks
  ) {
    ep = _ep;
    dep = _dep;
    entityNum = _entityNum;
    entityId = bytes32(_entityNum);
    (controlTokenId, ) = _ep.getTokenIds(_entityNum);
    internalControlTokenId = _ep.syncControlReserveToken(bytes32(_entityNum), address(_dep));
    boardPk = _boardPk;
    for (uint256 i = 0; i < ACTORS; i++) {
      pk[i] = _pk[i];
      actorEntity[i] = XlnHanko.lazyEntityId(vm.addr(_pk[i]));
    }
    candidateBoards = _candidateBoards;
    candidateBoardPks = _candidateBoardPks;
    ghostMinFoundationDelay = _ep.DEFAULT_FOUNDATION_DELAY();
  }

  // ═══════════════════════════ HELPERS ═══════════════════════════

  function _signHanko(bytes32 signerEntityId, uint256 signerPk, bytes32 digest) internal view returns (bytes memory) {
    (uint8 v, bytes32 r, bytes32 s) = vm.sign(signerPk, digest);
    return XlnHanko.encodeSingleSignerHanko(signerEntityId, v, r, s);
  }

  /// @dev The seeded candidate, or the next one when the seeded board is already current.
  function _candidate(uint256 seed, bytes32 current) internal view returns (bytes memory board) {
    board = candidateBoards[seed % 3];
    if (keccak256(board) == current) board = candidateBoards[((seed % 3) + 1) % 3];
  }

  function _single(bytes memory x) internal pure returns (bytes[] memory arr) {
    arr = new bytes[](1);
    arr[0] = x;
  }

  function _r2r(bytes32 fromId, uint256 fromPk, bytes32 toId, uint256 amount) internal returns (bool) {
    if (amount == 0 || fromId == toId) return false;
    Batch memory b = XlnHanko.emptyBatch();
    b.reserveToReserve = new ReserveToReserve[](1);
    b.reserveToReserve[0] = ReserveToReserve({
      receivingEntity: toId,
      tokenId: internalControlTokenId,
      amount: amount
    });
    bytes memory encoded = abi.encode(b);
    uint256 nonce = dep.entityNonces(fromId) + 1;
    bytes32 h = XlnHanko.batchHash(dep.DOMAIN_SEPARATOR(), address(dep), fromId, encoded, nonce);
    try dep.processBatch(fromId, encoded, _signHanko(fromId, fromPk, h), nonce) {
      totalTransfersAccepted++;
      return true;
    } catch {
      return false;
    }
  }

  function _currentExternalCirculating() internal view returns (uint256 sum) {
    for (uint256 i = 0; i < ACTORS; i++) {
      sum += dep._reserves(actorEntity[i], internalControlTokenId);
    }
  }

  function _findMajorityActorAt(uint48 ts) internal view returns (bool found, uint256 idx) {
    uint256 totalExt = 0;
    uint256 best = 0;
    uint256 bestIdx = 0;
    for (uint256 i = 0; i < ACTORS; i++) {
      uint256 bal = dep.reserveBalanceAt(actorEntity[i], internalControlTokenId, ts);
      totalExt += bal;
      if (bal > best) {
        best = bal;
        bestIdx = i;
      }
    }
    if (totalExt > 0 && best > totalExt / 2) {
      return (true, bestIdx);
    }
    return (false, 0);
  }

  // ═══════════════════════════ FUZZ ACTIONS ═══════════════════════════

  /// @notice Release treasury CONTROL shares via Board (pre-circulation) or assert
  ///         anti-dilution revert (post-circulation), and test CONTROL-majority release.
  function releaseTreasuryControl(uint256 rawAmount, bool useControlLane) external {
    uint256 treas = ep.balanceOf(entityTreasury(entityNum), controlTokenId);
    if (treas == 0) return;
    uint256 amount = bound(rawAmount, 1, treas);
    uint256 extBefore = _currentExternalCirculating();
    uint256 aNonce = ep.entityActionNonces(entityId) + 1;

    if (!useControlLane) {
      bytes32 relHash = ep.computeReleaseControlSharesHankoHash(
        entityNum, address(dep), amount, 0, "fuzz", aNonce
      );
      try ep.releaseControlShares(
        entityNum, address(dep), amount, 0, "fuzz", _signHanko(entityId, boardPk, relHash)
      ) {
        if (extBefore > 0) {
          // CRITICAL VIOLATION: Board unilaterally diluted circulating CONTROL holders!
          rogueDilutionAccepted++;
        }
        totalControlReleasesAccepted++;
      } catch {
        // Expected when extBefore > 0 (ControlAuthorityRequired).
      }
      return;
    }

    uint48 snap = uint48(vm.getBlockTimestamp() - 1);
    (bool hasMaj, uint256 majIdx) = _findMajorityActorAt(snap);
    if (!hasMaj) return;
    uint256 cNonce = ep.controlActionNonces(entityId) + 1;
    bytes32 beneficiary = actorEntity[(majIdx + 1) % ACTORS];
    bytes32 digest = keccak256(abi.encode(
      ep.CONTROL_RELEASE_SHARES_DOMAIN(),
      block.chainid,
      address(ep),
      entityNum,
      ep.boardEpochs(entityId),
      address(dep),
      beneficiary,
      amount,
      uint256(0),
      keccak256(bytes("fuzz-ctrl")),
      cNonce
    ));
    try ep.releaseControlSharesByControl(
      entityNum, address(dep), beneficiary, amount, 0, "fuzz-ctrl", _single(_signHanko(actorEntity[majIdx], pk[majIdx], digest))
    ) {
      totalControlReleasesAccepted++;
    } catch {}
  }

  /// @notice Distribute CONTROL from issuer's own Depository reserve to an external actor.
  function distributeFromOwnReserve(uint256 actorSeed, uint256 rawAmount) external {
    uint256 ownBal = dep._reserves(entityId, internalControlTokenId);
    if (ownBal == 0) return;
    uint256 idx = actorSeed % ACTORS;
    uint256 amount = bound(rawAmount, 1, ownBal);
    _r2r(entityId, boardPk, actorEntity[idx], amount);
  }

  /// @notice Transfer CONTROL between two external actors (or back into issuer's own reserve).
  function transferBetweenActors(uint256 fromSeed, uint256 toSeed, uint256 rawAmount, bool toIssuerOwnReserve) external {
    uint256 fromIdx = fromSeed % ACTORS;
    uint256 bal = dep._reserves(actorEntity[fromIdx], internalControlTokenId);
    if (bal == 0) return;
    uint256 amount = bound(rawAmount, 1, bal);
    if (toIssuerOwnReserve) {
      _r2r(actorEntity[fromIdx], pk[fromIdx], entityId, amount);
      return;
    }
    uint256 toIdx = toSeed % ACTORS;
    if (toIdx == fromIdx) toIdx = (toIdx + 1) % ACTORS;
    _r2r(actorEntity[fromIdx], pk[fromIdx], actorEntity[toIdx], amount);
  }

  /// @notice Adversarial same-block flash-loan attempt: transfer all CONTROL from a holder
  ///         to a zero-balance receiver and vote in the exact same timestamp. MUST FAIL.
  function attemptSameBlockFlashLoan(uint256 fromSeed, uint256 toSeed, uint256 boardSeed) external {
    uint256 fromIdx = fromSeed % ACTORS;
    uint256 toIdx = toSeed % ACTORS;
    if (toIdx == fromIdx) toIdx = (toIdx + 1) % ACTORS;

    uint48 snap = uint48(vm.getBlockTimestamp() - 1);
    uint256 toPrior = dep.reserveBalanceAt(actorEntity[toIdx], internalControlTokenId, snap);
    uint256 fromBal = dep._reserves(actorEntity[fromIdx], internalControlTokenId);
    if (fromBal == 0 || toPrior != 0) return;

    if (!_r2r(actorEntity[fromIdx], pk[fromIdx], actorEntity[toIdx], fromBal)) return;

    (, bytes32 cur, , ) = ep.getEntityInfo(entityId);
    bytes memory nextBoard = _candidate(boardSeed, cur);
    bytes32 nextHash = keccak256(nextBoard);
    uint256 nextNonce = ep.controlActionNonces(entityId) + 1;
    bytes32 digest = ep.computeBoardProposalHash(entityId, nextHash, ProposerType.CONTROL, nextNonce);

    try ep.proposeBoard(
      entityId, nextBoard, ProposerType.CONTROL, _single(_signHanko(actorEntity[toIdx], pk[toIdx], digest))
    ) {
      // CRITICAL VIOLATION: receiver had 0 shares at t-1 yet passed CONTROL vote!
      flashLoanAccepted++;
    } catch {
      // Expected revert (ShareSupporterHasNoShares or NoCirculatingShares).
    }
  }

  /// @notice Adversarial self-voting attempt by issuer's own Depository reserve. MUST FAIL.
  function attemptOwnReserveSelfVote(uint256 boardSeed) external {
    uint256 ownBal = dep._reserves(entityId, internalControlTokenId);
    if (ownBal == 0) return;
    (, bytes32 cur, , ) = ep.getEntityInfo(entityId);
    bytes memory nextBoard = _candidate(boardSeed, cur);
    bytes32 nextHash = keccak256(nextBoard);
    uint256 nextNonce = ep.controlActionNonces(entityId) + 1;
    bytes32 digest = ep.computeBoardProposalHash(entityId, nextHash, ProposerType.CONTROL, nextNonce);

    try ep.proposeBoard(
      entityId, nextBoard, ProposerType.CONTROL, _single(_signHanko(entityId, boardPk, digest))
    ) {
      treasuryVoteAccepted++;
    } catch {
      // Expected revert (TreasuryCannotVote).
    }
  }

  /// @notice Legitimate CONTROL majority proposal, same-tier cancel, or activation.
  function proposeOrCancelOrActivate(uint256 modeSeed, uint256 boardSeed) external {
    uint256 mode = modeSeed % 3;
    (, bytes32 cur, bytes32 prop, ) = ep.getEntityInfo(entityId);

    if (mode == 0 && prop == bytes32(0)) {
      uint48 snap = uint48(vm.getBlockTimestamp() - 1);
      (bool hasMaj, uint256 majIdx) = _findMajorityActorAt(snap);
      if (!hasMaj) return;
      bytes memory nextBoard = _candidate(boardSeed, cur);
      bytes32 nextHash = keccak256(nextBoard);
      uint256 nextNonce = ep.controlActionNonces(entityId) + 1;
      bytes32 digest = ep.computeBoardProposalHash(entityId, nextHash, ProposerType.CONTROL, nextNonce);
      try ep.proposeBoard(
        entityId, nextBoard, ProposerType.CONTROL, _single(_signHanko(actorEntity[majIdx], pk[majIdx], digest))
      ) {
        totalProposalsAccepted++;
      } catch {}
    } else if (mode == 1 && prop != bytes32(0)) {
      uint48 snap = uint48(vm.getBlockTimestamp() - 1);
      (bool hasMaj, uint256 majIdx) = _findMajorityActorAt(snap);
      if (!hasMaj) return;
      uint256 actionNonce = ep.pendingProposalNonce(entityId);
      bytes32 cancelHash = ep.computeBoardProposalCancelHash(
        entityId, prop, ProposerType.CONTROL, ProposerType.CONTROL, actionNonce
      );
      try ep.cancelBoardProposal(
        entityId, ProposerType.CONTROL, _single(_signHanko(actorEntity[majIdx], pk[majIdx], cancelHash))
      ) {
        totalCancelsAccepted++;
      } catch {}
    } else if (mode == 2 && prop != bytes32(0)) {
      try ep.activateBoard(entityId) {
        totalActivationsAccepted++;
        // Sync active boardPk to the newly activated board so Board actions stay live.
        for (uint256 k = 0; k < 3; k++) {
          if (keccak256(candidateBoards[k]) == prop) {
            boardPk = candidateBoardPks[k];
            break;
          }
        }
      } catch {}
    }
  }

  /// @notice Attempt monotonic or adversarial `extendFoundationDelay` step.
  function attemptExtendFoundationDelay(uint32 rawDelay) external {
    uint48 snap = uint48(vm.getBlockTimestamp() - 1);
    (bool hasMaj, uint256 majIdx) = _findMajorityActorAt(snap);
    if (!hasMaj) return;

    uint32 candidateDelay = rawDelay % 4 == 0
      ? 0
      : uint32(bound(uint256(rawDelay), 1 days, 90 days));
    uint256 nextNonce = ep.controlActionNonces(entityId) + 1;
    bytes32 digest = keccak256(abi.encode(
      ep.EXTEND_FOUNDATION_DELAY_DOMAIN(),
      block.chainid,
      address(ep),
      entityId,
      ep.boardEpochs(entityId),
      candidateDelay,
      nextNonce
    ));

    try ep.extendFoundationDelay(
      entityId, candidateDelay, _single(_signHanko(actorEntity[majIdx], pk[majIdx], digest))
    ) {
      totalDelayExtensionsAccepted++;
      if (ghostMinFoundationDelay == 0) {
        // Opt-in rule: from 0, only >= 60 days is valid.
        if (candidateDelay < 60 days) {
          delayShortened++;
        } else {
          ghostMinFoundationDelay = candidateDelay;
        }
      } else if (candidateDelay == 0) {
        ghostMinFoundationDelay = 0;
      } else if (candidateDelay <= ghostMinFoundationDelay) {
        delayShortened++;
      } else {
        ghostMinFoundationDelay = candidateDelay;
      }
    } catch {}
  }

  /// @notice Advance chain time deterministically (0s..8 days) to exercise checkpoints,
  ///         activation delays, and 7-day board grace windows.
  function advanceTime(uint256 secs) external {
    uint256 delta = bound(secs, 0, 8 days);
    if (delta > 0) vm.warp(vm.getBlockTimestamp() + delta);
  }
}
