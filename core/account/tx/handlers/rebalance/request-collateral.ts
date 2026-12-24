/**
 * Request Collateral Handler
 *
 * User requests hub to deposit collateral (R→C).
 * The opposite side's committed fee policy authorizes each signed request.
 *
 * Flow:
 * 1. Post-frame hook detects: outPeerCredit >= r2cRequestSoftLimit
 * 2. Auto-queues request_collateral into account mempool
 * 3. Request frame debits prepaid fee immediately (user pays hub upfront)
 * 4. Hub crontab picks up pendingRebalanceRequest → adds R→C to jBatch
 * 5. broadcastBatch → on-chain → collateral updated
 *
 * Fee is prepaid by requester in the same bilateral frame, so hub never
 * fronts rebalance costs.
 *
 */

import type { AccountReplica, AccountTx } from '../../../../types/account';
import type { AccountDraftReplica } from '../../../state/account-state-draft';
import { commitDeltaDraft, createDeltaDraft, getOffdeltaRepresentationError } from '../../delta-utils';
import { isLeftEntity } from '../../../../protocol/identity/entity-id';
import { deriveDelta } from '../../../utils';
import { deriveTransferOffdeltaChange } from '../../../../protocol/transform/delta-movement';
import type { ApplyAccountTxResult } from '../../apply-types';
import { accountTxApplied, accountTxValidationRejected } from '../../apply-result';

import { effectiveRebalanceTerms } from '../../../config/term-notice';
import { DEFAULT_MAX_REBALANCE_FEE_BPS } from '../../../credit-policy/types';

type RequestCollateralTx = Extract<AccountTx, { type: 'request_collateral' }>;

// The requester is the signed frame side; only the other side's committed
// policy authorizes the hub deposit. A self-selected cheap policy/version
// must not debit a fee and create a request the hub never agreed to serve.
const validateCollateralRequest = (
  account: AccountReplica, data: RequestCollateralTx['data'], requesterIsLeft: boolean, timestamp: number,
): string | undefined => {
  if (data.amount <= 0n) return 'request_collateral: amount must be > 0';
  if (data.feeAmount < 0n) return 'request_collateral: feeAmount must be >= 0';
  if (!Number.isSafeInteger(data.policyVersion) || data.policyVersion < 1) {
    return `request_collateral: invalid policyVersion ${data.policyVersion}`;
  }
  if (!account.state.deltas.has(data.tokenId)) {
    return `request_collateral: no delta for token ${data.tokenId}`;
  }
  // Hub rebalance policies are denominated in the requested collateral asset.
  // Accepting a different feeTokenId would price the tariff in token A while
  // debiting raw base units of a cheaper or differently scaled token B.
  if (data.feeTokenId !== undefined && data.feeTokenId !== data.tokenId) {
    return `request_collateral: feeTokenId ${data.feeTokenId} must match tariff token ${data.tokenId}`;
  }
  const snapshot = account.state.rebalanceFeePolicies?.get(data.tokenId)?.[requesterIsLeft ? 'right' : 'left'];
  if (!snapshot) return `request_collateral: hub has no committed fee policy for token ${data.tokenId}`;
  const policy = effectiveRebalanceTerms(snapshot, timestamp);
  if (data.policyVersion !== policy.policyVersion) {
    return `request_collateral: policyVersion ${data.policyVersion} does not match hub policy v${policy.policyVersion}`;
  }
  const requiredFee = rebalanceFeeFor(policy, data.amount);
  if (data.feeAmount < requiredFee) {
    return `request_collateral: feeAmount ${data.feeAmount} below hub policy fee ${requiredFee}`;
  }
  return undefined;
};

/** A request is named by the frame that took it, so a repeat in a later frame never answers to this name. */
export const collateralRequestId = (requestedByLeft: boolean, tokenId: number, frameHeight: number): string =>
  `rebalance:${requestedByLeft ? 'left' : 'right'}:${tokenId}:${frameHeight}`;

const storeCollateralRequest = (
  account: AccountDraftReplica,
  tx: RequestCollateralTx,
  requestedByLeft: boolean,
  requestedAmount: bigint,
  feeTokenId: number,
  feePaidUpfront: bigint,
  currentTimestamp: number,
): void => {
  account.state.requestedRebalance.put(tx.data.tokenId, requestedAmount);
  account.state.requestedRebalanceFeeState.put(tx.data.tokenId, {
    requestId: collateralRequestId(requestedByLeft, tx.data.tokenId, account.currentHeight + 1),
    feeTokenId,
    feePaidUpfront,
    requestedAmount,
    policyVersion: tx.data.policyVersion,
    requestedAt: currentTimestamp,
    requestedByLeft,
  });
};

