// SPDX-License-Identifier: UNLICENSED
pragma solidity ^0.8.24;

import {IERC20} from "@openzeppelin/contracts/token/ERC20/IERC20.sol";
import {IERC721} from "@openzeppelin/contracts/token/ERC721/IERC721.sol";
import {IERC1155} from "@openzeppelin/contracts/token/ERC1155/IERC1155.sol";
import "./custody/GovReserveCheckpoints.sol";
import "./Types.sol";
import "./HankoVerifier.sol";
import "./HankoEncoding.sol";
import "./IEntityRegistry.sol";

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

  uint256 private constant MAX_BATCH_SETTLEMENTS = 32;
  uint256 private constant MAX_BATCH_DISPUTE_STARTS = 8;
  uint256 private constant MAX_BATCH_COUNTER_DISPUTES = 8;
  uint256 private constant MAX_BATCH_DISPUTE_FINALIZATIONS = 1;
  uint256 private constant MAX_BATCH_SECRET_REVEALS = 32;
  uint256 private constant MAX_BATCH_HASH_LADDER_REGISTRATIONS = 32;
  uint256 private constant MAX_BATCH_TOTAL_OPS = 50;
  uint256 private constant MAX_RESERVE_TO_COLLATERAL_PAIRS = 64;
  uint256 private constant MAX_BATCH_RESERVE_TO_COLLATERAL_PAIRS_TOTAL = 256;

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

  function _recoverPackedSigners(
    bytes memory packed,
    bytes32 proofHash
  ) private pure returns (address[] memory signers) {
    if (packed.length == 0) return new address[](0);
    uint256 count = (packed.length * 8) / 513;
    if (count == 0 || count * 64 + (count + 7) / 8 != packed.length) revert E4();
    uint256 usedBits = count % 8;
    if (usedBits != 0 && uint8(packed[packed.length - 1]) >> usedBits != 0) revert E4();
    signers = new address[](count);
    for (uint256 i = 0; i < count; i++) {
      address signer = HankoVerifier.recoverPackedSigner(proofHash, packed, count, i);
      if (signer == address(0)) revert E4();
      signers[i] = signer;
    }
  }

  /// @dev Derive the earliest-expiring retired board directly from the claims inside `sig`
  ///      so watchtower dispute start timing cannot be spoofed across boards or nested entities.
  function _deriveExpiringRetiredBoard(
    IEntityRegistry reg,
    bytes memory sig,
    bytes32 proofHash
  ) private view returns (bytes32 expiringBoardHash, uint256 minValidUntil) {
    if (sig.length <= 65) revert E2();
    HankoVerifier.HankoBytes memory hanko = abi.decode(sig, (HankoVerifier.HankoBytes));
    if (hanko.claims.length == 0) revert E4();
    address[] memory signers = _recoverPackedSigners(hanko.packedSignatures, proofHash);
    uint256 placeholderCount = hanko.placeholders.length;
    uint256 signatureCount = signers.length;
    for (uint256 claimIndex = 0; claimIndex < hanko.claims.length; claimIndex++) {
      HankoVerifier.HankoClaim memory claim = hanko.claims[claimIndex];
      uint256 members = claim.entityIndexes.length;
      if (members == 0 || members != claim.weights.length) revert E4();
      bytes32[] memory memberIds = new bytes32[](members);
      uint16[] memory weights = new uint16[](members);
      for (uint256 i = 0; i < members; i++) {
        uint256 index = claim.entityIndexes[i];
        if (index < placeholderCount) {
          memberIds[i] = hanko.placeholders[index];
        } else if (index < placeholderCount + signatureCount) {
          memberIds[i] = bytes32(uint256(uint160(signers[index - placeholderCount])));
        } else {
          uint256 nestedIndex = index - placeholderCount - signatureCount;
          if (nestedIndex >= claimIndex) revert E4();
          memberIds[i] = hanko.claims[nestedIndex].entityId;
        }
        uint256 weight = claim.weights[i];
        if (weight == 0 || weight > type(uint16).max) revert E4();
        weights[i] = uint16(weight);
      }
      if (claim.threshold == 0 || claim.threshold > type(uint16).max) revert E4();
      bytes32 boardHash = HankoVerifier.claimBoardHash(claim, memberIds, weights);
      uint256 validUntil = reg.retiredBoardValidUntil(claim.entityId, boardHash);
      if (validUntil > 0 && (minValidUntil == 0 || validUntil < minValidUntil)) {
        minValidUntil = validUntil;
        expiringBoardHash = boardHash;
      }
    }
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
    (bytes32 curEntity, bool curValid) = reg.verifyCurrentHankoSignature(params.sig, proofHash);
    if (curValid && curEntity == params.counterentity) revert E2();

    (bytes32 expiringBoardHash, uint256 validUntil) = _deriveExpiringRetiredBoard(reg, params.sig, proofHash);
    if (validUntil == 0 || expiringBoardHash != retiredBoardHash || block.timestamp >= validUntil) revert E2();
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
  ) external view returns (bool) {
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
}
