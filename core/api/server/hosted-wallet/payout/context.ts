import { deriveDelta, isLeftEntity } from '../../../../account/utils';
import { getCrossJurisdictionRouteRemainingAmounts } from '../../../../extensions/cross-j/orderbook';
import type { RuntimeReplica } from '../../../../runtime/types';
import { runOrderId } from '../../../../scenarios/usdc-poc/journey/context';
import { holdJourney, resolveHostedJourneyAdapters, resolveStack } from '../journey/market';

export const readPayoutRoute = (env: RuntimeReplica, wallet: string, runId: string) => {
  const { source, target } = resolveHostedJourneyAdapters(env, wallet);
  const orderId = runOrderId(source.entityId, runId);
  const route = source.replica.state.crossJurisdictionSwaps?.get(orderId);
  const reciprocal = target.replica.state.crossJurisdictionSwaps?.get(orderId);
  if (!route || route.status !== 'settled' || !route.sourceCloseProof || !route.targetCloseProof ||
      !reciprocal || reciprocal.status !== 'settled' || reciprocal.routeHash !== route.routeHash ||
      !reciprocal.sourceCloseProof || !reciprocal.targetCloseProof) return null;
  const { sourceHubSignerId, targetHubSignerId } = route;
  const { sourceRemaining, targetRemaining } = getCrossJurisdictionRouteRemainingAmounts(route);
  if (sourceRemaining !== 0n || targetRemaining !== 0n || route.source.entityId !== source.entityId ||
      route.target.counterpartyEntityId !== target.entityId || route.source.tokenId !== 1 || route.target.tokenId !== 1 ||
      route.sourceSignerId !== wallet || route.targetSignerId !== wallet || !sourceHubSignerId || !targetHubSignerId)
    return holdJourney('HOSTED_PAYOUT_ROUTE_MISMATCH');
  return { source, target, orderId, route, sourceHubSignerId, targetHubSignerId, remaining: { sourceRemaining, targetRemaining } };
};

export const readPayoutContext = async (bound: NonNullable<ReturnType<typeof readPayoutRoute>>) => {
  const { sourceHubSignerId, targetHubSignerId } = bound;
  const [source, target] = await Promise.all([resolveStack(bound.source), resolveStack(bound.target)]);
  return {
    ...bound,
    source: { ...source, hubEntityId: bound.route.source.counterpartyEntityId, hubSigner: sourceHubSignerId },
    target: { ...target, hubEntityId: bound.route.target.entityId, hubSigner: targetHubSignerId },
  };
};

export type PayoutContext = Awaited<ReturnType<typeof readPayoutContext>>;

export const payoutPosition = (leg: PayoutContext['target']) => {
  const { entityId, hubEntityId, replica, token: { tokenId } } = leg;
  const account = replica.state.accounts.get(hubEntityId);
  const delta = account?.state.deltas.get(tokenId);
  if (!account || !delta) return holdJourney('HOSTED_PAYOUT_ACCOUNT_MISSING');
  return {
    account,
    view: deriveDelta(delta, isLeftEntity(entityId, hubEntityId)),
    reserve: replica.state.reserves.get(tokenId) ?? 0n,
    drained: !account.state.pulls?.size && !account.state.settlementWorkspace &&
      !account.pendingFrame && !account.mempool.length && !replica.state.settlementContinuations?.size &&
      !replica.state.jBatchState?.sentBatch,
  };
};
