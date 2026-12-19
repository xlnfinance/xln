import type { EntityReplica } from '../../../../entity/types';
import { safeStringify } from '../../../../protocol/serialization';
import { selectMatchedCrossJAccountInputPairs } from '../../../../runtime/delivery/topology/entity-routing';
import { hostedAccountAckDisposition, readHostedAccountAck } from '../../../../runtime/mempool/hosted-account-ack';
import { requireRuntimeMempool } from '../../../../runtime/mempool/input-queue';
import type { RoutedEntityInput, RuntimeReplica } from '../../../../runtime/types';
import type { CrossJurisdictionSwapRoute } from '../../../../types/cross-jurisdiction';
import { prepareHostedAccountFrame } from '../ack';
import { HostedWalletRequestError, type HostedCrossJPair } from '../session';

const pairOwners = (route: CrossJurisdictionSwapRoute) => [
  [route.target.counterpartyEntityId, route.target.entityId],
  [route.source.entityId, route.source.counterpartyEntityId],
] as const;

const belongsToJourney = (env: RuntimeReplica, input: RoutedEntityInput, route: CrossJurisdictionSwapRoute) => {
  const inbound = readHostedAccountAck(env, input);
  if (!inbound || !pairOwners(route).some(([entityId, peer]) => input.entityId === entityId && inbound.input.fromEntityId === peer)) {
    return false;
  }
  const account = env.state.eReplicas.get(`${input.entityId}:${input.signerId.toLowerCase()}`)?.state.accounts.get(inbound.input.fromEntityId);
  const frame = inbound.proposal?.frame ?? account?.pendingFrame;
  const references = (frame?.accountTxs ?? []).flatMap<{ orderId: string; routeHash: string }>(tx => {
    if (tx.type === 'cross_pull_lock' && tx.data.crossJurisdiction) return [tx.data.crossJurisdiction];
    return tx.type === 'cross_pull_close' ? [tx.data.proof] : [];
  });
  return references.length > 0 && references.every(ref => ref.orderId === route.orderId && ref.routeHash === route.routeHash);
};

// A wallet grant can outlive the signed route. Gate the Hub's new lock
// proposals only. An ACK or a close for an existing Pull must still progress.
export const openingExpired = (opening: boolean, expiresAt: number | undefined, timestamp: number, now: number) =>
  opening && !(expiresAt !== undefined && Number.isSafeInteger(expiresAt) && expiresAt > Math.max(timestamp, now));

const readCrossJAccountPair = (env: RuntimeReplica, route: CrossJurisdictionSwapRoute) => {
  const [[targetOwner], [sourceOwner]] = pairOwners(route);
  const exactInputs = new Map<string, RoutedEntityInput>();
  for (const input of requireRuntimeMempool(env).entityInputs) {
    if (!input.from || !input.sourceRuntimeFrame || !input.atomicCrossJurisdictionPair ||
        hostedAccountAckDisposition(env, input) !== 'pending' || !belongsToJourney(env, input, route)) continue;
    exactInputs.set(safeStringify(input), input);
  }
  const queued = [...exactInputs.values()];
  const selected = selectMatchedCrossJAccountInputPairs(env, queued);
  for (const pair of selected.pairs) {
    const legs = [selected.inputs[pair.sourceInputIndex], selected.inputs[pair.targetInputIndex]];
    const target = legs.find(leg => leg?.entityId === targetOwner);
    const source = legs.find(leg => leg?.entityId === sourceOwner);
    if (!target || !source) continue;
    const inputs = [target, source] as const;
    const opening = inputs.some(input => readHostedAccountAck(env, input)?.proposal?.frame.accountTxs.some(
      tx => tx.type === 'cross_pull_lock' && tx.data.crossJurisdiction,
    ));
    return { inputs, opening, expired: openingExpired(opening, route.expiresAt, env.state.timestamp, Date.now()) };
  }
  return null;
};

export const crossJAccountReadiness = (env: RuntimeReplica, route: CrossJurisdictionSwapRoute | undefined) => {
  const pair = route && readCrossJAccountPair(env, route);
  return { accountPairReady: Boolean(pair && !pair.expired), accountPairExpired: Boolean(pair?.expired) };
};

export const requireCrossJAccountPair = (
  env: RuntimeReplica, route: CrossJurisdictionSwapRoute | undefined, prepared?: HostedCrossJPair<RoutedEntityInput>,
) => {
  if (!route) throw new HostedWalletRequestError(409, 'HOSTED_CROSS_J_INTENT_NOT_COMMITTED');
  const pair = readCrossJAccountPair(env, route);
  if (prepared && prepared.some((input, i) => input !== pair?.inputs[i])) {
    throw new HostedWalletRequestError(409, 'HOSTED_CROSS_J_ACCOUNT_PAIR_STALE');
  }
  if (!pair) throw new HostedWalletRequestError(409, 'HOSTED_CROSS_J_ACCOUNT_PAIR_NOT_READY');
  if (pair.expired) throw new HostedWalletRequestError(409, 'HOSTED_CROSS_J_OPENING_EXPIRED');
  return pair;
};

export const prepareCrossJAccountPair = async (
  env: RuntimeReplica, replicas: HostedCrossJPair<EntityReplica>, inputs: HostedCrossJPair<RoutedEntityInput>,
) => {
  const prepare = async (replica: EntityReplica, input: RoutedEntityInput) => {
    if (replica.entityId !== input.entityId) throw new HostedWalletRequestError(403, 'HOSTED_ENTITY_NOT_OWNED');
    const frame = await prepareHostedAccountFrame(env, replica, input);
    return { entityId: replica.entityId, ...frame };
  };
  const target = await prepare(replicas[0], inputs[0]);
  const source = await prepare(replicas[1], inputs[1]);
  return [target, source] satisfies HostedCrossJPair<typeof target>;
};
