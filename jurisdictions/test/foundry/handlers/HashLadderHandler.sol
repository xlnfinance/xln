// SPDX-License-Identifier: UNLICENSED
pragma solidity ^0.8.24;

import {CommonBase} from "forge-std/Base.sol";
import {StdCheats} from "forge-std/StdCheats.sol";
import {StdUtils} from "forge-std/StdUtils.sol";
import "../../../solidity/Depository.sol";
import "../../../solidity/HashLadder.sol";
import "../../../solidity/Types.sol";
import {XlnHanko} from "../helpers/XlnHanko.sol";

/// @notice Stateful handler for HashLadder.invariants.t.sol.
///
/// Drives both real reveal paths, the permissionless
/// Depository.registerHashLadderReveal and processBatch().hashLadderRegistrations,
/// and ghosts the registry slots (ladderHash).
///
/// Doc invariants under test (docs/hashladder-registry-spec.md):
/// - MAX WINS: a slot holds the highest ratio anyone proved. Writers, order,
///   retries and disputes cannot lower it, and no deadline ends it.
/// - LOWER IS INERT: a lower-or-equal reveal is a no-op through both paths.
/// - SNAPSHOT: hashLadderReveals(ladder, latest) reads 0 when the last raise
///   came after `latest`; an earlier ratio is never resurrected.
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

  // ── slot ghost book ──
  struct Slot {
    bytes32 ladder; // keccak(fullHash, partialRoot)
    uint16 partialRatio; // single-shot partial ratio (0 if none)
    uint256 partialRaisedAt;
    uint256 partialRaisedInBlock;
    uint256 fullRaisedAt;
    uint256 fullRaisedInBlock;
  }
  Slot[] public slots;
  mapping(bytes32 => uint256) internal slotIndex; // ladder -> index+1

  // ── oracles ──
  uint256 public loweredSlots; // a write reduced a slot
  uint256 public staleWrites; // a lower-or-equal reveal changed a slot
  uint256 public validRejected; // valid evidence must be publishable at any time
  /// @dev C4-hardening A5: a registration with an invalid witness (reveals do
  ///      not hash to the declared ratio) was accepted — the E9 branch failed.
  uint256 public invalidWitnessAccepted;

  // coverage
  uint256 public raisedSlots;
  uint256 public keptSlots; // lower-or-equal ratio after a higher one
  uint256 public disputesStarted;
  uint256 public disputesClosed;
  uint256 public invalidWitnessAttempts;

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
    bytes memory encoded = abi.encode(batch);
    uint256 nonce = dep.entityNonces(entityOf[actor]) + 1;
    bytes32 h = XlnHanko.batchHash(dep.DOMAIN_SEPARATOR(), address(dep), entityOf[actor], encoded, nonce);
    try dep.processBatch(entityOf[actor], encoded, _hanko(actor, h), nonce) {
      return true;
    } catch {
      return false;
    }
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
    (, , , , , h, , , , , , , , , ) = dep._accounts(XlnHanko.accountKey(e1, e2));
  }

  function slotCount() external view returns (uint256) {
    return slots.length;
  }

  /// @dev Bucketed ladder material: one bucket is one ladder for every ratio, so
  ///      partial and full reveals of the same ladder meet in one slot.
  function ladderMaterial(uint256 bucket, uint16 ratio)
    public pure returns (bytes32 fullHash, bytes32 partialRoot, HashLadderWitness memory w)
  {
    w.fillRatio = ratio;
    bytes32[4] memory roots;
    for (uint8 i = 0; i < 4; i++) {
      bytes32 base = keccak256(abi.encode(bucket, "nib", i));
      roots[i] = HashLadder.rootFromBase(base);
      if (ratio != type(uint16).max) w.reveals[i] = HashLadder.revealForNibble(base, HashLadder.nibbleAt(ratio, i));
    }
    partialRoot = HashLadder.partialRootFromRoots(roots);
    bytes32 fullSecret = keccak256(abi.encode(bucket, "full"));
    fullHash = HashLadder.hashFullSecret(fullSecret);
    if (ratio == type(uint16).max) w.fullSecret = fullSecret;
  }

  function ladderOf(uint256 bucket) public pure returns (bytes32) {
    (bytes32 fullHash, bytes32 partialRoot, ) = ladderMaterial(bucket, 1);
    return keccak256(abi.encodePacked(fullHash, partialRoot));
  }

  // ═══════════════════════════ actions ═══════════════════════════

  /// @notice Opens a 50s/70s (asymmetric) dispute so window side-selection
  ///         becomes observable.
  function openDispute(uint256 fromSeed, uint256 cpSeed, uint256 seedNoise) external {
    (uint256 from, uint256 cp) = _distinct(fromSeed, cpSeed);
    bytes32 me = entityOf[from];
    bytes32 other = entityOf[cp];
    if (_disputeHash(me, other) != bytes32(0)) return;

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
      starterCounterProofbodyHash: bytes32(0)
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
    }
  }

  /// @notice C4-hardening A5: finalizes a live dispute through the REAL
  ///         processBatch finalize path (pull-free body, so the non-starter
  ///         may accept immediately and the starter only after the timeout).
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

  /// @notice The core action: one reveal by any writer through either real path,
  ///         ghost-checked against "highest ratio wins".
  function registerReveal(
    uint256 writerSeed,
    uint256 ratioSeed,
    uint256 bucketSeed,
    bool standalone
  ) external {
    uint16 ratio = uint16(bound(ratioSeed, 1, type(uint16).max));
    // C4-hardening A5: occasionally corrupt the witness (declared fillRatio
    // does not match the reveals) so the E9 forgery branch executes.
    bool corrupt = ratio != type(uint16).max && ratioSeed % 7 == 6;
    writeReveal(_actor(writerSeed), ratio, bucketSeed % 4, standalone, corrupt);
  }

  function writeReveal(
    uint256 writer, uint16 ratio, uint256 bucket, bool standalone, bool corrupt
  ) public {
    HashLadderRegistration memory reg;
    (reg.fullHash, reg.partialRoot, reg.witness) = ladderMaterial(bucket, ratio);
    if (corrupt) reg.witness.fillRatio = ratio == 1 ? 2 : 1;

    bytes32 ladder = keccak256(abi.encodePacked(reg.fullHash, reg.partialRoot));
    uint16 beforeRatio = dep.hashLadderReveals(ladder, type(uint256).max);
    bool ok = standalone ? _writeStandalone(writer, reg) : _writeBatch(writer, reg);
    uint16 afterRatio = dep.hashLadderReveals(ladder, type(uint256).max);
    if (afterRatio < beforeRatio) loweredSlots++;

    if (corrupt) {
      invalidWitnessAttempts++;
      if (ok || afterRatio != beforeRatio) invalidWitnessAccepted++;
      return;
    }
    if (!ok) {
      validRejected++;
      return;
    }
    if (slotIndex[ladder] == 0) {
      slots.push(Slot({
        ladder: ladder,
        partialRatio: 0,
        partialRaisedAt: 0,
        partialRaisedInBlock: 0,
        fullRaisedAt: 0,
        fullRaisedInBlock: 0
      }));
      slotIndex[ladder] = slots.length;
    }
    Slot storage slot = slots[slotIndex[ladder] - 1];
    if (ratio == type(uint16).max) {
      if (slot.fullRaisedAt == 0) {
        slot.fullRaisedAt = vm.getBlockTimestamp();
        slot.fullRaisedInBlock = vm.getBlockNumber();
        raisedSlots++;
      } else {
        keptSlots++;
        if (afterRatio != beforeRatio) staleWrites++;
      }
    } else if (ratio > slot.partialRatio && slot.fullRaisedAt == 0) {
      slot.partialRatio = ratio;
      slot.partialRaisedAt = vm.getBlockTimestamp();
      slot.partialRaisedInBlock = vm.getBlockNumber();
      raisedSlots++;
    } else {
      keptSlots++;
      if (afterRatio != beforeRatio) staleWrites++;
    }
  }

  /// @dev The caller is a plain account: no Entity, Hanko or nonce is involved.
  function _writeStandalone(uint256 writer, HashLadderRegistration memory reg) internal returns (bool) {
    vm.prank(vm.addr(pk[writer]));
    try dep.registerHashLadderReveal(reg) {
      return true;
    } catch {
      return false;
    }
  }

  function _writeBatch(uint256 writer, HashLadderRegistration memory reg) internal returns (bool) {
    Batch memory b = XlnHanko.emptyBatch();
    b.hashLadderRegistrations = new HashLadderRegistration[](1);
    b.hashLadderRegistrations[0] = reg;
    return _submit(writer, b);
  }

  /// @notice Warps past dispute timeouts, so raises land in later blocks and
  ///         snapshots taken before them are exercised.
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
      (, , , uint32 lrs, uint32 rrs, , , , , , , , , , ) =
        dep._accounts(XlnHanko.accountKey(entityOf[g.leftActor], entityOf[g.rightActor]));
      if (lrs != LEFT_RESPONSE_SECONDS || rrs != RIGHT_RESPONSE_SECONDS) violations++;
    }
  }

  /// @dev Every tracked slot tracks independent partial (single-shot) and full
  ///      (0xFFFF) channels matching Depository.hashLadderReveals/RevealBlock.
  function checkSlots() external view returns (uint256 violations) {
    for (uint256 i = 0; i < slots.length; i++) {
      Slot storage s = slots[i];
      uint16 maxRatio = s.fullRaisedAt != 0 ? type(uint16).max : s.partialRatio;
      if (dep.hashLadderReveals(s.ladder, type(uint256).max) != maxRatio) violations++;
      if (s.fullRaisedAt != 0) {
        if (dep.hashLadderReveals(s.ladder, s.fullRaisedAt) != type(uint16).max) violations++;
        if (s.partialRaisedAt != 0 && s.partialRaisedAt < s.fullRaisedAt) {
          if (dep.hashLadderReveals(s.ladder, s.fullRaisedAt - 1) != s.partialRatio) violations++;
        } else if (s.fullRaisedAt > 0 && s.partialRaisedAt == 0) {
          if (dep.hashLadderReveals(s.ladder, s.fullRaisedAt - 1) != 0) violations++;
        }
      }
      if (s.partialRaisedAt != 0) {
        uint16 expectedAtPartial =
          (s.fullRaisedAt != 0 && s.fullRaisedAt <= s.partialRaisedAt) ? type(uint16).max : s.partialRatio;
        if (dep.hashLadderReveals(s.ladder, s.partialRaisedAt) != expectedAtPartial) violations++;
        if (s.partialRaisedAt > 0 && dep.hashLadderReveals(s.ladder, s.partialRaisedAt - 1) != 0) violations++;
      }
      uint256 expectedBlock = s.fullRaisedInBlock != 0 ? s.fullRaisedInBlock : s.partialRaisedInBlock;
      if (dep.hashLadderRevealBlock(s.ladder) != expectedBlock) violations++;
    }
  }
}
