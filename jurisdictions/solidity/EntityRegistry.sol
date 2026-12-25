// SPDX-License-Identifier: UNLICENSED
pragma solidity ^0.8.24;

import "@openzeppelin/contracts/token/ERC1155/ERC1155.sol";
import "./HankoEncoding.sol";
import "./EntityTypes.sol";
import "./HankoVerifier.sol";
import "./EntityRegistryOps.sol";
import {Checkpoints} from "@openzeppelin/contracts/utils/structs/Checkpoints.sol";
import "./interfaces/IEntityShareDepository.sol";

contract EntityRegistry is ERC1155 {
  using Checkpoints for Checkpoints.Trace208;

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
  error NoProposedBoard();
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
  // abi.encode(Board) of each entity's pending proposal, empty when there is none.
  // The hash alone would name a board that its own members cannot learn from the chain.
  mapping(bytes32 => bytes) public proposedBoards;
  // DIVIDEND votes are read at (block.timestamp - 1): every transaction in a
  // block shares the timestamp, so a same-transaction flash borrow carries no
  // weight. Keyed by seconds like everything else in this system.
  mapping(uint256 => mapping(address => Checkpoints.Trace208)) private _dividendCheckpoints;
  // Appended strictly after slot 12 so `ENTITY_REGISTRY_SLOTS` (3,4,5,7) and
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
  // Self-rotation boardChangeDelay of every validated board that has one, by board hash.
  mapping(bytes32 => uint32) public boardChangeDelays;
  // Per-counterparty watchtower appointment fence.
  mapping(bytes32 => mapping(bytes32 => uint256)) public watchtowerPairMinSequence;
  // Slot 21: ER-F1 pending control actions (populated in ER-F1 upgrade).
  // Slot 22: ER-F2 O(1) retired-board grace expiry map (replaces bounded array).
  // Anchored slots 3,4,5,7,11 and Entity offsets 0..9 stay byte-for-byte intact.
  mapping(bytes32 => mapping(bytes32 => uint64)) public retiredBoardValidUntil;

  // Fixed token supplies for all entities (immutable and fair)
  uint256 public constant TOTAL_CONTROL_SUPPLY = 100_000_000_000;
  uint256 public constant TOTAL_DIVIDEND_SUPPLY = 100_000_000_000;
  uint256 public constant BOARD_GRACE_PERIOD = 7 days;
  // Owner ruling: Foundation override is strictly opt-in (0 = sovereign by default).
  // Entities that choose offline recovery opt in to >= 60 days (OPT_IN_FOUNDATION_DELAY).
  uint32 public constant DEFAULT_FOUNDATION_DELAY = 0;
  uint32 public constant OPT_IN_FOUNDATION_DELAY = 60 days;
  uint256 public constant MAX_SHARE_SUPPORTERS = 256;
  uint256 public constant MAX_VOTE_HUBS = 5;
  uint256 public constant MAX_SHARE_DEPOSITORIES = 8;
  // HankoVerifier caps total (placeholders + signatures + claims) at 256; reserve 1 slot
  // for the root claim so a max-size board remains provable on chain.
  uint256 public constant MAX_BOARD_MEMBERS = 255;
  bytes32 public constant BOARD_PROPOSAL_DOMAIN = keccak256("XLN_ENTITY_PROVIDER_BOARD_PROPOSAL_V1");
  bytes32 public constant BOARD_PROPOSAL_CANCEL_DOMAIN = keccak256("XLN_ENTITY_PROVIDER_BOARD_PROPOSAL_CANCEL_V1");
  bytes32 public constant FOUNDATION_ACTION_DOMAIN = keccak256("XLN_ENTITY_PROVIDER_FOUNDATION_ACTION_V1");
  bytes32 public constant EXTEND_FOUNDATION_DELAY_DOMAIN = keccak256("XLN_ENTITY_PROVIDER_EXTEND_FOUNDATION_DELAY_V1");
  bytes32 public constant CONTROL_RELEASE_SHARES_DOMAIN = keccak256("XLN_ENTITY_PROVIDER_CONTROL_RELEASE_SHARES_V1");
  bytes32 public constant HUB_COLLATERAL_VOTE_DOMAIN = keccak256("XLN_HUB_COLLATERAL_VOTE_V1");
  bytes32 public constant FOUNDATION_REGISTER_ENTITY = keccak256("REGISTER_ENTITY");
  bytes32 public constant FOUNDATION_REGISTER_TOKEN = keccak256("REGISTER_EXTERNAL_TOKEN");
  bytes32 public constant FOUNDATION_ADD_SHARE_DEPOSITORY = keccak256("ADD_SHARE_DEPOSITORY");
  bytes32 public constant FOUNDATION_SET_BATCH_FEE = keccak256("SET_BATCH_FEE");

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
    uint256 boardEpoch,
    bytes encodedBoard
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
    (bytes32 foundationQuorum, ) = _validatedBoard(initialFoundationBoard);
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

  /// @notice Queue or immediately reduce the 1-slot Foundation processBatch fee on a Depository.
  /// @dev Timelock (7d) applies to hikes or token changes inside DepositoryOps; reductions and 0 are immediate.
  function foundationQueueBatchFee(
    address depository,
    uint16 tokenId,
    uint88 amount,
    bytes calldata hankoData,
    uint256 actionNonce
  ) external {
    _authorizeFoundation(
      FOUNDATION_SET_BATCH_FEE,
      keccak256(abi.encode(depository, tokenId, amount)),
      hankoData,
      actionNonce
    );
    if (depository.code.length == 0 || IEntityShareDepository(depository).entityRegistry() != address(this)) {
      revert ShareDepositoryBindingInvalid();
    }
    IEntityShareDepository(depository).setBatchFee(tokenId, amount);
  }

  // ========== BOARD PREIMAGES ==========

  function _validatedBoard(bytes memory encodedBoard) private returns (bytes32 boardHash, bytes memory canonicalBoard) {
    return EntityRegistryOps.validatedBoard(boardChangeDelays, encodedBoard, nextNumber);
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
      boardEpochs[bytes32(FOUNDATION_ENTITY)],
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
   * @dev Sovereign by default (`foundationDelay == 0`); entities opt into
   *      Foundation recovery via `registerNumberedEntityWithDelay(board, 60 days)`.
   * @param encodedBoard abi.encode(Board) of the initial board; validated on chain
   * @return entityNumber The assigned entity number
   */
  function registerNumberedEntity(bytes calldata encodedBoard) external returns (uint256 entityNumber) {
    return _registerValidated(encodedBoard, _defaultArticles());
  }

  /**
   * @notice Register a numbered entity choosing a custom Foundation rescue delay
   *         (`0` = sovereign/off, or `>= OPT_IN_FOUNDATION_DELAY` = 60 days).
   */
  function registerNumberedEntityWithDelay(
    bytes calldata encodedBoard,
    uint32 foundationDelay
  ) external returns (uint256 entityNumber) {
    if (foundationDelay != 0 && foundationDelay < OPT_IN_FOUNDATION_DELAY) {
      revert InvalidFoundationDelay();
    }
    EntityArticles memory articles = _defaultArticles();
    articles.foundationDelay = foundationDelay;
    return _registerValidated(encodedBoard, articles);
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
    _extendFoundationDelay(entityId, newFoundationDelay, controlHankos, _emptyHubAttestations());
  }

  function extendFoundationDelayWithCollateral(
    bytes32 entityId,
    uint32 newFoundationDelay,
    bytes[] calldata controlHankos,
    HubVoteAttestation[] calldata hubAttestations
  ) external {
    _extendFoundationDelay(entityId, newFoundationDelay, controlHankos, hubAttestations);
  }

  function _extendFoundationDelay(
    bytes32 entityId,
    uint32 newFoundationDelay,
    bytes[] calldata controlHankos,
    HubVoteAttestation[] calldata hubAttestations
  ) private {
    Entity storage entity = entities[entityId];
    if (entity.currentBoardHash == bytes32(0)) revert EntityDoesNotExist();
    uint32 oldDelay = entity.articles.foundationDelay;
    if (oldDelay == 0) {
      // Owner ruling: Foundation override starts at 0 (off); entities may opt in to >= 60 days.
      if (newFoundationDelay < OPT_IN_FOUNDATION_DELAY) revert InvalidFoundationDelay();
    } else if (newFoundationDelay != 0 && newFoundationDelay <= oldDelay) {
      revert InvalidFoundationDelay();
    }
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
    _requireReserveControlMajority(entityId, digest, controlHankos, hubAttestations, uint48(block.timestamp - 1));
    controlActionNonces[entityId] = actionNonce;
    entity.articles.foundationDelay = newFoundationDelay;
    if (
      newFoundationDelay == 0 &&
      entity.proposedBoardHash != bytes32(0) &&
      entity.proposerType == ProposerType.FOUNDATION
    ) {
      bytes32 cancelledHash = entity.proposedBoardHash;
      uint256 cancelledNonce = pendingProposalNonce[entityId];
      _clearProposal(entityId);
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
    EntityRegistryOps.recordControlReserveToken(
      controlReserveTokenIds,
      _depositoryControlCheckpoints,
      entityId,
      controlTokenId,
      depository,
      internalTokenId,
      balanceOf(depository, controlTokenId)
    );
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
      entityNumbers[i] = _registerValidated(encodedBoards[i], defaultArticles);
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
   *      The contract keeps the proposed board until it activates, so anybody can
   *      read who is proposed. The signatures cover its hash. Board Hankos are deliberately
   *      current-only; the seven-day previous-board grace applies only to
   *      historical bilateral dispute proofs, including start/finalization,
   *      never to creation of a new governance epoch.
   */
  function proposeBoard(
    bytes32 entityId,
    bytes calldata encodedBoard,
    ProposerType proposerType,
    bytes[] calldata authorizations
  ) external {
    _proposeBoard(entityId, encodedBoard, proposerType, authorizations, _emptyHubAttestations());
  }

  function proposeBoardWithCollateral(
    bytes32 entityId,
    bytes calldata encodedBoard,
    ProposerType proposerType,
    bytes[] calldata authorizations,
    HubVoteAttestation[] calldata hubAttestations
  ) external {
    _proposeBoard(entityId, encodedBoard, proposerType, authorizations, hubAttestations);
  }

  function _proposeBoard(
    bytes32 entityId,
    bytes calldata encodedBoard,
    ProposerType proposerType,
    bytes[] calldata authorizations,
    HubVoteAttestation[] calldata hubAttestations
  ) private {
    Entity storage entity = entities[entityId];
    if (entity.currentBoardHash == bytes32(0)) revert EntityDoesNotExist();
    (bytes32 newBoardHash, bytes memory canonicalBoard) = _validatedBoard(encodedBoard);
    if (newBoardHash == entity.currentBoardHash) revert InvalidBoard();
    EntityArticles memory articles = entity.articles;
    _requireAuthorityEnabled(articles, proposerType);
    if (entity.proposedBoardHash != bytes32(0)) {
      if (!_hasHigherPriority(proposerType, entity.proposerType)) revert BoardProposalPriority();
    }

    bool isControlLane = proposerType == ProposerType.CONTROL;
    uint256 actionNonce = (isControlLane ? controlActionNonces[entityId] : boardActionNonces[entityId]) + 1;
    uint48 snapshotTs = uint48(block.timestamp - 1);
    bytes32 proposalHash = computeBoardProposalHash(entityId, newBoardHash, proposerType, actionNonce);
    _requireBoardAuthority(entityId, proposerType, proposalHash, authorizations, hubAttestations, snapshotTs);

    uint32 delay = _authorityDelay(articles, proposerType);
    if (proposerType == ProposerType.BOARD) {
      uint32 boardDelay = boardChangeDelays[entity.currentBoardHash];
      if (boardDelay > delay) delay = boardDelay;
    }
    uint256 activateAt = block.timestamp + delay;

    if (isControlLane) {
      controlActionNonces[entityId] = actionNonce;
    } else {
      boardActionNonces[entityId] = actionNonce;
    }
    entity.proposedBoardHash = newBoardHash;
    proposedBoards[entityId] = canonicalBoard;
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
    Entity storage entity = _pendingProposal(entityId);
    // Re-verify the proposing lane is still enabled (e.g. Foundation authority
    // may have been permanently renounced via `extendFoundationDelay(0)`).
    _requireAuthorityEnabled(entity.articles, entity.proposerType);
    require(block.timestamp >= entity.activateAt, "Delay period not met");
    // Two legacy historical slots keep eth_getProof anchors intact and cap
    // ordinary BOARD/DIVIDEND rotation storms. CONTROL and FOUNDATION rescue
    // lanes bypass the slot wait so a compromised board can never block a
    // legitimate rescue; every displaced board keeps its 7-day evidence grace
    // in O(1) `retiredBoardValidUntil`.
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
    _clearProposal(entityId);

    emit BoardActivated(
      entityId, previousBoardHash, proposedBoardHash, previousBoardValidUntil, boardEpoch, encodedBoard
    );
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
    _cancelBoardProposal(entityId, proposerType, authorizations, _emptyHubAttestations());
  }

  function cancelBoardProposalWithCollateral(
    bytes32 entityId,
    ProposerType proposerType,
    bytes[] calldata authorizations,
    HubVoteAttestation[] calldata hubAttestations
  ) external {
    _cancelBoardProposal(entityId, proposerType, authorizations, hubAttestations);
  }

  function _cancelBoardProposal(
    bytes32 entityId,
    ProposerType proposerType,
    bytes[] calldata authorizations,
    HubVoteAttestation[] calldata hubAttestations
  ) private {
    Entity storage entity = _pendingProposal(entityId);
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
    _requireBoardAuthority(entityId, proposerType, cancelHash, authorizations, hubAttestations, snapshotTs);

    bytes32 proposedBoardHash = entity.proposedBoardHash;
    _clearProposal(entityId);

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
    return HankoVerifier.verify(entities, retiredBoardValidUntil, hankoData, hash, false);
  }

  function verifyCurrentHankoSignature(
    bytes calldata hankoData,
    bytes32 hash
  ) external view returns (bytes32 entityId, bool success) {
    return _verifyCurrentHankoSignature(hankoData, hash);
  }

  function _verifyCurrentHankoSignature(
    bytes calldata hankoData,
    bytes32 hash
  ) internal view returns (bytes32 entityId, bool success) {
    return HankoVerifier.verify(entities, retiredBoardValidUntil, hankoData, hash, true);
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

  function _pendingProposal(bytes32 entityId) private view returns (Entity storage entity) {
    entity = entities[entityId];
    if (entity.currentBoardHash == bytes32(0)) revert EntityDoesNotExist();
    if (entity.proposedBoardHash == bytes32(0)) revert NoProposedBoard();
  }

  function _clearProposal(bytes32 entityId) private {
    Entity storage entity = entities[entityId];
    entity.proposedBoardHash = bytes32(0);
    entity.activateAt = 0;
    delete pendingProposalNonce[entityId];
    delete proposedBoards[entityId];
  }

  function _registerValidated(bytes memory encodedBoard, EntityArticles memory articles) private returns (uint256) {
    (bytes32 boardHash, ) = _validatedBoard(encodedBoard);
    return _registerEntity(boardHash, articles);
  }

  function _registerEntity(
    bytes32 boardHash,
    EntityArticles memory articles
  ) internal returns (uint256 entityNumber) {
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

  function _requireDividendShareMajority(
    bytes32 entityId,
    bytes32 digest,
    bytes[] calldata authorizations,
    uint48 snapshotTs
  ) internal view {
    (, uint256 tokenId) = getTokenIds(uint256(entityId));
    address[] memory voters = new address[](authorizations.length);
    for (uint256 i = 0; i < authorizations.length; i++) {
      if (authorizations[i].length == 65) {
        voters[i] = HankoVerifier.recoverRaw(digest, authorizations[i]);
      } else {
        (bytes32 voterEntityId, bool valid) = _verifyCurrentHankoSignature(authorizations[i], digest);
        uint256 voterNumber = uint256(voterEntityId);
        if (!valid || voterNumber == 0 || voterNumber >= nextNumber) revert InvalidShareSupportSignature();
        voters[i] = entityTreasury(voterNumber);
      }
    }
    EntityRegistryOps.checkDividendShareMajority(
      _shareDepositories,
      dividendReserveTokenIds,
      _dividendCheckpoints,
      entityId,
      tokenId,
      voters,
      snapshotTs
    );
  }

  function _emptyHubAttestations() private pure returns (HubVoteAttestation[] calldata empty) {
    assembly ("memory-safe") {
      empty.offset := 0
      empty.length := 0
    }
  }

  function _verifyHubAttestations(
    bytes32 targetEntityId,
    bytes32 digest,
    HubVoteAttestation[] calldata hubAttestations
  ) private view {
    if (hubAttestations.length > MAX_VOTE_HUBS) revert TooManyShareSupporters();
    for (uint256 h = 0; h < hubAttestations.length; h++) {
      HubVoteAttestation calldata att = hubAttestations[h];
      if (att.expiresAt < block.timestamp || att.expiresAt > block.timestamp + 1 hours) {
        revert InvalidShareSupportSignature();
      }
      bytes32 hubDigest = keccak256(abi.encode(
        HUB_COLLATERAL_VOTE_DOMAIN,
        block.chainid,
        address(this),
        targetEntityId,
        digest,
        att.hubEntityId,
        att.expiresAt,
        keccak256(abi.encode(att.allocations))
      ));
      (bytes32 recoveredHub, bool valid) = _verifyCurrentHankoSignature(att.hubHanko, hubDigest);
      if (!valid || recoveredHub != att.hubEntityId) revert InvalidShareSupportSignature();
    }
  }

  /// @dev Class A CONTROL lane over historical settled Depository reserves + attested collateral.
  ///      Signatures are verified here so all HankoVerifier calls stay in EntityRegistry.
  function _requireReserveControlMajority(
    bytes32 targetEntityId,
    bytes32 digest,
    bytes[] calldata hankos,
    HubVoteAttestation[] calldata hubAttestations,
    uint48 snapshotTs
  ) internal view {
    bytes32[] memory shareholders = new bytes32[](hankos.length);
    for (uint256 i = 0; i < hankos.length; i++) {
      (bytes32 shareholderEntityId, bool valid) = _verifyCurrentHankoSignature(hankos[i], digest);
      if (!valid || shareholderEntityId == bytes32(0)) revert InvalidShareSupportSignature();
      shareholders[i] = shareholderEntityId;
    }
    _verifyHubAttestations(targetEntityId, digest, hubAttestations);
    EntityRegistryOps.checkReserveControlMajority(
      _shareDepositories,
      controlReserveTokenIds,
      _controlTreasuryCheckpoints,
      _depositoryControlCheckpoints,
      targetEntityId,
      shareholders,
      hubAttestations,
      snapshotTs
    );
  }

  /// @notice True once at least 1 Class A CONTROL share circulates outside both
  ///         `entityTreasury(entityNumber)` and the issuer's own Depository reserves
  ///         either now or at the prior-second checkpoint.
  function hasExternalCirculatingControl(uint256 entityNumber) external view returns (bool) {
    return _hasExternalCirculatingControl(entityNumber);
  }

  function _hasExternalCirculatingControl(uint256 entityNumber) internal view returns (bool) {
    return EntityRegistryOps.hasExternalCirculatingControl(
      _shareDepositories,
      controlReserveTokenIds,
      _controlTreasuryCheckpoints,
      _depositoryControlCheckpoints,
      entityNumber
    );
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
    HubVoteAttestation[] calldata hubAttestations,
    uint48 snapshotTs
  ) internal view {
    if (authority == ProposerType.CONTROL) {
      _requireReserveControlMajority(entityId, digest, authorizations, hubAttestations, snapshotTs);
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
    (bytes32 boardHash, ) = _validatedBoard(encodedBoard);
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
    EntityRegistryOps.validateShareRelease(_isApprovedDepository, recipient, controlAmount, dividendAmount);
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
    if (entities[entityId].currentBoardHash == bytes32(0)) revert EntityDoesNotExist();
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
    _releaseControlSharesByControl(
      entityNumber, recipient, beneficiaryEntity, controlAmount, dividendAmount, purpose,
      controlHankos, _emptyHubAttestations()
    );
  }

  function releaseControlSharesByControlWithCollateral(
    uint256 entityNumber,
    address recipient,
    bytes32 beneficiaryEntity,
    uint256 controlAmount,
    uint256 dividendAmount,
    string calldata purpose,
    bytes[] calldata controlHankos,
    HubVoteAttestation[] calldata hubAttestations
  ) external {
    _releaseControlSharesByControl(
      entityNumber, recipient, beneficiaryEntity, controlAmount, dividendAmount, purpose,
      controlHankos, hubAttestations
    );
  }

  function _releaseControlSharesByControl(
    uint256 entityNumber,
    address recipient,
    bytes32 beneficiaryEntity,
    uint256 controlAmount,
    uint256 dividendAmount,
    string calldata purpose,
    bytes[] calldata controlHankos,
    HubVoteAttestation[] calldata hubAttestations
  ) private {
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
    _requireReserveControlMajority(entityId, digest, controlHankos, hubAttestations, uint48(block.timestamp - 1));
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