export function handleRequestCollateral(
  account: AccountDraftReplica,
  accountTx: RequestCollateralTx,
  byLeft: boolean,
  currentTimestamp: number,
): ApplyAccountTxResult {
  const { tokenId, amount, feeAmount } = accountTx.data;

  const validationError = validateCollateralRequest(account, accountTx.data, byLeft, currentTimestamp);
  if (validationError) return accountTxValidationRejected(validationError, []);

  const existingRequest = account.state.requestedRebalance.get(tokenId) ?? 0n;
  if (existingRequest > 0n) {
    return accountTxApplied([
      `ℹ️ request_collateral skipped: pending request is immutable token=${tokenId} amount=${existingRequest}`,
    ]);
  }

  // Validation established amount > 0 and feeTokenId === tokenId (or omitted).
  // Zero-fee rebalance policies are valid: skip the fee debit and store the full
  // net request instead of deadlocking auto-rebalance in an infinite reject loop.
  const requesterIsLeft = byLeft;
  const effectiveRequest = amount > feeAmount ? amount - feeAmount : 0n;
  if (effectiveRequest <= 0n) {
    return accountTxApplied([
      `ℹ️ Collateral request skipped: prepaid fee consumes the full request (fee=${feeAmount}, token=${tokenId})`,
    ]);
  }

  if (feeAmount > 0n) {
    const feeDelta = account.state.deltas.get(tokenId);
    if (!feeDelta) {
      return accountTxValidationRejected(`request_collateral: no delta for fee token ${tokenId}`, []);
    }
    const requesterFeeCapacity = deriveDelta(feeDelta, requesterIsLeft).outCapacity;
    if (feeAmount > requesterFeeCapacity) {
      return accountTxValidationRejected(
        `request_collateral: insufficient fee capacity in token ${tokenId} (${requesterFeeCapacity} < ${feeAmount})`,
        [],
      );
    }
    // Convention: positive offdelta means LEFT has more. Requester pays hub upfront.
    const nextFeeDelta = createDeltaDraft(account.state, tokenId);
    nextFeeDelta.offdelta += deriveTransferOffdeltaChange(requesterIsLeft, feeAmount);
    const representationError = getOffdeltaRepresentationError(account.state, nextFeeDelta);
    if (representationError) return accountTxValidationRejected(representationError, []);
    commitDeltaDraft(account.state, nextFeeDelta);
  }

  // Hub crontab consumes this immutable request. A later request must not top
  // it up: the finalized J event clears the cycle before new exposure starts.
  storeCollateralRequest(
    account,
    accountTx,
    requesterIsLeft,
    effectiveRequest,
    tokenId,
    feeAmount,
    currentTimestamp,
  );

  const feeDisplay = feeAmount > 0n ? `, prepaidFee=${feeAmount}` : '';
  const events = [`🔄 Collateral requested: ${effectiveRequest} token ${tokenId}${feeDisplay} (hub will deposit R→C)`];

  return accountTxApplied(events);
}

/**
 * Check if an account needs auto-rebalance after frame commit.
 * Called from core/account/consensus after RECEIVER-COMMIT.
 *
 * Returns mempool operations to queue if rebalance is needed.
 *
 * @param account - The account after frame commit
 * @param ourEntityId - Our entity ID
 * @param counterpartyId - Counterparty entity ID
 * @param feePolicy - Exact bilateral fee policy already committed in Account state
 * @returns Array of accountTxs to queue in mempool (empty = no rebalance needed)
 */
export interface RebalanceFeePolicy {
  policyVersion: number;
  baseFee: bigint;
  liquidityFeeBps: bigint;
  gasFee: bigint;
}

export const rebalanceFeeFor = (policy: RebalanceFeePolicy, amount: bigint): bigint =>
  policy.baseFee + policy.gasFee + (amount * policy.liquidityFeeBps) / 10_000n;

