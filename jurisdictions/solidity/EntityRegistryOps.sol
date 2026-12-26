// SPDX-License-Identifier: UNLICENSED
pragma solidity ^0.8.24;

import {Checkpoints} from "@openzeppelin/contracts/utils/structs/Checkpoints.sol";
import "./EntityTypes.sol";
import "./HankoEncoding.sol";
import "./HankoVerifier.sol";
import "./interfaces/IEntityShareDepository.sol";

/// @notice Linked governance validation and checkpointed voting logic for EntityRegistry.
/// @dev Executes via DELEGATECALL in EntityRegistry's storage context and keeps
///      EntityRegistry comfortably below the EIP-170 runtime cap (24,076 B).
///      Deliberately carries ZERO library link references: signature verification
///      stays inside EntityRegistry so HankoVerifier consumers remain auditable
///      in one contract and deployment graphs stay acyclic.
library EntityRegistryOps {
  using Checkpoints for Checkpoints.Trace208;

  error InvalidBoard();
  error ShareDepositoryRequired();
  error EntityDoesNotExist();
  error MissingShareSupport();
  error TooManyShareSupporters();
  error InvalidShareSupportSignature();
  error TreasuryCannotVote();
  error DuplicateShareSupporter();
  error ShareSupportersNotSorted();
  error ShareSupporterHasNoShares();
  error InsufficientShareSupport();
  error NoCirculatingShares();
  error InvalidFoundationDelay();
  error InvalidAuthorityAuthorization();
  error ShareDepositoryBindingInvalid();
  error ShareDepositoryAlreadyBound();
  error ShareDepositoryLimit();
  error BoardGracePeriodActive();
  error DividendAuthorityDisabled();
  error FoundationAuthorityDisabled();
  error ControlShareReleasePending();
  error NoPendingControlShareRelease();
  error ControlShareReleaseDelayNotMet();
  error NoProposedBoard();
  error CancellationPriority();
  error BoardProposalPriority();

  event ControlReserveTokenSynced(bytes32 indexed entityId, address indexed depository, uint256 internalTokenId);
  event BoardActivated(
    bytes32 indexed entityId,
    bytes32 previousBoardHash,
    bytes32 newBoardHash,
    uint256 previousBoardValidUntil,
    uint256 boardEpoch,
    bytes encodedBoard
  );
  event ProposalCancelled(
    bytes32 indexed entityId,
    bytes32 indexed proposedBoardHash,
    ProposerType proposedBy,
    ProposerType cancelledBy,
    uint256 proposalNonce
  );
  event ShareDepositoryBound(address indexed depository);
  event ExternalTokenListed(
    address indexed depository,
    uint8 tokenType,
    address indexed contractAddress,
    uint256 externalTokenId,
    uint256 tokenId
  );
  event FoundationDelayExtended(bytes32 indexed entityId, uint32 previousDelay, uint32 newDelay);
  event ControlShareReleaseQueued(
    bytes32 indexed entityId,
    address indexed recipient,
    bytes32 indexed beneficiaryEntity,
    uint256 actionNonce,
    uint256 activateAt,
    uint256 controlAmount,
    uint256 dividendAmount,
    string purpose
  );
  event ControlShareReleaseCancelled(
    bytes32 indexed entityId,
    uint256 actionNonce,
    bytes32 digest
  );
  event ControlSharesReleasedByControl(
    bytes32 indexed entityId,
    address indexed depository,
    bytes32 indexed beneficiaryEntity,
    uint256 controlActionNonce,
    bytes32 actionHash,
    uint256 controlAmount,
    uint256 dividendAmount,
    string purpose
  );
  event EntityRegistryActionExecuted(
    bytes32 indexed entityId,
    uint256 indexed actionNonce,
    bytes32 indexed actionHash,
    uint8 actionKind
  );
  event EntityRegistryActionCancelled(
    bytes32 indexed entityId,
    uint256 indexed actionNonce,
    bytes32 indexed cancelledActionHash,
    uint8 cancelledActionKind,
    bytes32 cancelHash
  );
  event EntityRegistered(bytes32 indexed entityId, uint256 indexed entityNumber, bytes32 boardHash);
  event GovernanceEnabled(bytes32 indexed entityId, uint256 controlTokenId, uint256 dividendTokenId);
  event ControlSharesReleased(
    bytes32 indexed entityId,
    address indexed depository,
    uint256 controlAmount,
    uint256 dividendAmount,
    string purpose
  );
  event BoardProposed(
    bytes32 indexed entityId,
    bytes32 indexed proposedBoardHash,
    ProposerType authority,
    uint256 proposalNonce,
    uint256 activateAt
  );

  uint256 internal constant TOTAL_CONTROL_SUPPLY = 100_000_000_000;
  uint256 internal constant TOTAL_DIVIDEND_SUPPLY = 100_000_000_000;
  uint256 internal constant BOARD_GRACE_PERIOD = 7 days;
  uint256 internal constant MAX_SHARE_SUPPORTERS = 256;
  uint256 internal constant MAX_VOTE_HUBS = 5;
  uint256 internal constant MAX_SHARE_DEPOSITORIES = 8;
  // HankoVerifier caps total (placeholders + signatures + claims) at 256; reserve 1 slot
  // for the root claim so a max-size board remains provable on chain.
  uint256 internal constant MAX_BOARD_MEMBERS = 255;
  uint32 internal constant MAX_BOARD_CHANGE_DELAY = 30 days;
  uint32 internal constant OPT_IN_FOUNDATION_DELAY = 60 days;
  bytes32 internal constant EXTEND_FOUNDATION_DELAY_DOMAIN = keccak256("XLN_ENTITY_PROVIDER_EXTEND_FOUNDATION_DELAY_V1");
  bytes32 internal constant CONTROL_RELEASE_SHARES_DOMAIN = keccak256("XLN_ENTITY_PROVIDER_CONTROL_RELEASE_SHARES_V1");
  bytes32 internal constant HUB_COLLATERAL_VOTE_DOMAIN = keccak256("XLN_HUB_COLLATERAL_VOTE_V1");
  bytes32 internal constant BOARD_PROPOSAL_DOMAIN = keccak256("XLN_ENTITY_PROVIDER_BOARD_PROPOSAL_V1");
  bytes32 internal constant BOARD_PROPOSAL_CANCEL_DOMAIN = keccak256("XLN_ENTITY_PROVIDER_BOARD_PROPOSAL_CANCEL_V1");
  bytes32 internal constant FOUNDATION_ACTION_DOMAIN = keccak256("XLN_ENTITY_PROVIDER_FOUNDATION_ACTION_V1");
  uint256 internal constant FOUNDATION_ENTITY = 1;

  /// @dev Keep OZ Checkpoints.Trace208 lookup bytecode out of EntityRegistry.
  ///      Writes stay in EntityRegistry so constructor minting never delegatecalls
  ///      an un-deployed library during preflightDeployGas.
  function lookupCheckpoint(Checkpoints.Trace208 storage trace, uint48 timestamp) external view returns (uint256) {
    return trace.upperLookupRecent(timestamp);
  }

  /// @dev Validate Foundation delay ratchet and assemble digest in EntityRegistry's DELEGATECALL context.
  function prepareExtendFoundationDelay(
    Entity storage entity,
    mapping(bytes32 => uint256) storage boardEpochs,
    mapping(bytes32 => uint256) storage controlActionNonces,
    bytes32 entityId,
    uint32 newFoundationDelay
  ) external view returns (uint32 oldDelay, uint256 actionNonce, bytes32 digest) {
    if (entity.currentBoardHash == bytes32(0)) revert EntityDoesNotExist();
    oldDelay = entity.articles.foundationDelay;
    if (oldDelay == 0) {
      // Owner ruling: Foundation recovery is strictly opt-in AT BIRTH (0 = permanently sovereign).
      // Once 0 (at birth or after CONTROL renunciation), it can never be re-enabled.
      revert InvalidFoundationDelay();
    }
    if (newFoundationDelay != 0 && newFoundationDelay <= oldDelay) {
      revert InvalidFoundationDelay();
    }
    actionNonce = controlActionNonces[entityId] + 1;
    digest = keccak256(abi.encode(
      EXTEND_FOUNDATION_DELAY_DOMAIN,
      block.chainid,
      address(this),
      entityId,
      boardEpochs[entityId],
      newFoundationDelay,
      actionNonce
    ));
  }

  /// @dev Check hub attestation count/expiry bounds and build HUB_COLLATERAL_VOTE_DOMAIN digests.
  function prepareHubAttestationDigests(
    bytes32 targetEntityId,
    bytes32 digest,
    HubVoteAttestation[] calldata hubAttestations
  ) external view returns (bytes32[] memory hubDigests) {
    if (hubAttestations.length > MAX_VOTE_HUBS) revert TooManyShareSupporters();
    hubDigests = new bytes32[](hubAttestations.length);
    for (uint256 h = 0; h < hubAttestations.length; h++) {
      HubVoteAttestation calldata att = hubAttestations[h];
      if (att.expiresAt < block.timestamp || att.expiresAt > block.timestamp + 1 hours) {
        revert InvalidShareSupportSignature();
      }
      hubDigests[h] = keccak256(abi.encode(
        HUB_COLLATERAL_VOTE_DOMAIN,
        block.chainid,
        address(this),
        targetEntityId,
        digest,
        att.hubEntityId,
        att.expiresAt,
        keccak256(abi.encode(att.allocations))
      ));
    }
  }

  /// @dev Validate CONTROL share release rules and assemble CONTROL_RELEASE_SHARES_DOMAIN digest.
  function prepareControlShareRelease(
    mapping(address => bool) storage isApprovedDepository,
    Entity storage entity,
    mapping(bytes32 => uint256) storage boardEpochs,
    mapping(bytes32 => uint256) storage controlActionNonces,
    uint256 entityNumber,
    address recipient,
    bytes32 beneficiaryEntity,
    uint256 controlAmount,
    uint256 dividendAmount,
    string calldata purpose
  ) external view returns (uint256 actionNonce, bytes32 digest) {
    if (recipient == address(0) || !isApprovedDepository[recipient]) revert ShareDepositoryRequired();
    require(controlAmount > 0 || dividendAmount > 0, "Must release some tokens");
    bytes32 entityId = bytes32(entityNumber);
    if (entity.currentBoardHash == bytes32(0)) revert EntityDoesNotExist();
    if (beneficiaryEntity == bytes32(0) || beneficiaryEntity == entityId) revert InvalidAuthorityAuthorization();
    actionNonce = controlActionNonces[entityId] + 1;
    digest = keccak256(abi.encode(
      CONTROL_RELEASE_SHARES_DOMAIN,
      block.chainid,
      address(this),
      entityNumber,
      boardEpochs[entityId],
      recipient,
      beneficiaryEntity,
      controlAmount,
      dividendAmount,
      keccak256(bytes(purpose)),
      actionNonce
    ));
  }

  function _readUint256(address target, bytes memory request, uint256 gasLimit)
    private view returns (bool ok, uint256 value)
  {
    assembly ("memory-safe") {
      ok := staticcall(gasLimit, target, add(request, 0x20), mload(request), 0, 0x20)
      ok := and(ok, eq(returndatasize(), 0x20))
      value := mload(0)
    }
  }

  function _depositoryIdle(address depository) private view returns (bool) {
    (bool ok, uint256 status) = _readUint256(
      depository,
      abi.encodeCall(IEntityShareDepository._status, ()),
      gasleft()
    );
    return ok && status != 2;
  }

  function _reserveAt(address depository, bytes32 entityId, uint256 tokenId, uint48 snapshotTs)
    private view returns (bool, uint256)
  {
    return _readUint256(
      depository,
      abi.encodeCall(IEntityShareDepository.reserveBalanceAt, (entityId, tokenId, snapshotTs)),
      gasleft()
    );
  }

  function _collateralAt(
    address depository,
    bytes32 a,
    bytes32 b,
    uint256 tokenId,
    uint48 snapshotTs
  ) private view returns (bool, uint256) {
    return _readUint256(
      depository,
      abi.encodeCall(IEntityShareDepository.collateralBalanceAt, (a, b, tokenId, snapshotTs)),
      gasleft()
    );
  }

  function _containsSorted(bytes32[] memory sorted, bytes32 target) private pure returns (bool found, uint256 idx) {
    for (uint256 i = 0; i < sorted.length; i++) {
      if (sorted[i] == target) return (true, i);
      if (sorted[i] > target) return (false, 0);
    }
    return (false, 0);
  }

  function _hubPairIndex(uint256 a, uint256 b) private pure returns (uint256) {
    (uint256 lo, uint256 hi) = a < b ? (a, b) : (b, a);
    return (lo * (2 * MAX_VOTE_HUBS - lo - 1)) / 2 + (hi - lo - 1);
  }

  function _circulatingShares(uint256 supply, uint256 excluded) private pure returns (uint256) {
    if (excluded >= supply) revert NoCirculatingShares();
    return supply - excluded;
  }

  /// @dev HankoVerifier checks member/weight/threshold ranges at proof time but
  ///      not reachability; a board whose threshold exceeds the weight sum would
  ///      brick the entity. Every ingress (registration, proposal) decodes the
  ///      board here and keeps only its canonical encoding.
  function validatedBoard(
    mapping(bytes32 => uint32) storage boardChangeDelays,
    bytes memory encodedBoard,
    uint256 nextNumber
  ) internal returns (bytes32 boardHash, bytes memory canonicalBoard) {
    Board memory board = abi.decode(encodedBoard, (Board));
    _validateBoard(board, nextNumber);
    canonicalBoard = abi.encode(board);
    boardHash = keccak256(canonicalBoard);
    if (board.boardChangeDelay != 0) boardChangeDelays[boardHash] = board.boardChangeDelay;
  }

  /// @dev External DELEGATECALL entry for post-deployment runtime callers.
  ///      Keeps `_validateBoard` + `Board` ABI codec out of EntityRegistry's
  ///      runtime bytecode while `constructor` retains the internal call for
  ///      preflightDeployGas (where EntityRegistryOps is not deployed yet).
  function validatedBoardExternal(
    mapping(bytes32 => uint32) storage boardChangeDelays,
    bytes calldata encodedBoard,
    uint256 nextNumber
  ) external returns (bytes32 boardHash, bytes memory canonicalBoard) {
    return validatedBoard(boardChangeDelays, encodedBoard, nextNumber);
  }

  /// @dev Mirrors HankoVerifier's per-claim rules plus reachability:
  ///      1..255 members, equal array lengths, nonzero unique ids, weights in
  ///      1..65535, threshold in 1..65535, first member address-shaped.
  ///      HankoVerifier lets member 0 vote only as a direct key (EOA signature
  ///      or ERC-1271 contract), never through a nested entity claim.
  function _validateBoard(Board memory board, uint256 nextNumber) private view {
    uint256 members = board.entityIds.length;
    if (members == 0 || members > MAX_BOARD_MEMBERS || members != board.votingPowers.length) revert InvalidBoard();
    if (board.votingThreshold == 0) revert InvalidBoard();
    if (board.boardChangeDelay > MAX_BOARD_CHANGE_DELAY) revert InvalidBoard();
    uint256 first = uint256(board.entityIds[0]);
    if (first == 0 || first > type(uint160).max) revert InvalidBoard();
    uint256 total;
    uint256[MAX_HANKO_MEMBER_SIGNATURES] memory topContractPowers;
    for (uint256 i = 0; i < members; i++) {
      bytes32 id = board.entityIds[i];
      uint256 power = board.votingPowers[i];
      if (id == bytes32(0) || power == 0) revert InvalidBoard();
      for (uint256 j = 0; j < i; j++) {
        if (board.entityIds[j] == id) revert InvalidBoard();
      }
      uint256 raw = uint256(id);
      if (raw < (uint256(1) << 64) && raw >= nextNumber) revert InvalidBoard();
      if (i == 0 && raw < nextNumber) continue; // numbered entity at slot 0 cannot sign
      if (raw <= type(uint160).max && address(uint160(raw)).code.length > 0) {
        for (uint256 k = 0; k < topContractPowers.length; k++) {
          if (power > topContractPowers[k]) (power, topContractPowers[k]) = (topContractPowers[k], power);
        }
      } else {
        total += power;
      }
    }
    for (uint256 k = 0; k < topContractPowers.length; k++) {
      total += topContractPowers[k];
    }
    if (total < board.votingThreshold) revert InvalidBoard();
  }

  function _requireStackDepository(address depository) private view {
    if (depository.code.length == 0 || IEntityShareDepository(depository).entityRegistry() != address(this)) {
      revert ShareDepositoryBindingInvalid();
    }
  }

  function addShareDepository(
    address[] storage shareDepositories,
    mapping(address => bool) storage isApprovedDepository,
    address depository
  ) external {
    _requireStackDepository(depository);
    if (shareDepositories.length >= MAX_SHARE_DEPOSITORIES) revert ShareDepositoryLimit();
    if (isApprovedDepository[depository]) revert ShareDepositoryAlreadyBound();
    isApprovedDepository[depository] = true;
    shareDepositories.push(depository);
    emit ShareDepositoryBound(depository);
  }

  function queueBatchFee(address depository, uint16 tokenId, uint88 amount) external {
    _requireStackDepository(depository);
    IEntityShareDepository(depository).setBatchFee(tokenId, amount);
  }

  function registerExternalToken(
    mapping(address => bool) storage isApprovedDepository,
    mapping(bytes32 => mapping(address => uint256)) storage controlReserveTokenIds,
    mapping(bytes32 => mapping(address => uint256)) storage dividendReserveTokenIds,
    mapping(uint256 => mapping(address => Checkpoints.Trace208)) storage depositoryControlCheckpoints,
    address depository,
    uint8 tokenType,
    address contractAddress,
    uint256 externalTokenId,
    uint256 depControlBal
  ) external returns (uint256 tokenId) {
    _requireStackDepository(depository);
    tokenId = IEntityShareDepository(depository).registerExternalToken(tokenType, contractAddress, externalTokenId);
    if (
      tokenType == 2 &&
      contractAddress == address(this) &&
      isApprovedDepository[depository]
    ) {
      if ((externalTokenId >> 255) == 0) {
        _recordControlReserveToken(
          controlReserveTokenIds,
          depositoryControlCheckpoints,
          bytes32(externalTokenId),
          externalTokenId,
          depository,
          tokenId,
          depControlBal
        );
      } else {
        bytes32 targetEntityId = bytes32(
          externalTokenId & ~uint256(0x8000000000000000000000000000000000000000000000000000000000000000)
        );
        dividendReserveTokenIds[targetEntityId][depository] = tokenId;
      }
    }
    emit ExternalTokenListed(depository, tokenType, contractAddress, externalTokenId, tokenId);
  }

  function syncControlReserveToken(
    mapping(bytes32 => Entity) storage entities,
    mapping(bytes32 => mapping(address => uint256)) storage controlReserveTokenIds,
    mapping(bytes32 => mapping(address => uint256)) storage dividendReserveTokenIds,
    mapping(uint256 => mapping(address => Checkpoints.Trace208)) storage depositoryControlCheckpoints,
    uint256 nextNumber,
    bytes32 entityId,
    address depository,
    uint256 depControlBal
  ) external returns (uint256 internalTokenId) {
    uint256 entityNumber = uint256(entityId);
    if (entityNumber == 0 || entityNumber >= nextNumber || entities[entityId].currentBoardHash == bytes32(0)) {
      revert EntityDoesNotExist();
    }
    uint256 controlTokenId = entityNumber;
    uint256 dividendTokenId = entityNumber | (uint256(1) << 255);
    internalTokenId = IEntityShareDepository(depository).registerExternalToken(2, address(this), controlTokenId);
    dividendReserveTokenIds[entityId][depository] = IEntityShareDepository(depository)
      .registerExternalToken(2, address(this), dividendTokenId);
    _recordControlReserveToken(
      controlReserveTokenIds,
      depositoryControlCheckpoints,
      entityId,
      controlTokenId,
      depository,
      internalTokenId,
      depControlBal
    );
  }

  function _clearProposal(
    Entity storage entity,
    mapping(bytes32 => uint256) storage pendingProposalNonce,
    mapping(bytes32 => bytes) storage proposedBoards,
    bytes32 entityId
  ) private {
    entity.proposedBoardHash = bytes32(0);
    entity.activateAt = 0;
    delete pendingProposalNonce[entityId];
    delete proposedBoards[entityId];
  }

  function activateBoard(
    Entity storage entity,
    mapping(bytes32 => uint256) storage boardEpochs,
    mapping(bytes32 => uint256) storage pendingProposalNonce,
    mapping(bytes32 => bytes) storage proposedBoards,
    mapping(bytes32 => mapping(bytes32 => uint64)) storage retiredBoardValidUntil,
    bytes32 entityId
  ) external {
    if (entity.proposerType == ProposerType.DIVIDEND && entity.articles.dividendDelay == 0) {
      revert DividendAuthorityDisabled();
    } else if (entity.proposerType == ProposerType.FOUNDATION && entity.articles.foundationDelay == 0) {
      revert FoundationAuthorityDisabled();
    }
    if (
      block.timestamp < entity.previousBoardValidUntil2 &&
      entity.proposerType != ProposerType.CONTROL &&
      entity.proposerType != ProposerType.FOUNDATION
    ) revert BoardGracePeriodActive();
    bytes32 proposedBoardHash = entity.proposedBoardHash;
    bytes32 previousBoardHash = entity.currentBoardHash;
    uint256 previousBoardValidUntil = block.timestamp + BOARD_GRACE_PERIOD;
    if (entity.previousBoardHash2 != bytes32(0) && block.timestamp < entity.previousBoardValidUntil2) {
      retiredBoardValidUntil[entityId][entity.previousBoardHash2] = uint64(entity.previousBoardValidUntil2);
    }
    entity.previousBoardHash2 = entity.previousBoardHash;
    entity.previousBoardValidUntil2 = entity.previousBoardValidUntil;
    entity.previousBoardHash = previousBoardHash;
    entity.previousBoardValidUntil = previousBoardValidUntil;
    retiredBoardValidUntil[entityId][previousBoardHash] = uint64(previousBoardValidUntil);
    entity.currentBoardHash = proposedBoardHash;
    uint256 boardEpoch = ++boardEpochs[entityId];
    bytes memory encodedBoard = proposedBoards[entityId];
    _clearProposal(entity, pendingProposalNonce, proposedBoards, entityId);

    emit BoardActivated(
      entityId, previousBoardHash, proposedBoardHash, previousBoardValidUntil, boardEpoch, encodedBoard
    );
  }

  function commitExtendFoundationDelay(
    Entity storage entity,
    mapping(bytes32 => uint256) storage controlActionNonces,
    mapping(bytes32 => uint256) storage pendingProposalNonce,
    mapping(bytes32 => bytes) storage proposedBoards,
    bytes32 entityId,
    uint32 oldDelay,
    uint32 newFoundationDelay,
    uint256 actionNonce
  ) external {
    controlActionNonces[entityId] = actionNonce;
    entity.articles.foundationDelay = newFoundationDelay;
    if (entity.proposedBoardHash != bytes32(0) && entity.proposerType == ProposerType.FOUNDATION) {
      if (newFoundationDelay == 0) {
        bytes32 cancelledHash = entity.proposedBoardHash;
        uint256 cancelledNonce = pendingProposalNonce[entityId];
        _clearProposal(entity, pendingProposalNonce, proposedBoards, entityId);
        emit ProposalCancelled(entityId, cancelledHash, ProposerType.FOUNDATION, ProposerType.CONTROL, cancelledNonce);
      } else if (newFoundationDelay > oldDelay) {
        entity.activateAt += uint256(newFoundationDelay - oldDelay);
      }
    }
    emit FoundationDelayExtended(entityId, oldDelay, newFoundationDelay);
  }

  function _recordControlReserveToken(
    mapping(bytes32 => mapping(address => uint256)) storage controlReserveTokenIds,
    mapping(uint256 => mapping(address => Checkpoints.Trace208)) storage depositoryControlCheckpoints,
    bytes32 entityId,
    uint256 controlTokenId,
    address depository,
    uint256 internalTokenId,
    uint256 depBal
  ) private {
    controlReserveTokenIds[entityId][depository] = internalTokenId;
    if (depBal > 0 && depositoryControlCheckpoints[controlTokenId][depository].length() == 0) {
      depositoryControlCheckpoints[controlTokenId][depository].push(uint48(block.timestamp), uint208(depBal));
    }
    emit ControlReserveTokenSynced(entityId, depository, internalTokenId);
  }

  function validateShareRelease(
    mapping(address => bool) storage isApprovedDepository,
    address recipient,
    uint256 controlAmount,
    uint256 dividendAmount
  ) external view {
    if (recipient == address(0) || !isApprovedDepository[recipient]) revert ShareDepositoryRequired();
    require(controlAmount > 0 || dividendAmount > 0, "Must release some tokens");
  }

  function dividendOwnReserveAtSnapshot(
    address[] storage shareDepositories,
    mapping(bytes32 => mapping(address => uint256)) storage dividendReserveTokenIds,
    mapping(uint256 => mapping(address => Checkpoints.Trace208)) storage dividendCheckpoints,
    bytes32 entityId,
    uint256 dividendTokenId,
    uint48 snapshotTs
  ) public view returns (uint256 ownReserve) {
    uint256 depositoryCount = shareDepositories.length;
    for (uint256 d = 0; d < depositoryCount; d++) {
      address depository = shareDepositories[d];
      uint256 internalTokenId = dividendReserveTokenIds[entityId][depository];
      if (internalTokenId == 0) continue;
      if (!_depositoryIdle(depository)) continue;
      uint256 heldAtSnapshot = dividendCheckpoints[dividendTokenId][depository].upperLookupRecent(snapshotTs);
      if (heldAtSnapshot == 0) continue;
      (bool ownOk, uint256 ownDep) = _reserveAt(depository, entityId, internalTokenId, snapshotTs);
      if (!ownOk) continue;
      ownReserve += ownDep < heldAtSnapshot ? ownDep : heldAtSnapshot;
    }
  }

  function _tallyDividendDepositorySupport(
    address[] storage shareDepositories,
    mapping(bytes32 => mapping(address => uint256)) storage dividendReserveTokenIds,
    mapping(uint256 => mapping(address => Checkpoints.Trace208)) storage dividendCheckpoints,
    bytes32 entityId,
    uint256 tokenId,
    bytes32[] memory voterEntityIds,
    uint48 snapshotTs
  ) private view returns (uint256 depTotal) {
    uint256 depCount = shareDepositories.length;
    for (uint256 d = 0; d < depCount; d++) {
      address depository = shareDepositories[d];
      uint256 internalTokenId = dividendReserveTokenIds[entityId][depository];
      if (internalTokenId == 0 || !_depositoryIdle(depository)) continue;
      uint256 heldAtSnapshot = dividendCheckpoints[tokenId][depository].upperLookupRecent(snapshotTs);
      if (heldAtSnapshot == 0) continue;
      (bool ownOk, uint256 ownDep) = _reserveAt(depository, entityId, internalTokenId, snapshotTs);
      if (!ownOk) continue;
      uint256 remainingHeld = heldAtSnapshot > ownDep ? heldAtSnapshot - ownDep : 0;
      uint256 depSupport = 0;
      for (uint256 i = 0; i < voterEntityIds.length && depSupport < remainingHeld; i++) {
        bytes32 voterEntityId = voterEntityIds[i];
        if (voterEntityId == bytes32(0) || voterEntityId == entityId) continue;
        (bool balOk, uint256 bal) = _reserveAt(depository, voterEntityId, internalTokenId, snapshotTs);
        if (!balOk || bal == 0) continue;
        uint256 room = remainingHeld - depSupport;
        depSupport += bal < room ? bal : room;
      }
      depTotal += depSupport;
    }
  }

  function _tallyDividendDirectSupport(
    mapping(uint256 => mapping(address => Checkpoints.Trace208)) storage dividendCheckpoints,
    bytes32 entityId,
    uint256 tokenId,
    address[] memory voters,
    bytes32[] memory voterEntityIds,
    uint48 snapshotTs
  ) private view returns (uint256 directSupport) {
    address selfTreasury = entityTreasury(uint256(entityId));
    address previousVoter = address(0);
    for (uint256 i = 0; i < voters.length; i++) {
      address voter = voters[i];
      bytes32 voterEntityId = voterEntityIds[i];
      if (voter == address(0) && voterEntityId == bytes32(0)) revert InvalidShareSupportSignature();
      if (voter != address(0)) {
        if (voter == selfTreasury) revert TreasuryCannotVote();
        if (voter == previousVoter) revert DuplicateShareSupporter();
        if (voter < previousVoter) revert ShareSupportersNotSorted();
        directSupport += dividendCheckpoints[tokenId][voter].upperLookupRecent(snapshotTs);
        previousVoter = voter;
      }
      if (voterEntityId != bytes32(0)) {
        if (voterEntityId == entityId) revert TreasuryCannotVote();
        // Deduplicate across the full prefix so lazy voters ([A,B,A]) and
        // raw EOA + lazy Hanko pairs of the same Entity cannot double count.
        for (uint256 j = 0; j < i; j++) {
          if (voterEntityIds[j] == voterEntityId) revert DuplicateShareSupporter();
        }
      }
    }
  }

  /// @dev Verify sorted unique DIVIDEND voters reach >50% of circulating supply at `snapshotTs`,
  ///      counting both direct ERC-1155 balances and idle Depository reserve balances (capped per
  ///      Depository at heldAtSnapshot - ownDep so custody shares are never double-counted).
  function checkDividendShareMajority(
    address[] storage shareDepositories,
    mapping(bytes32 => mapping(address => uint256)) storage dividendReserveTokenIds,
    mapping(uint256 => mapping(address => Checkpoints.Trace208)) storage dividendCheckpoints,
    bytes32 entityId,
    uint256 tokenId,
    address[] memory voters,
    bytes32[] memory voterEntityIds,
    uint48 snapshotTs
  ) external view {
    if (voters.length == 0) revert MissingShareSupport();
    if (voters.length > MAX_SHARE_SUPPORTERS) revert TooManyShareSupporters();
    uint256 excluded = dividendCheckpoints[tokenId][entityTreasury(uint256(entityId))].upperLookupRecent(snapshotTs)
      + dividendOwnReserveAtSnapshot(shareDepositories, dividendReserveTokenIds, dividendCheckpoints, entityId, tokenId, snapshotTs);
    uint256 circulating = _circulatingShares(TOTAL_DIVIDEND_SUPPLY, excluded);
    uint256 totalSupport = _tallyDividendDirectSupport(
      dividendCheckpoints, entityId, tokenId, voters, voterEntityIds, snapshotTs
    );
    totalSupport += _tallyDividendDepositorySupport(
      shareDepositories, dividendReserveTokenIds, dividendCheckpoints, entityId, tokenId, voterEntityIds, snapshotTs
    );
    if (totalSupport == 0) revert ShareSupporterHasNoShares();
    if (totalSupport <= circulating / 2) revert InsufficientShareSupport();
  }

  struct ControlVoteCtx {
    bytes32 targetEntityId;
    uint48 snapshotTs;
    bytes32[] shareholders;
    bytes32[] hubIds;
    uint256[][] remainingAlloc;
  }

  struct DepositoryVoteState {
    address depository;
    uint256 internalTokenId;
    uint256 remainingHeld;
    uint256 support;
    uint256[10] hubPairUsed;
  }

  function _validateHubAttestations(
    bytes32 targetEntityId,
    bytes32[] memory shareholders,
    HubVoteAttestation[] calldata hubAttestations
  ) private pure returns (bytes32[] memory hubIds, uint256[][] memory remainingAlloc) {
    uint256 hubCount = hubAttestations.length;
    if (hubCount > MAX_VOTE_HUBS) revert TooManyShareSupporters();
    hubIds = new bytes32[](hubCount);
    remainingAlloc = new uint256[][](hubCount);
    bytes32 prevHub = bytes32(0);
    for (uint256 h = 0; h < hubCount; h++) {
      bytes32 hubId = hubAttestations[h].hubEntityId;
      if (hubId == bytes32(0) || hubId == targetEntityId) revert InvalidShareSupportSignature();
      if (hubId <= prevHub) revert ShareSupportersNotSorted();
      prevHub = hubId;
      hubIds[h] = hubId;
      uint256 allocLen = hubAttestations[h].allocations.length;
      remainingAlloc[h] = new uint256[](allocLen);
      bytes32 prevVoter = bytes32(0);
      uint256 shareholderCursor = 0;
      for (uint256 j = 0; j < allocLen; j++) {
        bytes32 voterId = hubAttestations[h].allocations[j].voterEntityId;
        uint256 amount = hubAttestations[h].allocations[j].amount;
        if (voterId == bytes32(0) || voterId == hubId || voterId == targetEntityId || amount == 0) {
          revert InvalidShareSupportSignature();
        }
        if (voterId <= prevVoter) revert ShareSupportersNotSorted();
        while (shareholderCursor < shareholders.length && shareholders[shareholderCursor] < voterId) {
          shareholderCursor++;
        }
        if (shareholderCursor >= shareholders.length || shareholders[shareholderCursor] != voterId) {
          revert InvalidShareSupportSignature();
        }
        prevVoter = voterId;
        remainingAlloc[h][j] = amount;
      }
    }
  }

  function _creditSingleHub(
    uint256 h,
    ControlVoteCtx memory ctx,
    DepositoryVoteState memory dep,
    CollateralAllocation[] calldata allocs
  ) private view returns (bool ok) {
    bytes32 hubId = ctx.hubIds[h];
    for (uint256 j = 0; j < allocs.length && dep.support < dep.remainingHeld; j++) {
      uint256 rem = ctx.remainingAlloc[h][j];
      if (rem == 0) continue;
      bytes32 voterId = allocs[j].voterEntityId;
      (bool colOk, uint256 colBal) = _collateralAt(dep.depository, hubId, voterId, dep.internalTokenId, ctx.snapshotTs);
      if (!colOk) return false;
      if (colBal == 0) continue;
      (bool voterIsHub, uint256 hubIdx) = _containsSorted(ctx.hubIds, voterId);
      uint256 cap = colBal;
      uint256 pairIdx = 0;
      if (voterIsHub) {
        pairIdx = _hubPairIndex(h, hubIdx);
        if (dep.hubPairUsed[pairIdx] >= colBal) continue;
        cap = colBal - dep.hubPairUsed[pairIdx];
      }
      uint256 room = dep.remainingHeld - dep.support;
      uint256 credit = rem < cap ? rem : cap;
      if (credit > room) credit = room;
      if (voterIsHub) dep.hubPairUsed[pairIdx] += credit;
      ctx.remainingAlloc[h][j] = rem - credit;
      dep.support += credit;
    }
    return true;
  }

  /// @dev Credit attested Account collateral on `ctx.snapshotTs` with ordered-pair dedup
  ///      across up to MAX_VOTE_HUBS=5 hubs (C(5,2)=10 pairs) capped at `dep.remainingHeld`.
  function _creditDepositoryCollateral(
    ControlVoteCtx memory ctx,
    DepositoryVoteState memory dep,
    HubVoteAttestation[] calldata hubAttestations
  ) private view returns (bool ok) {
    for (uint256 h = 0; h < ctx.hubIds.length && dep.support < dep.remainingHeld; h++) {
      if (!_creditSingleHub(h, ctx, dep, hubAttestations[h].allocations)) return false;
    }
    return true;
  }

  function _validateShareholders(bytes32 targetEntityId, bytes32[] memory shareholders) private pure {
    if (shareholders.length == 0) revert MissingShareSupport();
    if (shareholders.length > MAX_SHARE_SUPPORTERS) revert TooManyShareSupporters();
    bytes32 previousShareholder = bytes32(0);
    for (uint256 i = 0; i < shareholders.length; i++) {
      bytes32 shareholderEntityId = shareholders[i];
      if (shareholderEntityId == bytes32(0)) revert InvalidShareSupportSignature();
      if (shareholderEntityId == targetEntityId) revert TreasuryCannotVote();
      if (shareholderEntityId == previousShareholder) revert DuplicateShareSupporter();
      if (shareholderEntityId < previousShareholder) revert ShareSupportersNotSorted();
      previousShareholder = shareholderEntityId;
    }
  }

  function _tallySingleDepository(
    address depository,
    uint256 internalTokenId,
    uint256 heldAtSnapshot,
    ControlVoteCtx memory ctx,
    HubVoteAttestation[] calldata hubAttestations
  ) private view returns (bool ok, uint256 ownDep, uint256 depositorySupport) {
    bool ownOk;
    (ownOk, ownDep) = _reserveAt(depository, ctx.targetEntityId, internalTokenId, ctx.snapshotTs);
    if (!ownOk) return (false, 0, 0);
    if (ownDep > heldAtSnapshot) ownDep = heldAtSnapshot;
    uint256[10] memory hubPairUsed;
    DepositoryVoteState memory dep = DepositoryVoteState({
      depository: depository,
      internalTokenId: internalTokenId,
      remainingHeld: heldAtSnapshot - ownDep,
      support: 0,
      hubPairUsed: hubPairUsed
    });
    for (uint256 i = 0; i < ctx.shareholders.length && dep.support < dep.remainingHeld; i++) {
      (bool balOk, uint256 bal) = _reserveAt(depository, ctx.shareholders[i], internalTokenId, ctx.snapshotTs);
      if (!balOk) return (false, 0, 0);
      uint256 room = dep.remainingHeld - dep.support;
      dep.support += bal < room ? bal : room;
    }
    if (ctx.hubIds.length > 0 && dep.support < dep.remainingHeld) {
      if (!_creditDepositoryCollateral(ctx, dep, hubAttestations)) return (false, 0, 0);
    }
    return (true, ownDep, dep.support);
  }

  /// @dev Tally direct reserve support and attested Account collateral across all
  ///      registered depositories at `ctx.snapshotTs` (kept in its own stack frame).
  function _tallyReserveControlSupport(
    address[] storage shareDepositories,
    mapping(bytes32 => mapping(address => uint256)) storage controlReserveTokenIds,
    mapping(uint256 => mapping(address => Checkpoints.Trace208)) storage depositoryControlCheckpoints,
    ControlVoteCtx memory ctx,
    HubVoteAttestation[] calldata hubAttestations
  ) private view returns (uint256 totalSupport, uint256 ownReserveAtSnapshot) {
    bool anyRegistered = false;
    uint256 depCount = shareDepositories.length;
    for (uint256 d = 0; d < depCount; d++) {
      address depository = shareDepositories[d];
      uint256 internalTokenId = controlReserveTokenIds[ctx.targetEntityId][depository];
      if (internalTokenId == 0) continue;
      anyRegistered = true;
      if (!_depositoryIdle(depository)) continue;
      uint256 heldAtSnapshot = depositoryControlCheckpoints[uint256(ctx.targetEntityId)][depository].upperLookupRecent(ctx.snapshotTs);
      if (heldAtSnapshot == 0) continue;
      (bool ok, uint256 ownDep, uint256 depSupport) = _tallySingleDepository(
        depository,
        internalTokenId,
        heldAtSnapshot,
        ctx,
        hubAttestations
      );
      if (!ok) continue;
      ownReserveAtSnapshot += ownDep;
      totalSupport += depSupport;
    }
    if (!anyRegistered) revert ShareDepositoryRequired();
  }

  /// @dev Verify sorted unique CONTROL shareholders reach >50% of circulating supply at `snapshotTs`.
  ///      When `hubAttestations` is provided (<= 5 distinct hubs), attested Account collateral
  ///      is summed on the EXACT SAME `snapshotTs` with ordered-pair deduplication (C(5,2)=10
  ///      hub-hub pairs across both directions) and capped against `heldAtSnapshot - ownDep`.
  function checkReserveControlMajority(
    address[] storage shareDepositories,
    mapping(bytes32 => mapping(address => uint256)) storage controlReserveTokenIds,
    mapping(uint256 => Checkpoints.Trace208) storage controlTreasuryCheckpoints,
    mapping(uint256 => mapping(address => Checkpoints.Trace208)) storage depositoryControlCheckpoints,
    bytes32 targetEntityId,
    bytes32[] memory shareholders,
    HubVoteAttestation[] calldata hubAttestations,
    uint48 snapshotTs
  ) external view {
    if (shareDepositories.length == 0) revert ShareDepositoryRequired();
    _validateShareholders(targetEntityId, shareholders);
    // Validate hub attestations structure (signatures already verified in EntityRegistry).
    (bytes32[] memory hubIds, uint256[][] memory remainingAlloc) =
      _validateHubAttestations(targetEntityId, shareholders, hubAttestations);
    ControlVoteCtx memory ctx = ControlVoteCtx({
      targetEntityId: targetEntityId,
      snapshotTs: snapshotTs,
      shareholders: shareholders,
      hubIds: hubIds,
      remainingAlloc: remainingAlloc
    });
    (uint256 totalSupport, uint256 ownReserveAtSnapshot) = _tallyReserveControlSupport(
      shareDepositories,
      controlReserveTokenIds,
      depositoryControlCheckpoints,
      ctx,
      hubAttestations
    );
    uint256 treasuryAtSnapshot = controlTreasuryCheckpoints[uint256(targetEntityId)].upperLookupRecent(snapshotTs);
    uint256 excluded = treasuryAtSnapshot + ownReserveAtSnapshot;
    uint256 circulating = _circulatingShares(TOTAL_CONTROL_SUPPLY, excluded);
    if (totalSupport == 0) revert ShareSupporterHasNoShares();
    if (totalSupport <= circulating / 2) revert InsufficientShareSupport();
  }

  /// @dev True once at least 1 Class A CONTROL share circulates outside both
  ///      `entityTreasury(entityNumber)` and the issuer's own Depository reserves
  ///      either now or at the prior-second checkpoint (blocks same-block flash-loan bypass).
  function hasExternalCirculatingControl(
    address[] storage shareDepositories,
    mapping(bytes32 => mapping(address => uint256)) storage controlReserveTokenIds,
    mapping(uint256 => Checkpoints.Trace208) storage controlTreasuryCheckpoints,
    mapping(uint256 => mapping(address => Checkpoints.Trace208)) storage depositoryControlCheckpoints,
    uint256 entityNumber
  ) external view returns (bool) {
    bytes32 entityId = bytes32(entityNumber);
    Checkpoints.Trace208 storage treasury = controlTreasuryCheckpoints[entityNumber];
    if (treasury.length() == 0) return false;
    uint256 passes = block.timestamp > treasury.at(0)._key ? 2 : 1;
    uint256 depositoryCount = shareDepositories.length;
    for (uint256 pass = 0; pass < passes; pass++) {
      uint48 snapshotTs = uint48(block.timestamp - pass);
      uint256 heldInternally = treasury.upperLookupRecent(snapshotTs);
      for (uint256 d = 0; d < depositoryCount; d++) {
        address depository = shareDepositories[d];
        uint256 internalTokenId = controlReserveTokenIds[entityId][depository];
        if (internalTokenId == 0) continue;
        (bool ok, uint256 ownRes) = _reserveAt(depository, entityId, internalTokenId, snapshotTs);
        if (ok) {
          uint256 cap = depositoryControlCheckpoints[entityNumber][depository].upperLookupRecent(snapshotTs);
          heldInternally += ownRes < cap ? ownRes : cap;
        }
      }
      if (heldInternally < TOTAL_CONTROL_SUPPLY) return true;
    }
    return false;
  }

  /// @dev True once at least 1 Class B DIVIDEND share circulates outside both
  ///      `entityTreasury(entityNumber)` and the issuer's own Depository reserves
  ///      either now or at the prior-second checkpoint (blocks same-block flash-loan bypass).
  function hasExternalCirculatingDividend(
    address[] storage shareDepositories,
    mapping(bytes32 => mapping(address => uint256)) storage dividendReserveTokenIds,
    mapping(uint256 => mapping(address => Checkpoints.Trace208)) storage dividendCheckpoints,
    uint256 entityNumber
  ) external view returns (bool) {
    bytes32 entityId = bytes32(entityNumber);
    uint256 divTokenId = entityNumber | (uint256(1) << 255);
    address treasuryAddr = entityTreasury(entityNumber);
    Checkpoints.Trace208 storage treasury = dividendCheckpoints[divTokenId][treasuryAddr];
    if (treasury.length() == 0) return false;
    uint256 passes = block.timestamp > treasury.at(0)._key ? 2 : 1;
    uint256 depositoryCount = shareDepositories.length;
    for (uint256 pass = 0; pass < passes; pass++) {
      uint48 snapshotTs = uint48(block.timestamp - pass);
      uint256 heldInternally = treasury.upperLookupRecent(snapshotTs);
      for (uint256 d = 0; d < depositoryCount; d++) {
        address depository = shareDepositories[d];
        uint256 internalTokenId = dividendReserveTokenIds[entityId][depository];
        if (internalTokenId == 0) continue;
        (bool ok, uint256 ownRes) = _reserveAt(depository, entityId, internalTokenId, snapshotTs);
        if (ok) {
          uint256 cap = dividendCheckpoints[divTokenId][depository].upperLookupRecent(snapshotTs);
          heldInternally += ownRes < cap ? ownRes : cap;
        }
      }
      if (heldInternally < TOTAL_DIVIDEND_SUPPLY) return true;
    }
    return false;
  }

  /// @dev Persist a validated board proposal and compute its activation timestamp.
  function commitBoardProposal(
    Entity storage entity,
    mapping(bytes32 => uint256) storage targetActionNonces,
    mapping(bytes32 => uint256) storage pendingProposalNonce,
    mapping(bytes32 => bytes) storage proposedBoards,
    mapping(bytes32 => uint32) storage boardChangeDelays,
    bytes32 entityId,
    bytes32 newBoardHash,
    bytes memory canonicalBoard,
    ProposerType proposerType,
    uint256 actionNonce
  ) external {
    EntityArticles memory articles = entity.articles;
    uint32 delay = proposerType == ProposerType.DIVIDEND
      ? articles.dividendDelay
      : proposerType == ProposerType.FOUNDATION
        ? articles.foundationDelay
        : articles.controlDelay;
    if (proposerType == ProposerType.BOARD) {
      uint32 boardDelay = boardChangeDelays[entity.currentBoardHash];
      if (boardDelay > delay) delay = boardDelay;
    }
    uint256 activateAt = block.timestamp + delay;
    targetActionNonces[entityId] = actionNonce;
    entity.proposedBoardHash = newBoardHash;
    proposedBoards[entityId] = canonicalBoard;
    entity.activateAt = activateAt;
    entity.proposerType = proposerType;
    pendingProposalNonce[entityId] = actionNonce;
    emit BoardProposed(entityId, newBoardHash, proposerType, actionNonce, activateAt);
  }

  /// @dev Queue a CONTROL-approved treasury share release behind `articles.controlDelay`.
  function queueControlShareRelease(
    Entity storage entity,
    mapping(bytes32 => uint256) storage controlActionNonces,
    mapping(bytes32 => PendingControlRelease) storage pendingControlReleases,
    bytes32 entityId,
    address recipient,
    bytes32 beneficiaryEntity,
    uint256 controlAmount,
    uint256 dividendAmount,
    uint256 actionNonce,
    bytes32 digest,
    string calldata purpose
  ) external {
    if (pendingControlReleases[entityId].activateAt != 0) revert ControlShareReleasePending();
    uint256 activateAt = block.timestamp + entity.articles.controlDelay;
    controlActionNonces[entityId] = actionNonce;
    pendingControlReleases[entityId] = PendingControlRelease({
      recipient: recipient,
      beneficiaryEntity: beneficiaryEntity,
      controlAmount: controlAmount,
      dividendAmount: dividendAmount,
      activateAt: activateAt,
      actionNonce: actionNonce,
      digest: digest,
      purpose: purpose
    });
    emit ControlShareReleaseQueued(
      entityId, recipient, beneficiaryEntity, actionNonce, activateAt, controlAmount, dividendAmount, purpose
    );
  }

  /// @dev Validate, consume, and announce a matured pending CONTROL share release.
  function consumePendingControlRelease(
    mapping(bytes32 => PendingControlRelease) storage pendingControlReleases,
    bytes32 entityId
  ) external returns (PendingControlRelease memory pending) {
    pending = pendingControlReleases[entityId];
    if (pending.activateAt == 0) revert NoPendingControlShareRelease();
    if (block.timestamp < pending.activateAt) revert ControlShareReleaseDelayNotMet();
    delete pendingControlReleases[entityId];
    emit ControlSharesReleasedByControl(
      entityId,
      pending.recipient,
      pending.beneficiaryEntity,
      pending.actionNonce,
      pending.digest,
      pending.controlAmount,
      pending.dividendAmount,
      pending.purpose
    );
  }

  /// @dev Build cancellation digest for an active pending CONTROL share release.
  function prepareCancelControlShareRelease(
    mapping(bytes32 => PendingControlRelease) storage pendingControlReleases,
    bytes32 entityId
  ) external view returns (bytes32 digest, uint256 actionNonce) {
    PendingControlRelease storage pending = pendingControlReleases[entityId];
    if (pending.activateAt == 0) revert NoPendingControlShareRelease();
    actionNonce = pending.actionNonce;
    digest = keccak256(abi.encode(CONTROL_RELEASE_SHARES_DOMAIN, "CANCEL", block.chainid, address(this), entityId, actionNonce, pending.digest));
  }

  function clearPendingControlRelease(
    mapping(bytes32 => PendingControlRelease) storage pendingControlReleases,
    bytes32 entityId,
    uint256 actionNonce,
    bytes32 digest
  ) external {
    delete pendingControlReleases[entityId];
    emit ControlShareReleaseCancelled(entityId, actionNonce, digest);
  }

  function computeEntityTransferHankoHash(
    mapping(bytes32 => uint256) storage boardEpochs,
    uint256 entityNumber,
    address to,
    uint256 tokenId,
    uint256 amount,
    uint256 actionNonce
  ) external view returns (bytes32) {
    return keccak256(HankoEncoding.encodeEntityTransfer(
      block.chainid,
      address(this),
      entityNumber,
      boardEpochs[bytes32(entityNumber)],
      to,
      tokenId,
      amount,
      actionNonce
    ));
  }

  function computeReleaseControlSharesHankoHash(
    mapping(bytes32 => uint256) storage boardEpochs,
    uint256 entityNumber,
    address depository,
    uint256 controlAmount,
    uint256 dividendAmount,
    string calldata purpose,
    uint256 actionNonce
  ) external view returns (bytes32) {
    return keccak256(HankoEncoding.encodeReleaseControlShares(
      block.chainid,
      address(this),
      entityNumber,
      boardEpochs[bytes32(entityNumber)],
      depository,
      controlAmount,
      dividendAmount,
      purpose,
      actionNonce
    ));
  }

  function computeCancelEntityRegistryActionHankoHash(
    mapping(bytes32 => uint256) storage boardEpochs,
    uint256 entityNumber,
    uint256 actionNonce,
    bytes32 cancelledActionHash,
    uint8 cancelledActionKind
  ) external view returns (bytes32) {
    return keccak256(HankoEncoding.encodeCancelEntityRegistryAction(
      block.chainid,
      address(this),
      entityNumber,
      boardEpochs[bytes32(entityNumber)],
      actionNonce,
      cancelledActionHash,
      cancelledActionKind
    ));
  }

  function computeWatchtowerMinSequenceHankoHash(
    mapping(bytes32 => uint256) storage boardEpochs,
    uint256 entityNumber,
    uint256 newMinimum,
    uint256 actionNonce
  ) external view returns (bytes32) {
    return keccak256(HankoEncoding.encodeWatchtowerMinSequence(
      block.chainid,
      address(this),
      entityNumber,
      boardEpochs[bytes32(entityNumber)],
      newMinimum,
      actionNonce
    ));
  }

  function computeWatchtowerPairMinSequenceHankoHash(
    mapping(bytes32 => uint256) storage boardEpochs,
    uint256 entityNumber,
    bytes32 counterentity,
    uint256 newMinimum,
    uint256 actionNonce
  ) external view returns (bytes32) {
    return keccak256(HankoEncoding.encodeWatchtowerPairMinSequence(
      block.chainid,
      address(this),
      entityNumber,
      boardEpochs[bytes32(entityNumber)],
      counterentity,
      newMinimum,
      actionNonce
    ));
  }

  function computeBoardProposalHash(
    mapping(bytes32 => uint256) storage boardEpochs,
    bytes32 entityId,
    bytes32 newBoardHash,
    uint8 authority,
    uint256 actionNonce
  ) external view returns (bytes32) {
    return keccak256(HankoEncoding.encodeBoardProposal(
      BOARD_PROPOSAL_DOMAIN,
      block.chainid,
      address(this),
      entityId,
      boardEpochs[entityId],
      newBoardHash,
      authority,
      actionNonce
    ));
  }

  function computeBoardProposalCancelHash(
    mapping(bytes32 => uint256) storage boardEpochs,
    bytes32 entityId,
    bytes32 proposedBoardHash,
    uint8 proposedBy,
    uint8 cancelledBy,
    uint256 actionNonce
  ) external view returns (bytes32) {
    return keccak256(HankoEncoding.encodeBoardProposalCancel(
      BOARD_PROPOSAL_CANCEL_DOMAIN,
      block.chainid,
      address(this),
      entityId,
      boardEpochs[entityId],
      proposedBoardHash,
      proposedBy,
      cancelledBy,
      actionNonce
    ));
  }

  function computeFoundationActionHash(
    mapping(bytes32 => uint256) storage boardEpochs,
    bytes32 actionType,
    bytes32 argumentsHash,
    uint256 actionNonce
  ) external view returns (bytes32) {
    return keccak256(abi.encodePacked(
      FOUNDATION_ACTION_DOMAIN,
      block.chainid,
      address(this),
      boardEpochs[bytes32(FOUNDATION_ENTITY)],
      actionType,
      argumentsHash,
      actionNonce
    ));
  }

  function commitCancelEntityRegistryAction(
    mapping(bytes32 => uint256) storage entityActionNonces,
    bytes32 entityId,
    uint256 actionNonce,
    bytes32 cancelledActionHash,
    uint8 cancelledActionKind,
    bytes32 cancelHash
  ) external {
    entityActionNonces[entityId] = actionNonce;
    emit EntityRegistryActionCancelled(
      entityId, actionNonce, cancelledActionHash, cancelledActionKind, cancelHash
    );
  }

  function commitWatchtowerMinSequence(
    mapping(bytes32 => uint256) storage entityActionNonces,
    mapping(bytes32 => uint256) storage watchtowerMinSequence,
    bytes32 entityId,
    uint256 newMinimum,
    uint256 actionNonce,
    bytes32 actionHash
  ) external {
    entityActionNonces[entityId] = actionNonce;
    watchtowerMinSequence[entityId] = newMinimum;
    emit EntityRegistryActionExecuted(entityId, actionNonce, actionHash, 2);
  }

  function commitWatchtowerPairMinSequence(
    mapping(bytes32 => uint256) storage entityActionNonces,
    mapping(bytes32 => mapping(bytes32 => uint256)) storage watchtowerPairMinSequence,
    bytes32 entityId,
    bytes32 counterentity,
    uint256 newMinimum,
    uint256 actionNonce,
    bytes32 actionHash
  ) external {
    entityActionNonces[entityId] = actionNonce;
    watchtowerPairMinSequence[entityId][counterentity] = newMinimum;
    emit EntityRegistryActionExecuted(entityId, actionNonce, actionHash, 3);
  }

  function initRegisteredEntity(
    mapping(bytes32 => Entity) storage entities,
    uint256 entityNumber,
    bytes32 boardHash,
    EntityArticles calldata articles
  ) external returns (bytes32 entityId, uint256 controlTokenId, uint256 dividendTokenId) {
    if (articles.foundationDelay != 0 && articles.foundationDelay < OPT_IN_FOUNDATION_DELAY) {
      revert InvalidFoundationDelay();
    }
    entityId = bytes32(entityNumber);
    entities[entityId] = Entity({
      currentBoardHash: boardHash,
      previousBoardHash: bytes32(0),
      previousBoardValidUntil: 0,
      proposedBoardHash: bytes32(0),
      activateAt: 0,
      registrationBlock: block.number,
      proposerType: ProposerType.BOARD,
      articles: articles,
      previousBoardHash2: bytes32(0),
      previousBoardValidUntil2: 0
    });
    controlTokenId = entityNumber;
    dividendTokenId = entityNumber | 0x8000000000000000000000000000000000000000000000000000000000000000;
    emit EntityRegistered(entityId, entityNumber, boardHash);
    emit GovernanceEnabled(entityId, controlTokenId, dividendTokenId);
  }

  function _authorityPriorityLocal(ProposerType authority) private pure returns (uint8) {
    if (authority == ProposerType.CONTROL) return 4;
    if (authority == ProposerType.BOARD) return 3;
    if (authority == ProposerType.DIVIDEND) return 2;
    return 1;
  }

  function prepareCancelBoardProposal(
    Entity storage entity,
    mapping(bytes32 => uint256) storage boardEpochs,
    mapping(bytes32 => uint256) storage pendingProposalNonce,
    bytes32 entityId,
    ProposerType proposerType
  ) external view returns (ProposerType proposedBy, bytes32 proposedBoardHash, uint256 actionNonce, bytes32 cancelHash) {
    if (entity.currentBoardHash == bytes32(0)) revert EntityDoesNotExist();
    if (entity.proposedBoardHash == bytes32(0)) revert NoProposedBoard();
    proposedBy = entity.proposerType;
    bool sameTierControlCancel = proposerType == ProposerType.CONTROL && proposedBy == ProposerType.CONTROL;
    if (!sameTierControlCancel && _authorityPriorityLocal(proposerType) <= _authorityPriorityLocal(proposedBy)) {
      revert CancellationPriority();
    }
    if (proposerType == ProposerType.DIVIDEND && entity.articles.dividendDelay == 0) {
      revert DividendAuthorityDisabled();
    }
    if (proposerType == ProposerType.FOUNDATION && entity.articles.foundationDelay == 0) {
      revert FoundationAuthorityDisabled();
    }
    actionNonce = pendingProposalNonce[entityId];
    proposedBoardHash = entity.proposedBoardHash;
    cancelHash = keccak256(HankoEncoding.encodeBoardProposalCancel(
      BOARD_PROPOSAL_CANCEL_DOMAIN,
      block.chainid,
      address(this),
      entityId,
      boardEpochs[entityId],
      proposedBoardHash,
      uint8(proposedBy),
      uint8(proposerType),
      actionNonce
    ));
  }

  function commitCancelBoardProposal(
    Entity storage entity,
    mapping(bytes32 => uint256) storage pendingProposalNonce,
    mapping(bytes32 => bytes) storage proposedBoards,
    bytes32 entityId,
    bytes32 proposedBoardHash,
    ProposerType proposedBy,
    ProposerType proposerType,
    uint256 actionNonce
  ) external {
    entity.proposedBoardHash = bytes32(0);
    entity.activateAt = 0;
    delete pendingProposalNonce[entityId];
    delete proposedBoards[entityId];
    emit ProposalCancelled(entityId, proposedBoardHash, proposedBy, proposerType, actionNonce);
  }

  function registerShareReleaseToken(
    mapping(bytes32 => mapping(address => uint256)) storage reserveTokenIds,
    bytes32 entityId,
    address recipient,
    uint256 externalTokenId
  ) external {
    reserveTokenIds[entityId][recipient] = IEntityShareDepository(recipient)
      .registerExternalToken(2, address(this), externalTokenId);
  }

  function prepareBoardProposal(
    Entity storage entity,
    mapping(bytes32 => uint256) storage boardEpochs,
    mapping(bytes32 => uint256) storage boardActionNonces,
    mapping(bytes32 => uint256) storage controlActionNonces,
    bytes32 entityId,
    bytes32 newBoardHash,
    ProposerType proposerType
  ) external view returns (bool isControlLane, uint256 actionNonce, bytes32 proposalHash) {
    if (entity.currentBoardHash == bytes32(0)) revert EntityDoesNotExist();
    if (newBoardHash == entity.currentBoardHash) revert InvalidBoard();
    if (proposerType == ProposerType.DIVIDEND && entity.articles.dividendDelay == 0) {
      revert DividendAuthorityDisabled();
    }
    if (proposerType == ProposerType.FOUNDATION && entity.articles.foundationDelay == 0) {
      revert FoundationAuthorityDisabled();
    }
    if (entity.proposedBoardHash != bytes32(0)) {
      if (_authorityPriorityLocal(proposerType) <= _authorityPriorityLocal(entity.proposerType)) {
        revert BoardProposalPriority();
      }
    }
    isControlLane = proposerType == ProposerType.CONTROL;
    actionNonce = (isControlLane ? controlActionNonces[entityId] : boardActionNonces[entityId]) + 1;
    proposalHash = keccak256(HankoEncoding.encodeBoardProposal(
      BOARD_PROPOSAL_DOMAIN,
      block.chainid,
      address(this),
      entityId,
      boardEpochs[entityId],
      newBoardHash,
      uint8(proposerType),
      actionNonce
    ));
  }

  function emitControlSharesReleased(
    bytes32 entityId,
    address recipient,
    uint256 controlAmount,
    uint256 dividendAmount,
    string calldata purpose
  ) external {
    emit ControlSharesReleased(entityId, recipient, controlAmount, dividendAmount, purpose);
  }
}
