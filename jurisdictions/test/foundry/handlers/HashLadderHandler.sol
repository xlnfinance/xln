// SPDX-License-Identifier: UNLICENSED
pragma solidity ^0.8.24;

import {CommonBase} from "forge-std/Base.sol";
import {StdCheats} from "forge-std/StdCheats.sol";
import {StdUtils} from "forge-std/StdUtils.sol";
import "../../../contracts/Depository.sol";
import "../../../contracts/HashLadder.sol";
import "../../../contracts/Types.sol";
import {XlnHanko} from "../helpers/XlnHanko.sol";

/// @notice Stateful handler for HashLadder.invariants.t.sol.
///
/// Drives Depository.processBatch().hashLadderRegistrations — the real outer
/// Entity-Hanko-authenticated reveal path — and ghosts the ordered registry
/// slots (revealerEntity, counterpartyEntity, ladderHash, role).
///
/// Doc invariants under test (fints hash-ladder reveal section):
/// - ORDERED PAIR: a registration by A with counterparty B never touches the
///   (B, A, ...) slot — the pair is never sorted because the reverse
///   participant must not write this slot.
/// - BOTH ROLES SINGLE-SHOT: exact retries preserve ratio and timestamp;
///   different ratios are E12. Disputes never gate evidence publication.
/// - ASYMMETRIC CLOCKS: signed Account windows remain correctly stored,
///   while arbitrary start/close order cannot change registry admission.
contract HashLadderHandler is CommonBase, StdCheats, StdUtils {
  uint256 public constant ACTORS = 4;
  uint256 public constant PAIRS = 6;
  uint32 public constant LEFT_RESPONSE_SECONDS = 50;
  uint32 public constant RIGHT_RESPONSE_SECONDS = 70;
  uint256 public constant DISPUTE_WINDOW_SECONDS =
    uint256(LEFT_RESPONSE_SECONDS) + uint256(RIGHT_RESPONSE_SECONDS);

  Depository public immutable dep;
  address public immutable admin;

  uint256[ACTORS] internal pk;
  bytes32[ACTORS] public entityOf;

  // ── ordered-slot ghost book ──
  struct SlotKey {
    uint256 writer; // actor index (Hanko-authenticated revealer)
    uint256 counterparty; // actor index
    bytes32 ladder; // ladderHash = keccak(fullHash, partialRoot)
    bool targetRole;
    uint16 ratio; // ghost value: accepted fillRatio
    uint256 revealedAt; // ghost value: accepted timestamp
  }
  SlotKey[] public slots;
  mapping(bytes32 => uint256) internal slotIndex; // packed-key -> index+1

  // ── oracles ──
  uint256 public sourceConflictingRetryAccepted; // different ratio replaced Source
  uint256 public targetConflictingRetryAccepted; // different ratio replaced Target
  uint256 public validFirstWriteRejected; // authenticated valid first evidence must be publishable
  /// @dev C4-hardening A5: a registration with an invalid witness (reveals do
  ///      not hash to the declared ratio) was accepted — the E9 branch failed.
  uint256 public invalidWitnessAccepted;

  // coverage
  uint256 public registrationsAccepted;
  uint256 public registrationsRejected;
  uint256 public disputesStarted;
  uint256 public disputesClosed;
  uint256 public invalidWitnessAttempts;
  uint256 public closedDisputeSourceAttempts; // first-Source tries with no live dispute
  uint256 public sourceWrites;
  uint256 public targetWrites;

  struct DisputeGhost {
    bool active;
    uint256 starter; // actor index
    uint256 counter; // actor index
    uint256 leftActor;
    uint256 rightActor;
    bool startedByLeft; // starter is the left entity
    bool proposerIsLeft; // initial proof author is the left entity
    uint256 startTimestamp;
    uint256 nonce;
    bytes32 proofbodyHash;
    bytes32 watchSeed;
  }
  mapping(uint256 => DisputeGhost) public disputes; // pairIndex => ghost

  constructor(Depository _dep, uint256[ACTORS] memory _pk, address _admin) {
    dep = _dep;
    admin = _admin;
    for (uint256 i = 0; i < ACTORS; i++) {
      pk[i] = _pk[i];
      entityOf[i] = XlnHanko.lazyEntityId(vm.addr(_pk[i]));
    }
  }

  // ═══════════════════════════ helpers ═══════════════════════════

  function _actor(uint256 seed) internal pure returns (uint256) {
    return seed % ACTORS;
  }

  function _distinct(uint256 seedA, uint256 seedB) internal pure returns (uint256 a, uint256 b) {
    a = _actor(seedA);
    b = _actor(seedB);
    if (a == b) b = (b + 1) % ACTORS;
  }

  function _hanko(uint256 actor, bytes32 hash) internal view returns (bytes memory) {
    (uint8 v, bytes32 r, bytes32 s) = vm.sign(pk[actor], hash);
    return XlnHanko.encodeSingleSignerHanko(entityOf[actor], v, r, s);
  }

  function _submit(uint256 actor, Batch memory batch) internal returns (bool ok) {
    bytes memory encoded = abi.encode(entityOf[actor], batch);
    uint256 nonce = dep.entityNonces(entityOf[actor]) + 1;
    bytes32 h = XlnHanko.batchHash(entityOf[actor], address(dep), encoded, nonce);
    try dep.processBatch(encoded, _hanko(actor, h), nonce) {
      return true;
    } catch {
      return false;
    }
  }

  /// @dev Source uses its batch nonce; Target publishes through the existing
  /// nonce-independent port under the beneficiary's current Hanko. A Target
  /// registration in processBatch is deliberately rejected by Depository.
  function _submitReveal(uint256 actor, Batch memory batch) internal returns (bool) {
    HashLadderRegistration memory registration = batch.hashLadderRegistrations[0];
    if (!registration.targetRole) return _submit(actor, batch);
    bytes32 digest = keccak256(abi.encode(
      keccak256("XLN_TARGET_HASH_LADDER_REVEAL"), block.chainid, address(dep), entityOf[actor], registration
    ));
    try dep.registerTargetHashLadderReveal(entityOf[actor], registration, _hanko(actor, digest)) {
      return true;
    } catch { return false; }
  }

  function pairIndex(uint256 a, uint256 b) public pure returns (uint256) {
    (uint256 lo, uint256 hi) = a < b ? (a, b) : (b, a);
    if (lo == 0) return hi - 1;
    if (lo == 1) return 2 + hi - 1;
    return 5;
  }

  function _accountNonce(bytes32 e1, bytes32 e2) internal view returns (uint256 n) {
    (n, , , , , , , , , , , , , , ) = dep._accounts(XlnHanko.accountKey(e1, e2));
  }

  function _disputeHash(bytes32 e1, bytes32 e2) internal view returns (bytes32 h) {
    (, h, , , , , , , , , , , , , ) = dep._accounts(XlnHanko.accountKey(e1, e2));
  }

  function slotCount() external view returns (uint256) {
    return slots.length;
  }

  function _slotKeyHash(uint256 writer, uint256 counterparty, bytes32 ladder, bool role)
    internal pure returns (bytes32)
  {
    return keccak256(abi.encode(writer, counterparty, ladder, role));
  }

  function _findSlot(uint256 writer, uint256 counterparty, bytes32 ladder, bool role)
    internal view returns (bool found, uint256 idx)
  {
    uint256 at = slotIndex[_slotKeyHash(writer, counterparty, ladder, role)];
    if (at == 0) return (false, 0);
    return (true, at - 1);
  }

  /// @dev Derives bucketed ladder material so the SAME ordered slot recurs
  ///      across calls and retry semantics (sticky/conflicting/refresh) are
  ///      exercised rather than always hitting fresh slots.
  function _ladderMaterial(uint256 bucket, uint16 ratio)
    internal pure returns (bytes32 fullHash, bytes32 partialRoot, HashLadderWitness memory w)
  {
    bytes32 fullSecret = keccak256(abi.encode(bucket, "full"));
    fullHash = HashLadder.hashFullSecret(fullSecret);
    w.fillRatio = ratio;
    w.fullSecret = fullSecret;
    if (ratio == type(uint16).max) {
      partialRoot = keccak256(abi.encode(bucket, "root"));
      return (fullHash, partialRoot, w);
    }
    for (uint8 i = 0; i < 4; i++) {
      bytes32 base = keccak256(abi.encode(bucket, "nib", i));
      w.reveals[i] = HashLadder.revealForNibble(base, HashLadder.nibbleAt(ratio, i));
    }
    partialRoot = HashLadder.partialRootFromReveals(ratio, w.reveals);
    return (fullHash, partialRoot, w);
  }

  // ═══════════════════════════ actions ═══════════════════════════

  /// @notice Opens a 50s/70s (asymmetric) dispute so Source windows become
  ///         reachable and window side-selection becomes observable.
  function openDispute(uint256 fromSeed, uint256 cpSeed, uint256 seedNoise) external {
    (uint256 from, uint256 cp) = _distinct(fromSeed, cpSeed);
    _openDispute(from, cp, seedNoise);
  }

  function _openDispute(uint256 from, uint256 cp, uint256 seedNoise) internal returns (bool) {
    bytes32 me = entityOf[from];
    bytes32 other = entityOf[cp];
    if (_disputeHash(me, other) != bytes32(0)) return false;

    bytes32 watchSeed = keccak256(abi.encodePacked("hl", seedNoise));
    ProofBody memory pb;
    pb.watchSeed = watchSeed;
    pb.leftResponseSeconds = LEFT_RESPONSE_SECONDS;
    pb.rightResponseSeconds = RIGHT_RESPONSE_SECONDS;
    pb.offdeltas = new Int512[](1);
    pb.tokenIds = new uint256[](1);
    pb.tokenIds[0] = 1;
    pb.transformers = new TransformerClause[](0);
    bytes32 pbHash = keccak256(abi.encode(pb));

    bytes memory key = XlnHanko.accountKey(me, other);
    uint256 nonce = _accountNonce(me, other) + 1;
    bool proposerIsLeft = other < me;
    bytes32 h = XlnHanko.disputeProofHash(address(dep), key, nonce, proposerIsLeft, pbHash, watchSeed);

    Batch memory b = XlnHanko.emptyBatch();
    b.disputeStarts = new InitialDisputeProof[](1);
    b.disputeStarts[0] = InitialDisputeProof({
      counterentity: other,
      nonce: nonce,
      proposerIsLeft: proposerIsLeft,
      proofbodyHash: pbHash,
      initialProofbody: pb,
      watchSeed: watchSeed,
      sig: _hanko(cp, h),
      starterInitialArguments: "",
      starterCounterArguments: "",
      starterCounterProofCommitment: bytes32(0)
    });

    if (_submit(from, b)) {
      disputes[pairIndex(from, cp)] = DisputeGhost({
        active: true,
        starter: from,
        counter: cp,
        leftActor: me < other ? from : cp,
        rightActor: me < other ? cp : from,
        startedByLeft: me < other,
        proposerIsLeft: proposerIsLeft,
        startTimestamp: vm.getBlockTimestamp(),
        nonce: nonce,
        proofbodyHash: pbHash,
        watchSeed: watchSeed
      });
      disputesStarted++;
      return true;
    }
    return false;
  }

  /// @notice C4-hardening A5: finalizes a live dispute through the REAL
  ///         processBatch finalize path (pull-free body, so the non-starter
  ///         may accept immediately and the starter only after the timeout).
  ///         After a close, a first Source write must hit the E12 branch.
  function closeDispute(uint256 pairSeed, uint256 bySeed) external {
    uint256 pi = pairSeed % PAIRS;
    if (!disputes[pi].active) {
      for (uint256 k = 0; k < PAIRS; k++) {
        uint256 cand = (pi + k) % PAIRS;
        if (disputes[cand].active) {
          pi = cand;
          break;
        }
      }
    }
    DisputeGhost memory g = disputes[pi];
    if (!g.active || g.startTimestamp == 0) return;
    if (_disputeHash(entityOf[g.leftActor], entityOf[g.rightActor]) == bytes32(0)) return;

    bool byStarter = bySeed % 2 == 0;
    uint256 caller = byStarter ? g.starter : g.counter;
    if (byStarter && vm.getBlockTimestamp() < g.startTimestamp + DISPUTE_WINDOW_SECONDS) {
      vm.warp(g.startTimestamp + DISPUTE_WINDOW_SECONDS);
    }

    ProofBody memory pb;
    pb.watchSeed = g.watchSeed;
    pb.leftResponseSeconds = LEFT_RESPONSE_SECONDS;
    pb.rightResponseSeconds = RIGHT_RESPONSE_SECONDS;
    pb.offdeltas = new Int512[](1);
    pb.tokenIds = new uint256[](1);
    pb.tokenIds[0] = 1;
    pb.transformers = new TransformerClause[](0);

    bytes32 otherE = entityOf[byStarter ? g.counter : g.starter];
    Batch memory b = XlnHanko.emptyBatch();
    b.disputeFinalizations = new FinalDisputeProof[](1);
    b.disputeFinalizations[0] = FinalDisputeProof({
      counterentity: otherE,
      initialNonce: g.nonce,
      finalNonce: g.nonce,
      proposerIsLeft: g.proposerIsLeft,
      initialProofbodyHash: g.proofbodyHash,
      finalProofbody: pb,
      starterArguments: "",
      otherArguments: "",
      sig: "",
      startedByLeft: g.startedByLeft,
      cooperative: false
    });

    if (_submit(caller, b)) {
      disputes[pi].active = false;
      disputesClosed++;
    }
  }

  /// @notice The core action: one hash-ladder registration through
  ///         the canonical Source/Target port, ghost-checked against ordered-slot rules.
  function registerReveal(
    uint256 fromSeed,
    uint256 cpSeed,
    uint256 roleSeed,
    uint256 ratioSeed,
    uint256 bucketSeed,
    uint256 warpSeed
  ) external {
    (uint256 from, uint256 cp) = _distinct(fromSeed, cpSeed);
    // 2 of 3 picks are Source so its window/sticky rules dominate the run.
    bool targetRole = roleSeed % 3 == 0;
    uint16 ratio = uint16(bound(uint256(ratioSeed), 1, type(uint16).max));
    uint256 bucket = bucketSeed % 4;

    // Exercise arbitrary dispute order and publication times without clamping
    // to a response window. Signed Pull deadlines govern settlement elsewhere.
    if (!targetRole && warpSeed % 2 == 0 && _disputeHash(entityOf[from], entityOf[cp]) == bytes32(0)) {
      _openDispute(from, cp, warpSeed);
    }
    bool disputeLive = _disputeHash(entityOf[from], entityOf[cp]) != bytes32(0);
    if (warpSeed % 3 == 0) vm.warp(vm.getBlockTimestamp() + bound(warpSeed, 1, 120));

    (bytes32 fullHash, bytes32 partialRoot, HashLadderWitness memory w) =
      _ladderMaterial(bucket, ratio);
    bytes32 ladder = keccak256(abi.encodePacked(fullHash, partialRoot));

    // C4-hardening A5: occasionally corrupt the witness (declared fillRatio
    // does not match the reveals) so the E9 forgery branch executes. The
    // registration must be rejected; acceptance is an oracle violation.
    bool corruptWitness = ratio != type(uint16).max && bucketSeed % 7 == 6;
    if (corruptWitness) {
      w.fillRatio = ratio == 1 ? 2 : 1;
      invalidWitnessAttempts++;
    }

    Batch memory b = XlnHanko.emptyBatch();
    b.hashLadderRegistrations = new HashLadderRegistration[](1);
    b.hashLadderRegistrations[0] = HashLadderRegistration({
      counterpartyEntity: entityOf[cp],
      targetRole: targetRole,
      fullHash: fullHash,
      partialRoot: partialRoot,
      witness: w
    });

    (bool found, uint256 idx) = _findSlot(from, cp, ladder, targetRole);
    if (!targetRole && !disputeLive && !found) closedDisputeSourceAttempts++;

    if (_submitReveal(from, b)) {
      if (corruptWitness) {
        invalidWitnessAccepted++;
        return;
      }
      registrationsAccepted++;
      if (targetRole) {
        targetWrites++;
        if (found && ratio != slots[idx].ratio) targetConflictingRetryAccepted++;
      } else {
        sourceWrites++;
        if (found && ratio != slots[idx].ratio) sourceConflictingRetryAccepted++;
      }
      // Ghost-apply the exact contract admission rules.
      if (!found) {
        slotIndex[_slotKeyHash(from, cp, ladder, targetRole)] = slots.length + 1;
        slots.push(SlotKey({
          writer: from,
          counterparty: cp,
          ladder: ladder,
          targetRole: targetRole,
          ratio: ratio,
          revealedAt: vm.getBlockTimestamp()
        }));
      }
      // Either role exact retry: ghost evidence stays sticky.
    } else {
      registrationsRejected++;
      if (!found && !corruptWitness) validFirstWriteRejected++;
    }
  }

  /// @notice Warps into the owner window of a live dispute (mid-window), so
  ///          legal first-Source writes are reachable without relying on a
  ///          lucky selector/time alignment.
  function advanceToWindow(uint256 pairSeed) external {
    uint256 startAt = pairSeed % PAIRS;
    for (uint256 k = 0; k < PAIRS; k++) {
      uint256 pi = (startAt + k) % PAIRS;
      DisputeGhost memory g = disputes[pi];
      if (!g.active) continue;
      if (_disputeHash(entityOf[g.leftActor], entityOf[g.rightActor]) == bytes32(0)) continue;
      uint256 mid = g.startTimestamp + LEFT_RESPONSE_SECONDS / 2;
      if (vm.getBlockTimestamp() >= mid) return; // window gone or mid passed
      vm.warp(mid);
      return;
    }
  }

  /// @notice Warps past every live dispute timeout so finalize-adjacent
  ///         orderings (late writes) are reachable.
  function advance(uint256 blocks_, uint256 secs) external {
    blocks_ = bound(blocks_, 1, 200);
    secs = bound(secs, 1, 2000);
    vm.roll(vm.getBlockNumber() + blocks_);
    vm.warp(vm.getBlockTimestamp() + secs);
  }

  // ═══════════════════════════ verification ═══════════════════════════

  /// @dev Role-side assertion (audit A5): every live dispute stored the
  ///      signed asymmetric windows on the CORRECT AccountInfo fields —
  ///      leftResponseSeconds=50 on the left entity's side, 70 on the right.
  ///      A storage-side swap fires this check even when it would be
  ///      invisible under symmetric windows.
  function checkWindowSides() external view returns (uint256 violations) {
    for (uint256 pi = 0; pi < PAIRS; pi++) {
      DisputeGhost memory g = disputes[pi];
      if (!g.active) continue;
      if (_disputeHash(entityOf[g.leftActor], entityOf[g.rightActor]) == bytes32(0)) continue;
      (, , , , uint32 lrs, uint32 rrs, , , , , , , , , ) =
        dep._accounts(XlnHanko.accountKey(entityOf[g.leftActor], entityOf[g.rightActor]));
      if (lrs != LEFT_RESPONSE_SECONDS || rrs != RIGHT_RESPONSE_SECONDS) violations++;
    }
  }

  /// @dev Recomputes chain state for every ghost slot and its REVERSED pair.
  ///      Pure computation: the invariant functions assert on the result.
  function checkOrderedPairs() external view returns (uint256 violations) {
    for (uint256 i = 0; i < slots.length; i++) {
      SlotKey memory s = slots[i];
      (uint16 ratio, uint256 revealedAt) =
        dep.getHashLadderReveal(entityOf[s.writer], entityOf[s.counterparty], s.ladder, s.targetRole);
      if (ratio != s.ratio || revealedAt != s.revealedAt) violations++;

      (bool rfound, uint256 ridx) = _findSlot(s.counterparty, s.writer, s.ladder, s.targetRole);
      (uint16 rratio, uint256 rrevealedAt) =
        dep.getHashLadderReveal(entityOf[s.counterparty], entityOf[s.writer], s.ladder, s.targetRole);
      if (rfound) {
        if (rratio != slots[ridx].ratio || rrevealedAt != slots[ridx].revealedAt) violations++;
      } else {
        // The reverse participant never wrote this slot: it must read empty.
        if (rratio != 0 || rrevealedAt != 0) violations++;
      }
    }
  }
}
