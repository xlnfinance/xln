// SPDX-License-Identifier: UNLICENSED
pragma solidity ^0.8.24;

import "./Types.sol";
import "./custody/GovReserveCheckpoints.sol";
import "./ClauseEvaluator.sol";
import "./IEntityRegistry.sol";
import "./HankoEncoding.sol";
import "./EntityTypes.sol";

/**
 * Court.sol - Library for bilateral account operations
 * EXTERNAL functions execute via DELEGATECALL - bytecode doesn't count toward Depository limit
 *
 * NONCE MODEL (unified, non-sequential):
 *   All state-authorizing signatures include a nonce.
 *   Contract checks: signedNonce > storedNonce (strictly greater).
 *   On success: storedNonce = signedNonce (not +1).
 *   Jumps like 10 → 15 → 234 are valid. Replays fail automatically.
 */
library Court {

  // ═══════════════════════════════════════════════════════════════════════════
  // CANONICAL J-EVENTS (Single Source of Truth - must match j-event-watcher.ts)
  // ═══════════════════════════════════════════════════════════════════════════

  /**
   * @notice Emitted when bilateral account state changes via settlement.
   * @dev Unionified: one entry per account pair, multiple tokens inside.
   *      Includes post-update nonce for watcher correlation.
   */
  event AccountSettled(AccountSettlement[] settled);

  /**
   * @notice Emitted when reserves change during settlement.
   * @dev Mirror of Depository.sol ReserveUpdated - emitted here via DELEGATECALL.
   */
  event ReserveUpdated(bytes32 indexed entity, uint indexed tokenId, uint newBalance);

  // ========== OTHER EVENTS ==========
  event DisputeStarted(
    bytes32 indexed sender,
    bytes32 indexed counterentity,
    uint indexed nonce,
    bool proposerIsLeft,
    bytes32 proofbodyHash,
    bytes32 watchSeed,
    bytes starterInitialArguments,
    bytes starterCounterArguments,
    bytes32 starterCounterProofCommitment,
    uint256 disputeTimeout,
    uint256 disputeStartTimestamp,
    uint32 leftResponseSeconds,
    uint32 rightResponseSeconds,
    bytes proofbody
  );
  event DisputeFinalized(
    bytes32 indexed sender,
    bytes32 indexed counterentity,
    uint indexed nonce,
    bytes32 finalProofbodyHash,
    bytes32 finalizationEvidenceHash,
    bytes proofbody,
    DisputeFinalizationData finalization
  );
  event CounterDisputeRegistered(
    bytes32 indexed sender,
    bytes32 indexed counterentity,
    uint256 indexed nonce,
    bool proposerIsLeft,
    bytes32 proofbodyHash,
    bytes proofbody
  );
  event DebtCreated(bytes32 indexed debtor, bytes32 indexed creditor, uint256 indexed tokenId, Uint512 amount, uint256 debtIndex, uint256 debtSeq);
  event DebtEnforced(bytes32 indexed debtor, bytes32 indexed creditor, uint256 indexed tokenId, uint256 amountPaid, Uint512 remainingAmount, uint256 newDebtIndex);
  // This signature intentionally matches Depository's public event ABI. The
  // library executes by DELEGATECALL, so logs are emitted from Depository.
  event TransformerDeltaClamped(
    bytes32 indexed accountKeyHash,
    uint256 indexed clauseIndex,
    address indexed transformer,
    uint256 tokenId,
    Int768 requestedValue,
    Int768 appliedValue
  );

  // Shared errors (E2..E10, transformer) live in Types.sol.

  uint256 private constant MAX_SETTLEMENT_DIFFS = 32;
  uint256 private constant MAX_SETTLEMENT_FORGIVENESS_IDS = 32;
  // Runtime heights/nonces are exact JavaScript safe integers. Keep the top
  // representable value reserved for the one unilateral finalization successor
  // so every live Account state remains closable without emitting an unsafe J
  // event. Financial uint256 values are intentionally not subject to this cap.
  function _requireLiveAccountNonce(uint256 nonce) private pure {
    if (nonce >= JS_SAFE_NONCE_MAX) revert E10();
  }

  // Reserve JS_SAFE_NONCE_MAX - 1 strictly for final dispute exit so collateral
  // can never remain stranded at nonce = JS_SAFE_NONCE_MAX - 2.
  function _requireCooperativeAccountNonce(uint256 nonce) private pure {
    if (nonce >= JS_SAFE_NONCE_MAX - 1) revert E10();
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
  ) external {
    if (WideMath.isZero(amount)) return;
    // The generation is stored narrowed; a truncated block or seq would let a
    // recreated debt alias a retired one at a reused queue index.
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

  /// @notice Enforce one debtor/token FIFO without exposing Depository internals.
  /// @dev This is account-owned queue logic. The mappings remain in Depository
  ///      storage and are reached through DELEGATECALL, preserving the layout.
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
        // Checked on both sides: an underflow means live debt accounting diverged.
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
      // Every remaining slot in [0..length-1] was already zeroed when paid or forgiven.
      // Reset array length in strict O(1) instead of solc's O(N) `delete queue`
      // cleanup loop, preventing a gas bomb on the final debt settlement after long FIFO history.
      assembly ("memory-safe") {
        sstore(queue.slot, 0)
      }
    } else {
      debtIndex[entity][tokenId] = cursor;
    }
  }

  function increaseReserve(
    mapping(bytes32 => mapping(uint256 => uint256)) storage reserves,
    bytes32 entity,
    uint256 tokenId,
    uint256 amount
  ) external {
    _increaseReserve(reserves, entity, tokenId, amount);
  }

  function _increaseReserve(
    mapping(bytes32 => mapping(uint256 => uint256)) storage reserves,
    bytes32 entity,
    uint256 tokenId,
    uint256 amount
  ) private {
    if (amount == 0) return;
    // Implicit flash: an inflow to the batch initiator first repays what it
    // spent ahead of holding it.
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
    uint256 current = reserves[entity][tokenId];
    uint256 next = current + amount;
    reserves[entity][tokenId] = next;
    GovReserveCheckpoints.record(entity, tokenId, next);
    emit ReserveUpdated(entity, tokenId, next);
  }

  function decreaseReserve(
    mapping(bytes32 => mapping(uint256 => uint256)) storage reserves,
    bytes32 entity,
    uint256 tokenId,
    uint256 amount
  ) external {
    _decreaseReserve(reserves, entity, tokenId, amount);
  }

  function _decreaseReserve(
    mapping(bytes32 => mapping(uint256 => uint256)) storage reserves,
    bytes32 entity,
    uint256 tokenId,
    uint256 amount
  ) private {
    _decreaseReserveCore(reserves, entity, tokenId, amount, true);
  }

  function _decreaseReserveCore(
    mapping(bytes32 => mapping(uint256 => uint256)) storage reserves,
    bytes32 entity,
    uint256 tokenId,
    uint256 amount,
    bool recordCheckpoint
  ) private {
    if (amount == 0) return;
    uint256 current = reserves[entity][tokenId];
    if (current >= amount) {
      uint256 next = current - amount;
      reserves[entity][tokenId] = next;
      if (recordCheckpoint) GovReserveCheckpoints.record(entity, tokenId, next);
      emit ReserveUpdated(entity, tokenId, next);
      return;
    }
    // Implicit flash: only the batch initiator may overdraw, and only inside
    // processBatch (initiator is zero otherwise). Callers gate this on the
    // initiator having no outstanding debt for the token, so a debtor cannot
    // route value around FIFO enforcement. Depository reverts the batch unless
    // every deficit is repaid by its end.
    BatchScratch storage scratch = BatchScratchLib.get();
    if (entity == bytes32(0) || entity != scratch.initiator) revert E3();
    uint256 shortfall = amount - current;
    Uint512 memory owed = scratch.deficit[tokenId];
    if (WideMath.isZero(owed)) scratch.tokens.push(tokenId);
    scratch.deficit[tokenId] = WideMath.add(owed, Uint512(0, shortfall));
    reserves[entity][tokenId] = 0;
    if (recordCheckpoint) GovReserveCheckpoints.record(entity, tokenId, 0);
    emit ReserveUpdated(entity, tokenId, 0);
  }

  /// @dev Spendable-balance gate shared by every reserve outflow: the plain
  ///      reserve net of outstanding debt, or unlimited for a debt-free batch
  ///      initiator (implicit flash, repaid before the batch ends).
  function _canSpend(
    mapping(bytes32 => mapping(uint256 => uint256)) storage reserves,
    mapping(bytes32 => mapping(uint256 => Uint768)) storage debtOutstanding,
    bytes32 entity,
    uint256 tokenId,
    Uint512 memory amount
  ) private view returns (bool) {
    if (amount.high == 0 && amount.low <= _spendableReserve(reserves, debtOutstanding, entity, tokenId)) return true;
    return entity != bytes32(0)
      && entity == BatchScratchLib.get().initiator
      && WideMath.isZero(debtOutstanding[entity][tokenId]);
  }

  function canSpend(
    mapping(bytes32 => mapping(uint256 => uint256)) storage reserves,
    mapping(bytes32 => mapping(uint256 => Uint768)) storage debtOutstanding,
    bytes32 entity,
    uint256 tokenId,
    uint256 amount
  ) external view returns (bool) {
    return _canSpend(reserves, debtOutstanding, entity, tokenId, Uint512(0, amount));
  }

  /// @dev Custody uses the exact uint256 asset representation.
  function _increaseCollateral(AccountCollateral storage col, uint256 amount) private returns (uint256 updated) {
    updated = col.collateral;
    if (amount == 0) return updated;
    updated += amount;
    col.collateral = updated;
  }

  function _decreaseCollateral(AccountCollateral storage col, uint256 amount) private {
    if (amount == 0) return;
    uint256 current = col.collateral;
    if (current < amount) revert E3();
    col.collateral = current - amount;
  }
  // The account's left/right entity ids ride every transformer call: the stock
  // ClauseEvaluator resolves cross-j pull ratios from the Depository reveal
  // registry keyed by the pull beneficiary, and a transformer must never derive
  // them from untrusted argument bytes.
  bytes4 private constant APPLY_TRANSFORMER_BATCH_SELECTOR =
    bytes4(keccak256("applyBatch((int256,uint256,uint256)[],uint256[],bytes,bytes,bytes,uint256,uint256,bytes32,bytes32,uint256,uint256,uint32,uint32)"));
  bytes4 private constant DECODE_TRANSFORMER_ARGUMENT_LIST_SELECTOR =
    bytes4(keccak256("decodeTransformerArgumentListStrict(bytes)"));
  bytes4 private constant MAX_REVEAL_DEADLINE_SELECTOR = bytes4(keccak256("maxRevealDeadline(bytes)"));
  // Keep room for strict return validation and cold full-width settlement rows.
  // A fixed 2M starved otherwise executable small proofs under a 5M transaction.
  uint256 private constant TRANSFORMER_POST_CALL_GAS_RESERVE = 100_000;
  uint256 private constant TRANSFORMER_SETTLEMENT_GAS_PER_TOKEN = 200_000;
  uint256 private constant TRANSFORMER_ARGUMENT_DECODE_GAS_LIMIT = 500_000;

  // ========== PURE HELPERS ==========

  function encodeDisputeHash(
    uint nonce, bool startedByLeft,
    bool initialProposerIsLeft,
    uint256 timeout,
    uint32 leftResponseSeconds,
    uint32 rightResponseSeconds,
    bytes32 proofbodyHash,
    uint256 disputeStartTimestamp,
    bytes memory starterInitialArguments,
    bytes memory starterCounterArguments,
    bytes32 starterCounterProofCommitment
  ) external pure returns (bytes32) {
    bytes32 initialCommitment = _argumentCommitment(
      starterInitialArguments,
      startedByLeft,
      disputeStartTimestamp
    );
    bytes32 counterCommitment = _argumentCommitment(
      starterCounterArguments,
      startedByLeft,
      disputeStartTimestamp
    );
    return _encodeDisputeHash(
      nonce,
      startedByLeft,
      initialProposerIsLeft,
      timeout,
      leftResponseSeconds,
      rightResponseSeconds,
      proofbodyHash,
      disputeStartTimestamp,
      initialCommitment,
      counterCommitment,
      starterCounterProofCommitment,
      0,
      bytes32(0),
      false
    );
  }

  function _encodeDisputeHash(
    uint nonce, bool startedByLeft,
    bool initialProposerIsLeft,
    uint256 timeout,
    uint32 leftResponseSeconds,
    uint32 rightResponseSeconds,
    bytes32 proofbodyHash,
    uint256 disputeStartTimestamp,
    bytes32 starterInitialArgumentsCommitment,
    bytes32 starterCounterArgumentsCommitment,
    bytes32 starterCounterProofCommitment,
    uint256 counterNonce,
    bytes32 counterProofbodyHash,
    bool counterProposerIsLeft
  ) internal pure returns (bytes32) {
    return keccak256(abi.encodePacked(
      nonce,
      startedByLeft,
      initialProposerIsLeft,
      timeout,
      leftResponseSeconds,
      rightResponseSeconds,
      proofbodyHash,
      disputeStartTimestamp,
      starterInitialArgumentsCommitment,
      starterCounterArgumentsCommitment,
      starterCounterProofCommitment,
      counterNonce,
      counterProofbodyHash,
      counterProposerIsLeft
    ));
  }

  function _argumentCommitment(
    bytes memory arguments,
    bool startedByLeft,
    uint256 disputeStartTimestamp
  ) internal pure returns (bytes32) {
    return keccak256(abi.encode(arguments, startedByLeft, disputeStartTimestamp));
  }

  function _counterProofCommitment(
    uint256 counterNonce,
    bool counterProposerIsLeft,
    bytes32 counterProofbodyHash
  ) internal pure returns (bytes32) {
    return keccak256(abi.encode(counterNonce, counterProposerIsLeft, counterProofbodyHash));
  }

  function _counterStarterArgumentsCommitment(
    AccountInfo storage account,
    uint256 counterNonce,
    bool counterProposerIsLeft,
    bytes32 counterProofbodyHash
  ) private view returns (bytes32) {
    // The starter can precommit positional evidence for exactly one known
    // newer branch, but must never gain veto power over another valid newer
    // bilateral proof. A different selected branch therefore receives empty
    // starter-side evidence instead of mismatched positional arguments.
    return _counterProofCommitment(
      counterNonce,
      counterProposerIsLeft,
      counterProofbodyHash
    ) == account.starterCounterProofCommitment
      ? account.starterCounterArgumentsCommitment
      : _argumentCommitment("", account.disputeStartedByLeft, account.disputeStartTimestamp);
  }

  function _validateProofBody(
    ProofBody memory proofbody
  ) private pure returns (bytes32 bodyHash, bytes memory encodedProofbody) {
    if (uint256(proofbody.leftResponseSeconds) + uint256(proofbody.rightResponseSeconds) > MAX_DISPUTE_SECONDS) {
      revert E10();
    }
    if (proofbody.tokenIds.length != proofbody.offdeltas.length) revert E8();
    if (proofbody.tokenIds.length > MAX_DISPUTE_PROOF_TOKENS) revert E10();
    if (proofbody.transformers.length > MAX_DISPUTE_TRANSFORMERS) revert E10();
    for (uint256 i = 0; i < proofbody.tokenIds.length; i++) {
      if (i > 0 && proofbody.tokenIds[i - 1] >= proofbody.tokenIds[i]) revert E8();
    }
    for (uint256 i = 0; i < proofbody.transformers.length; i++) {
      (bool ok,) = _allowanceBitmask(proofbody.transformers[i].allowances, proofbody.tokenIds.length);
      if (!ok) revert E8();
    }
    encodedProofbody = abi.encode(proofbody);
    if (encodedProofbody.length > MAX_DISPUTE_PROOF_BODY_BYTES) revert E10();
    bodyHash = keccak256(encodedProofbody);
  }

  function _validateInitialDisputeProof(
    InitialDisputeProof memory params
  ) private pure returns (bytes memory encodedProofbody) {
    bytes32 bodyHash;
    (bodyHash, encodedProofbody) = _validateProofBody(params.initialProofbody);
    if (bodyHash != params.proofbodyHash) revert IDepositoryDelegateErrorAbi.E9();
    if (params.initialProofbody.watchSeed != params.watchSeed) revert IDepositoryDelegateErrorAbi.E9();
    if (
      params.starterInitialArguments.length + params.starterCounterArguments.length
        > MAX_DISPUTE_STARTER_ARGUMENT_BYTES
    ) revert E10();
  }

  // Account is a linked library, so production entry points execute by
  // DELEGATECALL and address(this) is the Depository. Never pass either domain
  // component into a verifier: a caller-controlled chain/address would make it
  // accept a signature for a different jurisdiction.
  function _encodeCooperativeUpdateHankoPayload(
    bytes memory acct_key,
    uint nonce,
    SettlementDiff[] memory diffs,
    DebtForgiveness[] memory forgiveDebts
  ) private view returns (bytes memory) {
    return HankoEncoding.encodeCooperativeUpdate(
      block.chainid,
      address(this),
      acct_key,
      nonce,
      diffs,
      forgiveDebts
    );
  }

  function _cooperativeUpdateHankoHash(
    bytes memory acct_key,
    uint nonce,
    SettlementDiff[] memory diffs,
    DebtForgiveness[] memory forgiveDebts
  ) private view returns (bytes32) {
    return keccak256(_encodeCooperativeUpdateHankoPayload(acct_key, nonce, diffs, forgiveDebts));
  }

  function _encodeDisputeProofHankoPayload(
    bytes memory acct_key,
    uint nonce,
    bool proposerIsLeft,
    bytes32 proofbodyHash,
    bytes32 watchSeed
  ) private view returns (bytes memory) {
    return HankoEncoding.encodeDisputeProof(
      block.chainid,
      address(this),
      acct_key,
      nonce,
      proposerIsLeft,
      proofbodyHash,
      watchSeed
    );
  }

  function _disputeProofHankoHash(
    bytes memory acct_key,
    uint nonce,
    bool proposerIsLeft,
    bytes32 proofbodyHash,
    bytes32 watchSeed
  ) private view returns (bytes32) {
    return keccak256(_encodeDisputeProofHankoPayload(
      acct_key,
      nonce,
      proposerIsLeft,
      proofbodyHash,
      watchSeed
    ));
  }

  // ========== HANKO VERIFICATION ==========

  /// @notice Verify dispute proof with hanko (entity-level signature)
  function verifyDisputeProofHanko(
    address entityRegistry,
    bytes memory acct_key,
    uint nonce,
    bool proposerIsLeft,
    bytes32 proofbodyHash,
    bytes32 watchSeed,
    bytes memory hanko,
    bytes32 expectedEntity
  ) private view returns (bool success) {
    bytes32 hash = _disputeProofHankoHash(
      acct_key,
      nonce,
      proposerIsLeft,
      proofbodyHash,
      watchSeed
    );
    // This verifies historical bilateral evidence. Previous-board signatures
    // must remain valid during the grace window or a board rotation could erase
    // an already signed account state before either side can enforce it.
    (bytes32 recoveredEntity, bool valid) = IEntityRegistry(entityRegistry).verifyHankoSignature(hanko, hash);
    return valid && recoveredEntity == expectedEntity;
  }

  /// @notice Validate a finalization against durable dispute commitments and
  /// return the exact left/right transformer evidence to apply.
  /// @dev Kept in the linked library so the Depository remains deployable under
  /// EIP-170. This function executes by DELEGATECALL over Depository storage.
  /// Signed state (body/hash/nonce) and transformer execution are strict. Only
  /// a malformed dynamic argument wrapper decodes to empty evidence; the signed
  /// transformer then decides whether that evidence is sufficient.
  function prepareDisputeFinalization(
    mapping(bytes => AccountInfo) storage _accounts,
    bytes32 entityId,
    FinalDisputeProof memory params,
    address entityRegistry,
    address canonicalClauseEvaluator
  ) external returns (
    bytes memory leftArguments,
    bytes memory rightArguments,
    uint256 leftArgumentsTimestamp,
    uint256 rightArgumentsTimestamp,
    uint256 eventInitialNonce,
    bytes32 finalProofbodyHash,
    uint256 disputeStartTimestamp,
    uint256 disputeTimeout,
    uint32 leftResponseSeconds,
    uint32 rightResponseSeconds
  ) {
    _requireLiveAccountNonce(params.initialNonce);
    _requireLiveAccountNonce(params.finalNonce);
    (finalProofbodyHash,) = _validateProofBody(params.finalProofbody);
    if (
      params.starterArguments.length > MAX_DISPUTE_STARTER_ARGUMENT_BYTES ||
      params.otherArguments.length > MAX_DISPUTE_STARTER_ARGUMENT_BYTES
    ) revert E10();
    bytes memory acct_key = orderedAccountKey(entityId, params.counterentity);
    AccountInfo storage account = _accounts[acct_key];
    uint256 starterArgumentsTimestamp = block.timestamp;
    eventInitialNonce = params.initialNonce;

    // There is one canonical finalization path: an observed dispute followed by
    // either the non-starter's newer jointly signed state or the committed
    // initial state under the timeout rules below. A historical pair of ordinary
    // state signatures is not fresh consent to bypass the challenge window.
    if (params.cooperative) revert E2();
    {
      bytes32 storedHash = account.disputeHash;
      if (storedHash == bytes32(0)) revert IDepositoryDelegateErrorAbi.E5();
      if (params.initialNonce != account.nonce) revert E2();
      if (params.initialProofbodyHash != account.disputeInitialProofbodyHash) revert IDepositoryDelegateErrorAbi.E9();
      if (params.startedByLeft != account.disputeStartedByLeft) revert IDepositoryDelegateErrorAbi.E9();

      bytes32 expectedHash = _encodeDisputeHash(
        account.nonce,
        account.disputeStartedByLeft,
        account.disputeInitialProposerIsLeft,
        account.disputeTimeout,
        account.leftResponseSeconds,
        account.rightResponseSeconds,
        account.disputeInitialProofbodyHash,
        account.disputeStartTimestamp,
        account.starterInitialArgumentsCommitment,
        account.starterCounterArgumentsCommitment,
        account.starterCounterProofCommitment,
        account.disputeCounterNonce,
        account.disputeCounterProofbodyHash,
        account.disputeCounterProposerIsLeft
      );
      if (storedHash != expectedHash) revert IDepositoryDelegateErrorAbi.E9();
      if (
        params.finalProofbody.leftResponseSeconds != account.leftResponseSeconds ||
        params.finalProofbody.rightResponseSeconds != account.rightResponseSeconds
      ) revert IDepositoryDelegateErrorAbi.E9();
      bool senderIsCounterparty = params.startedByLeft != (entityId < params.counterentity);
      // Dynamic `otherArguments` belong exclusively to the non-starter. A
      // starter timing out its own dispute may execute signed logic, but may
      // never impersonate the peer's live fill/secret choices. A delegated
      // watchtower acts under the non-starter Entity and remains authorized.
      if (!senderIsCounterparty && params.otherArguments.length != 0) revert E2();
      bytes32 expectedStarterArgumentsCommitment;
      bool hasSelectedCounterProof = account.disputeCounterNonce != 0;
      if (hasSelectedCounterProof) {
        // A registered response wins state selection before T. Starting from
        // the earliest executable second (T, or max(T, D) + 1 when Payments or Pulls
        // exist because their evidence may arrive until D), the
        // non-starter gets one exclusive response window to finalize with live
        // otherArguments before the starter may close with empty peer args.
        uint256 minFinalizeTime = !senderIsCounterparty
          ? _starterMinFinalizeTime(
              account,
              _proofBodyMaxRevealDeadline(params.finalProofbody, canonicalClauseEvaluator),
              true
            )
          : account.disputeTimeout;
        if (block.timestamp < minFinalizeTime) revert E2();
        if (params.finalNonce != account.disputeCounterNonce) revert E2();
        if (params.proposerIsLeft != account.disputeCounterProposerIsLeft) {
          revert IDepositoryDelegateErrorAbi.E9();
        }
        if (finalProofbodyHash != account.disputeCounterProofbodyHash) {
          revert IDepositoryDelegateErrorAbi.E9();
        }
        // Counter registration already verified the exact body identity under
        // the starter's inner Hanko and the non-starter's fresh outer Hanko.
        // Requiring that inner signature again against the *finalizer's*
        // counterentity would let the registering non-starter disappear and
        // lock the Account forever. After T either current-board outer caller
        // may execute the stored identity; no second inner authority exists.
        // `sig` is deliberately ignored here: one watchtower transaction can
        // land on either side of T and must carry it for pre-T registration,
        // while the post-T selected path has already authenticated it.
        expectedStarterArgumentsCommitment = _counterStarterArgumentsCommitment(
          account,
          params.finalNonce,
          params.proposerIsLeft,
          finalProofbodyHash
        );
      } else if (params.sig.length > 0) {
        // The starter necessarily holds older counterparty signatures. Letting
        // the starter submit one here would turn any stale N+1 into an immediate
        // close and deny the counterparty its window to reveal N+2. The outer
        // batch signature therefore must belong to the non-starter.
        if (!senderIsCounterparty) revert E2();
        if (params.finalNonce < account.nonce) revert E2();
        if (
          params.finalNonce == account.nonce &&
          (!params.proposerIsLeft || account.disputeInitialProposerIsLeft)
        ) revert E2();
        if (!verifyDisputeProofHanko(
          entityRegistry,
          acct_key,
          params.finalNonce,
          params.proposerIsLeft,
          finalProofbodyHash,
          params.finalProofbody.watchSeed,
          params.sig,
          params.counterentity
        )) revert E4();
        // Mutual consent without an open reveal still closes immediately. A newer
        // state containing Payments or Pulls must have been locked by processCounterDisputes
        // before T; accepting it for the first time at T would recreate the
        // exact miner-ordering race this lock exists to remove.
        if (_proofBodyMaxRevealDeadline(params.finalProofbody, canonicalClauseEvaluator) != 0) revert E2();
        expectedStarterArgumentsCommitment = _counterStarterArgumentsCommitment(
          account,
          params.finalNonce,
          params.proposerIsLeft,
          finalProofbodyHash
        );
      } else {
        if (params.finalNonce != account.nonce) revert E2();
        if (params.proposerIsLeft != account.disputeInitialProposerIsLeft) {
          revert IDepositoryDelegateErrorAbi.E9();
        }
        if (finalProofbodyHash != account.disputeInitialProofbodyHash) revert IDepositoryDelegateErrorAbi.E9();
        // The starter has no fresh response from the non-starter and must wait.
        // The non-starter may immediately accept an initial proof without Payments or Pulls.
        // Otherwise the evaluator blocks finalization while evidence may still arrive
        // and the non-starter has no newer nonce to register a counter-proof;
        // grant the same exclusive response window after max(T, D) + 1 so
        // starter cannot zero-fill peer swaps at max(T, D) + 1.
        uint256 revealDeadline = _proofBodyMaxRevealDeadline(params.finalProofbody, canonicalClauseEvaluator);
        uint256 minFinalizeTime = !senderIsCounterparty
          ? _starterMinFinalizeTime(account, revealDeadline, false)
          : (revealDeadline != 0 ? account.disputeTimeout : 0);
        if (block.timestamp < minFinalizeTime) revert E2();
        expectedStarterArgumentsCommitment = account.starterInitialArgumentsCommitment;
      }

      if (
        _argumentCommitment(
          params.starterArguments,
          account.disputeStartedByLeft,
          account.disputeStartTimestamp
        ) != expectedStarterArgumentsCommitment
      ) revert IDepositoryDelegateErrorAbi.E9();
      starterArgumentsTimestamp = account.disputeStartTimestamp;
      eventInitialNonce = account.nonce;
    }

    leftArguments = params.startedByLeft ? params.starterArguments : params.otherArguments;
    rightArguments = params.startedByLeft ? params.otherArguments : params.starterArguments;
    leftArgumentsTimestamp = block.timestamp;
    rightArgumentsTimestamp = block.timestamp;
    if (params.startedByLeft) {
      leftArgumentsTimestamp = starterArgumentsTimestamp;
    } else {
      rightArgumentsTimestamp = starterArgumentsTimestamp;
    }

    // Capture the dispute clock BEFORE clearing. applyPull validates both the
    // lower bound (this dispute's start) and the signed role-specific upper
    // bound; finalization uses the signed sum of the two response windows.
    disputeStartTimestamp = account.disputeStartTimestamp;
    disputeTimeout = account.disputeTimeout;
    leftResponseSeconds = account.leftResponseSeconds;
    rightResponseSeconds = account.rightResponseSeconds;

    // Publish no partially-cleared dispute state. Any later failure reverts the
    // entire processBatch transaction and restores these fields atomically.
    account.disputeHash = bytes32(0);
    account.disputeTimeout = 0;
    account.disputeStartTimestamp = 0;
    account.leftResponseSeconds = 0;
    account.rightResponseSeconds = 0;
    account.disputeInitialProofbodyHash = bytes32(0);
    account.disputeInitialProposerIsLeft = false;
    account.disputeCounterNonce = 0;
    account.disputeCounterProofbodyHash = bytes32(0);
    account.disputeCounterProposerIsLeft = false;
    account.starterInitialArgumentsCommitment = bytes32(0);
    account.starterCounterArgumentsCommitment = bytes32(0);
    account.starterCounterProofCommitment = bytes32(0);
    account.disputeStartedByLeft = false;
  }

  function _starterMinFinalizeTime(
    AccountInfo storage account,
    uint256 revealDeadline,
    bool alwaysIncludeResponseWindow
  ) private view returns (uint256 minFinalizeTime) {
    minFinalizeTime = account.disputeTimeout;
    if (revealDeadline > 0) {
      if (revealDeadline > minFinalizeTime) minFinalizeTime = revealDeadline;
      minFinalizeTime += 1;
    } else if (!alwaysIncludeResponseWindow) {
      return minFinalizeTime;
    }
    minFinalizeTime += _nonStarterResponseSeconds(account);
  }

  function _nonStarterResponseSeconds(AccountInfo storage account) private view returns (uint256) {
    return account.disputeStartedByLeft ? account.rightResponseSeconds : account.leftResponseSeconds;
  }

  // Reserve the first half for the owner, including any odd second.
  // A shorter signed appointment narrows the shared tail further.
  function _requireWatchtowerWindow(uint256 end, uint256 duration, uint256 authorized) private view {
    uint256 shared = duration / 2;
    if (block.timestamp < end - (authorized < shared ? authorized : shared)) revert E2();
  }

  /// @dev A reveal deadline is a protocol semantic of the immutable canonical
  /// ClauseEvaluator only. Arbitrary signed transformers do not gain an
  /// implicit delay merely by using a similar private ABI. Conversely, a
  /// malformed canonical batch cannot masquerade as reveal-free: the strict
  /// decoder failure is converted into the same fatal transformer error used
  /// during execution, leaving the active dispute untouched.
  function _proofBodyMaxRevealDeadline(ProofBody memory proofbody, address canonicalClauseEvaluator)
    private
    view
    returns (uint256 maxDeadline)
  {
    for (uint256 i = 0; i < proofbody.transformers.length; i++) {
      TransformerClause memory clause = proofbody.transformers[i];
      if (clause.transformerAddress != canonicalClauseEvaluator) continue;
      (bool ok, bytes memory result) = canonicalClauseEvaluator.staticcall(
        abi.encodeWithSelector(MAX_REVEAL_DEADLINE_SELECTOR, clause.encodedBatch)
      );
      if (!ok || result.length != 32) {
        revert IDepositoryDelegateErrorAbi.TransformerExecutionFailed();
      }
      uint256 clauseDeadline = abi.decode(result, (uint256));
      if (clauseDeadline > maxDeadline) maxDeadline = clauseDeadline;
    }
  }

  /// @notice Execute one user-signed transformer clause.
  /// @dev A transformer is the executable meaning of the signed dispute state,
  /// not optional evidence. Missing code, revert/OOG, or malformed output must
  /// revert the whole finalization and leave the dispute active. We forward all
  /// remaining gas except the Depository reserve for these token rows.
  function _applyTransformer(
    Int768[] memory deltas,
    uint[] memory tokenIds,
    TransformerClause memory tc,
    bytes memory leftArguments,
    bytes memory rightArguments,
    uint256 leftArgumentsTimestamp,
    uint256 rightArgumentsTimestamp,
    bytes32 leftEntity,
    bytes32 rightEntity,
    uint256 disputeStartTimestamp,
    uint256 disputeTimeout,
    uint32 leftResponseSeconds,
    uint32 rightResponseSeconds
  ) private view returns (Int768[] memory newDeltas) {
    if (tc.transformerAddress.code.length == 0) revert IDepositoryDelegateErrorAbi.TransformerExecutionFailed();
    if (tc.encodedBatch.length + leftArguments.length + rightArguments.length >> 18 != 0) {
      revert IDepositoryDelegateErrorAbi.TransformerExecutionFailed();
    }

    bytes memory callData = abi.encodeWithSelector(
      APPLY_TRANSFORMER_BATCH_SELECTOR,
      deltas,
      tokenIds,
      tc.encodedBatch,
      leftArguments,
      rightArguments,
      leftArgumentsTimestamp,
      rightArgumentsTimestamp,
      leftEntity,
      rightEntity,
      disputeStartTimestamp,
      disputeTimeout,
      leftResponseSeconds,
      rightResponseSeconds
    );
    uint256 remainingGas = gasleft();
    uint256 settlementReserve = TRANSFORMER_POST_CALL_GAS_RESERVE + tokenIds.length * TRANSFORMER_SETTLEMENT_GAS_PER_TOKEN;
    // Preserve the previous allowance for already-signed large proofs.
    if (settlementReserve > 2_000_000) settlementReserve = 2_000_000;
    if (remainingGas <= settlementReserve) revert IDepositoryDelegateErrorAbi.TransformerGasBudgetUnavailable();
    uint256 callGas = remainingGas - settlementReserve;

    bool callOk;
    uint256 returnSize;
    address transformer = tc.transformerAddress;
    assembly ("memory-safe") {
      callOk := staticcall(callGas, transformer, add(callData, 0x20), mload(callData), 0, 0)
      returnSize := returndatasize()
    }
    if (!callOk) {
      // The cross-j reveal-window barrier and a missing registry are scheduling
      // and evidence conditions, not transformer faults. Bubble them verbatim
      // so operators and the runtime's finalize scheduler see the true reason
      // instead of a generic execution failure. Every other transformer
      // failure still collapses to TransformerExecutionFailed.
      if (returnSize >= 4) {
        bytes memory reason = new bytes(returnSize);
        assembly ("memory-safe") {
          returndatacopy(add(reason, 0x20), 0, returnSize)
        }
        bytes4 reasonSelector;
        assembly ("memory-safe") {
          reasonSelector := mload(add(reason, 0x20))
        }
        if (
          reasonSelector == ClauseEvaluator.RevealWindowActive.selector ||
          reasonSelector == ClauseEvaluator.PullRevealRegistryUnavailable.selector
        ) {
          assembly ("memory-safe") {
            revert(add(reason, 0x20), returnSize)
          }
        }
      }
      revert IDepositoryDelegateErrorAbi.TransformerExecutionFailed();
    }

    uint256 expectedReturnSize = 0x40 + deltas.length * 0x60;
    if (returnSize != expectedReturnSize) revert IDepositoryDelegateErrorAbi.TransformerExecutionFailed();

    bytes memory returnData = new bytes(returnSize);
    assembly ("memory-safe") {
      returndatacopy(add(returnData, 0x20), 0, returnSize)
    }
    uint256 arrayOffset;
    uint256 arrayLength;
    assembly ("memory-safe") {
      arrayOffset := mload(add(returnData, 0x20))
      arrayLength := mload(add(returnData, 0x40))
    }
    if (arrayOffset != 0x20 || arrayLength != deltas.length) revert IDepositoryDelegateErrorAbi.TransformerExecutionFailed();

    newDeltas = abi.decode(returnData, (Int768[]));
    return newDeltas;
  }

  function _applyTransformers(
    bytes32 accountKeyHash,
    ProofBody memory proofbody,
    Int768[] memory deltas,
    bytes memory leftArguments,
    bytes memory rightArguments,
    uint256 leftArgumentsTimestamp,
    uint256 rightArgumentsTimestamp,
    bytes32 leftEntity,
    bytes32 rightEntity,
    address argumentDecoder,
    uint256 disputeStartTimestamp,
    uint256 disputeTimeout,
    uint32 leftResponseSeconds,
    uint32 rightResponseSeconds
  ) private returns (Int768[] memory) {
    if (proofbody.transformers.length == 0) return deltas;
    bytes[] memory decodedLeft = _decodeTransformerArgumentList(leftArguments, argumentDecoder);
    bytes[] memory decodedRight = _decodeTransformerArgumentList(rightArguments, argumentDecoder);
    for (uint256 i = 0; i < proofbody.transformers.length; i++) {
      TransformerClause memory tc = proofbody.transformers[i];
      (bool validAllowances, uint256 allowedMask) = _allowanceBitmask(tc.allowances, deltas.length);
      if (!validAllowances) {
        revert IDepositoryDelegateErrorAbi.TransformerExecutionFailed();
      }

      Int768[] memory newDeltas = _applyTransformer(
        deltas,
        proofbody.tokenIds,
        tc,
        i < decodedLeft.length ? decodedLeft[i] : bytes(""),
        i < decodedRight.length ? decodedRight[i] : bytes(""),
        leftArgumentsTimestamp,
        rightArgumentsTimestamp,
        leftEntity,
        rightEntity,
        disputeStartTimestamp,
        disputeTimeout,
        leftResponseSeconds,
        rightResponseSeconds
      );

      for (uint256 j = 0; j < deltas.length; j++) {
        if ((allowedMask & (uint256(1) << j)) == 0 && !WideMath.equal(newDeltas[j], deltas[j])) {
          revert IDepositoryDelegateErrorAbi.TransformerExecutionFailed();
        }
      }

      for (uint256 j = 0; j < tc.allowances.length; j++) {
        Allowance memory allow = tc.allowances[j];
        uint256 deltaIndex = allow.deltaIndex;
        Int768 memory requestedValue = newDeltas[deltaIndex];
        Int768 memory appliedValue = _clampTransformerValue(
          deltas[deltaIndex],
          requestedValue,
          allow.rightAllowance,
          allow.leftAllowance
        );
        if (!WideMath.equal(appliedValue, requestedValue)) {
          emit TransformerDeltaClamped(
            accountKeyHash,
            i,
            tc.transformerAddress,
            proofbody.tokenIds[deltaIndex],
            requestedValue,
            appliedValue
          );
          newDeltas[deltaIndex] = appliedValue;
        }
      }
      deltas = newDeltas;
    }
    return deltas;
  }

  /// @notice Derive the exact bilateral settlement deltas before custody effects.
  /// @dev Account owns signed delta arithmetic and execution of every transformer
  ///      clause signed in ProofBody. Depository consumes only the resulting
  ///      signed-magnitude values when moving collateral, reserves, and debt.
  ///      Every signed admission calls _validateProofBody; finalization repeats
  ///      that validation, including the watchtower path. Its <=32 clauses each
  ///      permit at most uint256.max movement per token. Starting from signed512
  ///      offdelta + reachable |ondelta|<2^310, every applied result has magnitude
  ///      <2^511 + 2^310 + 32*2^256 <2^512. Arbitrary transformer return values
  ///      are compared/clamped in Int768 BEFORE narrowing the final magnitude.
  ///      In particular, a signed offdelta at its positive endpoint followed by
  ///      a left R2C remains executable; later custody never invalidates its sum.
  function prepareSettlementDeltas(
    mapping(bytes => mapping(uint256 => AccountCollateral)) storage collaterals,
    bytes memory acctKey,
    ProofBody memory proofbody,
    bytes memory leftArguments,
    bytes memory rightArguments,
    uint256 leftArgumentsTimestamp,
    uint256 rightArgumentsTimestamp,
    bytes32 leftEntity,
    bytes32 rightEntity,
    address argumentDecoder,
    uint256 disputeStartTimestamp,
    uint256 disputeTimeout,
    uint32 leftResponseSeconds,
    uint32 rightResponseSeconds
  ) external returns (Int768[] memory deltas) {
    uint256 tokenCount = proofbody.tokenIds.length;
    deltas = new Int768[](tokenCount);
    for (uint256 i = 0; i < tokenCount; i++) {
      uint256 tokenId = proofbody.tokenIds[i];
      deltas[i] = WideMath.add(
        WideMath.expand(collaterals[acctKey][tokenId].ondelta),
        WideMath.expand(proofbody.offdeltas[i])
      );
    }

    // Every signed clause must execute. Missing code, revert/OOG, malformed
    // output, or invalid allowances revert the entire dispute finalization.
    deltas = _applyTransformers(
      keccak256(acctKey),
      proofbody,
      deltas,
      leftArguments,
      rightArguments,
      leftArgumentsTimestamp,
      rightArgumentsTimestamp,
      leftEntity,
      rightEntity,
      argumentDecoder,
      disputeStartTimestamp,
      disputeTimeout,
      leftResponseSeconds,
      rightResponseSeconds
    );
  }

  function _decodeTransformerArgumentList(bytes memory encoded, address argumentDecoder) private view returns (bytes[] memory) {
    if (encoded.length == 0) return new bytes[](0);
    if (encoded.length >> 18 != 0) return new bytes[](0);
    // Malformed evidence is optional and decodes to an empty list. Insufficient
    // caller gas is different: it must never silently erase otherwise valid
    // evidence and thereby change the settlement result.
    if (gasleft() <= TRANSFORMER_POST_CALL_GAS_RESERVE + TRANSFORMER_ARGUMENT_DECODE_GAS_LIMIT) {
      revert IDepositoryDelegateErrorAbi.TransformerGasBudgetUnavailable();
    }
    (bool ok, bytes memory result) = argumentDecoder.staticcall{
      gas: TRANSFORMER_ARGUMENT_DECODE_GAS_LIMIT
    }(abi.encodeWithSelector(DECODE_TRANSFORMER_ARGUMENT_LIST_SELECTOR, encoded));
    if (!ok) return new bytes[](0);
    return abi.decode(result, (bytes[]));
  }

  /// Validate uniqueness/bounds via one uint256 bitmask.
  /// Invariant: `_validateProofBody` enforces `deltaCount <= MAX_DISPUTE_PROOF_TOKENS` (128 < 256),
  /// so `1 << idx` never shifts out and the bitmask already enforces `allowances.length <= deltaCount`
  /// by the pigeonhole principle without an extra length check.
  function _allowanceBitmask(Allowance[] memory allowances, uint256 deltaCount)
    private pure returns (bool valid, uint256 mask)
  {
    for (uint256 i = 0; i < allowances.length; i++) {
      uint256 idx = allowances[i].deltaIndex;
      if (idx >= deltaCount) return (false, 0);
      uint256 bit = uint256(1) << idx;
      if ((mask & bit) != 0) return (false, 0);
      mask |= bit;
    }
    return (true, mask);
  }

  /// Each signed clause authorizes at most one uint256 swing per token. The
  /// next clause sees the exact previous result; opposite allowances never net.
  function _clampTransformerValue(
    Int768 memory previousValue,
    Int768 memory requestedValue,
    uint256 rightAllowance,
    uint256 leftAllowance
  ) private pure returns (Int768 memory) {
    Int768 memory lower = WideMath.subUint(previousValue, rightAllowance);
    Int768 memory upper = WideMath.addUint(previousValue, leftAllowance);
    if (WideMath.compare(requestedValue, lower) < 0) return lower;
    if (WideMath.compare(requestedValue, upper) > 0) return upper;
    return requestedValue;
  }

  // ========== ENTRY POINTS ==========

  /// @notice Process settlements - diffs only (debt handled by Depository).
  /// @dev Any rejected settlement reverts the whole batch (E4 signature,
  ///      E3 balance) directly from the library; there is no soft-fail path.
  function processSettlements(
    mapping(bytes32 => mapping(uint256 => uint256)) storage _reserves,
    mapping(bytes32 => mapping(uint256 => Uint768)) storage debtOutstanding,
    mapping(bytes => AccountInfo) storage _accounts,
    mapping(bytes => mapping(uint256 => AccountCollateral)) storage _collaterals,
    bytes32 entityId,
    Settlement[] memory settlements,
    address entityRegistry
  ) external {
    for (uint i = 0; i < settlements.length; i++) {
      _settleDiffs(
        _reserves,
        debtOutstanding,
        _accounts,
        _collaterals,
        entityId,
        settlements[i],
        entityRegistry
      );
    }
  }

  /// Depository has checked the receiving party and enforced existing debts.
  /// Keep each pair's reserve debit, collateral update and two event snapshots
  /// in their original order. One delegatecall owns the whole item; no repeated
  /// ABI roundtrip is needed for each Account-local custody helper.
  function processR2C(
    mapping(bytes32 => mapping(uint256 => uint256)) storage _reserves,
    mapping(bytes32 => mapping(uint256 => Uint768)) storage debtOutstanding,
    mapping(bytes => AccountInfo) storage _accounts,
    mapping(bytes => mapping(uint256 => AccountCollateral)) storage _collaterals,
    bytes32 entity,
    ReserveToCollateral memory params
  ) external returns (bool) {
    uint256 tokenId = params.tokenId;
    bytes32 receivingEntity = params.receivingEntity;
    Uint512 memory totalAmount;
    for (uint i = 0; i < params.pairs.length; i++) {
      uint256 amount = params.pairs[i].amount;
      if (amount == 0) revert E1();
      if (params.pairs[i].entity == bytes32(0) || params.pairs[i].entity == receivingEntity) revert E7();
      totalAmount = WideMath.add(totalAmount, Uint512(0, amount));
    }
    if (!_canSpend(_reserves, debtOutstanding, entity, tokenId, totalAmount)) return false;

    // Reuse only the transient fixed-shape event buffers. Each emit encodes
    // its own immutable bytes before the next pair changes these fields.
    TokenSettlement[] memory tokens = new TokenSettlement[](1);
    AccountSettlement[] memory settled = new AccountSettlement[](1);
    tokens[0].tokenId = tokenId;
    settled[0].tokens = tokens;
    for (uint i = 0; i < params.pairs.length; i++) {
      bytes32 counterentity = params.pairs[i].entity;
      uint amount = params.pairs[i].amount;

      bytes memory acct_key = orderedAccountKey(receivingEntity, counterentity);
      AccountInfo storage info = _accounts[acct_key];
      // Block R2C while a dispute is active so new collateral cannot land in a
      // token absent from the frozen ProofBody and become stranded after close.
      // Packed with `nonce` in slot 0 so this guard adds zero extra SLOADs.
      uint256 nonce = info.nonce;
      if (info.disputeTimeout != 0) revert IDepositoryDelegateErrorAbi.E6();
      // Reject nonce >= JS_SAFE_NONCE_MAX - 1: every exit (C2R, settlement, or
      // startDispute) requires a strictly greater live nonce < JS_SAFE_NONCE_MAX,
      // so collateral added at JS_SAFE_NONCE_MAX - 1 would have no valid exit.
      if (nonce >= JS_SAFE_NONCE_MAX - 1) revert E10();
      AccountCollateral storage col = _collaterals[acct_key][tokenId];

      _decreaseReserveCore(_reserves, entity, tokenId, amount, false);
      // Reuse the exact values just stored for this pair's event, avoiding
      // rereads while preserving the intermediate custody/allocation snapshot.
      uint256 collateral = _increaseCollateral(col, amount);
      Int512 memory ondelta = col.ondelta;
      bool receiverIsLeft = receivingEntity < counterentity;
      if (receiverIsLeft) {
        ondelta = WideMath.addAmount(ondelta, SignedAmount(false, amount));
        col.ondelta = ondelta;
      }

      bytes32 leftEntity = receiverIsLeft ? receivingEntity : counterentity;
      bytes32 rightEntity = receiverIsLeft ? counterentity : receivingEntity;
      // R2C doesn't increment nonce (no bilateral signature required).
      tokens[0].leftReserve = _reserves[leftEntity][tokenId];
      tokens[0].rightReserve = _reserves[rightEntity][tokenId];
      tokens[0].collateral = collateral;
      tokens[0].ondelta = ondelta;
      settled[0].left = leftEntity;
      settled[0].right = rightEntity;
      settled[0].nonce = nonce;
      emit AccountSettled(settled);
    }
    if (params.pairs.length > 0) {
      GovReserveCheckpoints.record(entity, tokenId, _reserves[entity][tokenId]);
    }

    return true;
  }

  /// @notice Process C2R shortcut directly (skip Settlement[] allocation)
  function processC2R(
    mapping(bytes32 => mapping(uint256 => uint256)) storage _reserves,
    mapping(bytes => AccountInfo) storage _accounts,
    mapping(bytes => mapping(uint256 => AccountCollateral)) storage _collaterals,
    bytes32 entityId,
    CollateralToReserve memory c2r,
    address entityRegistry
  ) external {
    bool isLeft = entityId < c2r.counterparty;
    bytes32 leftEntity = isLeft ? entityId : c2r.counterparty;
    bytes32 rightEntity = isLeft ? c2r.counterparty : entityId;
    bytes memory acct_key = orderedAccountKey(leftEntity, rightEntity);

    if (_accounts[acct_key].disputeHash != bytes32(0)) revert IDepositoryDelegateErrorAbi.E6();

    _requireCooperativeAccountNonce(c2r.nonce);
    // NONCE CHECK: signedNonce > storedNonce (strictly greater)
    if (c2r.nonce <= _accounts[acct_key].nonce) revert E2();

    uint amount = c2r.amount;
    SignedAmount memory positive = SignedAmount(false, amount);
    SignedAmount memory negative = SignedAmount(amount != 0, amount);
    SignedAmount memory zero;

    // Reconstruct diffs for signature verification (C2R is a calldata shortcut).
    // Sign+magnitude keeps the entire ERC20 uint256 domain without a cast.
    SettlementDiff[] memory diffs = new SettlementDiff[](1);
    diffs[0] = SettlementDiff({
      tokenId: c2r.tokenId,
      leftDiff: isLeft ? positive : zero,
      rightDiff: isLeft ? zero : positive,
      collateralDiff: negative,
      ondeltaDiff: isLeft ? negative : zero
    });

    // Verify counterparty signature (hash includes signedNonce, not storedNonce)
    bytes32 hash = _cooperativeUpdateHankoHash(acct_key, c2r.nonce, diffs, new DebtForgiveness[](0));

    // C2R authorizes a fresh movement of funds, not historical evidence. A
    // rotated-out board must never retain spending authority during its grace.
    (bytes32 recoveredEntity, bool valid) = IEntityRegistry(entityRegistry).verifyCurrentHankoSignature(c2r.sig, hash);
    if (!valid || recoveredEntity != c2r.counterparty) revert E4();

    // Apply diffs
    uint tokenId = c2r.tokenId;
    AccountCollateral storage col = _collaterals[acct_key][tokenId];
    if (col.collateral < amount) revert E3();

    _increaseReserve(_reserves, entityId, tokenId, amount);
    _decreaseCollateral(col, amount);
    if (isLeft) {
      col.ondelta = WideMath.addAmount(col.ondelta, negative);
    }

    // SET nonce (not increment)
    _accounts[acct_key].nonce = uint64(c2r.nonce);

    // Emit unionified AccountSettled
    TokenSettlement[] memory tokens = new TokenSettlement[](1);
    tokens[0] = TokenSettlement({
      tokenId: tokenId,
      leftReserve: _reserves[leftEntity][tokenId],
      rightReserve: _reserves[rightEntity][tokenId],
      collateral: col.collateral,
      ondelta: col.ondelta
    });
    AccountSettlement[] memory settled = new AccountSettlement[](1);
    settled[0] = AccountSettlement({
      left: leftEntity,
      right: rightEntity,
      tokens: tokens,
      nonce: _accounts[acct_key].nonce
    });
    emit AccountSettled(settled);
  }

  /// @notice Process dispute starts only
  function processDisputeStarts(
    mapping(bytes => AccountInfo) storage _accounts,
    bytes32 entityId,
    InitialDisputeProof[] memory disputeStarts,
    address entityRegistry
  ) external {
    for (uint i = 0; i < disputeStarts.length; i++) {
      _disputeStart(_accounts, entityId, disputeStarts[i], entityRegistry);
    }
  }

  /// @notice Lock the highest mutually signed counter-proof before T.
  /// @dev This is deliberately separate from finalization. Pull settlement
  /// cannot execute before its reveal window closes, but rejecting the newer
  /// proof until T would let the starter race an obsolete proof at T. The
  /// compact nonce+hash lock removes that race without extending the dispute.
  function processCounterDisputes(
    mapping(bytes => AccountInfo) storage _accounts,
    bytes32 entityId,
    CounterDisputeProof[] memory counterDisputes,
    address entityRegistry
  ) external {
    for (uint256 i = 0; i < counterDisputes.length; i++) {
      _registerCounterDispute(_accounts, entityId, counterDisputes[i], entityRegistry);
    }
  }

  function _requireWatchtowerSequence(
    address entityRegistry,
    bytes32 entityId,
    bytes32 counterentity,
    uint256 appointmentSequence
  ) private view {
    IEntityRegistry reg = IEntityRegistry(entityRegistry);
    if (
      appointmentSequence < reg.watchtowerMinSequence(entityId) ||
      appointmentSequence < reg.watchtowerPairMinSequence(entityId, counterentity)
    ) revert E2();
  }

  /// @dev Compact tower adapter kept in the linked library so Depository stays
  /// below EIP-170. Returns false at/after T, when Depository must execute the
  /// already-selected proof instead of registering it.
  function registerWatchtowerCounterDispute(
    mapping(bytes => AccountInfo) storage _accounts,
    bytes32 watchtowerDomainSeparator,
    address tower,
    bytes32 entityId,
    FinalDisputeProof memory params,
    uint256 lastResortWindowSeconds,
    uint256 appointmentSequence,
    bytes memory ownerAuthorizationHanko,
    address entityRegistry,
    address canonicalClauseEvaluator
  ) external returns (bool) {
    bytes memory acctKey = orderedAccountKey(entityId, params.counterentity);
    AccountInfo storage account = _accounts[acctKey];
    if (account.disputeHash == bytes32(0)) revert IDepositoryDelegateErrorAbi.E5();
    if (params.cooperative || params.sig.length == 0) revert E2();
    uint256 duration = account.disputeTimeout - account.disputeStartTimestamp;
    if (lastResortWindowSeconds == 0 || lastResortWindowSeconds > duration) revert E2();
    if (block.timestamp < account.disputeTimeout) {
      _requireWatchtowerWindow(account.disputeTimeout, duration, lastResortWindowSeconds);
    }
    bool ownerIsNonstarter = account.disputeStartedByLeft != (entityId < params.counterentity);
    if (!ownerIsNonstarter) revert E2();
    // Revocation fence: global or per-pair sequence overrides older tower appointments.
    _requireWatchtowerSequence(entityRegistry, entityId, params.counterentity, appointmentSequence);
    if (
      params.finalNonce < account.nonce ||
      (
        params.finalNonce == account.nonce &&
        (!params.proposerIsLeft || account.disputeInitialProposerIsLeft)
      )
    ) revert E2();
    (bytes32 finalProofbodyHash, bytes memory encodedProofbody) = _validateProofBody(params.finalProofbody);
    bytes32 ownerHash = keccak256(HankoEncoding.encodeWatchtowerCounterDispute(
      watchtowerDomainSeparator,
      block.chainid,
      address(this),
      tower,
      entityId,
      params.counterentity,
      params.finalNonce,
      finalProofbodyHash,
      lastResortWindowSeconds,
      appointmentSequence
    ));
    (bytes32 recoveredEntity, bool valid) =
      IEntityRegistry(entityRegistry).verifyCurrentHankoSignature(ownerAuthorizationHanko, ownerHash);
    if (!valid || recoveredEntity != entityId) revert E4();
    if (block.timestamp >= account.disputeTimeout) {
      // Apply the same owner priority even to a reveal-free rescue with
      // no registered counter. The direct owner's finalization is unchanged.
      uint256 starterFloor = _starterMinFinalizeTime(
        account, _proofBodyMaxRevealDeadline(params.finalProofbody, canonicalClauseEvaluator), true
      );
      _requireWatchtowerWindow(starterFloor, _nonStarterResponseSeconds(account), lastResortWindowSeconds);
      return false;
    }
    _registerCounterDisputeValidated(
      _accounts,
      entityId,
      CounterDisputeProof({
        counterentity: params.counterentity,
        initialNonce: params.initialNonce,
        initialProofbodyHash: params.initialProofbodyHash,
        counterNonce: params.finalNonce,
        proposerIsLeft: params.proposerIsLeft,
        counterProofbody: params.finalProofbody,
        sig: params.sig
      }),
      entityRegistry,
      finalProofbodyHash,
      encodedProofbody
    );
    return true;
  }

  /// @dev Compact entrypoint so Depository can delegate encoded InitialDisputeProof after validation.
  function startDisputeEncoded(
    mapping(bytes => AccountInfo) storage _accounts,
    bytes32 entityId,
    bytes calldata encodedInitialProof,
    address entityRegistry
  ) external {
    _disputeStart(_accounts, entityId, abi.decode(encodedInitialProof, (InitialDisputeProof)), entityRegistry);
  }

  function _registerCounterDispute(
    mapping(bytes => AccountInfo) storage _accounts,
    bytes32 entityId,
    CounterDisputeProof memory params,
    address entityRegistry
  ) private {
    (bytes32 bodyHash, bytes memory encodedProofbody) = _validateProofBody(params.counterProofbody);
    _registerCounterDisputeValidated(_accounts, entityId, params, entityRegistry, bodyHash, encodedProofbody);
  }

  function _registerCounterDisputeValidated(
    mapping(bytes => AccountInfo) storage _accounts,
    bytes32 entityId,
    CounterDisputeProof memory params,
    address entityRegistry,
    bytes32 bodyHash,
    bytes memory encodedProofbody
  ) private {
    _requireLiveAccountNonce(params.initialNonce);
    _requireLiveAccountNonce(params.counterNonce);
    bytes memory acctKey = orderedAccountKey(entityId, params.counterentity);
    AccountInfo storage account = _accounts[acctKey];
    if (account.disputeHash == bytes32(0)) revert IDepositoryDelegateErrorAbi.E5();
    if (block.timestamp >= account.disputeTimeout) revert E2();
    if (params.initialNonce != account.nonce) revert E2();
    if (params.initialProofbodyHash != account.disputeInitialProofbodyHash) {
      revert IDepositoryDelegateErrorAbi.E9();
    }
    if (
      params.counterProofbody.leftResponseSeconds != account.leftResponseSeconds ||
      params.counterProofbody.rightResponseSeconds != account.rightResponseSeconds
    ) revert IDepositoryDelegateErrorAbi.E9();
    bool senderIsNonstarter = account.disputeStartedByLeft != (entityId < params.counterentity);
    if (!senderIsNonstarter) revert E2();
    if (params.counterNonce < account.nonce) revert E2();
    if (params.counterNonce == account.nonce) {
      // Equal nonce is not automatically stale: bilateral consensus resolves
      // simultaneous branches by LEFT proposer priority. Only a LEFT proof may
      // replace a RIGHT initial proof at the same nonce.
      if (!params.proposerIsLeft || account.disputeInitialProposerIsLeft) revert E2();
    }
    if (!verifyDisputeProofHanko(
      entityRegistry,
      acctKey,
      params.counterNonce,
      params.proposerIsLeft,
      bodyHash,
      params.counterProofbody.watchSeed,
      params.sig,
      params.counterentity
    )) revert E4();

    uint256 selectedNonce = account.disputeCounterNonce;
    if (selectedNonce != 0) {
      if (params.counterNonce < selectedNonce) revert E2();
      if (params.counterNonce == selectedNonce) {
        if (params.proposerIsLeft != account.disputeCounterProposerIsLeft) {
          if (!params.proposerIsLeft) revert E2();
          // LEFT replaces RIGHT at equal nonce; continue to the atomic update.
        } else if (bodyHash != account.disputeCounterProofbodyHash) {
          revert IDepositoryDelegateErrorAbi.E9();
        } else {
          return;
        }
      }
    }
    bool bodyEmitted = bodyHash == account.disputeInitialProofbodyHash
      || bodyHash == account.disputeCounterProofbodyHash;
    account.disputeCounterNonce = params.counterNonce;
    account.disputeCounterProofbodyHash = bodyHash;
    account.disputeCounterProposerIsLeft = params.proposerIsLeft;
    account.disputeHash = _encodeDisputeHash(
      account.nonce,
      account.disputeStartedByLeft,
      account.disputeInitialProposerIsLeft,
      account.disputeTimeout,
      account.leftResponseSeconds,
      account.rightResponseSeconds,
      account.disputeInitialProofbodyHash,
      account.disputeStartTimestamp,
      account.starterInitialArgumentsCommitment,
      account.starterCounterArgumentsCommitment,
      account.starterCounterProofCommitment,
      params.counterNonce,
      bodyHash,
      params.proposerIsLeft
    );
    emit CounterDisputeRegistered(
      entityId,
      params.counterentity,
      params.counterNonce,
      params.proposerIsLeft,
      bodyHash,
      bodyEmitted ? bytes("") : encodedProofbody
    );
  }

  // ========== SETTLEMENT (diffs only - debt handled by Depository) ==========

  function _settleDiffs(
    mapping(bytes32 => mapping(uint256 => uint256)) storage _reserves,
    mapping(bytes32 => mapping(uint256 => Uint768)) storage debtOutstanding,
    mapping(bytes => AccountInfo) storage _accounts,
    mapping(bytes => mapping(uint256 => AccountCollateral)) storage _collaterals,
    bytes32 initiator,
    Settlement memory s,
    address entityRegistry
  ) internal {
    bytes32 leftEntity = s.leftEntity;
    bytes32 rightEntity = s.rightEntity;
    if (leftEntity >= rightEntity) revert E2();
    if (initiator != leftEntity && initiator != rightEntity) revert E7();

    bytes memory acct_key = orderedAccountKey(leftEntity, rightEntity);
    bytes32 counterparty = (initiator == leftEntity) ? rightEntity : leftEntity;

    if (_accounts[acct_key].disputeHash != bytes32(0)) revert IDepositoryDelegateErrorAbi.E6();

    if (s.diffs.length > MAX_SETTLEMENT_DIFFS) revert E10();
    if (s.forgiveDebts.length > MAX_SETTLEMENT_FORGIVENESS_IDS) revert E10();
    for (uint j = 0; j < s.diffs.length; j++) {
      for (uint k = 0; k < j; k++) {
        if (s.diffs[j].tokenId == s.diffs[k].tokenId) revert E2();
      }
    }
    for (uint j = 0; j < s.forgiveDebts.length; j++) {
      DebtForgiveness memory a = s.forgiveDebts[j];
      for (uint k = 0; k < j; k++) {
        DebtForgiveness memory b = s.forgiveDebts[k];
        if (a.leftIsDebtor == b.leftIsDebtor && a.tokenId == b.tokenId && a.debtIndex == b.debtIndex) revert E2();
      }
    }

    _requireCooperativeAccountNonce(s.nonce);
    // NONCE CHECK: signedNonce > storedNonce (strictly greater)
    if (s.nonce <= _accounts[acct_key].nonce) revert E2();

    if (s.sig.length == 0) revert E4();
    // A signed empty settlement would advance the account nonce without any
    // token snapshot for the watcher to finalize. Reject that invisible state
    // transition instead of manufacturing a dummy token event.
    if (s.diffs.length == 0 && s.forgiveDebts.length == 0) revert E2();
    // Hash includes signedNonce (from settlement struct), not storedNonce
    bytes32 hash = _cooperativeUpdateHankoHash(
      acct_key,
      s.nonce,
      s.diffs,
      s.forgiveDebts
    );

    // Cooperative settlement creates a fresh financial state, so only the
    // counterparty's current board may authorize it. Historical board grace is
    // reserved for dispute evidence below.
    try IEntityRegistry(entityRegistry).verifyCurrentHankoSignature(s.sig, hash) returns (bytes32 recoveredEntity, bool valid) {
      if (!valid || recoveredEntity != counterparty) revert E4();
    } catch {
      revert E4();
    }

    // A settlement is one signed bilateral state transition. Check every
    // balance first so an expected state race rejects the whole settlement,
    // never a prefix of its token diffs.
    for (uint j = 0; j < s.diffs.length; j++) {
      SettlementDiff memory diff = s.diffs[j];
      uint tokenId = diff.tokenId;
      Int768 memory conservation = WideMath.add(
        WideMath.add(WideMath.expand(diff.leftDiff), WideMath.expand(diff.rightDiff)),
        WideMath.expand(diff.collateralDiff)
      );
      if (!WideMath.equal(conservation, Int768(0, 0, 0))) revert E2();
      // Validate the independent, signed allocation movement before any write.
      WideMath.expand(diff.ondeltaDiff);
      if (
        diff.leftDiff.negative &&
        !_canSpend(_reserves, debtOutstanding, leftEntity, tokenId, Uint512(0, diff.leftDiff.magnitude))
      ) revert E3();
      if (
        diff.rightDiff.negative &&
        !_canSpend(_reserves, debtOutstanding, rightEntity, tokenId, Uint512(0, diff.rightDiff.magnitude))
      ) revert E3();
      if (
        diff.collateralDiff.negative &&
        _collaterals[acct_key][tokenId].collateral < diff.collateralDiff.magnitude
      ) revert E3();
    }

    // Custody helpers preserve uint256 balances and emit each reserve update.
    // Allocation arithmetic is wider than an individual asset movement.
    for (uint j = 0; j < s.diffs.length; j++) {
      SettlementDiff memory diff = s.diffs[j];
      uint tokenId = diff.tokenId;

      if (diff.leftDiff.negative) {
        _decreaseReserve(_reserves, leftEntity, tokenId, diff.leftDiff.magnitude);
      } else if (diff.leftDiff.magnitude != 0) {
        _increaseReserve(_reserves, leftEntity, tokenId, diff.leftDiff.magnitude);
      }

      if (diff.rightDiff.negative) {
        _decreaseReserve(_reserves, rightEntity, tokenId, diff.rightDiff.magnitude);
      } else if (diff.rightDiff.magnitude != 0) {
        _increaseReserve(_reserves, rightEntity, tokenId, diff.rightDiff.magnitude);
      }

      AccountCollateral storage col = _collaterals[acct_key][tokenId];
      if (diff.collateralDiff.negative) {
        _decreaseCollateral(col, diff.collateralDiff.magnitude);
      } else if (diff.collateralDiff.magnitude != 0) {
        _increaseCollateral(col, diff.collateralDiff.magnitude);
      }
      col.ondelta = WideMath.addAmount(col.ondelta, diff.ondeltaDiff);
    }

    // SET nonce = signedNonce (not +1)
    _accounts[acct_key].nonce = uint64(s.nonce);

    // Deduplicate tokenIds across diffs and all earlier forgiveness references.
    // Pure forgiveness still emits AccountSettled because it invalidates old proofs.
    uint tokenCount = s.diffs.length;
    bool[] memory alreadyIncluded = new bool[](s.forgiveDebts.length);
    for (uint i = 0; i < s.forgiveDebts.length; i++) {
      uint forgiveTokenId = s.forgiveDebts[i].tokenId;
      bool included = false;
      for (uint j = 0; j < s.diffs.length; j++) {
        if (s.diffs[j].tokenId == forgiveTokenId) {
          included = true;
          break;
        }
      }
      if (!included) {
        for (uint k = 0; k < i; k++) {
          if (s.forgiveDebts[k].tokenId == forgiveTokenId) {
            included = true;
            break;
          }
        }
      }
      alreadyIncluded[i] = included;
      if (!included) tokenCount++;
    }

    TokenSettlement[] memory tokens = new TokenSettlement[](tokenCount);
    uint tokenIndex = 0;
    for (uint i = 0; i < s.diffs.length; i++) {
      uint tokenId = s.diffs[i].tokenId;
      AccountCollateral storage col = _collaterals[acct_key][tokenId];
      tokens[tokenIndex++] = TokenSettlement({
        tokenId: tokenId,
        leftReserve: _reserves[leftEntity][tokenId],
        rightReserve: _reserves[rightEntity][tokenId],
        collateral: col.collateral,
        ondelta: col.ondelta
      });
    }
    for (uint i = 0; i < s.forgiveDebts.length; i++) {
      if (alreadyIncluded[i]) continue;
      uint tokenId = s.forgiveDebts[i].tokenId;
      AccountCollateral storage col = _collaterals[acct_key][tokenId];
      tokens[tokenIndex++] = TokenSettlement({
        tokenId: tokenId,
        leftReserve: _reserves[leftEntity][tokenId],
        rightReserve: _reserves[rightEntity][tokenId],
        collateral: col.collateral,
        ondelta: col.ondelta
      });
    }
    AccountSettlement[] memory settled = new AccountSettlement[](1);
    settled[0] = AccountSettlement({
      left: leftEntity,
      right: rightEntity,
      tokens: tokens,
      nonce: _accounts[acct_key].nonce
    });
    emit AccountSettled(settled);
  }

  function _spendableReserve(
    mapping(bytes32 => mapping(uint256 => uint256)) storage _reserves,
    mapping(bytes32 => mapping(uint256 => Uint768)) storage debtOutstanding,
    bytes32 entity,
    uint256 tokenId
  ) private view returns (uint256) {
    uint256 reserve = _reserves[entity][tokenId];
    return WideMath.spendable(debtOutstanding[entity][tokenId], reserve);
  }

  // ========== DISPUTE START ==========

  function _disputeStart(
    mapping(bytes => AccountInfo) storage _accounts,
    bytes32 entityId,
    InitialDisputeProof memory params,
    address entityRegistry
  ) internal {
    // Validate the full signed body and every gas-bound before touching nonce
    // or dispute storage. Reverts roll back anyway, but this ordering also
    // keeps the mutation boundary auditable and prevents hash-only gas bombs.
    _requireLiveAccountNonce(params.nonce);
    bytes memory encodedProofbody = _validateInitialDisputeProof(params);
    bytes memory acct_key = orderedAccountKey(entityId, params.counterentity);

    // Intentionally no explicit self-dispute reject here.
    // If an entity signs a dispute against itself, that is treated as a
    // self-inflicted/degenerate workflow rather than a protocol safety issue.
    // We keep the account-key semantics uniform and prefer not to add another
    // branch unless self-dispute becomes a real operational problem.

    // NONCE CHECK: signedNonce > storedNonce (strictly greater)
    if (params.nonce <= _accounts[acct_key].nonce) revert E2();

    bool startedByLeft = entityId < params.counterentity;
    // The proof author is consensus data, not a caller hint. The current
    // processBatch Hanko authenticates entityId, while the inner historical
    // Hanko binds this bit into the bilateral proof. Both must identify the
    // same proposer or equal-nonce LEFT priority could be forged.

    if (params.sig.length == 0) revert E4();

    bytes32 hash = _disputeProofHankoHash(
      acct_key,
      params.nonce,
      params.proposerIsLeft,
      params.proofbodyHash,
      params.initialProofbody.watchSeed
    );
    // The outer processBatch Hanko is current-board-only. This inner Hanko is
    // historical bilateral evidence held by the counterparty, so the current or
    // immediate previous board remains provable for the exact seven-day grace.
    //
    // This is a deliberate asymmetric trade-off, not an oversight. Both sides
    // of it are real and neither can be removed without paying for the other:
    //
    //   grace on  - a quorum of an entity's *retired* board can, for seven
    //               days, sign a proofbody against any counterparty account it
    //               can pair with. The damage is not capped by that account's
    //               collateral: Depository._settleShortfall drains the debtor's
    //               reserves and books the remainder as debt. Nonce choice is
    //               free, so a near-maximum nonce additionally denies the
    //               victim any counter-proof, because finalization requires
    //               finalNonce > account.nonce.
    //
    //   grace off - an entity repudiates every obligation it ever signed simply
    //               by rotating its board, because all outstanding evidence
    //               against it stops verifying at once. For a hub that is every
    //               user it ever promised anything to, unilaterally and free.
    //
    // Grace stays on because the second attack is broader, cheaper, and needs
    // no collusion: one innocent-looking rotation dumps the entire counterparty
    // set. Note that the first attack does NOT require a pre-existing or funded
    // on-chain account either: off-chain bilateral accounts are lazy (zero
    // on-chain history or collateral) and proofs carry no trusted wall-clock
    // timestamp, so signing an off-chain obligation for arbitrary amounts is
    // inherently equivalent to obligating the Entity's Depository reserve.
    // Seven days of non-repudiation grace is therefore fundamentally equivalent
    // to seven days of Depository reserve-obligation authority for the retired
    // quorum; restricting virgin accounts, response windows, or shortfall
    // recourse cannot remove that property without breaking non-repudiation.
    // Seven days is kept because it is a widely understood revocation horizon
    // and long enough for a counterparty to observe a rotation and force its
    // state on-chain.
    //
    // A counterparty that does not trust an entity's retired board must force
    // its latest state within boardChangeDelay instead of relying on this path.
    // Do not narrow this to verifyCurrentHankoSignature without first replacing
    // the repudiation defence it provides.
    // Owner canon (recorded in docs/rejected-ideas.md): retired boards retain
    // full counterfactual promise authority for the 7-day grace window by design.
    (bytes32 recoveredEntity, bool valid) =
      IEntityRegistry(entityRegistry).verifyHankoSignature(params.sig, hash);
    if (!valid || recoveredEntity != params.counterentity) revert E4();

    if (_accounts[acct_key].disputeHash != bytes32(0)) revert IDepositoryDelegateErrorAbi.E6();

    uint256 startTimestamp = block.timestamp;
    uint32 leftResponseSeconds = params.initialProofbody.leftResponseSeconds;
    uint32 rightResponseSeconds = params.initialProofbody.rightResponseSeconds;
    uint256 timeout = startTimestamp + uint256(leftResponseSeconds) + uint256(rightResponseSeconds);
    bytes32 initialArgumentsCommitment = _argumentCommitment(
      params.starterInitialArguments,
      startedByLeft,
      startTimestamp
    );
    bytes32 counterArgumentsCommitment = _argumentCommitment(
      params.starterCounterArguments,
      startedByLeft,
      startTimestamp
    );
    _accounts[acct_key].disputeHash = _encodeDisputeHash(
      params.nonce, startedByLeft,
      params.proposerIsLeft,
      timeout,
      leftResponseSeconds,
      rightResponseSeconds,
      params.proofbodyHash,
      startTimestamp,
      initialArgumentsCommitment,
      counterArgumentsCommitment,
      params.starterCounterProofCommitment,
      0,
      bytes32(0),
      false
    );
    if (timeout > type(uint64).max) revert E10();
    _accounts[acct_key].disputeTimeout = uint64(timeout);
    _accounts[acct_key].disputeStartTimestamp = uint64(startTimestamp);
    _accounts[acct_key].leftResponseSeconds = leftResponseSeconds;
    _accounts[acct_key].rightResponseSeconds = rightResponseSeconds;
    _accounts[acct_key].disputeInitialProofbodyHash = params.proofbodyHash;
    _accounts[acct_key].disputeInitialProposerIsLeft = params.proposerIsLeft;
    _accounts[acct_key].disputeCounterNonce = 0;
    _accounts[acct_key].disputeCounterProofbodyHash = bytes32(0);
    _accounts[acct_key].disputeCounterProposerIsLeft = false;
    _accounts[acct_key].starterInitialArgumentsCommitment = initialArgumentsCommitment;
    _accounts[acct_key].starterCounterArgumentsCommitment = counterArgumentsCommitment;
    _accounts[acct_key].starterCounterProofCommitment = params.starterCounterProofCommitment;
    _accounts[acct_key].disputeStartedByLeft = startedByLeft;

    // SET nonce = signedNonce (any settlement signed at ≤ this nonce is now dead)
    _accounts[acct_key].nonce = uint64(params.nonce);

    _emitDisputeStarted(entityId, params, timeout, startTimestamp, encodedProofbody);
  }

  function _emitDisputeStarted(bytes32 entityId, InitialDisputeProof memory params,
    uint256 timeout, uint256 startTimestamp, bytes memory proofbody) private {
    emit DisputeStarted(
      entityId,
      params.counterentity,
      params.nonce,
      params.proposerIsLeft,
      params.proofbodyHash,
      params.initialProofbody.watchSeed,
      params.starterInitialArguments,
      params.starterCounterArguments,
      params.starterCounterProofCommitment,
      timeout,
      startTimestamp,
      params.initialProofbody.leftResponseSeconds,
      params.initialProofbody.rightResponseSeconds,
      proofbody
    );
  }

  /**
   * DESIGN DECISION: Dispute finalization stays in Depository.sol
   * Reason: requires deep storage access (debt/reserve interactions)
   */
}
