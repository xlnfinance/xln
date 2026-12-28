// SPDX-License-Identifier: MIT
pragma solidity ^0.8.24;

import "./math/WideMath.sol";
import {readUint256, MAX_DISPUTE_STARTER_ARGUMENT_BYTES} from "./Types.sol";
import {Math} from "@openzeppelin/contracts/utils/math/Math.sol";

/// @notice The Depository's hash-ladder reveal registry. The transformer reads
/// it through msg.sender: applyBatch only ever runs (via Account's DELEGATECALL
/// chain) with the settling Depository as the immediate caller, so the registry
/// read is always scoped to the jurisdiction that owns the disputed account.
interface IHashLadderRevealRegistry {
  /// @return fillRatio Highest ratio proven for the ladder, or 0 if it last rose after `latest`.
  function hashLadderReveals(bytes32 ladderHash, uint256 latest) external view returns (uint16 fillRatio);
}

/// @notice The Depository's canonical payment-secret reveal registry.
/// @dev Read via STATICCALL against `msg.sender` (the settling Depository),
///      keeping ClauseEvaluator 100% stateless with zero mutable storage slots.
interface ISecretRevealRegistry {
  function secretReveals(bytes32 hashlock) external view returns (uint256);
}

/*
Subcontracts - Stateless Programmable Delta Transformers
  function applyBatch(Int768[] memory deltas, uint[] memory tokenIds,
                      bytes calldata encodedBatch, bytes calldata leftArguments,
                      bytes calldata rightArguments)
    -> Int768[] memory newDeltas

  ARCHITECTURAL INVARIANT:
  ClauseEvaluator holds ZERO tokens and ZERO mutable storage slots.
  All published on-chain evidence (secretReveals + hashLadderReveals) lives
  in Depository and is queried strictly read-only via STATICCALL.
*/
contract ClauseEvaluator {
  error InvalidDeltaIndex();
  error ContextLengthMismatch();
  error RevealWindowActive(uint256 disputeTimeout);
  error PullRevealRegistryUnavailable(address caller);
  error InvalidPullAmount();
  error InvalidLendingCovenant();
  error ArgumentDecodeGasBudgetUnavailable();

  struct Batch {
    Payment[] payment;
    Swap[] swap;
    Pull[] pull;
    TermLoan[] loans;
  }

  struct TermLoan {
    uint256 deltaIndex;
    bool creditorIsLeft;
    uint256 principal;
    uint256 interestBps;
    // Signed Account timestamps remain milliseconds. The on-chain dispute
    // start has second resolution and is converted exactly at this boundary.
    uint256 openedAt;
    uint256 accruedAt;
    uint256 accruedInterest;
    uint256 interestRemainder;
    uint256 termMs;
    uint256 lateMs;
  }

  // actual subcontract structs
  // PTLC / adaptor signatures are intentionally omitted: current EVM lacks native
  // secp256k1 point-addition / Schnorr precompiles. Revisit only if an L1 precompile lands.
  struct Payment {
    uint deltaIndex;
    SignedAmount amount;
    uint revealedUntilTimestamp;
    bytes32 hash;
  }

  struct Swap {
    // Bit 0 (1): ownerIsLeft; Bit 1 (2): fok (Fill-or-Kill); Bit 2 (4): giveIsBase.
    // Packed into one word so 1,000 swaps keep their exact 160 KiB ABI ProofBody footprint.
    uint8 flags;

    uint addDeltaIndex;
    uint addAmount;

    uint subDeltaIndex;
    uint subAmount;
  }

  struct SwapFill {
    uint256 give;
    uint256 want;
  }

  struct Pull {
    uint deltaIndex;
    SignedAmount amount;
    // The leg on which the user pays the hub. See SOURCE_REVEAL_SECONDS.
    bool isSource;
    bytes32 fullHash;
    bytes32 partialRoot;
  }

  // A cross-chain order has no term. Its Pull names no time at all, so it may rest for years, and both windows below
  // start with the dispute on their own chain. Signed deadlines were tried: they forced a hidden end on every order.
  //
  // The user keeps its Runtime online. It answers a dispute on Target with one on Source within a day. The hub then has
  // a day to reveal on Source, where a later raise pays nothing. In the third day the user copies the final ratio to
  // Target. Target has no such cutoff: there a late higher raise would void what the user has already proven.
  // Nobody else may start a dispute for the user: a watchtower in league with the hub would start it with an old state.
  // Proved in proofs/lean/CrossJ.lean; `short_source_window_loses` and `short_target_window_loses` are the runs that
  // lose everything with smaller numbers.
  uint256 private constant SOURCE_REVEAL_SECONDS = 1 days;
  uint256 private constant TARGET_OPEN_SECONDS = 3 days;

  // Dispute arguments carry only same-jurisdiction swap fills. Payments and Pulls
  // settle from the Depository reveal registries, so no calldata can assert them.
  struct Arguments {
    SwapFill[] swapFills;
  }

  function encodeBatch (Batch memory b) public pure returns (bytes memory) {
    return abi.encode(b);
  }

  /// @notice Return when the last reveal window of a Payment or Pull in this batch ends, or 0 if it holds neither.
  /// The window of a Pull starts with the dispute, the deadline of a Payment is signed.
  /// @dev Both read evidence that may arrive after disputeStart. A Hub pays a forwarded Payment
  /// downstream until that deadline: were its payer, as the non-starter, able to close at once, the
  /// unrevealed Payment would return to the payer and the Hub would pay it alone. Returning
  /// the maximum deadline D (clamped >= 1) lets Court._starterMinFinalizeTime
  /// require max(T, D) + 1 + nonStarterGrace for the starter, where T is the dispute timeout.
  /// For D == 0 the starter waits until T on the initial proof, or T + nonStarterGrace
  /// on a registered counter-proof. Court also checks block height independently.
  /// Decoding is deliberately strict: malformed signed executable state must
  /// fail the dispute, never be reclassified as reveal-free.
  function maxRevealDeadline(bytes calldata encodedBatch, uint256 disputeStartTimestamp)
    external pure returns (uint256 maxDeadline)
  {
    Batch memory decodedBatch = abi.decode(encodedBatch, (Batch));
    if (decodedBatch.pull.length == 0 && decodedBatch.payment.length == 0) return 0;
    maxDeadline = 1;
    for (uint256 i = 0; i < decodedBatch.payment.length; i++) {
      if (decodedBatch.payment[i].revealedUntilTimestamp > maxDeadline) {
        maxDeadline = decodedBatch.payment[i].revealedUntilTimestamp;
      }
    }
    for (uint256 i = 0; i < decodedBatch.pull.length; i++) {
      uint256 windowEnd = _pullWindowEnd(decodedBatch.pull[i].isSource, disputeStartTimestamp);
      if (windowEnd > maxDeadline) maxDeadline = windowEnd;
    }
  }

  function _pullWindowEnd(bool isSource, uint256 disputeStartTimestamp) private pure returns (uint256) {
    return disputeStartTimestamp + (isSource ? SOURCE_REVEAL_SECONDS : TARGET_OPEN_SECONDS);
  }

  /// @notice Strict decoder used through a gas-capped STATICCALL by Account.
  /// @dev Malformed dynamic evidence is converted to an empty argument list by
  /// Account, while an insufficient caller gas budget remains a hard failure.
  /// Hosting this pure ABI boundary here keeps the Depository below EIP-170
  /// without creating a second decoder or weakening transformer execution.
  function decodeTransformerArgumentListStrict(bytes calldata encoded)
    external pure returns (bytes[] memory)
  {
    bytes[] memory decoded = abi.decode(encoded, (bytes[]));
    // Reject ABI offset-aliasing expansion (M22 F4/F5): multiple entries can
    // alias one calldata slice while keeping encoded.length under the byte cap.
    uint256 totalBytes = 0;
    for (uint256 i = 0; i < decoded.length; i++) {
      totalBytes += decoded[i].length;
      if (totalBytes > MAX_DISPUTE_STARTER_ARGUMENT_BYTES) revert ContextLengthMismatch();
    }
    return decoded;
  }



  // applies arbitrary changes to deltas
  /// @notice Canonical transformer boundary used by Depository.
  /// @dev tokenIds are aligned 1:1 with deltas. Chain and Depository identity
  ///      are intentionally not duplicated in calldata; a transformer that
  ///      needs token metadata can read the calling Depository registry.
  function applyBatch(
    Int768[] calldata deltas,
    uint[] calldata tokenIds,
    bytes calldata encodedBatch,
    bytes calldata leftArguments,
    bytes calldata rightArguments,
    bytes32 /* leftEntity */,
    bytes32 /* rightEntity */,
    uint256 disputeStartTimestamp,
    uint256 disputeTimeout,
    uint32 leftResponseSeconds,
    uint32 rightResponseSeconds
  ) external view returns (Int768[] memory) {
    if (tokenIds.length != deltas.length) revert ContextLengthMismatch();
    return _applyBatch(
      deltas,
      encodedBatch,
      leftArguments,
      rightArguments,
      disputeStartTimestamp,
      disputeTimeout,
      leftResponseSeconds,
      rightResponseSeconds
    );
  }

  function _applyBatch(
    Int768[] memory deltas,
    bytes calldata encodedBatch,
    bytes calldata leftArguments,
    bytes calldata rightArguments,
    uint256 disputeStartTimestamp,
    uint256 disputeTimeout,
    uint32 leftResponseSeconds,
    uint32 rightResponseSeconds
  ) private view returns (Int768[] memory) {
    // A clause failure is fatal to the whole finalization: the ProofBody is
    // signed executable state, so malformed data, a revert, OOG, or malformed
    // output must roll back the processBatch transaction and keep the dispute
    // active. Only the dynamic argument WRAPPER soft-decodes to empty.
    Batch memory decodedBatch = abi.decode(encodedBatch, (Batch));

    Arguments memory left = decodedBatch.swap.length > 0 ? _decodeArguments(leftArguments) : _emptyArguments();
    Arguments memory right = decodedBatch.swap.length > 0 ? _decodeArguments(rightArguments) : _emptyArguments();

    for (uint i = 0; i < decodedBatch.payment.length; i++) {
      applyPayment(deltas, decodedBatch.payment[i]);
    }

    uint leftSwaps = 0;
    uint rightSwaps = 0;
    for (uint i = 0; i < decodedBatch.swap.length; i++) {
      Swap memory swap = decodedBatch.swap[i];

      // Counterparty chooses exact wei fill amounts within the maker's signed
      // limit price and bounds. A malformed/missing counterparty argument is
      // treated as a 0% fill, not a revert, so an adversary cannot block finalization.
      // Left-owned swap -> use right arguments; Right-owned swap -> use left arguments.
      SwapFill memory swapFill;
      if ((swap.flags & 1) != 0) {
        if (rightSwaps < right.swapFills.length) swapFill = right.swapFills[rightSwaps];
        rightSwaps++;
      } else {
        if (leftSwaps < left.swapFills.length) swapFill = left.swapFills[leftSwaps];
        leftSwaps++;
      }

      applySwap(deltas, swap, swapFill);
    }

    for (uint i = 0; i < decodedBatch.pull.length; i++) {
      applyPull(
        deltas,
        decodedBatch.pull[i],
        disputeStartTimestamp,
        disputeTimeout,
        leftResponseSeconds,
        rightResponseSeconds
      );
    }

    for (uint i = 0; i < decodedBatch.loans.length; i++) {
      applyTermLoan(deltas, decodedBatch.loans[i], disputeStartTimestamp);
    }
    return deltas;
  }

  function applyTermLoan(Int768[] memory deltas, TermLoan memory claim, uint256 disputeStartTimestamp) private pure {
    if (claim.deltaIndex >= deltas.length) revert InvalidDeltaIndex();
    // Match the exact safe-integer clock accepted by the TS Account boundary.
    uint256 maxClock = 9007199254740991;
    if (claim.principal == 0 || claim.termMs == 0 || claim.openedAt > maxClock ||
      claim.termMs > maxClock - claim.openedAt || claim.lateMs > maxClock - claim.openedAt - claim.termMs ||
      claim.interestBps > 10000 || claim.accruedInterest > type(uint256).max - claim.principal || disputeStartTimestamp == 0) {
      revert InvalidLendingCovenant();
    }
    uint256 end = claim.openedAt + claim.termMs + claim.lateMs;
    if (claim.accruedAt < claim.openedAt || claim.accruedAt > end || claim.interestRemainder >= 10000 * claim.termMs) revert InvalidLendingCovenant();
    // Both parties signed principal, rate, accrual checkpoint and beneficiary.
    // Funding already moved principal creditor -> debtor. Exit reverses that transfer
    // once and adds earned interest. Partial payments preserve fractional interest
    // without capitalizing it. Neither finalization delay nor arguments reset the clock.
    uint256 atMs = disputeStartTimestamp * 1000;
    if (atMs > end) atMs = end;
    uint256 elapsed = atMs > claim.accruedAt ? atMs - claim.accruedAt : 0;
    uint256 base = claim.principal + claim.accruedInterest;
    if (_earnedLendingInterest(claim, end - claim.accruedAt) > type(uint256).max - base) revert InvalidLendingCovenant();
    uint256 amount = base + _earnedLendingInterest(claim, elapsed);
    deltas[claim.deltaIndex] = claim.creditorIsLeft
      ? WideMath.addUint(deltas[claim.deltaIndex], amount)
      : WideMath.subUint(deltas[claim.deltaIndex], amount);
  }

  function _earnedLendingInterest(TermLoan memory claim, uint256 elapsed) private pure returns (uint256) {
    uint256 denominator = 10000 * claim.termMs;
    uint256 factor = claim.interestBps * elapsed;
    // A quotient wider than uint256 cannot fit beside the positive principal.
    if (WideMath.mul512(claim.principal, factor).high >= denominator) revert InvalidLendingCovenant();
    uint256 interest = Math.mulDiv(claim.principal, factor, denominator);
    if (interest == type(uint256).max) revert InvalidLendingCovenant();
    return interest + (mulmod(claim.principal, factor, denominator) + claim.interestRemainder) / denominator;
  }

  function _emptyArguments() private pure returns (Arguments memory args) {
    args.swapFills = new SwapFill[](0);
    return args;
  }

  /// @dev Overflow-safe, strictly slice-relative bounds check matching solc's
  ///      `abi.decode(encoded, (Arguments))` acceptance without an external
  ///      self-CALL or double decode. All offsets are checked against
  ///      `encoded.length` (never `calldatasize()`), so adjacent left/right
  ///      argument slices can never cross-read. OOG reverts cleanly; genuinely
  ///      malformed bytes soft-decode to empty fills.
  function _decodeArguments(bytes calldata encoded) private pure returns (Arguments memory args) {
    uint256 len = encoded.length;
    if (len < 32) return _emptyArguments();
    uint256 outer;
    uint256 rel;
    uint256 count;
    assembly ("memory-safe") {
      outer := calldataload(encoded.offset)
    }
    if (outer > len - 32) return _emptyArguments();
    assembly ("memory-safe") {
      rel := calldataload(add(encoded.offset, outer))
    }
    if (rel > len - outer - 32) return _emptyArguments();
    uint256 p = outer + rel;
    assembly ("memory-safe") {
      count := calldataload(add(encoded.offset, p))
    }
    if (count > (len - p - 32) / 64) return _emptyArguments();
    return abi.decode(encoded, (Arguments));
  }

  function applyPayment(Int768[] memory deltas, Payment memory payment) private view {
    // Validate structural clause index unconditionally before evidence-dependent early return.
    if (payment.deltaIndex >= deltas.length) revert InvalidDeltaIndex();
    // Signed clause data has one representation even when its condition is
    // inactive; otherwise (negative, zero) would become evidence-dependent.
    Int768 memory amount = WideMath.expand(payment.amount);
    // The settling Depository's `secretReveals` registry alone decides: the amount
    // moves only if the secret was first published there by the signed deadline.
    // A registry that cannot answer is no evidence that the secret is unrevealed.
    (bool secretOk, uint256 revealedAt) = readUint256(
      msg.sender,
      abi.encodeWithSelector(ISecretRevealRegistry.secretReveals.selector, payment.hash),
      gasleft()
    );
    if (!secretOk) revert PullRevealRegistryUnavailable(msg.sender);
    if (revealedAt == 0 || revealedAt > payment.revealedUntilTimestamp) {
      if (block.timestamp <= payment.revealedUntilTimestamp) revert RevealWindowActive(payment.revealedUntilTimestamp);
      return;
    }

    deltas[payment.deltaIndex] = WideMath.add(deltas[payment.deltaIndex], amount);
  }

  function applySwap(Int768[] memory deltas, Swap memory swap, SwapFill memory swapFill) private pure {
    if (swap.addDeltaIndex >= deltas.length || swap.subDeltaIndex >= deltas.length) revert InvalidDeltaIndex();
    // Missing, zero, over-limit, or price-violating fills degrade to 0% so
    // adversarial calldata cannot revert unrelated claims in the same account.
    if (swapFill.give == 0 || swapFill.want == 0 || swapFill.give > swap.addAmount || swapFill.want > swap.subAmount) {
      return;
    }
    if (!WideMath.gte(
      WideMath.mul512(swapFill.want, swap.addAmount),
      WideMath.mul512(swapFill.give, swap.subAmount)
    )) {
      return;
    }
    // Fill-or-Kill (bit 1) permits only zero or 100% execution along the base
    // leg (bit 2: giveIsBase), matching TS validateTimeInForceClose exactly.
    if ((swap.flags & 2) != 0) {
      bool giveIsBase = (swap.flags & 4) != 0;
      bool fullFill = giveIsBase ? (swapFill.give == swap.addAmount) : (swapFill.want == swap.subAmount);
      if (!fullFill) return;
    }
    // Delta is LEFT's allocation. A left maker gives the give token (negative)
    // and receives the want token (positive); a right maker is the inverse.
    if ((swap.flags & 1) != 0) {
      deltas[swap.addDeltaIndex] = WideMath.subUint(deltas[swap.addDeltaIndex], swapFill.give);
      deltas[swap.subDeltaIndex] = WideMath.addUint(deltas[swap.subDeltaIndex], swapFill.want);
    } else {
      deltas[swap.addDeltaIndex] = WideMath.addUint(deltas[swap.addDeltaIndex], swapFill.give);
      deltas[swap.subDeltaIndex] = WideMath.subUint(deltas[swap.subDeltaIndex], swapFill.want);
    }
  }

  function applyPull(
    Int768[] memory deltas,
    Pull memory pull,
    uint256 disputeStartTimestamp,
    uint256 disputeTimeout,
    uint32 leftResponseSeconds,
    uint32 rightResponseSeconds
  ) private view {
    if (pull.deltaIndex >= deltas.length) revert InvalidDeltaIndex();
    if (pull.amount.magnitude == 0) revert InvalidPullAmount();

    // Waiting past max(T, D) prevents finalizing at D before another transaction reveals at D.
    uint256 windowEnd = _pullWindowEnd(pull.isSource, disputeStartTimestamp);
    uint256 finalizeAfter = windowEnd > disputeTimeout ? windowEnd : disputeTimeout;
    if (disputeStartTimestamp == 0 ||
        disputeTimeout != disputeStartTimestamp + uint256(leftResponseSeconds) + uint256(rightResponseSeconds) ||
        block.timestamp <= finalizeAfter) revert RevealWindowActive(finalizeAfter);

    // Pulls settle exclusively from public registry evidence, never dispute
    // calldata. The signed Pull alone says who pays.
    bytes32 ladderHash = keccak256(abi.encodePacked(pull.fullHash, pull.partialRoot));
    (bool registryOk, uint256 fillRatio) = readUint256(
      msg.sender,
      abi.encodeWithSelector(IHashLadderRevealRegistry.hashLadderReveals.selector, ladderHash, pull.isSource ? windowEnd : type(uint256).max),
      gasleft()
    );
    if (!registryOk || fillRatio > type(uint16).max) revert PullRevealRegistryUnavailable(msg.sender);
    uint256 applied = WideMath.fill(pull.amount.magnitude, uint16(fillRatio));
    if (applied == 0) return;
    deltas[pull.deltaIndex] = pull.amount.negative
      ? WideMath.subUint(deltas[pull.deltaIndex], applied)
      : WideMath.addUint(deltas[pull.deltaIndex], applied);
  }
}
