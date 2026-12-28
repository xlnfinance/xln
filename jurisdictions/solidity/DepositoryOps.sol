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
  event DebtCreated(bytes32 indexed debtor, bytes32 indexed creditor, uint256 indexed tokenId, Uint512 amount, uint256 debtIndex, uint256 debtSeq);
  event DebtEnforced(bytes32 indexed debtor, bytes32 indexed creditor, uint256 indexed tokenId, uint256 amountPaid, Uint512 remainingAmount, uint256 newDebtIndex);
  event DebtForgiven(bytes32 indexed debtor, bytes32 indexed creditor, uint256 indexed tokenId, Uint512 amountForgiven, uint256 debtIndex);
  event ReserveUpdated(bytes32 indexed entity, uint indexed tokenId, uint newBalance);
  event TokenRegistered(uint256 indexed tokenId, uint8 tokenType, address indexed contractAddress, uint256 externalTokenId);
  event BatchFeeUpdated(uint16 indexed tokenId, uint88 amount);
  event BatchFeeQueued(uint16 indexed tokenId, uint88 amount, uint48 effectiveAt);

  uint88 public constant MAX_BATCH_FEE = 10_000_000;
  uint48 public constant BATCH_FEE_TIMELOCK = 7 days;
  uint48 public constant TESTNET_BATCH_FEE_TIMELOCK = 60;

  function _batchFeeTimelock() private view returns (uint48) {
    uint256 id = block.chainid;
    if (
      id == 11155111 ||   // Ethereum Sepolia
      id == 421614 ||     // Arbitrum Sepolia
      id == 11155420 ||   // Optimism Sepolia
      id == 84532 ||      // Base Sepolia
      id == 42431 ||      // Tempo Testnet (Moderato)
      id == 3448148188 || // TRON Nile
      id == 2494104990    // TRON Shasta
    ) {
      return TESTNET_BATCH_FEE_TIMELOCK;
    }
    return BATCH_FEE_TIMELOCK;
  }

  struct BatchFeeConfig {
    uint16 feeTokenId;
    uint88 feeAmount;
    uint16 pendingTokenId;
    uint88 pendingAmount;
    uint48 effectiveAt;
  }

  uint256 private constant MAX_BATCH_SETTLEMENTS = 32;
  uint256 private constant MAX_BATCH_DISPUTE_STARTS = 8;
  uint256 private constant MAX_BATCH_COUNTER_DISPUTES = 8;
  uint256 private constant MAX_BATCH_DISPUTE_FINALIZATIONS = 1;
  uint256 private constant MAX_BATCH_SECRET_REVEALS = 32;
  uint256 private constant MAX_BATCH_HASH_LADDER_REGISTRATIONS = 32;
  uint256 private constant MAX_BATCH_TOTAL_OPS = 50;
  // Owner ruling: never hardcode a tiny fixed R2C cap; scale dynamically with
  // each jurisdiction's live block gas limit (~55k gas/pair worst-case cold).
  // On TRON TVM, GASLIMIT returns 0; fall back to 256 pairs instead of bricking R2C.
  uint256 private constant R2C_GAS_PER_PAIR = 55_000;
  uint256 private constant MAX_R2C_PAIRS_NO_GASLIMIT = 256;

  /// @notice Maximum R2C pairs allowed in one batch for a given `block.gaslimit`.
  /// @dev On TRON TVM, GASLIMIT returns 0; fall back to 256 pairs instead of bricking R2C.
  function maxR2CPairs(uint256 blockGasLimit) public pure returns (uint256) {
    return blockGasLimit == 0
      ? MAX_R2C_PAIRS_NO_GASLIMIT
      : blockGasLimit / R2C_GAS_PER_PAIR;
  }

  /// @dev The TypeScript batch codec also reads this tuple from the public ABI.
  /// @return feeOps Top-level voluntary operations. Pairs and settlement diffs are bounded separately.
  function assertBatch(Batch calldata batch) external view returns (uint256 feeOps) {
    feeOps = batch.reserveToReserve.length + batch.reserveToCollateral.length +
      batch.collateralToReserve.length + batch.settlements.length;
    if (
      feeOps +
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
      pairCountTotal += batch.reserveToCollateral[i].pairs.length;
    }
    if (pairCountTotal > maxR2CPairs(block.gaslimit)) revert E10();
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

  /// @notice Historical bilateral Account collateral balance of a CONTROL or DIVIDEND share at `timestamp`.
  function govCollateralBalanceAt(bytes32 a, bytes32 b, uint256 tokenId, uint48 timestamp)
    external view returns (uint256)
  {
    return GovReserveCheckpoints.collateralBalanceAt(a, b, tokenId, timestamp);
  }

  /// @notice True when `meta` is `entity`'s own Class A CONTROL share token (A12-02b).
  function isIssuerControlToken(
    bytes32 entity,
    TokenMetadata storage meta,
    address entityRegistry
  ) public view returns (bool) {
    return meta.tokenType == TypeERC1155
      && meta.contractAddress == entityRegistry
      && meta.externalTokenId != 0
      && (meta.externalTokenId >> 255) == 0
      && uint256(entity) == meta.externalTokenId;
  }

  /// @notice True when `meta` is `entity`'s own Class B DIVIDEND share token.
  function isIssuerDividendToken(
    bytes32 entity,
    TokenMetadata storage meta,
    address entityRegistry
  ) public view returns (bool) {
    return meta.tokenType == TypeERC1155
      && meta.contractAddress == entityRegistry
      && (meta.externalTokenId >> 255) == 1
      && uint256(entity) == uint256(uint160(meta.externalTokenId));
  }

  /// @notice True when moving `entity`'s own Class A CONTROL or Class B DIVIDEND
  ///         reserve must be blocked because external shares circulate (either now
  ///         or at the prior-second checkpoint in EntityRegistry).
  /// @dev Consolidating repurchased shares back to the statutory treasury via
  ///      R2E (`receivingEntity == entityTreasury(entityNumber)`) remains allowed;
  ///      every other outflow (R2R, R2C, other R2E, negative Settlement diff)
  ///      reverts `E4()`. Involuntary recourse (`_settleShortfall` / `_enforceDebts`)
  ///      passes `bytes32(0)` and skips seizing locked own share reserves.
  function isBlockedGovReserveOutflow(
    bytes32 entity,
    TokenMetadata storage meta,
    address entityRegistry,
    bytes32 receivingEntity
  ) public view returns (bool) {
    bool isControl = isIssuerControlToken(entity, meta, entityRegistry);
    bool isDividend = !isControl && isIssuerDividendToken(entity, meta, entityRegistry);
    if (!isControl && !isDividend) return false;
    uint256 entityNumber = uint256(entity);
    if (
      receivingEntity != bytes32(0) &&
      receivingEntity == bytes32(uint256(uint160(entityTreasury(entityNumber))))
    ) return false;
    return isControl
      ? IEntityRegistry(entityRegistry).hasExternalCirculatingControl(entityNumber)
      : IEntityRegistry(entityRegistry).hasExternalCirculatingDividend(entityNumber);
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

  function _increaseReserve(
    mapping(bytes32 => mapping(uint256 => uint256)) storage reserves,
    bytes32 entity,
    uint256 tokenId,
    uint256 amount
  ) private {
    if (amount == 0) return;
    BatchScratch storage scratch = BatchScratchLib.get();
    if (entity == scratch.initiator) {
      Uint512 memory owed = scratch.deficit[tokenId];
      if (!WideMath.isZero(owed)) {
        uint256 repaid = WideMath.payableAmount(owed, amount);
        scratch.deficit[tokenId] = WideMath.subtract(owed, repaid);
        amount -= repaid;
        if (amount == 0) return;
      }
    }
    uint256 next = reserves[entity][tokenId] + amount;
    reserves[entity][tokenId] = next;
    GovReserveCheckpoints.record(entity, tokenId, next);
    emit ReserveUpdated(entity, tokenId, next);
  }

  function _decreaseReserve(
    mapping(bytes32 => mapping(uint256 => uint256)) storage reserves,
    bytes32 entity,
    uint256 tokenId,
    uint256 amount
  ) private {
    if (amount == 0) return;
    uint256 current = reserves[entity][tokenId];
    if (current >= amount) {
      uint256 next = current - amount;
      reserves[entity][tokenId] = next;
      GovReserveCheckpoints.record(entity, tokenId, next);
      emit ReserveUpdated(entity, tokenId, next);
      return;
    }
    BatchScratch storage scratch = BatchScratchLib.get();
    if (entity == bytes32(0) || entity != scratch.initiator) revert E3();
    uint256 shortfall = amount - current;
    Uint512 memory owed = scratch.deficit[tokenId];
    if (WideMath.isZero(owed)) scratch.tokens.push(tokenId);
    scratch.deficit[tokenId] = WideMath.add(owed, Uint512(0, shortfall));
    reserves[entity][tokenId] = 0;
    GovReserveCheckpoints.record(entity, tokenId, 0);
    emit ReserveUpdated(entity, tokenId, 0);
  }

  function addDebt(
    mapping(bytes32 => mapping(uint256 => Debt[])) storage debts,
    mapping(bytes32 => mapping(uint256 => uint256)) storage debtIndex,
    mapping(bytes32 => mapping(uint256 => Uint768)) storage debtOutstanding,
    bytes32 debtor,
    uint256 tokenId,
    bytes32 creditor,
    Uint512 memory amount,
    uint256 createdSeq
  ) public {
    if (WideMath.isZero(amount)) return;
    if (block.number > type(uint64).max || createdSeq > type(uint192).max) revert E8();
    Uint768 memory outstanding = debtOutstanding[debtor][tokenId];
    debts[debtor][tokenId].push(Debt({
      amount: amount,
      creditor: creditor,
      createdBlock: uint64(block.number),
      createdSeq: uint192(createdSeq)
    }));
    uint256 index = debts[debtor][tokenId].length - 1;
    if (index == 0) debtIndex[debtor][tokenId] = 0;
    debtOutstanding[debtor][tokenId] = WideMath.add(outstanding, WideMath.expand(amount));
    emit DebtCreated(debtor, creditor, tokenId, amount, index, createdSeq);
  }

  /// @notice Enforce one debtor/token FIFO queue in Depository storage via DELEGATECALL.
  function enforceDebts(
    mapping(bytes32 => mapping(uint256 => uint256)) storage reserves,
    mapping(bytes32 => mapping(uint256 => Debt[])) storage debts,
    mapping(bytes32 => mapping(uint256 => uint256)) storage debtIndex,
    mapping(bytes32 => mapping(uint256 => Uint768)) storage debtOutstanding,
    mapping(bytes32 => uint256) storage activeDebts,
    mapping(bytes32 => uint256) storage inActiveDebts,
    bytes32 entity,
    uint256 tokenId,
    uint256 maxIterations
  ) external {
    Debt[] storage queue = debts[entity][tokenId];
    uint256 length = queue.length;
    if (length == 0) {
      debtIndex[entity][tokenId] = 0;
      return;
    }

    uint256 cursor = debtIndex[entity][tokenId];
    if (cursor >= length) cursor = 0;
    uint256 available = reserves[entity][tokenId];
    uint256 iterationCap = maxIterations == 0 ? type(uint256).max : maxIterations;
    uint256 steps;

    while (cursor < length && steps < iterationCap) {
      steps++;
      Debt storage debt = queue[cursor];
      Uint512 memory amount = debt.amount;
      if (WideMath.isZero(amount)) {
        cursor++;
        continue;
      }
      if (available == 0) break;

      bytes32 creditor = debt.creditor;
      uint256 payableAmount = WideMath.payableAmount(amount, available);
      _decreaseReserve(reserves, entity, tokenId, payableAmount);
      _increaseReserve(reserves, creditor, tokenId, payableAmount);
      debtOutstanding[entity][tokenId] = WideMath.sub(
        debtOutstanding[entity][tokenId], Uint768(0, 0, payableAmount)
      );
      available -= payableAmount;
      amount = WideMath.subtract(amount, payableAmount);

      if (WideMath.isZero(amount)) {
        delete debt.amount;
        emit DebtEnforced(entity, creditor, tokenId, payableAmount, amount, cursor + 1);
        activeDebts[entity]--;
        inActiveDebts[creditor]--;
        delete queue[cursor];
        cursor++;
      } else {
        debt.amount = amount;
        emit DebtEnforced(entity, creditor, tokenId, payableAmount, amount, cursor);
      }
    }

    if (cursor >= length || WideMath.isZero(debtOutstanding[entity][tokenId])) {
      debtIndex[entity][tokenId] = 0;
      assembly ("memory-safe") {
        sstore(queue.slot, 0)
      }
    } else {
      debtIndex[entity][tokenId] = cursor;
    }
  }

  /// @notice Apply finalization delta to collateral, reserves and unsecured debt.
  /// @dev Moved from Depository to keep both Depository and Court comfortably under EIP-170.
  function applyAccountDelta(
    mapping(bytes32 => mapping(uint256 => uint256)) storage reserves,
    mapping(bytes => mapping(uint256 => AccountCollateral)) storage collaterals,
    mapping(bytes32 => mapping(uint256 => Debt[])) storage debts,
    mapping(bytes32 => mapping(uint256 => uint256)) storage debtIndices,
    mapping(bytes32 => mapping(uint256 => Uint768)) storage debtOutstanding,
    mapping(bytes32 => uint256) storage activeDebts,
    mapping(bytes32 => uint256) storage inActiveDebts,
    TokenMetadata[] storage tokens,
    address entityRegistry,
    uint256 currentDebtSeq,
    bytes calldata acct_key,
    uint256 tokenId,
    bytes32 leftEntity,
    bytes32 rightEntity,
    bool negativeDelta,
    Uint512 calldata deltaMagnitude
  ) external returns (uint256 nextDebtSeq) {
    nextDebtSeq = currentDebtSeq;
    AccountCollateral storage col = collaterals[acct_key][tokenId];
    uint256 collateral = col.collateral;

    if (negativeDelta || WideMath.isZero(deltaMagnitude)) {
      if (collateral > 0) _increaseReserve(reserves, rightEntity, tokenId, collateral);
      if (!WideMath.isZero(deltaMagnitude)) {
        nextDebtSeq = _settleShortfall(
          reserves, debts, debtIndices, debtOutstanding, activeDebts, inActiveDebts,
          tokens, entityRegistry, nextDebtSeq, leftEntity, rightEntity, tokenId, deltaMagnitude
        );
      }
    } else {
      Uint512 memory desired = deltaMagnitude;
      if (desired.high != 0 || desired.low >= collateral) {
        if (collateral > 0) _increaseReserve(reserves, leftEntity, tokenId, collateral);
        Uint512 memory shortfall = WideMath.subtract(desired, collateral);
        if (!WideMath.isZero(shortfall)) {
          nextDebtSeq = _settleShortfall(
            reserves, debts, debtIndices, debtOutstanding, activeDebts, inActiveDebts,
            tokens, entityRegistry, nextDebtSeq, rightEntity, leftEntity, tokenId, shortfall
          );
        }
      } else {
        _increaseReserve(reserves, leftEntity, tokenId, desired.low);
        _increaseReserve(reserves, rightEntity, tokenId, collateral - desired.low);
      }
    }
    col.collateral = 0;
    delete col.ondelta;
    GovReserveCheckpoints.recordCollateral(acct_key, tokenId, 0);
  }

  function _settleShortfall(
    mapping(bytes32 => mapping(uint256 => uint256)) storage reserves,
    mapping(bytes32 => mapping(uint256 => Debt[])) storage debts,
    mapping(bytes32 => mapping(uint256 => uint256)) storage debtIndices,
    mapping(bytes32 => mapping(uint256 => Uint768)) storage debtOutstanding,
    mapping(bytes32 => uint256) storage activeDebts,
    mapping(bytes32 => uint256) storage inActiveDebts,
    TokenMetadata[] storage tokens,
    address entityRegistry,
    uint256 currentDebtSeq,
    bytes32 debtor,
    bytes32 creditor,
    uint256 tokenId,
    Uint512 memory amount
  ) private returns (uint256 nextDebtSeq) {
    nextDebtSeq = currentDebtSeq;
    uint256 payAmount = 0;
    if (reserves[debtor][tokenId] > 0) {
      bool locked = GovReserveCheckpoints.isGovShareToken(tokenId)
        && isBlockedGovReserveOutflow(debtor, tokens[tokenId], entityRegistry, bytes32(0));
      uint256 available = locked ? 0 : WideMath.spendable(debtOutstanding[debtor][tokenId], reserves[debtor][tokenId]);
      payAmount = WideMath.payableAmount(amount, available);
      if (payAmount > 0) {
        _decreaseReserve(reserves, debtor, tokenId, payAmount);
        _increaseReserve(reserves, creditor, tokenId, payAmount);
      }
    }
    Uint512 memory remaining = WideMath.subtract(amount, payAmount);
    if (!WideMath.isZero(remaining)) {
      if (creditor == bytes32(0) || debtor == creditor) revert E2();
      nextDebtSeq++;
      addDebt(debts, debtIndices, debtOutstanding, debtor, tokenId, creditor, remaining, nextDebtSeq);
      activeDebts[debtor]++;
      inActiveDebts[creditor]++;
    }
  }

  function _materializeBatchFee(BatchFeeConfig storage cfg) private {
    if (cfg.effectiveAt != 0 && block.timestamp >= cfg.effectiveAt) {
      cfg.feeTokenId = cfg.pendingAmount == 0 ? 0 : cfg.pendingTokenId;
      cfg.feeAmount = cfg.pendingAmount;
      cfg.pendingTokenId = 0;
      cfg.pendingAmount = 0;
      cfg.effectiveAt = 0;
      emit BatchFeeUpdated(cfg.feeTokenId, cfg.feeAmount);
    }
  }

  /// @notice Configure the 1-slot fixed processBatch fee.
  /// @dev Reductions (including disabling to 0) apply immediately; hikes or
  ///      token changes are timelocked together for 7 days. Governance share
  ///      tokens are rejected because issuer outflows can be locked.
  function queueOrApplyBatchFee(
    BatchFeeConfig storage cfg,
    uint256 tokensLength,
    uint16 tokenId,
    uint88 amount
  ) external {
    if (amount > MAX_BATCH_FEE) revert E10();
    if (amount != 0 && (tokenId == 0 || tokenId >= tokensLength || GovReserveCheckpoints.isGovShareToken(tokenId))) {
      revert E11();
    }
    _materializeBatchFee(cfg);
    bool isReduction = amount == 0 || (tokenId == cfg.feeTokenId && amount <= cfg.feeAmount);
    if (isReduction) {
      cfg.feeTokenId = amount == 0 ? 0 : tokenId;
      cfg.feeAmount = amount;
      cfg.pendingTokenId = 0;
      cfg.pendingAmount = 0;
      cfg.effectiveAt = 0;
      emit BatchFeeUpdated(cfg.feeTokenId, cfg.feeAmount);
    } else {
      uint48 effectiveAt = uint48(block.timestamp) + _batchFeeTimelock();
      cfg.pendingTokenId = tokenId;
      cfg.pendingAmount = amount;
      cfg.effectiveAt = effectiveAt;
      emit BatchFeeQueued(tokenId, amount, effectiveAt);
    }
  }

  /// @notice Charge the Foundation processBatch fee after flash-check settlement.
  /// @dev Depository calls this once when the payer and the number of voluntary operations qualify.
  function chargeBatchFee(
    BatchFeeConfig storage cfg,
    mapping(bytes32 => mapping(uint256 => uint256)) storage reserves,
    mapping(bytes32 => mapping(uint256 => Uint768)) storage debtOutstanding,
    bytes32 payer
  ) external {
    if (cfg.effectiveAt == 0 && cfg.feeAmount == 0) return;
    _materializeBatchFee(cfg);
    uint88 fee = cfg.feeAmount;
    uint16 tokenId = cfg.feeTokenId;
    if (fee == 0 || tokenId == 0) return;
    uint256 spendable = WideMath.spendable(debtOutstanding[payer][tokenId], reserves[payer][tokenId]);
    if (spendable < fee) revert E3();
    _decreaseReserve(reserves, payer, tokenId, fee);
    _increaseReserve(reserves, bytes32(uint256(1)), tokenId, fee);
  }
}
