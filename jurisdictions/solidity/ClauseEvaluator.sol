// SPDX-License-Identifier: MIT
pragma solidity ^0.8.24;

import "./math/WideMath.sol";
import {readUint256} from "./Types.sol";
import {Math} from "@openzeppelin/contracts/utils/math/Math.sol";

/// @notice The Depository's hash-ladder reveal registry. The transformer reads
/// it through msg.sender: applyBatch only ever runs (via Account's DELEGATECALL
/// chain) with the settling Depository as the immediate caller, so the registry
/// read is always scoped to the jurisdiction that owns the disputed account.
interface IHashLadderRevealRegistry {
  function getHashLadderReveal(
    bytes32 ownerEntity,
    bytes32 counterpartyEntity,
    bytes32 ladderHash,
    bool targetRole
  )
    external
    view
    returns (uint16 fillRatio, uint256 revealedAt);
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
                      bytes calldata rightArguments, uint leftArgumentsTimestamp,
                      uint rightArgumentsTimestamp)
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

  // An Account holds at most 32 payments (LIMITS.MAX_ACCOUNT_HTLC_LOCKS). Evidence
  // frozen for one signed body may be extended once for a newer one: 32 + 32.
  uint256 private constant MAX_CLAUSE_SECRETS = 64;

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
    uint16 claimedRatio;
    // Absolute Unix-second reveal deadline, authenticated by the Account proof.
    uint256 deadline;
    bytes32 fullHash;
    bytes32 partialRoot;
    // Signed semantic role. Source is cryptographically single-shot; Target
    // ports the same immutable public Source witness.
    bool targetRole;
  }

  // Dispute arguments carry only same-jurisdiction evidence. Pulls (cross-j)
  // are deliberately absent: their settlement reads the Depository reveal
  // registry, so no calldata can assert a cross-j swap fill.
  struct Arguments {
    SwapFill[] swapFills;
    bytes32[] secrets;
  }

  function encodeBatch (Batch memory b) public pure returns (bytes memory) {
    return abi.encode(b);
  }

  /// @notice Return the last reveal deadline of a Payment or Pull in this batch, or 0 if it holds neither.
  /// @dev Both read evidence that may arrive after disputeStart. A Hub pays a forwarded Payment
  /// downstream until that deadline: were its payer, as the non-starter, able to close at once, the
  /// unrevealed Payment would return to the payer and the Hub would pay it alone. Returning
  /// the maximum deadline (clamped >= 1) lets Account enforce
  /// both the fast path (`== 0`) and the non-starter grace
  /// window (`max(T, D + 1) + nonStarterGrace`) in one single STATICCALL.
  /// Decoding is deliberately strict: malformed signed executable state must
  /// fail the dispute, never be reclassified as reveal-free.
  function maxRevealDeadline(bytes calldata encodedBatch) external pure returns (uint256 maxDeadline) {
    Batch memory decodedBatch = abi.decode(encodedBatch, (Batch));
    if (decodedBatch.pull.length == 0 && decodedBatch.payment.length == 0) return 0;
    maxDeadline = 1;
    for (uint256 i = 0; i < decodedBatch.payment.length; i++) {
      if (decodedBatch.payment[i].revealedUntilTimestamp > maxDeadline) {
        maxDeadline = decodedBatch.payment[i].revealedUntilTimestamp;
      }
    }
    for (uint256 i = 0; i < decodedBatch.pull.length; i++) {
      if (decodedBatch.pull[i].deadline > maxDeadline) {
        maxDeadline = decodedBatch.pull[i].deadline;
      }
    }
  }

  /// @notice Strict decoder used through a gas-capped STATICCALL by Account.
  /// @dev Malformed dynamic evidence is converted to an empty argument list by
  /// Account, while an insufficient caller gas budget remains a hard failure.
  /// Hosting this pure ABI boundary here keeps the Depository below EIP-170
  /// without creating a second decoder or weakening transformer execution.
  function decodeTransformerArgumentListStrict(bytes calldata encoded)
    external pure returns (bytes[] memory)
  {
    return abi.decode(encoded, (bytes[]));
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
    uint leftArgumentsTimestamp,
    uint rightArgumentsTimestamp,
    bytes32 leftEntity,
    bytes32 rightEntity,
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
      leftArgumentsTimestamp,
      rightArgumentsTimestamp,
      leftEntity,
      rightEntity,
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
    uint leftArgumentsTimestamp,
    uint rightArgumentsTimestamp,
    bytes32 leftEntity,
    bytes32 rightEntity,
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

    Arguments memory left = _decodeArguments(leftArguments);
    Arguments memory right = _decodeArguments(rightArguments);
    
    bytes32[] memory leftHashes = _hashSecrets(left.secrets);
    bytes32[] memory rightHashes = _hashSecrets(right.secrets);
    for (uint i = 0; i < decodedBatch.payment.length; i++) {
      applyPayment(deltas, decodedBatch.payment[i], leftHashes, rightHashes, leftArgumentsTimestamp, rightArgumentsTimestamp);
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
        leftEntity,
        rightEntity,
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

  function validateArgumentsStrict(bytes calldata encoded) external pure {
    abi.decode(encoded, (Arguments));
  }

  function _emptyArguments() private pure returns (Arguments memory args) {
    args.swapFills = new SwapFill[](0);
    args.secrets = new bytes32[](0);
    return args;
  }

  function _decodeArguments(bytes calldata encoded) private view returns (Arguments memory args) {
    if (encoded.length == 0) {
      return _emptyArguments();
    }

    // Reject gas-starved outer calls before the EIP-150 subcall so the catch
    // below can only fire on genuinely malformed evidence, never on OOG.
    uint256 decodeGas = 25_000 + encoded.length * 10;
    if (gasleft() <= decodeGas + 50_000) revert ArgumentDecodeGasBudgetUnavailable();
    try this.validateArgumentsStrict{gas: decodeGas}(encoded) {
      return abi.decode(encoded, (Arguments));
    } catch {
      return _emptyArguments();
    }
  }

  function applyPayment(
    Int768[] memory deltas,
    Payment memory payment,
    bytes32[] memory leftHashes,
    bytes32[] memory rightHashes,
    uint leftArgumentsTimestamp,
    uint rightArgumentsTimestamp
  ) private view {
    // Validate structural clause index unconditionally before evidence-dependent early return.
    if (payment.deltaIndex >= deltas.length) revert InvalidDeltaIndex();
    // Signed clause data has one representation even when its condition is
    // inactive; otherwise (negative, zero) would become evidence-dependent.
    Int768 memory amount = WideMath.expand(payment.amount);
    // Apply amount when the hash was revealed on chain in the settling
    // Depository's `secretReveals` registry or supplied in dispute calldata
    // before the side-specific argument timestamp. Argument timestamps matter
    // because the starter's evidence is frozen at disputeStart while the
    // finalizer's evidence is fresh at finalize time.
    // A registry that cannot answer is no evidence that the secret is unrevealed.
    (bool secretOk, uint256 revealedAt) = readUint256(
      msg.sender,
      abi.encodeWithSelector(ISecretRevealRegistry.secretReveals.selector, payment.hash),
      gasleft()
    );
    if (!secretOk) revert PullRevealRegistryUnavailable(msg.sender);
    bool revealed = false;
    if (revealedAt != 0 && revealedAt <= payment.revealedUntilTimestamp) {
      revealed = true;
    }
    if (!revealed) {
      if (leftArgumentsTimestamp <= payment.revealedUntilTimestamp && _contains(leftHashes, payment.hash)) {
        revealed = true;
      }
      if (!revealed && rightArgumentsTimestamp <= payment.revealedUntilTimestamp && _contains(rightHashes, payment.hash)) {
        revealed = true;
      }
    }
    if (!revealed) {
      if (block.timestamp <= payment.revealedUntilTimestamp) revert RevealWindowActive(payment.revealedUntilTimestamp);
      return;
    }

    deltas[payment.deltaIndex] = WideMath.add(deltas[payment.deltaIndex], amount);
  }

  /// @dev The adversary chooses its own list, up to 64 KiB. Hash each entry once
  /// and ignore the excess, or 32 payments scan past the per-transaction gas cap
  /// and the Account can never be finalized.
  function _hashSecrets(bytes32[] memory secrets) private pure returns (bytes32[] memory hashes) {
    hashes = new bytes32[](Math.min(secrets.length, MAX_CLAUSE_SECRETS));
    for (uint i = 0; i < hashes.length; i++) hashes[i] = keccak256(abi.encode(secrets[i]));
  }

  function _contains(bytes32[] memory hashes, bytes32 hashlock) private pure returns (bool) {
    for (uint i = 0; i < hashes.length; i++) {
      if (hashes[i] == hashlock) return true;
    }
    return false;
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
    bytes32 leftEntity,
    bytes32 rightEntity,
    uint256 disputeStartTimestamp,
    uint256 disputeTimeout,
    uint32 leftResponseSeconds,
    uint32 rightResponseSeconds
  ) private view {
    if (pull.deltaIndex >= deltas.length) revert InvalidDeltaIndex();
    if (pull.amount.magnitude == 0) revert InvalidPullAmount();

    // A payer may open either dispute arbitrarily early or late. Only the
    // bilaterally signed absolute deadline bounds reveal validity. Waiting past
    // max(T,D) prevents finalizing at D before another transaction reveals at D.
    uint256 finalizeAfter = pull.deadline > disputeTimeout ? pull.deadline : disputeTimeout;
    if (pull.deadline == 0 || disputeStartTimestamp == 0 ||
        disputeTimeout != disputeStartTimestamp + uint256(leftResponseSeconds) + uint256(rightResponseSeconds) ||
        block.timestamp <= finalizeAfter) revert RevealWindowActive(finalizeAfter);

    // Pulls settle exclusively from independent public registry evidence,
    // never dispute calldata. Signed left/right entities derive the exact
    // bilateral Account namespace; the signed Pull then supplies beneficiary,
    // ladder and role. A record published under a false counterparty is inert.
    bytes32 beneficiary = pull.amount.negative ? rightEntity : leftEntity;
    bytes32 counterparty = beneficiary == leftEntity ? rightEntity : leftEntity;
    bytes32 ladderHash = keccak256(abi.encodePacked(pull.fullHash, pull.partialRoot));
    (bool registryOk, bytes memory registryData) = msg.sender.staticcall(
      abi.encodeWithSelector(
        IHashLadderRevealRegistry.getHashLadderReveal.selector,
        beneficiary,
        counterparty,
        ladderHash,
        pull.targetRole
      )
    );
    if (!registryOk || registryData.length != 64) {
      revert PullRevealRegistryUnavailable(msg.sender);
    }
    (uint16 ratio, uint256 revealedAt) = abi.decode(registryData, (uint16, uint256));
    // Pre-dispute publication is valid; retries cannot move its first-seen time.
    uint16 fillRatio = revealedAt != 0 && revealedAt <= pull.deadline ? ratio : 0;

    if (fillRatio == 0 || fillRatio <= pull.claimedRatio) return;

    uint newClaim = WideMath.fill(pull.amount.magnitude, fillRatio);
    uint previousClaim = WideMath.fill(pull.amount.magnitude, pull.claimedRatio);
    if (newClaim <= previousClaim) return;
    uint256 applied = newClaim - previousClaim;
    deltas[pull.deltaIndex] = pull.amount.negative
      ? WideMath.subUint(deltas[pull.deltaIndex], applied)
      : WideMath.addUint(deltas[pull.deltaIndex], applied);
  }
}
