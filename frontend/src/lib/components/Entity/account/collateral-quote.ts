import { effectiveRebalanceTerms } from '@xln/core/account/config/term-notice';
import { deriveDelta } from '@xln/core/account/utils';
import { rebalanceFeeFor, type RebalanceFeePolicy } from '@xln/core/account/tx/handlers/rebalance/request-collateral';
import { getJurisdictionStackId, parseJurisdictionStackIdentity } from '@xln/core/jurisdiction/machine/jurisdiction-stack';
import type { EntityTx, RuntimeAdapterViewFrame } from '@xln/core/node/api/public/runtime-module';
import type { RuntimeAdapter } from '@xln/core/node/api/runtime-adapter/types';
import type { BilateralRebalanceFeePolicy } from '@xln/core/types/finance/rebalance';

type AccountDoc = NonNullable<RuntimeAdapterViewFrame['activeEntity']>['accounts']['items'][number];
type TariffSource = {
  currentFrame: { timestamp: number };
  state: { rebalanceFeePolicies?: ReadonlyMap<number, BilateralRebalanceFeePolicy> };
};

export function counterpartyFeePolicy(
  account: TariffSource | null | undefined,
  isLeft: boolean,
  tokenId: number,
  nowMs?: number,
): RebalanceFeePolicy | null {
  const snapshot = account?.state.rebalanceFeePolicies?.get(tokenId)?.[isLeft ? 'right' : 'left'];
  if (!snapshot || !account) return null;
  const policy = nowMs === undefined
    ? effectiveRebalanceTerms(snapshot, account.currentFrame.timestamp)
    : effectiveRebalanceTerms(snapshot, Math.max(account.currentFrame.timestamp, nowMs));
  return { policyVersion: policy.policyVersion, baseFee: policy.baseFee, gasFee: policy.gasFee, liquidityFeeBps: policy.liquidityFeeBps };
}

export function buildRequestCollateralTx(
  counterpartyEntityId: string, tokenId: number, amount: bigint, policy: RebalanceFeePolicy,
): Extract<EntityTx, { type: 'requestCollateral' }> {
  if (amount <= 0n) throw new Error('Enter a positive amount');
  if (policy.baseFee < 0n || policy.gasFee < 0n || policy.liquidityFeeBps < 0n)
    throw new Error('The counterparty fee policy contains negative values');
  if (policy.liquidityFeeBps > 10_000n || !Number.isSafeInteger(policy.policyVersion) || policy.policyVersion < 1)
    throw new Error('Invalid collateral fee terms');
  const feeAmount = rebalanceFeeFor(policy, amount);
  if (feeAmount >= amount) throw new Error('The fee must be lower than the amount requested');
  return {
    type: 'requestCollateral',
    data: { counterpartyEntityId, tokenId, amount, feeTokenId: tokenId, feeAmount, policyVersion: policy.policyVersion },
  };
}

export type CollateralSelection = Readonly<{
  entityId: string;
  signerId: string;
  counterpartyId: string;
  stack: string;
  tokenId: number;
  symbol: string;
  decimals: number;
  amount: bigint;
}>;

export type CollateralQuote = Readonly<CollateralSelection & RebalanceFeePolicy & {
  runtimeId: string;
  frameHeight: number;
  fee: bigint;
  net: bigint;
}>;

/** A local quote from the hub's committed bilateral terms. Neither read queues a command. */
export async function readCollateralQuote(adapter: RuntimeAdapter, selection: CollateralSelection): Promise<CollateralQuote> {
  const { entityId, signerId, counterpartyId, stack, tokenId, amount, decimals, symbol } = selection;
  const runtimeId = adapter.runtimeId;
  if (!runtimeId || !entityId || !signerId || !counterpartyId || !parseJurisdictionStackIdentity(stack))
    throw new Error('Select a live account and signer.');
  if (!Number.isSafeInteger(tokenId) || tokenId <= 0 || !symbol || !Number.isSafeInteger(decimals) || decimals < 0 || decimals > 255)
    throw new Error('Verified token metadata required.');
  const owner = entityId.toLowerCase();
  const hub = counterpartyId.toLowerCase();
  const account = await adapter.read<AccountDoc>(
    'entity/' + encodeURIComponent(owner) + '/account/' + encodeURIComponent(hub),
  );
  if (runtimeId !== adapter.runtimeId || !account || account.status !== 'active' || account.activeDispute ||
      !Number.isSafeInteger(account.currentFrame.height) || account.currentFrame.height < 1 ||
      !Number.isSafeInteger(account.currentFrame.timestamp) || account.currentFrame.timestamp <= 0)
    throw new Error('A signed, active account frame is required.');
  const { leftEntity, rightEntity, domain, requestedRebalance, deltas } = account.state;
  const isLeft = leftEntity.toLowerCase() === owner;
  if (owner === hub || (isLeft ? rightEntity : leftEntity).toLowerCase() !== hub ||
      (!isLeft && rightEntity.toLowerCase() !== owner) || getJurisdictionStackId(domain) !== stack)
    throw new Error('Account or network changed. Request a new quote.');
  if (account.pendingFrame || (requestedRebalance.get(tokenId) ?? 0n) > 0n)
    throw new Error('A request or account update is pending. Wait for confirmation.');
  const delta = deltas.get(tokenId);
  const terms = counterpartyFeePolicy(account, isLeft, tokenId, Date.now());
  if (!delta || !terms) throw new Error('No committed collateral terms for this asset.');
  const fee = buildRequestCollateralTx(hub, tokenId, amount, terms).data.feeAmount;
  if (fee > deriveDelta(delta, isLeft).outCapacity) throw new Error('Insufficient available capacity to pay the upfront fee.');
  return { ...selection, ...terms, runtimeId, frameHeight: account.currentFrame.height, fee, net: amount - fee };
}

export function confirmedCollateralTx(reviewed: CollateralQuote, fresh: CollateralQuote) {
  // The quote contains primitives only. Never replace a reviewed fee with a new one.
  for (const field of Object.keys(reviewed) as Array<keyof CollateralQuote>) {
    if (reviewed[field] !== fresh[field]) throw new Error('Account or fee changed. Request a new quote.');
  }
  const tx = buildRequestCollateralTx(reviewed.counterpartyId, reviewed.tokenId, reviewed.amount, reviewed);
  if (tx.data.feeAmount !== reviewed.fee || reviewed.net !== reviewed.amount - reviewed.fee)
    throw new Error('Collateral quote amounts changed. Request a new quote.');
  return tx;
}
