// SPDX-License-Identifier: UNLICENSED
pragma solidity ^0.8.24;

import {ECDSA} from "@openzeppelin/contracts/utils/cryptography/ECDSA.sol";
import {MessageHashUtils} from "@openzeppelin/contracts/utils/cryptography/MessageHashUtils.sol";
import {Checkpoints} from "@openzeppelin/contracts/utils/structs/Checkpoints.sol";
import {EntityRegistry} from "../EntityRegistry.sol";

/// @notice XLNC only. A current Foundation Hanko expresses a Board vote.
/// A C majority elects that Board through EntityRegistry. It cannot directly
/// turn a settlement, token transfer or signer change into a new QBFT set.
contract XLNCGovernance {
  using Checkpoints for Checkpoints.Trace208;

  uint256 public constant GAS_INTERVAL = 525_600;
  uint256 public constant NOTICE_BLOCKS = 5_760; // 48 h at 30 seconds per block
  uint256 public constant MAX_SEATS = 31;
  bytes32 private constant FOUNDATION = bytes32(uint256(1));

  struct Seat {
    address operator; // independent offline approval key
    address validator; // QBFT server key, no administrative power
  }

  struct Proposal {
    bytes32 digest;
    uint256 boardEpoch;
    uint256 afterBlock;
    uint256 expires;
  }

  struct Publication {
    uint64 sequence;
    bytes32 manifestSha256;
    uint64 publishedHeight;
    uint64 publishedAt;
    bool cancelled;
  }

  EntityRegistry public immutable registry;
  Seat[] public seats;
  Proposal public pending;
  Publication public release;
  uint256 public proposalNonce;
  uint256 public setEpoch;
  Checkpoints.Trace208 private limits;

  error BadVote();
  error BadWindow();
  error BadSet();
  error BadRelease();
  error BadLimit();
  error BadApproval();

  event Proposed(bytes32 indexed digest, uint256 afterBlock, uint256 expires, Seat[] seats);
  event Withdrawn(bytes32 indexed digest);
  event Activated(uint256 indexed epoch, bytes32 indexed digest);
  event LimitVoted(uint48 indexed childHeight, uint208 gasLimit);
  event Published(uint64 indexed sequence, bytes32 indexed manifestSha256);
  event Cancelled(uint64 indexed sequence);

  constructor(EntityRegistry registry_, address operator, address validator) {
    if (address(registry_).code.length == 0 || operator == address(0) ||
        validator == address(0) || validator == operator) revert BadSet();
    registry = registry_;
    seats.push(Seat(operator, validator));
    limits.push(0, 10_000_000);
  }

  /// @dev Besu reads the set in the parent state. Only an old-set
  /// finalized activation transaction changes the result for the child.
  function getValidators() external view returns (address[] memory result) {
    result = new address[](seats.length);
    for (uint256 i; i < result.length; ++i) result[i] = seats[i].validator;
  }

  function _digest(bytes4 action, bytes32 body, uint256 expires) private view returns (bytes32) {
    return keccak256(abi.encode(
      block.chainid, address(this), address(registry), registry.boardEpochs(FOUNDATION), action, body, expires
    ));
  }

  function _vote(bytes32 digest, uint256 expires, bytes calldata hanko) private view {
    if (expires < block.timestamp || expires > block.timestamp + 7 days) revert BadWindow();
    (bytes32 signer, bool valid) = registry.verifyCurrentHankoSignature(hanko, digest);
    if (!valid || signer != FOUNDATION) revert BadVote();
  }

  function proposalHash(Seat[] calldata next, uint256 expires) public view returns (bytes32) {
    return _digest(this.propose.selector, keccak256(abi.encode(proposalNonce + 1, setEpoch, next)), expires);
  }

  function propose(Seat[] calldata next, uint256 expires, bytes calldata hanko) external {
    uint256 boardEpoch = registry.boardEpochs(FOUNDATION);
    if (pending.digest != 0 && pending.boardEpoch == boardEpoch && block.timestamp <= pending.expires)
      revert BadWindow();
    // Notice takes at least two days. A fresh challenge needs a later block.
    if (expires < block.timestamp + 3 days) revert BadWindow();
    _validateSeats(next);
    bytes32 digest = proposalHash(next, expires);
    _vote(digest, expires, hanko);
    ++proposalNonce;
    pending = Proposal(digest, boardEpoch, block.number + NOTICE_BLOCKS, expires);
    emit Proposed(digest, pending.afterBlock, expires, next);
  }

  function withdrawHash(uint256 expires) public view returns (bytes32) {
    return _digest(this.withdraw.selector, pending.digest, expires);
  }

  function withdraw(uint256 expires, bytes calldata hanko) external {
    if (pending.digest == 0) revert BadWindow();
    _vote(withdrawHash(expires), expires, hanko);
    emit Withdrawn(pending.digest);
    delete pending;
  }

  function _validateSeats(Seat[] calldata next) private view {
    if (next.length < 4 || next.length > MAX_SEATS) revert BadSet();
    uint256 retained;
    address last;
    for (uint256 i; i < next.length; ++i) {
      Seat calldata s = next[i];
      if (s.operator == address(0) || s.validator <= last || s.operator == s.validator) revert BadSet();
      last = s.validator;
      for (uint256 j; j < i; ++j) {
        if (s.operator == next[j].operator || s.operator == next[j].validator ||
            s.validator == next[j].operator) revert BadSet();
      }
      for (uint256 j; j < seats.length; ++j) {
        Seat storage old = seats[j];
        if (s.operator == old.validator || s.validator == old.operator) revert BadSet();
        if (s.operator == old.operator && s.validator == old.validator) ++retained;
      }
    }
    if (retained < _quorum() || (retained == next.length && retained == seats.length)) revert BadSet();
  }

  function _quorum() private view returns (uint256) {
    return (2 * seats.length + 2) / 3;
  }

  /// @dev Both roles sign separate EIP-191 challenges referencing one recent
  /// finalized block. This proves key possession, not independent hosting.
  function challenge(uint256 height, bool server) public view returns (bytes32) {
    if (
      pending.digest == 0 ||
      pending.boardEpoch != registry.boardEpochs(FOUNDATION) ||
      block.timestamp > pending.expires ||
      height < pending.afterBlock
    ) revert BadWindow();
    if (height == 0 || height >= block.number || block.number - height > 32) revert BadWindow();
    return keccak256(abi.encode(pending.digest, height, blockhash(height), server));
  }

  function activate(
    Seat[] calldata next,
    uint256 height,
    bytes[] calldata approvals,
    bytes[] calldata ready
  ) external {
    Proposal memory p = pending;
    if (p.digest == 0 || block.number < p.afterBlock || block.timestamp > p.expires ||
        p.boardEpoch != registry.boardEpochs(FOUNDATION) || height < p.afterBlock) revert BadWindow();
    bytes32 body = keccak256(abi.encode(proposalNonce, setEpoch, next));
    if (p.digest != _digest(this.propose.selector, body, p.expires)) revert BadSet();
    _confirmHandover(next, height, approvals, ready);
    delete pending;
    delete seats;
    for (uint256 i; i < next.length; ++i) seats.push(next[i]);
    emit Activated(++setEpoch, p.digest);
  }

  function _confirmHandover(
    Seat[] calldata next, uint256 height, bytes[] calldata approvals, bytes[] calldata ready
  ) private view {
    uint256 count = _quorum();
    if (approvals.length < count || ready.length != next.length) revert BadApproval();
    bytes32 vote = MessageHashUtils.toEthSignedMessageHash(challenge(height, false));
    uint256 index;
    for (uint256 i; i < count; ++i) {
      address signer = ECDSA.recover(vote, approvals[i]);
      while (index < seats.length && seats[index].operator != signer) ++index;
      if (index == seats.length) revert BadApproval();
      ++index; // existing seats in order, no double-counting
    }
    bytes32 proof = MessageHashUtils.toEthSignedMessageHash(challenge(height, true));
    for (uint256 i; i < ready.length; ++i) {
      // Each added or changed pair needs its operator's own consent in next-set order.
      bool incumbent;
      for (uint256 j; j < seats.length; ++j) {
        if (next[i].operator == seats[j].operator && next[i].validator == seats[j].validator) {
          incumbent = true;
          break;
        }
      }
      if (!incumbent) {
        if (count >= approvals.length || ECDSA.recover(vote, approvals[count]) != next[i].operator)
          revert BadApproval();
        ++count;
      }
      if (ECDSA.recover(proof, ready[i]) != next[i].validator) revert BadApproval();
    }
    if (count != approvals.length) revert BadApproval();
  }

  function gasLimitAt(uint256 childHeight) public view returns (uint256) {
    if (childHeight > type(uint48).max) revert BadLimit();
    return limits.upperLookupRecent(uint48(childHeight));
  }

  function gasVoteHash(uint48 height, uint208 limit, uint256 expires) public view returns (bytes32) {
    return _digest(this.voteGasLimit.selector, keccak256(abi.encode(height, limit)), expires);
  }

  function voteGasLimit(uint48 height, uint208 limit, uint256 expires, bytes calldata hanko) external {
    uint256 current = gasLimitAt(block.number);
    if (height != (block.number / GAS_INTERVAL + 1) * GAS_INTERVAL || height < block.number + NOTICE_BLOCKS ||
        limit <= current || limit > current * 105 / 100 || limit % 2 != 0 ||
        gasLimitAt(height) != current) revert BadLimit();
    _vote(gasVoteHash(height, limit, expires), expires, hanko);
    limits.push(height, limit);
    emit LimitVoted(height, limit);
  }

  function publicationHash(bytes32 sha256Digest, uint256 expires) public view returns (bytes32) {
    return _digest(this.publish.selector, keccak256(abi.encode(release.sequence + 1, sha256Digest)), expires);
  }

  /// @notice Anchors bytes for local review. No on-chain execution or automatic activation.
  function publish(bytes32 sha256Digest, uint256 expires, bytes calldata hanko) external {
    if (sha256Digest == 0) revert BadRelease();
    _vote(publicationHash(sha256Digest, expires), expires, hanko);
    release = Publication(release.sequence + 1, sha256Digest, uint64(block.number), uint64(block.timestamp), false);
    emit Published(release.sequence, sha256Digest);
  }

  function cancellationHash(uint256 expires) public view returns (bytes32) {
    return _digest(this.cancel.selector, keccak256(abi.encode(release.sequence, release.manifestSha256)), expires);
  }

  function cancel(uint256 expires, bytes calldata hanko) external {
    if (release.sequence == 0 || release.cancelled) revert BadRelease();
    _vote(cancellationHash(expires), expires, hanko);
    release.cancelled = true;
    emit Cancelled(release.sequence);
  }
}
