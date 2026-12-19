import { deriveDelta, isLeftEntity } from '../../../../account/utils';
import type { EntityReplica } from '../../../../entity/types';
import { getCrossJurisdictionRouteRemainingAmounts } from '../../../../extensions/cross-j/orderbook';
import type { RuntimeReplica } from '../../../../runtime/types';
import { isPocCrossJClose, readPocCrossJClose } from '../../../../scenarios/usdc-poc/evidence';
import type { CrossJurisdictionSwapRoute } from '../../../../types/cross-jurisdiction';
import type { readHostedJourneyHubCommits } from '../journey/market';
import { HostedWalletRequestError } from '../session';

export type ReadCrossJHubCommits = (
  env: RuntimeReplica, legs: Parameters<typeof readHostedJourneyHubCommits>[1],
) => ReturnType<typeof readHostedJourneyHubCommits>;

type HubCommit = NonNullable<Awaited<ReturnType<ReadCrossJHubCommits>>>['source'];

const matchesHubCommit = (close: Awaited<ReturnType<typeof readPocCrossJClose>>, hub: HubCommit) =>
  close?.height === hub.height && close.stateHash === hub.stateHash && close.accountStateRoot === hub.accountStateRoot &&
  close.localFrameHanko === hub.localFrameHanko && close.peerFrameHanko === hub.peerFrameHanko;

const settled = (route: CrossJurisdictionSwapRoute | undefined) => {
  if (route?.status !== 'settled') return false;
  const { sourceRemaining, targetRemaining } = getCrossJurisdictionRouteRemainingAmounts(route);
  return sourceRemaining === 0n && targetRemaining === 0n;
};

const settledPositions = (source: EntityReplica, target: EntityReplica, sourceRoute: CrossJurisdictionSwapRoute) => {
  const sourceHubId = sourceRoute.source.counterpartyEntityId;
  const targetHubId = sourceRoute.target.entityId;
  const sourceAccount = source.state.accounts.get(sourceHubId);
  const targetAccount = target.state.accounts.get(targetHubId);
  if (sourceAccount?.pendingFrame || targetAccount?.pendingFrame || sourceAccount?.mempool.length || targetAccount?.mempool.length) return null;
  const sourceDelta = sourceAccount?.state.deltas.get(sourceRoute.source.tokenId);
  const targetDelta = targetAccount?.state.deltas.get(sourceRoute.target.tokenId);
  if (!sourceDelta || !targetDelta || !sourceAccount?.currentFrameHanko || !sourceAccount.counterpartyFrameHanko ||
      !targetAccount?.currentFrameHanko || !targetAccount.counterpartyFrameHanko ||
      sourceAccount.state.pulls?.size || targetAccount.state.pulls?.size) {
    throw new HostedWalletRequestError(503, 'HOSTED_CROSS_J_ACCOUNT_REMAINDER');
  }
  const sourcePosition = deriveDelta(sourceDelta, isLeftEntity(source.entityId, sourceHubId));
  const targetPosition = deriveDelta(targetDelta, isLeftEntity(target.entityId, targetHubId));
  if (sourcePosition.outCollateral !== 0n || sourcePosition.outPeerCredit !== 0n ||
      targetPosition.outPeerCredit !== sourceRoute.target.amount || targetDelta.collateral !== 0n) {
    throw new HostedWalletRequestError(503, 'HOSTED_CROSS_J_ACCOUNTING_MISMATCH');
  }
  return { sourcePosition, targetPosition, sourceAccount, targetAccount };
};

export const readCrossJStatus = async (
  env: RuntimeReplica, runId: string, orderId: string, source: EntityReplica, target: EntityReplica, readHubCommits: ReadCrossJHubCommits,
) => {
  const authorization = source.state.crossJurisdictionAuthorizations?.get(orderId);
  const route = source.state.crossJurisdictionSwaps?.get(orderId);
  const targetRoute = target.state.crossJurisdictionSwaps?.get(orderId);
  if (!route || !settled(route) || !settled(targetRoute)) {
    const status = route?.status === 'settled' ? 'awaitingAccountAck' : route?.status;
    return { runId, status: status ?? (authorization ? 'authorized' : 'notSubmitted'), route: route ?? authorization };
  }
  if (!route.sourcePull || !route.targetPull || !route.sourceCloseProof || !route.targetCloseProof ||
      !targetRoute?.sourceCloseProof || !targetRoute.targetCloseProof ||
      route.routeHash !== targetRoute.routeHash) {
    throw new HostedWalletRequestError(503, 'HOSTED_CROSS_J_CLOSE_ROUTE_MISMATCH');
  }
  const positions = settledPositions(source, target, route);
  if (!positions) return { runId, status: 'awaitingAccountAck', route };
  const { sourceAccount, targetAccount, ...views } = positions;
  if (!isPocCrossJClose(sourceAccount.currentFrame, route, route.sourcePull.pullId) ||
      !isPocCrossJClose(targetAccount.currentFrame, route, route.targetPull.pullId)) {
    throw new HostedWalletRequestError(503, 'HOSTED_CROSS_J_CLOSE_FRAME_MISMATCH');
  }
  const hubCommits = await readHubCommits(env, [
    { entityId: source.entityId, hubEntityId: route.source.counterpartyEntityId, account: sourceAccount },
    { entityId: target.entityId, hubEntityId: route.target.entityId, account: targetAccount },
  ]);
  if (!hubCommits) return { runId, status: 'awaitingHubCommit', route };
  return {
    runId, status: 'settled', next: 'hubCover', route, ...views, hubCommits,
    remaining: getCrossJurisdictionRouteRemainingAmounts(route),
  };
};

export const readCrossJEvidence = async (
  env: RuntimeReplica, runId: string, orderId: string, source: EntityReplica, target: EntityReplica, readHubCommits: ReadCrossJHubCommits,
) => {
  const status = await readCrossJStatus(env, runId, orderId, source, target, readHubCommits);
  const route = status.route;
  if (!('hubCommits' in status) || !route?.sourcePull || !route.targetPull) {
    throw new HostedWalletRequestError(409, 'HOSTED_CROSS_J_CLOSE_EVIDENCE_NOT_READY');
  }
  const [sourceClose, targetClose] = await Promise.all([
    readPocCrossJClose(env, source.entityId, route.source.counterpartyEntityId, route, route.sourcePull.pullId, env.state.height),
    readPocCrossJClose(env, target.entityId, route.target.entityId, route, route.targetPull.pullId, env.state.height),
  ]);
  if (!sourceClose || !targetClose || !matchesHubCommit(sourceClose, status.hubCommits.source) ||
      !matchesHubCommit(targetClose, status.hubCommits.target)) {
    throw new HostedWalletRequestError(503, 'HOSTED_CROSS_J_CLOSE_EVIDENCE_MISMATCH');
  }
  return { ...status, sourceClose, targetClose };
};
