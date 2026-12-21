// SPDX-License-Identifier: UNLICENSED
pragma solidity ^0.8.24;

import {IERC20} from "@openzeppelin/contracts/token/ERC20/IERC20.sol";
import {IERC721} from "@openzeppelin/contracts/token/ERC721/IERC721.sol";
import {IERC1155} from "@openzeppelin/contracts/token/ERC1155/IERC1155.sol";
import "./custody/GovReserveCheckpoints.sol";
import "./Types.sol";
import "./EntityTypes.sol";
import "./HankoEncoding.sol";
import "./IEntityRegistry.sol";
import {WideMath} from "./math/WideMath.sol";

/// @notice Batch admission, dispute evidence and token transfers for Depository.
/// @dev Linked code runs in Depository's context and keeps it below EIP-170.
library DepositoryOps {
  event DisputeFinalized(
    bytes32 indexed sender,
    bytes32 indexed counterentity,
    uint indexed nonce,
    bytes32 finalProofbodyHash,
    bytes32 finalizationEvidenceHash,
    bytes proofbody,
    DisputeFinalizationData finalization
  );
  event DebtForgiven(bytes32 indexed debtor, bytes32 indexed creditor, uint256 indexed tokenId, Uint512 amountForgiven, uint256 debtIndex);
  event TokenRegistered(uint256 indexed tokenId, uint8 tokenType, address indexed contractAddress, uint256 externalTokenId);

  uint256 private constant MAX_BATCH_SETTLEMENTS = 32;
  uint256 private constant MAX_BATCH_DISPUTE_STARTS = 8;
  uint256 private constant MAX_BATCH_COUNTER_DISPUTES = 8;
  uint256 private constant MAX_BATCH_DISPUTE_FINALIZATIONS = 1;
  uint256 private constant MAX_BATCH_SECRET_REVEALS = 32;
  uint256 private constant MAX_BATCH_HASH_LADDER_REGISTRATIONS = 32;
  uint256 private constant MAX_BATCH_TOTAL_OPS = 50;
  uint256 private constant MAX_RESERVE_TO_COLLATERAL_PAIRS = 64;
  uint256 private constant MAX_BATCH_RESERVE_TO_COLLATERAL_PAIRS_TOTAL = 256;
  bytes32 private constant TARGET_HASH_LADDER_REVEAL_DOMAIN = keccak256("XLN_TARGET_HASH_LADDER_REVEAL");
  bytes32 private constant SOURCE_HASH_LADDER_REVEAL_DOMAIN = keccak256("XLN_SOURCE_HASH_LADDER_REVEAL");

  /// @dev The TypeScript batch codec also reads this tuple from the public ABI.
  function assertBatch(Batch calldata batch) external pure {
    if (
      batch.reserveToReserve.length +
      batch.reserveToCollateral.length +
      batch.collateralToReserve.length +
      batch.settlements.length +
      batch.disputeStarts.length +
      batch.counterDisputes.length +
      batch.disputeFinalizations.length +
      batch.externalTokenToReserve.length +
      batch.reserveToExternalToken.length +
      batch.revealSecrets.length +
      batch.hashLadderRegistrations.length > MAX_BATCH_TOTAL_OPS
    ) revert E10();

    if (batch.settlements.length > MAX_BATCH_SETTLEMENTS) revert E10();
    if (batch.disputeStarts.length > MAX_BATCH_DISPUTE_STARTS) revert E10();
    if (batch.counterDisputes.length > MAX_BATCH_COUNTER_DISPUTES) revert E10();
    if (batch.disputeFinalizations.length > MAX_BATCH_DISPUTE_FINALIZATIONS) revert E10();
    if (batch.revealSecrets.length > MAX_BATCH_SECRET_REVEALS) revert E10();
    if (batch.hashLadderRegistrations.length > MAX_BATCH_HASH_LADDER_REGISTRATIONS) revert E10();

    uint256 pairCountTotal;
    for (uint256 i = 0; i < batch.reserveToCollateral.length; i++) {
      uint256 pairCount = batch.reserveToCollateral[i].pairs.length;
      if (pairCount > MAX_RESERVE_TO_COLLATERAL_PAIRS) revert E10();
      pairCountTotal += pairCount;
    }
    if (pairCountTotal > MAX_BATCH_RESERVE_TO_COLLATERAL_PAIRS_TOTAL) revert E10();
  }

  function computeBatchHankoHash(
    bytes32 domainSep,
    bytes32 entityId,
    bytes memory encodedBatch,
    uint256 nonce
  ) external view returns (bytes32) {
    return keccak256(HankoEncoding.encodeBatch(
      domainSep,
      block.chainid,
      address(this),
      entityId,
      encodedBatch,
      nonce
    ));
  }

  /// @notice Verify delegated watchtower dispute start authorization and retired-board expiry window.
  function verifyWatchtowerStartDispute(
    bytes32 domainSep,
    address tower,
    bytes32 entityId,
    bytes calldata encodedInitialProof,
    bytes32 retiredBoardHash,
    uint256 expiryWindowSeconds,
    uint256 appointmentSequence,
    bytes calldata ownerAuthorizationHanko,
    address entityRegistry
  ) external view returns (bytes32 counterentity, uint256 nonce) {
    InitialDisputeProof memory params = abi.decode(encodedInitialProof, (InitialDisputeProof));
    if (params.starterCounterArguments.length != 0 || params.starterCounterProofCommitment != bytes32(0)) {
      revert E2();
    }
    if (params.sig.length == 0) revert E4();
    IEntityRegistry reg = IEntityRegistry(entityRegistry);
    if (
      appointmentSequence < reg.watchtowerMinSequence(entityId) ||
      appointmentSequence < reg.watchtowerPairMinSequence(entityId, params.counterentity)
    ) revert E2();

    bytes memory acctKey = orderedAccountKey(entityId, params.counterentity);
    bytes32 proofHash = keccak256(HankoEncoding.encodeDisputeProof(
      block.chainid,
      address(this),
      acctKey,
      params.nonce,
      params.proposerIsLeft,
      params.proofbodyHash,
      params.initialProofbody.watchSeed
    ));
    (bytes32 sigEntity, bool sigValid, bytes32 expiringBoardHash, uint256 validUntil) =
      reg.verifyHankoWithExpiry(params.sig, proofHash);
    if (
      !sigValid ||
      sigEntity != params.counterentity ||
      validUntil == 0 ||
      expiringBoardHash != retiredBoardHash ||
      block.timestamp >= validUntil
    ) revert E2();
    if (
      expiryWindowSeconds == 0 ||
      expiryWindowSeconds > 7 days ||
      block.timestamp + expiryWindowSeconds < validUntil
    ) revert E2();

    bytes32 ownerHash = keccak256(HankoEncoding.encodeWatchtowerStartDispute(
      domainSep,
      block.chainid,
      address(this),
      tower,
      entityId,
      params.counterentity,
      params.nonce,
      params.proofbodyHash,
      keccak256(params.starterInitialArguments),
      expiryWindowSeconds,
      appointmentSequence
    ));
    (bytes32 recoveredEntity, bool valid) = reg.verifyCurrentHankoSignature(ownerAuthorizationHanko, ownerHash);
    if (!valid || recoveredEntity != entityId) revert E4();
    return (params.counterentity, params.nonce);
  }

  /// @notice Emit DisputeFinalized from the linked library via delegatecall to keep Depository under EIP-170.
  function emitDisputeFinalized(
    bytes32 entityId,
    FinalDisputeProof memory params,
    uint256 eventInitialNonce,
    bytes32 finalProofbodyHash,
    bool bodyEmitted
  ) external {
    bytes32 starterArgumentsHash = keccak256(params.starterArguments);
    bytes32 finalizationEvidenceHash = keccak256(abi.encode(
      params.initialProofbodyHash, params.finalNonce, params.proposerIsLeft, params.startedByLeft,
      starterArgumentsHash, keccak256(params.otherArguments), keccak256(params.sig)
    ));

    bytes memory proofbody = bodyEmitted ? bytes("") : abi.encode(params.finalProofbody);
    emit DisputeFinalized(
      entityId,
      params.counterentity,
      eventInitialNonce,
      finalProofbodyHash,
      finalizationEvidenceHash,
      proofbody,
      DisputeFinalizationData(params.initialProofbodyHash, params.finalNonce,
        params.proposerIsLeft, params.startedByLeft,
        starterArgumentsHash, params.otherArguments, params.sig)
    );
  }

  // Registered assets share one transfer path in the Depository's storage context.
  error E11();
  uint256 private constant TOKEN_SUPPLY_GAS_LIMIT = 30_000;

  /// @dev ERC-721 ownership is verified on transfer. Other listings require supply.
  function isValidExternalToken(
    uint8 tokenType,
    address token,
    uint256 externalTokenId,
    address entityRegistry
  ) public view returns (bool) {
    if (tokenType > TypeERC1155) return false;
    if (tokenType == TypeERC721) return true;
    if (tokenType == TypeERC1155 && token == entityRegistry) {
      // EntityRegistry Class A CONTROL (bit 255 == 0) and Class B DIVIDEND (bit 255 == 1)
      // shares have immutable fixed supply of 100_000_000_000 for every registered entity
      // (`1 <= entityNum < nextNumber`), even after 100% of shares leave `entityTreasury(N)`.
      uint256 entityNum = externalTokenId & ~(uint256(1) << 255);
      if (entityNum == 0) return false;
      (bool ok, uint256 next) = readUint256(token, abi.encodeWithSignature("nextNumber()"), TOKEN_SUPPLY_GAS_LIMIT);
      return ok && entityNum < next;
    }
    bytes memory query = tokenType == TypeERC20
      ? abi.encodeWithSignature("totalSupply()")
      : abi.encodeWithSignature("totalSupply(uint256)", externalTokenId);
    (bool success, uint256 supply) = readUint256(token, query, TOKEN_SUPPLY_GAS_LIMIT);
    return success && supply > 0;
  }

  function _balance(TokenMetadata storage meta, address owner) private view returns (uint256) {
    if (meta.tokenType == TypeERC20) return IERC20(meta.contractAddress).balanceOf(owner);
    return IERC1155(meta.contractAddress).balanceOf(owner, meta.externalTokenId);
  }

  /// @dev Deposits credit the quantity received. Withdrawals also require an
  /// exact debit. An ERC-721 balance alone cannot identify the transferred id.
  function moveToken(TokenMetadata storage meta, address from, address to, uint256 amount)
    external returns (uint256)
  {
    address token = meta.contractAddress;
    uint8 kind = meta.tokenType;
    if (kind == TypeERC721) {
      // The one amount check for both directions: a single NFT moves as 1.
      if (amount != 1) revert E1();
      uint256 id = meta.externalTokenId;
      if (from == to || IERC721(token).ownerOf(id) != from) revert E11();
      IERC721(token).transferFrom(from, to, id);
      if (IERC721(token).ownerOf(id) != to) revert E11();
      return 1;
    }
    if (kind != TypeERC20 && kind != TypeERC1155) revert E11();

    bool withdrawing = from == address(this);
    uint256 debitBefore = withdrawing ? _balance(meta, from) : 0;
    uint256 creditBefore = _balance(meta, to);
    if (kind == TypeERC20) {
      bytes memory request = withdrawing
        ? abi.encodeCall(IERC20.transfer, (to, amount))
        : abi.encodeCall(IERC20.transferFrom, (from, to, amount));
      // Nile USDT may return false or no value. The exact balance change is authoritative.
      (bool ok, bytes memory reply) = token.call(request);
      if (!ok || (reply.length != 0 && reply.length != 32)) revert E3();
    } else {
      IERC1155(token).safeTransferFrom(from, to, meta.externalTokenId, amount, "");
    }
    uint256 debitAfter = withdrawing ? _balance(meta, from) : 0;
    uint256 creditAfter = _balance(meta, to);
    if (withdrawing && (debitBefore < amount || debitAfter != debitBefore - amount)) revert E11();
    if (creditAfter < creditBefore || creditAfter - creditBefore != amount) {
      if (!withdrawing && kind == TypeERC20) revert E3();
      revert E11();
    }
    return amount;
  }

  /// @notice Historical settled reserve balance of a CONTROL or DIVIDEND share at `timestamp`.
  function govReserveBalanceAt(bytes32 entity, uint256 tokenId, uint48 timestamp) external view returns (uint256) {
    return GovReserveCheckpoints.balanceAt(entity, tokenId, timestamp);
  }

  /// @notice Verify standalone Source or Target hash-ladder reveal Hanko authorization.
  /// @dev Runs via DELEGATECALL so `address(this)` is the owning Depository.
  function verifyHashLadderReveal(
    bytes32 entityId,
    HashLadderRegistration calldata registration,
    bytes calldata hankoData,
    address entityRegistry,
    bool expectTargetRole
  ) external view {
    if (registration.targetRole != expectTargetRole) revert E1();
    bytes32 domain = expectTargetRole ? TARGET_HASH_LADDER_REVEAL_DOMAIN : SOURCE_HASH_LADDER_REVEAL_DOMAIN;
    bytes32 digest = keccak256(abi.encode(domain, block.chainid, address(this), entityId, registration));
    (bytes32 signerEntity, bool valid) = IEntityRegistry(entityRegistry).verifyCurrentHankoSignature(hankoData, digest);
    if (!valid || entityId == bytes32(0) || signerEntity != entityId) revert E4();
  }

  /// @notice True when moving `entity`'s own Class A CONTROL reserve must be
  ///         blocked because external CONTROL shares circulate (either now or
  ///         at the prior-second checkpoint in EntityRegistry).
  /// @dev Consolidating repurchased shares back to the statutory treasury via
  ///      R2E (`receivingEntity == entityTreasury(entityNumber)`) remains allowed;
  ///      every other outflow (R2R, R2C, other R2E, negative Settlement diff)
  ///      reverts `E4()`. Involuntary recourse (`_settleShortfall` / `_enforceDebts`)
  ///      passes `bytes32(0)` and skips seizing locked own CONTROL reserves.
  function isBlockedGovReserveOutflow(
    bytes32 entity,
    TokenMetadata storage meta,
    address entityRegistry,
    bytes32 receivingEntity
  ) external view returns (bool) {
    if (
      meta.tokenType != TypeERC1155 ||
      meta.contractAddress != entityRegistry ||
      meta.externalTokenId == 0 ||
      (meta.externalTokenId >> 255) != 0 ||
      uint256(entity) != meta.externalTokenId
    ) return false;
    if (
      receivingEntity != bytes32(0) &&
      receivingEntity == bytes32(uint256(uint160(entityTreasury(meta.externalTokenId))))
    ) return false;
    return IEntityRegistry(entityRegistry).hasExternalCirculatingControl(meta.externalTokenId);
  }

  /// @notice Register an external token in Depository storage via DELEGATECALL.
  function registerExternalToken(
    TokenMetadata[] storage tokens,
    mapping(bytes32 => uint256) storage tokenToId,
    uint8 tokenType,
    address contractAddress,
    uint256 externalTokenId,
    address entityRegistry
  ) external returns (uint256 tokenId) {
    if (contractAddress.code.length == 0) revert E11();
    if (tokenType == TypeERC20 && externalTokenId != 0) revert E11();
    bytes32 packedToken = keccak256(abi.encode(tokenType, contractAddress, externalTokenId));
    tokenId = tokenToId[packedToken];
    if (tokenId != 0) return tokenId;
    if (!isValidExternalToken(tokenType, contractAddress, externalTokenId, entityRegistry)) revert E11();

    tokens.push(TokenMetadata({
      contractAddress: contractAddress,
      externalTokenId: externalTokenId,
      tokenType: tokenType
    }));
    tokenId = tokens.length - 1;
    tokenToId[packedToken] = tokenId;
    if (tokenType == TypeERC1155 && contractAddress == entityRegistry) {
      GovReserveCheckpoints.markGovShareToken(tokenId);
    }
    emit TokenRegistered(tokenId, tokenType, contractAddress, externalTokenId);
  }

  /// @notice Forgive an indexed FIFO debt entry in Depository storage via DELEGATECALL.
  function forgiveDebt(
    mapping(bytes32 => mapping(uint256 => Debt[])) storage debts,
    mapping(bytes32 => mapping(uint256 => uint256)) storage debtIndices,
    mapping(bytes32 => mapping(uint256 => Uint768)) storage debtOutstanding,
    mapping(bytes32 => uint256) storage activeDebts,
    mapping(bytes32 => uint256) storage inActiveDebts,
    bytes32 debtor,
    bytes32 creditor,
    uint256 tokenId,
    uint256 debtIndex,
    uint192 createdSeq
  ) external {
    uint256 head = debtIndices[debtor][tokenId];
    Debt[] storage queue = debts[debtor][tokenId];
    uint256 len = queue.length;
    if (debtIndex < head || debtIndex >= len) revert E2();
    Debt storage current = queue[debtIndex];
    Uint512 memory amount = current.amount;
    if (WideMath.isZero(amount) || current.creditor != creditor || current.createdSeq != createdSeq) {
      revert E2();
    }
    delete queue[debtIndex];
    debtOutstanding[debtor][tokenId] = WideMath.sub(debtOutstanding[debtor][tokenId], WideMath.expand(amount));
    activeDebts[debtor]--;
    inActiveDebts[creditor]--;
    emit DebtForgiven(debtor, creditor, tokenId, amount, debtIndex);
    if (WideMath.isZero(debtOutstanding[debtor][tokenId])) {
      debtIndices[debtor][tokenId] = 0;
      assembly ("memory-safe") {
        sstore(queue.slot, 0)
      }
    } else if (debtIndex == head) {
      debtIndices[debtor][tokenId] = head + 1;
    }
  }
}
