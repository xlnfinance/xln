// SPDX-License-Identifier: UNLICENSED
pragma solidity ^0.8.24;

import "@openzeppelin/contracts/token/ERC1155/ERC1155.sol";
import "./HankoEncoding.sol";
import "./EntityTypes.sol";
import "./HankoVerifier.sol";
import {Checkpoints} from "@openzeppelin/contracts/utils/structs/Checkpoints.sol";
import "./interfaces/IEntityShareDepository.sol";

contract EntityRegistry is ERC1155 {
  using Checkpoints for Checkpoints.Trace208;

  error InvalidHankoWeight();
  error InvalidHankoThreshold();
  error DuplicateHankoSigner();
  error DuplicateHankoEntityIndex();
  error DuplicateHankoBoardMember();
  error DuplicateHankoClaimEntity();
  error DuplicateHankoPlaceholder();
  error InvalidHankoClaimOrder();
  error InvalidHankoClaimShape();
  error InvalidHankoFirstMember();
  error InvalidHankoPackedSignatureLength();
  error InvalidHankoPackedSignaturePadding();
  error InvalidHankoMemberSignatures();
  error NonCanonicalHankoPlaceholder();
  error UnusedHankoPlaceholder();
  error UnusedHankoSignature();
  error UnusedHankoClaim();
  error DuplicateShareSupporter();
  error ShareSupportersNotSorted();
  error InvalidShareSupportSignature();
  error ShareSupporterHasNoShares();
  error InvalidAuthorityAuthorization();
  error BoardProposalPriority();
  error CancellationPriority();
  error DividendAuthorityDisabled();
  error FoundationAuthorityDisabled();
  error InvalidHankoAuthorizationCount();
  error HankoProofTooLarge();
  error MissingShareSupport();
  error TooManyShareSupporters();
  error InsufficientShareSupport();
  error InvalidFoundationAuthorization();
  error InvalidFoundationActionNonce();
  error BoardGracePeriodActive();
  error ShareDepositoryAlreadyBound();
  error ShareDepositoryBindingInvalid();
  error ShareDepositoryRequired();
  error ShareDepositoryLimit();
  error InvalidBoard();
  error BoardNotCommitted();
  error TreasuryCannotVote();
  error NoCirculatingShares();
  error ControlAuthorityRequired();
  error InvalidFoundationDelay();
  error EntityDoesNotExist();

  enum EntityRegistryActionKind { ENTITY_TRANSFER, RELEASE_CONTROL_SHARES, WATCHTOWER_MIN_SEQUENCE, WATCHTOWER_PAIR_MIN_SEQUENCE }

  // Core entity storage - single mapping for all entities
  mapping(bytes32 => Entity) public entities;
  
  // Sequential numbering for registered entities
  uint256 public nextNumber = 1;
  // A numbered entity's id is bytes32(entityNumber); no reverse map is stored.

  // No name registry on chain: human names are a relay/UI concern (ENS-style
  // integrations can bind to entity numbers later without touching the root).

  // Governance system
  mapping(bytes32 => uint256) public entityActionNonces;       // entity-authorized ERC1155 actions
  mapping(bytes32 => uint256) public boardActionNonces;        // board proposal/cancel replay fence
  mapping(bytes32 => uint256) public boardEpochs;              // increments only on BoardActivated
  address public immutable foundationDeployer;
  // Append-only list of Depositories whose reserves carry CONTROL weight and
  // may receive released shares. The first entry is bound at deployment; later
  // entries are added by Foundation Hanko. Append-only cannot rug v1 weight,
  // and a listed Depository can never report more weight than the shares it
  // actually holds (see _requireReserveControlMajority).
  address[] private _shareDepositories;
  mapping(bytes32 => mapping(address => uint256)) private controlReserveTokenIds;
  // Watchtower appointment fence. Depository.watchtowerCounterDispute accepts
  // an owner appointment only if its appointmentSequence >= this minimum, so
  // an entity revokes every older tower appointment with one current-board
  // action instead of having to out-race a fired tower until T.
  mapping(bytes32 => uint256) public watchtowerMinSequence;
  // Board preimages that were validated on chain. proposeBoard accepts only
  // committed hashes so an unreachable threshold can never brick an entity.
  mapping(bytes32 => bool) public committedBoards;
  // DIVIDEND votes are read at (block.timestamp - 1): every transaction in a
  // block shares the timestamp, so a same-transaction flash borrow carries no
  // weight. Keyed by seconds like everything else in this system.
  mapping(uint256 => mapping(address => Checkpoints.Trace208)) private _dividendCheckpoints;
  // Appended strictly after slot 12 so `ENTITY_REGISTRY_SLOTS` (3,4,5,7,11) and
  // `ENTITY_FIELD_OFFSETS` (0..9) stay byte-for-byte intact for eth_getProof anchors.
  // Exact nonce of the currently pending board proposal (across either boardActionNonces
  // or controlActionNonces) so cancellation always binds to and emits the exact nonce.
  mapping(bytes32 => uint256) public pendingProposalNonce;
  // Historical Class A CONTROL balance held in `entityTreasury(entityNumber)`.
  // Subtracted alongside the entity's own settled Depository reserve to derive
  // exact circulating CONTROL supply at `snapshotTs` (DGCL §160(c) / Irish CA s.109).
  mapping(uint256 => Checkpoints.Trace208) private _controlTreasuryCheckpoints;
  // Isolated Class A CONTROL shareholder nonce lane (`proposeBoard(CONTROL)`,
  // `extendFoundationDelay`, `releaseControlSharesByControl`). A hostile Board
  // can never front-run or invalidate collected shareholder signatures by bumping
  // `entityActionNonces` or `boardActionNonces`.
  mapping(bytes32 => uint256) public controlActionNonces;
  // Historical Class A CONTROL ERC-1155 balance held by each approved Share Depository.
  // Bounds `(ownReserve + voterSupport) <= heldAtSnapshot` at `snapshotTs` (CRIT-1),
  // eliminating post-snapshot withdrawal DoS and live-vs-historical custody skew.
  mapping(uint256 => mapping(address => Checkpoints.Trace208)) private _depositoryControlCheckpoints;
  // O(1) membership index for `_shareDepositories` (used inside `_update` hook).
  mapping(address => bool) private _isApprovedDepository;
  // Registered internal Depository tokenId per (entityId, depository) for DIVIDEND reserves.
  // Appended strictly after existing storage so anchored slots remain unchanged.
  mapping(bytes32 => mapping(address => uint256)) private dividendReserveTokenIds;
  // Self-rotation boardChangeDelay recorded when a Board preimage is validated.
  mapping(bytes32 => uint32) public committedBoardChangeDelay;
  // Per-counterparty watchtower appointment fence.
  mapping(bytes32 => mapping(bytes32 => uint256)) public watchtowerPairMinSequence;

  // Fixed token supplies for all entities (immutable and fair)
  uint256 public constant TOTAL_CONTROL_SUPPLY = 100_000_000_000;
  uint256 public constant TOTAL_DIVIDEND_SUPPLY = 100_000_000_000;
  uint256 public constant BOARD_GRACE_PERIOD = 7 days;
  uint32 public constant DEFAULT_FOUNDATION_DELAY = 10 days;
  uint256 public constant MAX_SHARE_SUPPORTERS = 256;
  uint256 public constant MAX_SHARE_DEPOSITORIES = 8;
  // HankoVerifier caps total (placeholders + signatures + claims) at 256; reserve 1 slot
  // for the root claim so a max-size board remains provable on chain.
  uint256 public constant MAX_BOARD_MEMBERS = 255;
  bytes32 public constant BOARD_PROPOSAL_DOMAIN = keccak256("XLN_ENTITY_PROVIDER_BOARD_PROPOSAL_V1");
  bytes32 public constant BOARD_PROPOSAL_CANCEL_DOMAIN = keccak256("XLN_ENTITY_PROVIDER_BOARD_PROPOSAL_CANCEL_V1");
  bytes32 public constant FOUNDATION_ACTION_DOMAIN = keccak256("XLN_ENTITY_PROVIDER_FOUNDATION_ACTION_V1");
  bytes32 public constant EXTEND_FOUNDATION_DELAY_DOMAIN = keccak256("XLN_ENTITY_PROVIDER_EXTEND_FOUNDATION_DELAY_V1");
  bytes32 public constant CONTROL_RELEASE_SHARES_DOMAIN = keccak256("XLN_ENTITY_PROVIDER_CONTROL_RELEASE_SHARES_V1");
  bytes32 public constant FOUNDATION_REGISTER_ENTITY = keccak256("REGISTER_ENTITY");
  bytes32 public constant FOUNDATION_REGISTER_TOKEN = keccak256("REGISTER_EXTERNAL_TOKEN");
  bytes32 public constant FOUNDATION_ADD_SHARE_DEPOSITORY = keccak256("ADD_SHARE_DEPOSITORY");

  // Foundation entity (always #1)
  uint256 public constant FOUNDATION_ENTITY = 1;

  // Events
  event EntityRegistered(bytes32 indexed entityId, uint256 indexed entityNumber, bytes32 boardHash);
  event BoardProposed(
    bytes32 indexed entityId,
    bytes32 indexed proposedBoardHash,
    ProposerType authority,
    uint256 proposalNonce,
    uint256 activateAt
  );
  event BoardActivated(
    bytes32 indexed entityId,
    bytes32 previousBoardHash,
    bytes32 newBoardHash,
    uint256 previousBoardValidUntil,
    uint256 boardEpoch
  );
  event GovernanceEnabled(bytes32 indexed entityId, uint256 controlTokenId, uint256 dividendTokenId);
  event FoundationBootstrapped(
    address indexed recipient,
    bytes32 indexed boardHash,
    uint256 controlTokenId,
    uint256 dividendTokenId
  );
  event EntityRegistryActionExecuted(
    bytes32 indexed entityId,
    uint256 indexed actionNonce,
    bytes32 indexed actionHash,
    EntityRegistryActionKind actionKind
  );

  event EntityRegistryActionCancelled(
    bytes32 indexed entityId,
    uint256 indexed actionNonce,
    bytes32 indexed cancelledActionHash,
    EntityRegistryActionKind cancelledActionKind,
    bytes32 cancelHash
  );

  event ProposalCancelled(
    bytes32 indexed entityId,
    bytes32 indexed proposedBoardHash,
    ProposerType proposedBy,
    ProposerType cancelledBy,
    uint256 proposalNonce
  );
  event FoundationActionExecuted(
    bytes32 indexed actionType,
    uint256 indexed actionNonce,
    bytes32 indexed argumentsHash
  );
  event ShareDepositoryBound(address indexed depository);
  event BoardCommitted(bytes32 indexed boardHash);
  event ExternalTokenListed(
    address indexed depository,
    uint8 tokenType,
    address indexed contractAddress,
    uint256 externalTokenId,
    uint256 tokenId
  );
  event FoundationDelayExtended(bytes32 indexed entityId, uint32 previousDelay, uint32 newDelay);
  event ControlReserveTokenSynced(bytes32 indexed entityId, address indexed depository, uint256 internalTokenId);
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

  constructor(
    address foundationRecipient,
    bytes memory initialFoundationBoard
  ) ERC1155("https://xln.com/entity/{id}.json") {
    require(foundationRecipient != address(0), "Invalid foundation recipient");
    foundationDeployer = foundationRecipient;
    if (initialFoundationBoard.length == 0) revert InvalidBoard();

    // Create foundation entity #1 with validated multi-sig genesis board.
    bytes32 foundationQuorum = _validatedBoardHash(initialFoundationBoard);
    bytes32 foundationId = bytes32(FOUNDATION_ENTITY);

    entities[foundationId] = Entity({
      currentBoardHash: foundationQuorum,
      previousBoardHash: bytes32(0),
      previousBoardValidUntil: 0,
      proposedBoardHash: bytes32(0),
      activateAt: 0,
      registrationBlock: block.number,
      proposerType: ProposerType.BOARD,
      previousBoardHash2: bytes32(0),
      previousBoardValidUntil2: 0,
      articles: EntityArticles({
        controlDelay: 1 days,
        dividendDelay: 3 days,
        foundationDelay: 0 // Foundation can't replace itself
      })
    });
    // Foundation shares live in the Foundation treasury like every other
    // entity's, so releaseControlShares/entityTransferTokens work for #1 too.
    (uint256 controlTokenId, uint256 dividendTokenId) = getTokenIds(FOUNDATION_ENTITY);
    address foundationTreasury = entityTreasury(FOUNDATION_ENTITY);
    _mint(foundationTreasury, controlTokenId, TOTAL_CONTROL_SUPPLY, "");
    _mint(foundationTreasury, dividendTokenId, TOTAL_DIVIDEND_SUPPLY, "");

    emit GovernanceEnabled(foundationId, controlTokenId, dividendTokenId);
    emit FoundationBootstrapped(foundationRecipient, foundationQuorum, controlTokenId, dividendTokenId);
    
    nextNumber = 2; // Foundation takes #1, next entity will be #2
  }

  /** One-time stack binding; the Foundation deployment signer has no authority after it succeeds. */
  function bindShareDepository(address depository) external {
    if (msg.sender != foundationDeployer) revert ShareDepositoryBindingInvalid();
    if (_shareDepositories.length != 0) revert ShareDepositoryAlreadyBound();
    _addShareDepository(depository);
  }

  /// @notice Append a further Depository (e.g. a v2 court) to the CONTROL set.
  /// @dev Foundation Hanko, append-only, capped. Weight is bounded by shares the
  ///      Depository really holds, so listing a contract that holds nothing adds
  ///      no power; shareholders decide by depositing there.
  function foundationAddShareDepository(
    address depository,
    bytes calldata hankoData,
    uint256 actionNonce
  ) external {
    _authorizeFoundation(
      FOUNDATION_ADD_SHARE_DEPOSITORY,
      keccak256(abi.encode(depository)),
      hankoData,
      actionNonce
    );
    _addShareDepository(depository);
  }

  function _addShareDepository(address depository) private {
    if (depository.code.length == 0) revert ShareDepositoryBindingInvalid();
    if (IEntityShareDepository(depository).entityRegistry() != address(this)) {
      revert ShareDepositoryBindingInvalid();
    }
    if (_shareDepositories.length >= MAX_SHARE_DEPOSITORIES) revert ShareDepositoryLimit();
    if (_isApprovedDepository[depository]) revert ShareDepositoryAlreadyBound();
    _isApprovedDepository[depository] = true;
    _shareDepositories.push(depository);
    emit ShareDepositoryBound(depository);
  }

  /// @notice Primary (first-bound) share Depository; zero before binding.
  function shareDepository() external view returns (address) {
    return _shareDepositories.length == 0 ? address(0) : _shareDepositories[0];
  }

  function shareDepositories() external view returns (address[] memory) {
    return _shareDepositories;
  }

  /// @notice List an external token on a Depository of this stack.
  /// @dev Replaces the immutable deployer EOA as listing authority: a lost key
  ///      must not freeze listing forever, and a compromised one must not list a
  ///      trap token without the Foundation board. Any Depository built on this
  ///      EntityRegistry may be targeted; the Depository itself only admits
  ///      calls from this contract.
  function foundationRegisterExternalToken(
    address depository,
    uint8 tokenType,
    address contractAddress,
    uint256 externalTokenId,
    bytes calldata hankoData,
    uint256 actionNonce
  ) external returns (uint256 tokenId) {
    _authorizeFoundation(
      FOUNDATION_REGISTER_TOKEN,
      keccak256(abi.encode(depository, tokenType, contractAddress, externalTokenId)),
      hankoData,
      actionNonce
    );
    if (depository.code.length == 0 || IEntityShareDepository(depository).entityRegistry() != address(this)) {
      revert ShareDepositoryBindingInvalid();
    }
    tokenId = IEntityShareDepository(depository).registerExternalToken(tokenType, contractAddress, externalTokenId);
    if (
      tokenType == 2 &&
      contractAddress == address(this) &&
      _isApprovedDepository[depository]
    ) {
      if ((externalTokenId >> 255) == 0) {
        _recordControlReserveToken(bytes32(externalTokenId), externalTokenId, depository, tokenId);
      } else {
        bytes32 targetEntityId = bytes32(
          externalTokenId & ~uint256(0x8000000000000000000000000000000000000000000000000000000000000000)
        );
        dividendReserveTokenIds[targetEntityId][depository] = tokenId;
      }
    }
    emit ExternalTokenListed(depository, tokenType, contractAddress, externalTokenId, tokenId);
  }

  // ========== BOARD PREIMAGES ==========

  /// @notice Validate a board and record its hash as installable.
  /// @dev Permissionless. HankoVerifier checks member/weight/threshold ranges
  ///      at proof time but not reachability; a blind hash whose threshold
  ///      exceeds the weight sum would brick the entity at birth. Every ingress
  ///      (registration, proposal) goes through this predicate.
  function commitBoard(bytes calldata encodedBoard) external returns (bytes32 boardHash) {
    boardHash = _validatedBoardHash(encodedBoard);
  }

  function _validatedBoardHash(bytes memory encodedBoard) private returns (bytes32 boardHash) {
    Board memory board = abi.decode(encodedBoard, (Board));
    _validateBoard(board);
    boardHash = keccak256(abi.encode(board));
    if (!committedBoards[boardHash]) {
      committedBoards[boardHash] = true;
      committedBoardChangeDelay[boardHash] = board.boardChangeDelay;
      emit BoardCommitted(boardHash);
    }
  }

  /// @dev Mirrors HankoVerifier's per-claim rules plus reachability:
  ///      1..256 members, equal array lengths, nonzero unique ids, weights in
  ///      1..65535, threshold in 1..65535, first member address-shaped.
  ///      HankoVerifier lets member 0 vote only as a direct key (EOA signature
  ///      or ERC-1271 contract), never through a nested entity claim. A numbered
  ///      entity id is address-shaped but nobody holds its key, so if member 0
  ///      is an already-registered numbered entity its weight can never count;
  ///      reachability must then hold without it. A real key is a ~160-bit
  ///      random value and never falls below nextNumber.
  function _validateBoard(Board memory board) private view {
    uint256 members = board.entityIds.length;
    if (members == 0 || members > MAX_BOARD_MEMBERS || members != board.votingPowers.length) revert InvalidBoard();
    if (board.votingThreshold == 0) revert InvalidBoard();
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
        // HankoVerifier accepts at most MAX_HANKO_MEMBER_SIGNATURES contract signatures per proof.
        // Insert into the descending list and discard any power below the top eight.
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

  function computeFoundationActionHash(
    bytes32 actionType,
    bytes32 argumentsHash,
    uint256 actionNonce
  ) public view returns (bytes32) {
    return keccak256(abi.encodePacked(
      FOUNDATION_ACTION_DOMAIN,
      block.chainid,
      address(this),
      actionType,
      argumentsHash,
      actionNonce
    ));
  }

  function _authorizeFoundation(
    bytes32 actionType,
    bytes32 argumentsHash,
    bytes calldata hankoData,
    uint256 actionNonce
  ) internal {
    bytes32 foundationId = bytes32(FOUNDATION_ENTITY);
    if (actionNonce != entityActionNonces[foundationId] + 1) revert InvalidFoundationActionNonce();
    bytes32 actionHash = computeFoundationActionHash(actionType, argumentsHash, actionNonce);
    (bytes32 recoveredEntityId, bool valid) = _verifyCurrentHankoSignature(hankoData, actionHash);
    if (!valid || recoveredEntityId != foundationId) revert InvalidFoundationAuthorization();
    entityActionNonces[foundationId] = actionNonce;
    emit FoundationActionExecuted(actionType, actionNonce, argumentsHash);
  }

  function _defaultArticles() private pure returns (EntityArticles memory) {
    return EntityArticles({
      controlDelay: 1 days,
      dividendDelay: 3 days,
      foundationDelay: DEFAULT_FOUNDATION_DELAY
    });
  }

  /**
   * @notice Register a new numbered entity with automatic governance setup.
   * @dev Entity #1 Foundation sits at the apex with the default 10-day rescue
   *      horizon unless the registrant explicitly opts into a longer or zero delay.
   * @param encodedBoard abi.encode(Board) of the initial board; validated on chain
   * @return entityNumber The assigned entity number
   */
  function registerNumberedEntity(bytes calldata encodedBoard) external returns (uint256 entityNumber) {
    return _registerEntity(_validatedBoardHash(encodedBoard), _defaultArticles());
  }

  /**
   * @notice Register a numbered entity choosing a custom Foundation rescue delay
   *         (`0` = permanently sovereign, or `>= DEFAULT_FOUNDATION_DELAY`).
   * @dev Registrants may strengthen sovereignty at birth without lowering the
   *      Foundation safety horizon below the 10-day constitutional floor.
   */
  function registerNumberedEntityWithDelay(
    bytes calldata encodedBoard,
    uint32 foundationDelay
  ) external returns (uint256 entityNumber) {
    if (foundationDelay != 0 && foundationDelay < DEFAULT_FOUNDATION_DELAY) {
      revert InvalidFoundationDelay();
    }
    EntityArticles memory articles = _defaultArticles();
    articles.foundationDelay = foundationDelay;
    return _registerEntity(_validatedBoardHash(encodedBoard), articles);
  }

  /**
   * @notice Monotonically strengthen an entity's Foundation rescue delay via
   *         checkpointed Class A CONTROL majority (`oldDelay -> longerDelay -> 0`).
   * @dev Sovereign ratchet: once extended (or locked to 0), `foundationDelay` can
   *      never be shortened again. Entity #1 Foundation's own delay is already 0.
   */
  function extendFoundationDelay(
    bytes32 entityId,
    uint32 newFoundationDelay,
    bytes[] calldata controlHankos
  ) external {
    Entity storage entity = entities[entityId];
    if (entity.currentBoardHash == bytes32(0)) revert EntityDoesNotExist();
    uint32 oldDelay = entity.articles.foundationDelay;
    if (oldDelay == 0) revert InvalidFoundationDelay();
    if (newFoundationDelay != 0 && newFoundationDelay <= oldDelay) revert InvalidFoundationDelay();
    uint256 actionNonce = controlActionNonces[entityId] + 1;
    bytes32 digest = keccak256(abi.encode(
      EXTEND_FOUNDATION_DELAY_DOMAIN,
      block.chainid,
      address(this),
      entityId,
      boardEpochs[entityId],
      newFoundationDelay,
      actionNonce
    ));
    _requireReserveControlMajority(entityId, digest, controlHankos, uint48(block.timestamp - 1));
    controlActionNonces[entityId] = actionNonce;
    entity.articles.foundationDelay = newFoundationDelay;
    // Permanently renouncing Foundation rescue (`newFoundationDelay == 0`) immediately
    // cancels any pending Foundation board proposal so it can neither activate later
    // nor linger as a zombie proposal.
    if (
      newFoundationDelay == 0 &&
      entity.proposedBoardHash != bytes32(0) &&
      entity.proposerType == ProposerType.FOUNDATION
    ) {
      bytes32 cancelledHash = entity.proposedBoardHash;
      uint256 cancelledNonce = pendingProposalNonce[entityId];
      entity.proposedBoardHash = bytes32(0);
      entity.activateAt = 0;
      pendingProposalNonce[entityId] = 0;
      emit ProposalCancelled(entityId, cancelledHash, ProposerType.FOUNDATION, ProposerType.CONTROL, cancelledNonce);
    }
    emit FoundationDelayExtended(entityId, oldDelay, newFoundationDelay);
  }

  /**
   * @notice Permissionlessly register a numbered entity's Class A CONTROL share
   *         token on an approved Share Depository so CONTROL voting can never
   *         be bricked by direct ERC1155 transfers or a newly added Depository.
   */
  function _recordControlReserveToken(
    bytes32 entityId,
    uint256 controlTokenId,
    address depository,
    uint256 internalTokenId
  ) private {
    controlReserveTokenIds[entityId][depository] = internalTokenId;
    uint256 depBal = balanceOf(depository, controlTokenId);
    if (depBal > 0 && _depositoryControlCheckpoints[controlTokenId][depository].length() == 0) {
      _depositoryControlCheckpoints[controlTokenId][depository].push(uint48(block.timestamp), uint208(depBal));
    }
    emit ControlReserveTokenSynced(entityId, depository, internalTokenId);
  }

  function syncControlReserveToken(bytes32 entityId, address depository) external returns (uint256 internalTokenId) {
    if (depository == address(0) || !_isApprovedDepository[depository]) revert ShareDepositoryRequired();
    uint256 entityNumber = uint256(entityId);
    if (entityNumber == 0 || entityNumber >= nextNumber || entities[entityId].currentBoardHash == bytes32(0)) {
      revert EntityDoesNotExist();
    }
    (uint256 controlTokenId, uint256 dividendTokenId) = getTokenIds(entityNumber);
    internalTokenId = IEntityShareDepository(depository).registerExternalToken(2, address(this), controlTokenId);
    dividendReserveTokenIds[entityId][depository] = IEntityShareDepository(depository)
      .registerExternalToken(2, address(this), dividendTokenId);
    _recordControlReserveToken(entityId, controlTokenId, depository, internalTokenId);
  }

  /**
   * @notice Batch register multiple numbered entities in one transaction
   * @param encodedBoards abi.encode(Board) per entity; each validated on chain
   * @return entityNumbers Array of assigned entity numbers
   */
  function registerNumberedEntitiesBatch(bytes[] calldata encodedBoards) external returns (uint256[] memory entityNumbers) {
    entityNumbers = new uint256[](encodedBoards.length);
    EntityArticles memory defaultArticles = _defaultArticles();
    for (uint256 i = 0; i < encodedBoards.length; i++) {
      entityNumbers[i] = _registerEntity(_validatedBoardHash(encodedBoards[i]), defaultArticles);
    }
    return entityNumbers;
  }

  function computeBoardProposalHash(
    bytes32 entityId,
    bytes32 newBoardHash,
    ProposerType authority,
    uint256 actionNonce
  ) public view returns (bytes32) {
    return keccak256(encodeBoardProposalHankoPayload(entityId, newBoardHash, authority, actionNonce));
  }

  function encodeBoardProposalHankoPayload(
    bytes32 entityId,
    bytes32 newBoardHash,
    ProposerType authority,
    uint256 actionNonce
  ) public view returns (bytes memory) {
    return HankoEncoding.encodeBoardProposal(
      BOARD_PROPOSAL_DOMAIN,
      block.chainid,
      address(this),
      entityId,
      boardEpochs[entityId],
      newBoardHash,
      uint8(authority),
      actionNonce
    );
  }

  function computeBoardProposalCancelHash(
    bytes32 entityId,
    bytes32 proposedBoardHash,
    ProposerType proposedBy,
    ProposerType cancelledBy,
    uint256 actionNonce
  ) public view returns (bytes32) {
    return keccak256(encodeBoardProposalCancelHankoPayload(
      entityId, proposedBoardHash, proposedBy, cancelledBy, actionNonce
    ));
  }

  function encodeBoardProposalCancelHankoPayload(
    bytes32 entityId,
    bytes32 proposedBoardHash,
    ProposerType proposedBy,
    ProposerType cancelledBy,
    uint256 actionNonce
  ) public view returns (bytes memory) {
    return HankoEncoding.encodeBoardProposalCancel(
      BOARD_PROPOSAL_CANCEL_DOMAIN,
      block.chainid,
      address(this),
      entityId,
      boardEpochs[entityId],
      proposedBoardHash,
      uint8(proposedBy),
      uint8(cancelledBy),
      actionNonce
    );
  }

  /**
   * @notice Propose a board replacement through one of the configured authority lanes.
   * @dev A pending proposal can only be replaced by a strictly higher authority:
   *      CONTROL > BOARD > DIVIDEND > FOUNDATION. Equal-lane replacement was
   *      considered and rejected: a compromised board and its legitimate
   *      members hold the same keys and the same lane, so mutual replacement
   *      is an unbounded livelock. Strict priority terminates: the first
   *      proposal activates after its delay unless a higher lane cancels it.
   *      The new board hash must have been committed (validated preimage) or be
   *      one of this entity's retired boards. Board Hankos are deliberately
   *      current-only; the seven-day previous-board grace applies only to
   *      historical bilateral dispute proofs, including start/finalization,
   *      never to creation of a new governance epoch.
   */
  function proposeBoard(
    bytes32 entityId, 
    bytes32 newBoardHash,
    ProposerType proposerType,
    bytes[] calldata authorizations
  ) external {
    if (entities[entityId].currentBoardHash == bytes32(0)) revert EntityDoesNotExist();
    if (newBoardHash == bytes32(0) || newBoardHash == entities[entityId].currentBoardHash) revert InvalidBoard();
    Entity storage entity = entities[entityId];
    if (
      !committedBoards[newBoardHash] &&
      newBoardHash != entity.previousBoardHash &&
      newBoardHash != entity.previousBoardHash2
    ) revert BoardNotCommitted();
    EntityArticles memory articles = entity.articles;
    _requireAuthorityEnabled(articles, proposerType);
    if (entity.proposedBoardHash != bytes32(0)) {
      if (!_hasHigherPriority(proposerType, entity.proposerType)) revert BoardProposalPriority();
    }

    bool isControlLane = proposerType == ProposerType.CONTROL;
    uint256 actionNonce = (isControlLane ? controlActionNonces[entityId] : boardActionNonces[entityId]) + 1;
    uint48 snapshotTs = uint48(block.timestamp - 1);
    bytes32 proposalHash = computeBoardProposalHash(entityId, newBoardHash, proposerType, actionNonce);
    _requireBoardAuthority(entityId, proposerType, proposalHash, authorizations, snapshotTs);

    uint32 delay = _authorityDelay(articles, proposerType);
    if (proposerType == ProposerType.BOARD) {
      uint32 boardDelay = committedBoardChangeDelay[entity.currentBoardHash];
      if (boardDelay > delay) delay = boardDelay;
    }
    uint256 activateAt = block.timestamp + delay;

    if (isControlLane) {
      controlActionNonces[entityId] = actionNonce;
    } else {
      boardActionNonces[entityId] = actionNonce;
    }
    entity.proposedBoardHash = newBoardHash;
    entity.activateAt = activateAt;
    entity.proposerType = proposerType;
    pendingProposalNonce[entityId] = actionNonce;

    emit BoardProposed(entityId, newBoardHash, proposerType, actionNonce, activateAt);
  }

  /**
   * @notice Activate a previously proposed board (with delay enforcement)
   * @param entityId The entity ID
   */
  function activateBoard(bytes32 entityId) external {
    Entity storage entity = entities[entityId];
    if (entity.currentBoardHash == bytes32(0)) revert EntityDoesNotExist();
    require(entity.proposedBoardHash != bytes32(0), "No proposed board");
    // Re-verify the proposing lane is still enabled (e.g. Foundation authority
    // may have been permanently renounced via `extendFoundationDelay(0)`).
    _requireAuthorityEnabled(entity.articles, entity.proposerType);
    require(block.timestamp >= entity.activateAt, "Delay period not met");
    // Two historical boards can verify dispute evidence. Activation only waits
    // while BOTH retired slots are still inside their seven-day windows, so a
    // compromised current board can be replaced at once without revoking the
    // proof window promised to the board it displaced.
    if (block.timestamp < entity.previousBoardValidUntil2) revert BoardGracePeriodActive();
    bytes32 proposedBoardHash = entity.proposedBoardHash;
    bytes32 previousBoardHash = entity.currentBoardHash;
    uint256 previousBoardValidUntil = block.timestamp + BOARD_GRACE_PERIOD;
    entity.previousBoardHash2 = entity.previousBoardHash;
    entity.previousBoardValidUntil2 = entity.previousBoardValidUntil;
    entity.previousBoardHash = previousBoardHash;
    entity.previousBoardValidUntil = previousBoardValidUntil;
    entity.currentBoardHash = proposedBoardHash;
    boardEpochs[entityId] += 1;
    entity.proposedBoardHash = bytes32(0);
    entity.activateAt = 0;
    pendingProposalNonce[entityId] = 0;

    emit BoardActivated(entityId, previousBoardHash, proposedBoardHash, previousBoardValidUntil, boardEpochs[entityId]);
  }

  /**
   * @notice Cancel a pending board proposal.
   * @dev Allowed for any strictly higher authority lane (CONTROL > BOARD >
   *      DIVIDEND > FOUNDATION) OR for a checkpointed >50% Class A CONTROL
   *      majority cancelling a pending CONTROL proposal. Evaluated at fresh
   *      `block.timestamp - 1` (CRIT-2 anti-deadlock): still flash-loan-proof
   *      while ensuring current legitimate majority can always cancel a proposal
   *      submitted under a temporary or borrowed past snapshot.
   * @param entityId The entity ID
   * @param proposerType Who is cancelling (BOARD, CONTROL, DIVIDEND)
   * @param authorizations Authority-specific signatures or one Hanko
   */
  function cancelBoardProposal(
    bytes32 entityId,
    ProposerType proposerType,
    bytes[] calldata authorizations
  ) external {
    if (entities[entityId].currentBoardHash == bytes32(0)) revert EntityDoesNotExist();
    require(entities[entityId].proposedBoardHash != bytes32(0), "No proposed board");
    Entity storage entity = entities[entityId];
    EntityArticles memory articles = entity.articles;
    ProposerType proposedBy = entity.proposerType;
    bool sameTierControlCancel = proposerType == ProposerType.CONTROL && proposedBy == ProposerType.CONTROL;
    if (!sameTierControlCancel && !_hasHigherPriority(proposerType, proposedBy)) revert CancellationPriority();
    _requireAuthorityEnabled(articles, proposerType);
    uint256 actionNonce = pendingProposalNonce[entityId];
    bytes32 cancelHash = computeBoardProposalCancelHash(
      entityId,
      entity.proposedBoardHash,
      proposedBy,
      proposerType,
      actionNonce
    );
    uint48 snapshotTs = uint48(block.timestamp - 1);
    _requireBoardAuthority(entityId, proposerType, cancelHash, authorizations, snapshotTs);

    bytes32 proposedBoardHash = entity.proposedBoardHash;
    entity.proposedBoardHash = bytes32(0);
    entity.activateAt = 0;
    pendingProposalNonce[entityId] = 0;

    emit ProposalCancelled(entityId, proposedBoardHash, proposedBy, proposerType, actionNonce);
  }

  // Utility functions
  function getEntityInfo(bytes32 entityId) external view returns (
    bool exists,
    bytes32 currentBoardHash,
    bytes32 proposedBoardHash,
    uint256 registrationBlock
  ) {
    Entity storage entity = entities[entityId];
    exists = entity.currentBoardHash != bytes32(0);
    currentBoardHash = entity.currentBoardHash;
    proposedBoardHash = entity.proposedBoardHash;
    registrationBlock = entity.registrationBlock;
  }

  // === HANKO SIGNATURE VERIFICATION ===
  //
  // Claims form one bottom-up authorization proof. EOA signatures are leaves;
  // each later claim may count only an earlier claim that already passed its
  // exact lazy/registered board binding and threshold. This permits recursive
  // Entity membership without allowing self/future references to bootstrap a
  // quorum. A configured board back-edge may still appear as a zero-power
  // placeholder when the remaining board members independently reach quorum.

  /* Hanko Signatures - Ephemeral Entity Registration
  From EntityRegistry.sol this is actually revolutionary:
  struct HankoBytes {
    bytes32[] placeholders;    // Entities that didn't sign
    bytes packedSignatures;    // EOA sigs compressed (rsrsrs...vvv)
    HankoClaim[] claims;       // Nested entity proofs
  }

  What this enables:
  - Entities can be verified without pre-registration
  - Nested hierarchies (Corp A owns Corp B owns wallet C) - zero contract deployment
  - Recursive verification via claims
  - Packed signatures: N×64 bytes + ceil(N/8) bytes for V bits

  Why "first in history":
  - Multisigs require deployed contracts (Gnosis Safe, etc.)
  - Account abstraction requires pre-registration
  - Hanko: Pure cryptographic verification, ephemeral entities, hierarchical M-of-N

  Registered entities bind claims to their current board hash. Unregistered
  entities can still sign when their entity ID is the reconstructed board hash.
   */

  /**
   * @notice Verify an ordered recursive Hanko proof
   * @param hankoData ABI-encoded hanko bytes
   * @param hash The hash that was signed
   * @return entityId The verified entity (0 if invalid)
   * @return success Whether verification succeeded
   */
  function verifyHankoSignature(
    bytes calldata hankoData,
    bytes32 hash
  ) external view returns (bytes32 entityId, bool success) {
    return HankoVerifier.verify(entities, hankoData, hash, false);
  }

  function verifyCurrentHankoSignature(
    bytes calldata hankoData,
    bytes32 hash
  ) external view returns (bytes32 entityId, bool success) {
    return HankoVerifier.verify(entities, hankoData, hash, true);
  }

  function verifyHankoWithExpiry(
    bytes calldata hankoData,
    bytes32 hash
  ) external view returns (bytes32 entityId, bool success, bytes32 expiringBoardHash, uint256 minValidUntil) {
    return HankoVerifier.verifyWithExpiry(entities, hankoData, hash);
  }

  function _verifyCurrentHankoSignature(
    bytes calldata hankoData,
    bytes32 hash
  ) internal view returns (bytes32 entityId, bool success) {
    return HankoVerifier.verify(entities, hankoData, hash, true);
  }

  // === GOVERNANCE FUNCTIONS ===

  /**
   * @notice Get token IDs for an entity (first bit determines control vs dividend)
   * @param entityNumber The entity number
   * @return controlTokenId Token ID for control tokens (original ID)
   * @return dividendTokenId Token ID for dividend tokens (first bit set)
   */
  function getTokenIds(uint256 entityNumber) public pure returns (uint256 controlTokenId, uint256 dividendTokenId) {
    controlTokenId = entityNumber;
    dividendTokenId = entityNumber | 0x8000000000000000000000000000000000000000000000000000000000000000;
  }

  // === INTERNAL HELPER FUNCTIONS ===

  function _registerEntity(
    bytes32 boardHash,
    EntityArticles memory articles
  ) internal returns (uint256 entityNumber) {
    if (boardHash == bytes32(0)) revert InvalidBoard();
    entityNumber = nextNumber++;
    bytes32 entityId = bytes32(entityNumber);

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

    (uint256 controlTokenId, uint256 dividendTokenId) = getTokenIds(entityNumber);
    address treasury = entityTreasury(entityNumber);
    _mint(treasury, controlTokenId, TOTAL_CONTROL_SUPPLY, "");
    _mint(treasury, dividendTokenId, TOTAL_DIVIDEND_SUPPLY, "");

    emit EntityRegistered(entityId, entityNumber, boardHash);
    emit GovernanceEnabled(entityId, controlTokenId, dividendTokenId);
  }

  function _depositoryIdle(address depository) private view returns (bool) {
    (bool ok, uint256 status) = readUint256(depository, abi.encodeCall(IEntityShareDepository._status, ()), gasleft());
    return ok && status != 2;
  }

  function _reserveAt(address depository, bytes32 entityId, uint256 tokenId, uint48 snapshotTs)
    private view returns (bool, uint256)
  {
    return readUint256(depository,
      abi.encodeCall(IEntityShareDepository.reserveBalanceAt, (entityId, tokenId, snapshotTs)), gasleft());
  }

  /// @dev DIVIDEND lane. Each authorization is either a 65-byte EOA signature
  ///      over `digest` or a current-board Hanko of a NUMBERED entity (companies
  ///      hold dividend shares in their treasuries). The voter address is the
  ///      EOA or the entity treasury; weight is its checkpointed dividend
  ///      balance at `snapshotTs` (`block.timestamp - 1`), so a same-transaction
  ///      flash borrow carries zero weight.
  ///      STATUTORY INVARIANT (DGCL §160(c) / Irish CA 2014 s.109):
  ///      The target entity's own treasury (`entityTreasury(N)`) is strictly
  ///      forbidden from voting and subtracted from the circulating denominator.
  function _dividendOwnReserveAtSnapshot(
    bytes32 entityId,
    uint256 dividendTokenId,
    uint48 snapshotTs
  ) private view returns (uint256 ownReserve) {
    uint256 depositoryCount = _shareDepositories.length;
    for (uint256 d = 0; d < depositoryCount; d++) {
      address depository = _shareDepositories[d];
      uint256 internalTokenId = dividendReserveTokenIds[entityId][depository];
      if (internalTokenId == 0) continue;
      if (!_depositoryIdle(depository)) continue;
      uint256 heldAtSnapshot = _dividendCheckpoints[dividendTokenId][depository].upperLookupRecent(snapshotTs);
      if (heldAtSnapshot == 0) continue;
      (bool ownOk, uint256 ownDep) = _reserveAt(depository, entityId, internalTokenId, snapshotTs);
      if (!ownOk) continue;
      ownReserve += ownDep < heldAtSnapshot ? ownDep : heldAtSnapshot;
    }
  }

  function _circulatingShares(uint256 supply, uint256 excluded) private pure returns (uint256) {
    if (excluded >= supply) revert NoCirculatingShares();
    return supply - excluded;
  }

  function _requireDividendShareMajority(
    bytes32 entityId,
    bytes32 digest,
    bytes[] calldata authorizations,
    uint48 snapshotTs
  ) internal view {
    if (authorizations.length == 0) revert MissingShareSupport();
    if (authorizations.length > MAX_SHARE_SUPPORTERS) revert TooManyShareSupporters();
    uint256 targetNumber = uint256(entityId);
    address selfTreasury = entityTreasury(targetNumber);
    (, uint256 tokenId) = getTokenIds(targetNumber);
    uint256 excluded = _dividendCheckpoints[tokenId][selfTreasury].upperLookupRecent(snapshotTs)
      + _dividendOwnReserveAtSnapshot(entityId, tokenId, snapshotTs);
    uint256 circulating = _circulatingShares(TOTAL_DIVIDEND_SUPPLY, excluded);
    uint256 totalSupport = 0;
    address previousVoter = address(0);
    for (uint256 i = 0; i < authorizations.length; i++) {
      address voter;
      if (authorizations[i].length == 65) {
        voter = HankoVerifier.recoverRaw(digest, authorizations[i]);
      } else {
        (bytes32 voterEntityId, bool valid) = _verifyCurrentHankoSignature(authorizations[i], digest);
        uint256 voterNumber = uint256(voterEntityId);
        if (!valid || voterNumber == 0 || voterNumber >= nextNumber) revert InvalidShareSupportSignature();
        voter = entityTreasury(voterNumber);
      }
      if (voter == address(0)) revert InvalidShareSupportSignature();
      if (voter == selfTreasury) revert TreasuryCannotVote();
      if (voter == previousVoter) revert DuplicateShareSupporter();
      if (voter < previousVoter) revert ShareSupportersNotSorted();
      uint256 balance = _dividendCheckpoints[tokenId][voter].upperLookupRecent(snapshotTs);
      if (balance == 0) revert ShareSupporterHasNoShares();
      totalSupport += balance;
      previousVoter = voter;
    }

    if (totalSupport <= circulating / 2) revert InsufficientShareSupport();
  }

  /// @dev Class A CONTROL lane over historical settled Depository reserves.
  ///      SECURITY INVARIANTS:
  ///      1. Anti-Flash-Loan: reads `Depository.reserveBalanceAt(holder, id, snapshotTs)`
  ///         with `snapshotTs == block.timestamp - 1`. Single-tx `E2R -> propose -> R2E`
  ///         has strictly 0 voting weight.
  ///      2. Statutory Treasury Exclusion (DGCL §160(c) / Irish CA 2014 s.109):
  ///         BOTH `entityTreasury(targetNumber)` AND the issuer's own reserve
  ///         (`Depository.reserveBalanceAt(targetEntityId, id, snapshotTs)`) are
  ///         excluded from voting AND subtracted from the circulating denominator.
  ///         When zero shares circulate externally, CONTROL voting reverts loudly.
  function _requireReserveControlMajority(
    bytes32 targetEntityId,
    bytes32 digest,
    bytes[] calldata hankos,
    uint48 snapshotTs
  ) internal view {
    uint256 depositoryCount = _shareDepositories.length;
    if (depositoryCount == 0) revert ShareDepositoryRequired();
    if (hankos.length == 0) revert MissingShareSupport();
    if (hankos.length > MAX_SHARE_SUPPORTERS) revert TooManyShareSupporters();
    (uint256 controlTokenId, ) = getTokenIds(uint256(targetEntityId));
    bytes32[] memory shareholders = new bytes32[](hankos.length);
    bytes32 previousShareholder = bytes32(0);
    for (uint256 i = 0; i < hankos.length; i++) {
      (bytes32 shareholderEntityId, bool valid) = _verifyCurrentHankoSignature(hankos[i], digest);
      if (!valid || shareholderEntityId == bytes32(0)) revert InvalidShareSupportSignature();
      if (shareholderEntityId == targetEntityId) revert TreasuryCannotVote();
      if (shareholderEntityId == previousShareholder) revert DuplicateShareSupporter();
      if (shareholderEntityId < previousShareholder) revert ShareSupportersNotSorted();
      shareholders[i] = shareholderEntityId;
      previousShareholder = shareholderEntityId;
    }
    uint256 totalSupport = 0;
    uint256 ownReserveAtSnapshot = 0;
    bool anyRegistered = false;
    for (uint256 d = 0; d < depositoryCount; d++) {
      address depository = _shareDepositories[d];
      uint256 internalTokenId = controlReserveTokenIds[targetEntityId][depository];
      if (internalTokenId == 0) continue;
      anyRegistered = true;
      // The append-only Depository list cannot let one failed reader veto all CONTROL actions.
      // Unreadable or mid-batch reserves contribute no weight; a strict majority is still required.
      if (!_depositoryIdle(depository)) continue;
      // CRIT-1 + Overflow-Safe Custody Cap: compute historical custody ceiling
      // `heldAtSnapshot` and `ownDep` FIRST, then saturate per-voter additions against
      // `remainingHeld` so one buggy Depository can never overflow and DoS other Depositories.
      uint256 heldAtSnapshot = _depositoryControlCheckpoints[controlTokenId][depository].upperLookupRecent(snapshotTs);
      if (heldAtSnapshot == 0) continue;
      (bool ownOk, uint256 ownDep) = _reserveAt(depository, targetEntityId, internalTokenId, snapshotTs);
      if (!ownOk) continue;
      if (ownDep > heldAtSnapshot) ownDep = heldAtSnapshot;
      uint256 remainingHeld = heldAtSnapshot - ownDep;
      uint256 depositorySupport = 0;
      bool readOk = true;
      for (uint256 i = 0; i < shareholders.length && depositorySupport < remainingHeld; i++) {
        (bool ok, uint256 bal) = _reserveAt(depository, shareholders[i], internalTokenId, snapshotTs);
        if (!ok) { readOk = false; break; }
        uint256 room = remainingHeld - depositorySupport;
        depositorySupport += bal < room ? bal : room;
      }
      if (!readOk) continue;
      ownReserveAtSnapshot += ownDep;
      totalSupport += depositorySupport;
    }
    if (!anyRegistered) revert ShareDepositoryRequired();
    uint256 treasuryAtSnapshot = _controlTreasuryCheckpoints[controlTokenId].upperLookupRecent(snapshotTs);
    uint256 excluded = treasuryAtSnapshot + ownReserveAtSnapshot;
    uint256 circulating = _circulatingShares(TOTAL_CONTROL_SUPPLY, excluded);
    if (totalSupport == 0) revert ShareSupporterHasNoShares();
    if (totalSupport <= circulating / 2) revert InsufficientShareSupport();
  }

  /// @notice True once at least 1 Class A CONTROL share circulates outside both
  ///         `entityTreasury(entityNumber)` and the issuer's own Depository reserves
  ///         either now or at the prior-second checkpoint.
  ///         An unregistered entity has no circulating shares.
  function hasExternalCirculatingControl(uint256 entityNumber) external view returns (bool) {
    return _hasExternalCirculatingControl(entityNumber);
  }

  /// @dev True once at least 1 Class A CONTROL share circulates outside both
  ///      `entityTreasury(entityNumber)` and the issuer's own Depository reserves
  ///      either now or at the prior-second checkpoint (blocks same-block flash-loan bypass).
  function _hasExternalCirculatingControl(uint256 entityNumber) internal view returns (bool) {
    bytes32 entityId = bytes32(entityNumber);
    // Before its first checkpoint an entity has no shares at all, which is not circulation. Compare seconds,
    // not blocks: fast chains put several blocks into the registration second.
    Checkpoints.Trace208 storage treasury = _controlTreasuryCheckpoints[entityNumber];
    if (treasury.length() == 0) return false;
    uint256 passes = block.timestamp > treasury.at(0)._key ? 2 : 1;
    uint256 depositoryCount = _shareDepositories.length;
    for (uint256 pass = 0; pass < passes; pass++) {
      uint48 snapshotTs = uint48(block.timestamp - pass);
      uint256 heldInternally = treasury.upperLookupRecent(snapshotTs);
      for (uint256 d = 0; d < depositoryCount; d++) {
        address depository = _shareDepositories[d];
        uint256 internalTokenId = controlReserveTokenIds[entityId][depository];
        if (internalTokenId == 0) continue;
        (bool ok, uint256 ownRes) = _reserveAt(depository, entityId, internalTokenId, snapshotTs);
        if (ok) {
          uint256 cap = _depositoryControlCheckpoints[entityNumber][depository].upperLookupRecent(snapshotTs);
          heldInternally += ownRes < cap ? ownRes : cap;
        }
      }
      if (heldInternally < TOTAL_CONTROL_SUPPLY) return true;
    }
    return false;
  }

  function _requireCurrentEntityHanko(bytes32 entityId, bytes calldata hankoData, bytes32 digest) private view {
    (bytes32 recoveredEntityId, bool valid) = _verifyCurrentHankoSignature(hankoData, digest);
    require(valid && recoveredEntityId == entityId, "Invalid entity signature");
  }

  function _requireBoardAuthority(
    bytes32 entityId,
    ProposerType authority,
    bytes32 digest,
    bytes[] calldata authorizations,
    uint48 snapshotTs
  ) internal view {
    if (authority == ProposerType.CONTROL) {
      _requireReserveControlMajority(entityId, digest, authorizations, snapshotTs);
      return;
    }
    if (authority == ProposerType.DIVIDEND) {
      _requireDividendShareMajority(entityId, digest, authorizations, snapshotTs);
      return;
    }

    if (authorizations.length != 1) revert InvalidHankoAuthorizationCount();
    bytes32 expectedEntityId = authority == ProposerType.BOARD
      ? entityId
      : bytes32(FOUNDATION_ENTITY);
    (bytes32 recoveredEntityId, bool valid) = _verifyCurrentHankoSignature(authorizations[0], digest);
    if (!valid || recoveredEntityId != expectedEntityId) revert InvalidAuthorityAuthorization();
  }

  function _requireAuthorityEnabled(
    EntityArticles memory articles,
    ProposerType authority
  ) internal pure {
    if (authority == ProposerType.DIVIDEND) {
      if (articles.dividendDelay == 0) revert DividendAuthorityDisabled();
    } else if (authority == ProposerType.FOUNDATION) {
      if (articles.foundationDelay == 0) revert FoundationAuthorityDisabled();
    }
  }

  function _authorityDelay(
    EntityArticles memory articles,
    ProposerType authority
  ) internal pure returns (uint32) {
    if (authority == ProposerType.DIVIDEND) return articles.dividendDelay;
    if (authority == ProposerType.FOUNDATION) return articles.foundationDelay;
    return articles.controlDelay;
  }

  function _hasHigherPriority(
    ProposerType challenger,
    ProposerType incumbent
  ) internal pure returns (bool) {
    return _authorityPriority(challenger) > _authorityPriority(incumbent);
  }

  function _authorityPriority(ProposerType authority) internal pure returns (uint8) {
    if (authority == ProposerType.CONTROL) return 4;
    if (authority == ProposerType.BOARD) return 3;
    if (authority == ProposerType.DIVIDEND) return 2;
    return 1;
  }

  /**
   * @notice Foundation can create entity with custom governance articles
   * @param encodedBoard abi.encode(Board) of the initial board; validated on chain
   * @param articles Custom governance configuration (delays in seconds)
   * @return entityNumber The assigned entity number
   */
  function foundationRegisterEntity(
    bytes calldata encodedBoard,
    EntityArticles calldata articles,
    bytes calldata hankoData,
    uint256 actionNonce
  ) external returns (uint256 entityNumber) {
    bytes32 boardHash = _validatedBoardHash(encodedBoard);
    _authorizeFoundation(
      FOUNDATION_REGISTER_ENTITY,
      keccak256(abi.encode(boardHash, articles)),
      hankoData,
      actionNonce
    );
    return _registerEntity(boardHash, articles);
  }

  // === ENTITY HANKO ACTIONS ===

  // The contract domain is always derived locally. Never accept chainId or the
  // EntityRegistry address as calldata: deterministic deployments may reuse an
  // address on another chain, and signatures must not cross either boundary.
  function encodeEntityTransferHankoPayload(
    uint256 entityNumber,
    address to,
    uint256 tokenId,
    uint256 amount,
    uint256 actionNonce
  ) public view returns (bytes memory) {
    return HankoEncoding.encodeEntityTransfer(
      block.chainid,
      address(this),
      entityNumber,
      boardEpochs[bytes32(entityNumber)],
      to,
      tokenId,
      amount,
      actionNonce
    );
  }

  function computeEntityTransferHankoHash(
    uint256 entityNumber,
    address to,
    uint256 tokenId,
    uint256 amount,
    uint256 actionNonce
  ) public view returns (bytes32) {
    return keccak256(encodeEntityTransferHankoPayload(
      entityNumber,
      to,
      tokenId,
      amount,
      actionNonce
    ));
  }

  /**
   * @notice Transfer tokens from entity using hanko signature authorization
   * @param entityNumber The entity number
   * @param to Recipient address  
   * @param tokenId Token ID (control or dividend)
   * @param amount Amount to transfer
   * @param hankoData Canonical entity quorum Hanko authorizing this transfer
   */
  function entityTransferTokens(
    uint256 entityNumber,
    address to,
    uint256 tokenId,
    uint256 amount,
    bytes calldata hankoData
  ) external {
    bytes32 entityId = bytes32(entityNumber);
    uint256 actionNonce = entityActionNonces[entityId] + 1;

    bytes32 transferHash = computeEntityTransferHankoHash(
      entityNumber,
      to,
      tokenId,
      amount,
      actionNonce
    );
    
    _requireCurrentEntityHanko(entityId, hankoData, transferHash);
    // Anti-dilution guard: once external Class A CONTROL shares circulate, a
    // Board cannot unilaterally move its own treasury CONTROL shares out of
    // custody to dilute existing voting shareholders.
    if (tokenId == entityNumber && _hasExternalCirculatingControl(entityNumber)) {
      revert ControlAuthorityRequired();
    }
    entityActionNonces[entityId] = actionNonce;
    // Emit strictly BEFORE the ERC-1155 callback so a nested authorized action
    // (nonce N+1) can never appear in logs ahead of nonce N.
    emit EntityRegistryActionExecuted(
      entityId,
      actionNonce,
      transferHash,
      EntityRegistryActionKind.ENTITY_TRANSFER
    );
    _safeTransferFrom(entityTreasury(entityNumber), to, tokenId, amount, "");
  }

  // === CONTROL SHARES RELEASE TO DEPOSITORY ===

  event ControlSharesReleased(
    bytes32 indexed entityId,
    address indexed depository,
    uint256 controlAmount,
    uint256 dividendAmount,
    string purpose
  );

  function encodeReleaseControlSharesHankoPayload(
    uint256 entityNumber,
    address depository,
    uint256 controlAmount,
    uint256 dividendAmount,
    string memory purpose,
    uint256 actionNonce
  ) public view returns (bytes memory) {
    return HankoEncoding.encodeReleaseControlShares(
      block.chainid,
      address(this),
      entityNumber,
      boardEpochs[bytes32(entityNumber)],
      depository,
      controlAmount,
      dividendAmount,
      purpose,
      actionNonce
    );
  }

  function computeReleaseControlSharesHankoHash(
    uint256 entityNumber,
    address depository,
    uint256 controlAmount,
    uint256 dividendAmount,
    string memory purpose,
    uint256 actionNonce
  ) public view returns (bytes32) {
    return keccak256(encodeReleaseControlSharesHankoPayload(
      entityNumber,
      depository,
      controlAmount,
      dividendAmount,
      purpose,
      actionNonce
    ));
  }

  function encodeCancelEntityRegistryActionHankoPayload(
    uint256 entityNumber,
    uint256 actionNonce,
    bytes32 cancelledActionHash,
    EntityRegistryActionKind cancelledActionKind
  ) public view returns (bytes memory) {
    return HankoEncoding.encodeCancelEntityRegistryAction(
      block.chainid,
      address(this),
      entityNumber,
      boardEpochs[bytes32(entityNumber)],
      actionNonce,
      cancelledActionHash,
      uint8(cancelledActionKind)
    );
  }

  function computeCancelEntityRegistryActionHankoHash(
    uint256 entityNumber,
    uint256 actionNonce,
    bytes32 cancelledActionHash,
    EntityRegistryActionKind cancelledActionKind
  ) public view returns (bytes32) {
    return keccak256(encodeCancelEntityRegistryActionHankoPayload(
      entityNumber,
      actionNonce,
      cancelledActionHash,
      cancelledActionKind
    ));
  }

  /**
   * @notice Consume the next EntityRegistry action nonce without executing its action.
   * @dev Execute and cancel share one nonce lane. The first mined transaction wins;
   *      the other Hanko becomes invalid because its payload commits the old nonce.
   */
  function cancelEntityRegistryAction(
    uint256 entityNumber,
    bytes32 cancelledActionHash,
    EntityRegistryActionKind cancelledActionKind,
    bytes calldata hankoData
  ) external {
    if (cancelledActionHash == bytes32(0)) revert InvalidAuthorityAuthorization();
    bytes32 entityId = bytes32(entityNumber);
    uint256 actionNonce = entityActionNonces[entityId] + 1;
    bytes32 cancelHash = computeCancelEntityRegistryActionHankoHash(
      entityNumber,
      actionNonce,
      cancelledActionHash,
      cancelledActionKind
    );
    _requireCurrentEntityHanko(entityId, hankoData, cancelHash);
    entityActionNonces[entityId] = actionNonce;
    emit EntityRegistryActionCancelled(
      entityId,
      actionNonce,
      cancelledActionHash,
      cancelledActionKind,
      cancelHash
    );
  }

  function _validateShareRelease(address recipient, uint256 controlAmount, uint256 dividendAmount) private view {
    if (recipient == address(0) || !_isApprovedDepository[recipient]) revert ShareDepositoryRequired();
    require(controlAmount > 0 || dividendAmount > 0, "Must release some tokens");
  }

  function _executeShareRelease(
    uint256 entityNumber,
    bytes32 entityId,
    address recipient,
    bytes32 creditedEntity,
    uint256 controlAmount,
    uint256 dividendAmount,
    string calldata purpose
  ) private {
    address entityAddress = entityTreasury(entityNumber);
    (uint256 controlTokenId, uint256 dividendTokenId) = getTokenIds(entityNumber);
    // Pass only the 32-byte credited entity in ERC1155 callback data; `purpose`
    // is emitted below in ControlSharesReleased and never read by Depository.
    bytes memory cbData = abi.encode(creditedEntity);
    if (controlAmount > 0) {
      controlReserveTokenIds[entityId][recipient] = IEntityShareDepository(recipient)
        .registerExternalToken(2, address(this), controlTokenId);
      _safeTransferFrom(entityAddress, recipient, controlTokenId, controlAmount, cbData);
    }
    if (dividendAmount > 0) {
      dividendReserveTokenIds[entityId][recipient] = IEntityShareDepository(recipient)
        .registerExternalToken(2, address(this), dividendTokenId);
      _safeTransferFrom(entityAddress, recipient, dividendTokenId, dividendAmount, cbData);
    }
    emit ControlSharesReleased(entityId, recipient, controlAmount, dividendAmount, purpose);
  }

  /**
   * @notice Release entity control and/or dividend shares to an explicit custodian.
   * @dev This operation targets an IEntityShareDepository. Each released class
   *      is registered while its Entity treasury balance still proves a fixed
   *      supply, then the ERC1155 callback credits that Entity's reserve. Direct
   *      wallet transfers use entityTransferTokens instead.
   * @param entityNumber The entity number
   * @param recipient Explicit custody address receiving the shares
   * @param controlAmount Amount of control tokens to release (0 to skip)
   * @param dividendAmount Amount of dividend tokens to release (0 to skip) 
   * @param purpose Human-readable purpose (e.g., "Series A", "Employee Pool", "Public Sale")
   * @param hankoData Canonical entity quorum Hanko authorizing this release
   */
  function releaseControlShares(
    uint256 entityNumber,
    address recipient,
    uint256 controlAmount,
    uint256 dividendAmount,
    string calldata purpose,
    bytes calldata hankoData
  ) external {
    _validateShareRelease(recipient, controlAmount, dividendAmount);
    
    bytes32 entityId = bytes32(entityNumber);
    require(entities[entityId].currentBoardHash != bytes32(0), "Entity doesn't exist");
    uint256 actionNonce = entityActionNonces[entityId] + 1;
    
    bytes32 releaseHash = computeReleaseControlSharesHankoHash(
      entityNumber,
      recipient,
      controlAmount,
      dividendAmount,
      purpose,
      actionNonce
    );
    
    _requireCurrentEntityHanko(entityId, hankoData, releaseHash);
    // Anti-dilution guard: once external Class A CONTROL shares circulate,
    // issuing additional CONTROL shares from treasury requires explicit CONTROL
    // majority consent via `releaseControlSharesByControl`.
    if (controlAmount > 0 && _hasExternalCirculatingControl(entityNumber)) {
      revert ControlAuthorityRequired();
    }
    entityActionNonces[entityId] = actionNonce;
    // Emit strictly BEFORE ERC-1155 callbacks so action nonce log ordering stays monotonic.
    emit EntityRegistryActionExecuted(
      entityId,
      actionNonce,
      releaseHash,
      EntityRegistryActionKind.RELEASE_CONTROL_SHARES
    );
    _executeShareRelease(entityNumber, entityId, recipient, entityId, controlAmount, dividendAmount, purpose);
  }

  /**
   * @notice Release additional treasury CONTROL (and/or DIVIDEND) shares once
   *         external CONTROL shares are already circulating, authorized by a
   *         checkpointed >50% Class A CONTROL majority and credited DIRECTLY
   *         to `beneficiaryEntity`'s Depository reserve (CRIT-3 Option 1A).
   * @dev Uses isolated `controlActionNonces` so a hostile Board cannot front-run
   *      the shareholder issuance, and emits dedicated `ControlSharesReleasedByControl`
   *      (never `EntityRegistryActionExecuted`, which belongs exclusively to `entityActionNonces`).
   */
  function releaseControlSharesByControl(
    uint256 entityNumber,
    address recipient,
    bytes32 beneficiaryEntity,
    uint256 controlAmount,
    uint256 dividendAmount,
    string calldata purpose,
    bytes[] calldata controlHankos
  ) external {
    _validateShareRelease(recipient, controlAmount, dividendAmount);
    bytes32 entityId = bytes32(entityNumber);
    if (entities[entityId].currentBoardHash == bytes32(0)) revert EntityDoesNotExist();
    if (beneficiaryEntity == bytes32(0) || beneficiaryEntity == entityId) revert InvalidAuthorityAuthorization();
    uint256 actionNonce = controlActionNonces[entityId] + 1;
    bytes32 digest = keccak256(abi.encode(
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
    _requireReserveControlMajority(entityId, digest, controlHankos, uint48(block.timestamp - 1));
    controlActionNonces[entityId] = actionNonce;
    emit ControlSharesReleasedByControl(
      entityId,
      recipient,
      beneficiaryEntity,
      actionNonce,
      digest,
      controlAmount,
      dividendAmount,
      purpose
    );

    _executeShareRelease(
      entityNumber,
      entityId,
      recipient,
      beneficiaryEntity,
      controlAmount,
      dividendAmount,
      purpose
    );
  }

  // ========== WATCHTOWER APPOINTMENT FENCE ==========

  function computeWatchtowerMinSequenceHankoHash(
    uint256 entityNumber,
    uint256 newMinimum,
    uint256 actionNonce
  ) public view returns (bytes32) {
    return keccak256(HankoEncoding.encodeWatchtowerMinSequence(
      block.chainid,
      address(this),
      entityNumber,
      boardEpochs[bytes32(entityNumber)],
      newMinimum,
      actionNonce
    ));
  }

  /// @notice Unix expiry timestamp of a retired board still in its grace window (0 if absent or expired).
  function retiredBoardValidUntil(bytes32 entityId, bytes32 boardHash) external view returns (uint256) {
    if (boardHash == bytes32(0)) return 0;
    Entity storage entity = entities[entityId];
    if (boardHash == entity.currentBoardHash) return 0;
    uint256 validUntil = boardHash == entity.previousBoardHash
      ? entity.previousBoardValidUntil
      : (boardHash == entity.previousBoardHash2 ? entity.previousBoardValidUntil2 : 0);
    return validUntil > block.timestamp ? validUntil : 0;
  }

  /// @notice Raise the minimum accepted watchtower appointment sequence.
  /// @dev Monotonic. Uses the entity action nonce lane like every other
  ///      current-board entity action.
  function setWatchtowerMinSequence(
    uint256 entityNumber,
    uint256 newMinimum,
    bytes calldata hankoData
  ) external {
    bytes32 entityId = bytes32(entityNumber);
    if (newMinimum <= watchtowerMinSequence[entityId]) revert InvalidAuthorityAuthorization();
    uint256 actionNonce = entityActionNonces[entityId] + 1;
    bytes32 actionHash = computeWatchtowerMinSequenceHankoHash(entityNumber, newMinimum, actionNonce);
    _requireCurrentEntityHanko(entityId, hankoData, actionHash);
    entityActionNonces[entityId] = actionNonce;
    watchtowerMinSequence[entityId] = newMinimum;
    emit EntityRegistryActionExecuted(
      entityId,
      actionNonce,
      actionHash,
      EntityRegistryActionKind.WATCHTOWER_MIN_SEQUENCE
    );
  }

  function computeWatchtowerPairMinSequenceHankoHash(
    uint256 entityNumber,
    bytes32 counterentity,
    uint256 newMinimum,
    uint256 actionNonce
  ) public view returns (bytes32) {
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

  /// @notice Raise the minimum accepted watchtower appointment sequence for one counterparty pair.
  function setWatchtowerPairMinSequence(
    uint256 entityNumber,
    bytes32 counterentity,
    uint256 newMinimum,
    bytes calldata hankoData
  ) external {
    bytes32 entityId = bytes32(entityNumber);
    if (newMinimum <= watchtowerPairMinSequence[entityId][counterentity]) revert InvalidAuthorityAuthorization();
    uint256 actionNonce = entityActionNonces[entityId] + 1;
    bytes32 actionHash = computeWatchtowerPairMinSequenceHankoHash(entityNumber, counterentity, newMinimum, actionNonce);
    _requireCurrentEntityHanko(entityId, hankoData, actionHash);
    entityActionNonces[entityId] = actionNonce;
    watchtowerPairMinSequence[entityId][counterentity] = newMinimum;
    emit EntityRegistryActionExecuted(
      entityId,
      actionNonce,
      actionHash,
      EntityRegistryActionKind.WATCHTOWER_PAIR_MIN_SEQUENCE
    );
  }

  /// @dev Checkpoint dividend balances (high-bit token ids) on every transfer AND
  ///      checkpoint Class A CONTROL balances of `entityTreasury(id)` and approved
  ///      Share Depositories whenever shares enter or leave custody. Both lanes
  ///      derive exact historical circulating supply and custody ceilings at `snapshotTs`
  ///      with zero flash-loan exposure and zero extra gas on secondary transfers.
  function _update(
    address from,
    address to,
    uint256[] memory ids,
    uint256[] memory values
  ) internal virtual override {
    super._update(from, to, ids, values);
    uint48 key = uint48(block.timestamp);
    for (uint256 i = 0; i < ids.length; i++) {
      uint256 id = ids[i];
      if (id >> 255 == 0) {
        address treasury = entityTreasury(id);
        if (from == treasury || to == treasury) {
          _controlTreasuryCheckpoints[id].push(key, uint208(balanceOf(treasury, id)));
        }
        if (from != address(0) && _isApprovedDepository[from]) {
          _depositoryControlCheckpoints[id][from].push(key, uint208(balanceOf(from, id)));
        }
        if (to != address(0) && _isApprovedDepository[to]) {
          _depositoryControlCheckpoints[id][to].push(key, uint208(balanceOf(to, id)));
        }
        continue;
      }
      if (from != address(0)) _dividendCheckpoints[id][from].push(key, uint208(balanceOf(from, id)));
      if (to != address(0)) _dividendCheckpoints[id][to].push(key, uint208(balanceOf(to, id)));
    }
  }

  /// @notice Historical Class A CONTROL ERC-1155 custody balance of an approved
  ///         Depository at unix second `timestamp` (checkpointed).
  function depositoryControlBalanceAt(
    uint256 controlTokenId,
    address depository,
    uint48 timestamp
  ) external view returns (uint256) {
    return _depositoryControlCheckpoints[controlTokenId][depository].upperLookupRecent(timestamp);
  }

  /// @notice Dividend balance of `account` as of unix second `timestamp` (checkpointed).
  function dividendBalanceAt(address account, uint256 tokenId, uint48 timestamp) external view returns (uint256) {
    return _dividendCheckpoints[tokenId][account].upperLookupRecent(timestamp);
  }

}
