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
import { getAccountPerspective } from '../../../state/perspective';
import { payAcrossDelta } from '../../delta-utils';
import { isLeftEntity } from '../../../../protocol/identity/entity-id';
import { deriveDelta } from '../../../utils';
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

export function handleRequestCollateral(
  account: AccountDraftReplica,
  { data }: RequestCollateralTx,
  byLeft: boolean,
  currentTimestamp: number,
): ApplyAccountTxResult {
  const { state } = account;
  const { tokenId, amount, feeAmount, policyVersion } = data;
  const validationError = validateCollateralRequest(account, data, byLeft, currentTimestamp);
  if (validationError) return accountTxValidationRejected(validationError);

  // Hub crontab consumes one immutable request. A later request must not top
  // it up: the finalized J event clears the cycle before new exposure starts.
  const existingRequest = state.requestedRebalance.get(tokenId) ?? 0n;
  if (existingRequest > 0n) {
    return accountTxApplied([
      `ℹ️ request_collateral skipped: pending request is immutable token=${tokenId} amount=${existingRequest}`,
    ]);
  }
  if (amount <= feeAmount) {
    return accountTxApplied([
      `ℹ️ Collateral request skipped: prepaid fee consumes the full request (fee=${feeAmount}, token=${tokenId})`,
    ]);
  }
  // The requester pays the hub upfront. Zero-fee rebalance policies are valid: skip the fee debit and store
  // the full net request instead of deadlocking auto-rebalance in an infinite reject loop.
  const unpaid = feeAmount > 0n
    ? payAcrossDelta(state, tokenId, byLeft, feeAmount, capacity =>
      `request_collateral: insufficient fee capacity in token ${tokenId} (${capacity} < ${feeAmount})`)
    : undefined;
  if (unpaid) return accountTxValidationRejected(unpaid);

  const requestedAmount = amount - feeAmount;
  state.requestedRebalance.put(tokenId, requestedAmount);
  state.requestedRebalanceFeeState.put(tokenId, {
    requestId: collateralRequestId(byLeft, tokenId, account.currentHeight + 1),
    feeTokenId: tokenId,
    feePaidUpfront: feeAmount,
    requestedAmount,
    policyVersion,
    requestedAt: currentTimestamp,
    requestedByLeft: byLeft,
  });

  const feeDisplay = feeAmount > 0n ? `, prepaidFee=${feeAmount}` : '';
  const entityId = account.proofHeader.fromEntity;
  // Account effects are inert values until the enclosing Entity transition
  // commits them. Collect them during deterministic validation as well: the
  // receiver can then publish the already-validated transition without
  // executing the same financial transaction a second time. A rejected draft
  // drops them together with its overlay, so validation cannot emit an
  // external effect on its own.
  return accountTxApplied(
    [`🔄 Collateral requested: ${requestedAmount} token ${tokenId}${feeDisplay} (hub will deposit R→C)`],
    [{
      kind: 'runtimeEvent',
      eventName: 'request_collateral_committed',
      data: {
        entityId,
        accountId: getAccountPerspective(state, entityId).counterparty,
        tokenId,
        requestedAmount: requestedAmount.toString(),
        prepaidFee: feeAmount.toString(),
        requestedAt: currentTimestamp,
      },
    }],
  );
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
  const weAreLeft = ours === account.state.leftEntity.toLowerCase();
  if (!weAreLeft && ours !== account.state.rightEntity.toLowerCase()) {
    throw new Error(`REBALANCE_POLICY_ENTITY_NOT_IN_ACCOUNT:${ourEntityId}`);
  }
  const snapshot = account.state.rebalanceFeePolicies?.get(tokenId)?.[weAreLeft ? 'right' : 'left'];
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
  if (!Number.isSafeInteger(maxRebalanceFeeBps) || maxRebalanceFeeBps <= 0) return [];
  // New rebalance cycles must not start during settlement, and never pile up behind a pending frame.
  if (account.state.settlementWorkspace || account.pendingFrame) return [];

  const isLeft = isLeftEntity(ourEntityId, counterpartyId);
  const result: AccountTx[] = [];
  for (const [tokenId, policy] of [...account.shadow.rebalance.policy].sort(([left], [right]) => left - right)) {
    // Skip manual mode (r2cRequestSoftLimit === hardLimit convention)
    if (policy.r2cRequestSoftLimit === policy.hardLimit) continue;
    const delta = account.state.deltas.get(tokenId);
    if (!delta) continue;
    // A committed request is immutable until its finalized event clears it. New exposure accumulates
    // independently and is considered by the next cycle. A request that still waits in the queue counts too.
    if (
      (account.state.requestedRebalance.get(tokenId) ?? 0n) > 0n
      || account.mempool.some(tx => tx.type === 'request_collateral' && tx.data.tokenId === tokenId)
    ) continue;
    // Rebalance trigger must be based ONLY on uncollateralized peer credit usage.
    //
    // deriveDelta semantics:
    // - outPeerCredit: how much of peer credit we currently use (risk surface)
    // - outCollateral: how much collateral currently secures our side
    //
    // Using (outCollateral + outPeerCredit) here would over-trigger after a successful
    // top-up because outCollateral remains high even when risk is already covered.
    const { outPeerCredit } = deriveDelta(delta, isLeft);
    const feePolicy = resolveAutoRebalanceFeePolicy(account, ourEntityId, tokenId, frameTimestamp);
    if (!feePolicy || outPeerCredit < policy.r2cRequestSoftLimit) continue;
    const feeAmount = rebalanceFeeFor(feePolicy, outPeerCredit);
    // Respect user policy ceiling for automated requests: total fee (base + gas + liquidity)
    // must stay strictly below maxRebalanceFeeBps (default 50 bps = 0.5%) of the rebalance amount.
    if (feeAmount > policy.maxAcceptableFee || feeAmount * 10_000n >= outPeerCredit * BigInt(maxRebalanceFeeBps)) continue;
    // The fee comes out of the request, so a request that the fee consumes would store nothing.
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
  return result;
}