export function resolveAutoRebalanceFeePolicy(
  account: AccountReplica,
  ourEntityId: string,
  tokenId: number,
  frameTimestamp: number,
): RebalanceFeePolicy | undefined {
  const ours = ourEntityId.toLowerCase();
  const counterpartySide =
    ours === account.state.leftEntity.toLowerCase()
      ? 'right'
      : ours === account.state.rightEntity.toLowerCase()
        ? 'left'
        : undefined;
  if (!counterpartySide) {
    throw new Error(`REBALANCE_POLICY_ENTITY_NOT_IN_ACCOUNT:${ourEntityId}`);
  }
  const snapshot = account.state.rebalanceFeePolicies?.get(tokenId)?.[counterpartySide];
  if (!snapshot) return undefined;
  const policy = effectiveRebalanceTerms(snapshot, frameTimestamp);
  return {
    policyVersion: policy.policyVersion,
    baseFee: policy.baseFee,
    liquidityFeeBps: policy.liquidityFeeBps,
    gasFee: policy.gasFee,
  };
}

export function checkAutoRebalance(
  account: AccountReplica,
  ourEntityId: string,
  counterpartyId: string,
  frameTimestamp: number,
  maxRebalanceFeeBps: number = DEFAULT_MAX_REBALANCE_FEE_BPS,
): AccountTx[] {
  const result: AccountTx[] = [];

  if (!Number.isSafeInteger(maxRebalanceFeeBps) || maxRebalanceFeeBps <= 0) {
    return result;
  }

  // New rebalance cycles must not start during settlement. A committed request
  // is immutable until its finalized event clears it. New exposure accumulates
  // independently and is considered by the next cycle after finalization.
  if (account.state.settlementWorkspace || account.shadow.rebalance.policy.size === 0) {
    return result;
  }

  const isLeft = isLeftEntity(ourEntityId, counterpartyId);
  const orderedPolicies = [...account.shadow.rebalance.policy.entries()].sort(
    ([leftTokenId], [rightTokenId]) => leftTokenId - rightTokenId,
  );
  for (const [tokenId, policy] of orderedPolicies) {
    // Skip manual mode (r2cRequestSoftLimit === hardLimit convention)
    if (policy.r2cRequestSoftLimit === policy.hardLimit) continue;

    const delta = account.state.deltas.get(tokenId);
    if (!delta) continue;

    const derived = deriveDelta(delta, isLeft);
    const outPeerCredit = derived.outPeerCredit;
    const existingRequest = account.state.requestedRebalance.get(tokenId) ?? 0n;
    if (existingRequest > 0n) continue;
    const feePolicy = resolveAutoRebalanceFeePolicy(account, ourEntityId, tokenId, frameTimestamp);
    if (!feePolicy) continue;
    // Rebalance trigger must be based ONLY on uncollateralized peer credit usage.
    //
    // deriveDelta semantics:
    // - outPeerCredit: how much of peer credit we currently use (risk surface)
    // - outCollateral: how much collateral currently secures our side
    //
    // Using (outCollateral + outPeerCredit) here would over-trigger after a successful
    // top-up because outCollateral remains high even when risk is already covered.
    const rebalanceTrigger = outPeerCredit;
    // Also dedupe pre-commit queue: if request_collateral is already in account mempool
    // for this token, do not enqueue another copy in the same consensus window.
    const hasQueuedRequest = account.mempool.some(
      tx => tx.type === 'request_collateral' && Number(tx.data?.tokenId) === Number(tokenId),
    );
    if (hasQueuedRequest) {
      continue;
    }

    // Check if there's already a pending frame (don't pile up)
    if (account.pendingFrame) {
      continue;
    }

    if (rebalanceTrigger >= policy.r2cRequestSoftLimit) {
      const feeAmount = rebalanceFeeFor(feePolicy, outPeerCredit);

      // Respect user policy ceiling for automated requests: total fee (base + gas + liquidity)
      // must stay strictly below maxRebalanceFeeBps (default 50 bps = 0.5%) of the rebalance amount.
      if (feeAmount > policy.maxAcceptableFee || feeAmount * 10_000n >= outPeerCredit * BigInt(maxRebalanceFeeBps)) {
        continue;
      }

      // Keep dedupe semantics aligned with committed request state:
      // handleRequestCollateral stores requestedRebalance as net amount
      // when fee token equals request token.
      if (outPeerCredit <= feeAmount) continue;
      result.push({
        type: 'request_collateral',
        data: {
          tokenId,
          amount: outPeerCredit,
          feeTokenId: tokenId, // Pay fee in same token
          feeAmount,
          policyVersion: feePolicy.policyVersion,
        },
      });
    }
  }

  return result;
}
