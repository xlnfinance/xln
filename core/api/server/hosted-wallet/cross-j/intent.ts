import { buildCollectiveEntityProposalTx } from '../../../../entity/auth/authorization';
import { buildUnsignedEntityCommand } from '../../../../entity/command';
import { hashEntityCommand } from '../../../../entity/command/command-codec';
import { prepareEntityTransactionForSigning } from '../../../../entity/consensus/input/consensus';
import type { EntityReplica } from '../../../../entity/types';
import { resolveCrossJurisdictionRuntimeTopology } from '../../../../extensions/cross-j/boundary';
import { requireBoundaryRecord, requireExactBoundaryKeys } from '../../../../protocol/boundary-validation';
import { getP2P } from '../../../../runtime';
import { buildCrossJurisdictionSwapSubmission } from '../../../../runtime/j-submit/api';
import { assertCrossJurisdictionSwapTargetReadyInEnv } from '../../../../runtime/swap-cmd/swap-target-readiness';
import type { RuntimeReplica } from '../../../../runtime/types';
import { runOrderId } from '../../../../scenarios/usdc-poc/journey/context';
import type { CrossJurisdictionSwapRoute } from '../../../../types/cross-jurisdiction';
import { hostedCommandTypedData, requireHostedCommandProof } from '../command';
import { buildHostedFrameManifest } from '../manifest';
import { HostedWalletRequestError } from '../session';

export type CrossJTerms = Readonly<{
  runId: string;
  source: Readonly<{ entityId: string; hubEntityId: string; tokenId: number }>;
  target: Readonly<{ entityId: string; hubEntityId: string; tokenId: number }>;
  amount: bigint;
  targetGross: bigint;
  priceTicks: bigint;
  expiresAt: number;
}>;

export const readCrossJBody = (body: unknown, fields: string[]) => {
  try {
    const record = requireBoundaryRecord(body, 'HOSTED_CROSS_J_FIELDS_INVALID');
    requireExactBoundaryKeys(record, fields, [], 'HOSTED_CROSS_J_FIELDS_INVALID');
    return record;
  } catch {
    throw new HostedWalletRequestError(400, 'HOSTED_CROSS_J_FIELDS_INVALID');
  }
};

const requireCrossJRoutes = async (env: RuntimeReplica, route: CrossJurisdictionSwapRoute) => {
  const p2p = getP2P(env);
  const local = await p2p?.getLocalProfilesForEntities([route.source.entityId, route.target.counterpartyEntityId]);
  const topology = resolveCrossJurisdictionRuntimeTopology(route, (entityId, signerId) => {
    const profile = local?.find(candidate => candidate.entityId === entityId);
    if (profile) return profile.runtimeId;
    const verified = env.infrastructure?.verifiedProfileRoutes?.get(entityId);
    return verified?.runtimeSignerId === signerId ? verified.runtimeId : null;
  });
  if (!env.runtimeId || local?.length !== 2 || !topology || topology.userRuntimeId !== env.runtimeId ||
    !p2p?.canDeliver(topology.hubRuntimeId)) {
    throw new HostedWalletRequestError(409, 'HOSTED_CROSS_J_ROUTES_UNAVAILABLE');
  }
};

export const hostedCrossJDuration = (grantExpiresAt: number, now: number): number => {
  const duration = Math.min(240_000, grantExpiresAt - now - 1_000);
  if (duration < 30_000) throw new HostedWalletRequestError(409, 'HOSTED_CROSS_J_QUOTE_EXPIRING');
  return duration;
};

export const prepareCrossJIntent = (env: RuntimeReplica, terms: CrossJTerms) => {
  const { source, target } = terms;
  const duration = hostedCrossJDuration(terms.expiresAt, Date.now());
  const { route } = buildCrossJurisdictionSwapSubmission(env, {
    orderId: runOrderId(source.entityId, terms.runId),
    sourceUserEntityId: source.entityId, sourceHubEntityId: source.hubEntityId,
    targetUserEntityId: target.entityId, targetHubEntityId: target.hubEntityId,
    sourceTokenId: source.tokenId, targetTokenId: target.tokenId,
    sourceAmount: terms.amount, targetAmount: terms.targetGross, priceTicks: terms.priceTicks, expiresInMs: duration,
  });
  return route;
};

export const assertCrossJTerms = async (env: RuntimeReplica, terms: CrossJTerms, route: CrossJurisdictionSwapRoute) => {
  if (
    !route.expiresAt || route.expiresAt > terms.expiresAt || route.expiresAt <= Math.max(env.state.timestamp, Date.now()) ||
    route.orderId !== runOrderId(terms.source.entityId, terms.runId) || route.priceTicks !== terms.priceTicks ||
    route.source.entityId !== terms.source.entityId || route.source.counterpartyEntityId !== terms.source.hubEntityId ||
    route.target.counterpartyEntityId !== terms.target.entityId || route.target.entityId !== terms.target.hubEntityId ||
    route.source.tokenId !== terms.source.tokenId || route.target.tokenId !== terms.target.tokenId ||
    route.source.amount !== terms.amount || route.target.amount !== terms.targetGross
  ) throw new HostedWalletRequestError(409, 'HOSTED_CROSS_J_TERMS_CHANGED');
  await requireCrossJRoutes(env, route);
  try {
    assertCrossJurisdictionSwapTargetReadyInEnv(env, route);
  } catch (error) {
    if (!(error instanceof Error)) throw error;
    throw new HostedWalletRequestError(409, error.message);
  }
};

export const prepareCrossJCommand = (env: RuntimeReplica, replica: EntityReplica, route: CrossJurisdictionSwapRoute) => {
  const tx = { type: 'prepareCrossJurisdictionSwap' as const, data: { route } };
  const command = buildUnsignedEntityCommand(env, replica.state, replica.signerId, [
    buildCollectiveEntityProposalTx(replica.signerId, [tx]),
  ]);
  return { replica, command, digest: hashEntityCommand(command) };
};

export const crossJSigningRequest = ({ command, digest }: ReturnType<typeof prepareCrossJCommand>) =>
  ({ entityId: command.entityId, command, digest, typedData: hostedCommandTypedData(command) });

export const verifyCrossJCommand = async (
  env: RuntimeReplica,
  replica: EntityReplica,
  route: CrossJurisdictionSwapRoute,
  proof: unknown,
) => {
  const body = readCrossJBody(proof, ['entityId', 'digest', 'signature']);
  const command = prepareCrossJCommand(env, replica, route);
  if (body['entityId'] !== command.command.entityId) throw new HostedWalletRequestError(400, 'HOSTED_CROSS_J_COMMAND_ORDER');
  const signed = requireHostedCommandProof(env, command, body);
  const prepared = await prepareEntityTransactionForSigning(env, replica, signed);
  if (prepared.kind !== 'prepared') throw new HostedWalletRequestError(409, prepared.reason);
  if (prepared.state.crossJurisdictionAuthorizations?.get(route.orderId)?.routeHash !== route.routeHash) {
    throw new HostedWalletRequestError(409, 'HOSTED_CROSS_J_COMMAND_NO_AUTHORIZATION');
  }
  return { entityId: replica.entityId, digest: command.digest, ...buildHostedFrameManifest(replica, undefined, prepared) };
};
