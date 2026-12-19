import { getHostedWalletBindings } from '../../../runtime/j-submit/evm/hosted-wallet-binding';
import { TypedDataEncoder } from 'ethers';
import { canonicalizeProfile } from '../../../entity/profile';
import { computeProfileRouteHash, getProfileRuntimeRouteTypedData } from '../../../entity/profile/profile-signing';
import { requireExactBoundaryKeys } from '../../../protocol/boundary-validation';
import { getP2P } from '../../../runtime';
import { drainInfraDbWrites, tryOpenRuntimeInfraDb } from '../../../runtime/loop/loop-envelope';
import { requestRuntimeLoopWake } from '../../../runtime/mempool/input-queue';
import type { RuntimeReplica } from '../../../runtime/types';
import { readHostedWalletSignature } from './command';
import { HostedWalletRequestError, type Session } from './session';

const resolveRouteContext = (env: RuntimeReplica, wallet: string, body: Record<string, unknown>, publish: boolean) => {
  try {
    requireExactBoundaryKeys(body, publish ? ['entityId', 'digest', 'signature'] : ['entityId'], [], 'HOSTED_ROUTE_FIELDS_INVALID');
  } catch {
    throw new HostedWalletRequestError(400, 'HOSTED_ROUTE_FIELDS_INVALID');
  }
  const binding = getHostedWalletBindings(env, wallet).find(entry => entry.entityId === body['entityId']);
  if (!binding) throw new HostedWalletRequestError(403, 'HOSTED_ENTITY_NOT_OWNED');
  const p2p = getP2P(env);
  if (!p2p) throw new HostedWalletRequestError(503, 'HOSTED_ROUTE_TRANSPORT_UNAVAILABLE');
  return { p2p, ...binding };
};

export const prepareHostedRoute = async (env: RuntimeReplica, wallet: string, session: Session, body: Record<string, unknown>) => {
  const { p2p, replica, entityId } = resolveRouteContext(env, wallet, body, false);
  const [signed] = await p2p.getLocalProfilesForEntities([entityId]);
  if (signed) return { status: 'routeSigned', digest: computeProfileRouteHash(signed), profile: signed };
  const previous = session.preparedProfiles.get(entityId);
  const current = env.gossip.getProfile(entityId);
  const timestamp = previous && previous.lastUpdated > (current?.lastUpdated ?? 0) ? previous.lastUpdated : undefined;
  const draft = p2p.prepareLocalProfileRoute(replica, timestamp);
  if (!draft) throw new HostedWalletRequestError(409, 'HOSTED_ROUTE_PROFILE_CERTIFICATE_REQUIRED');
  session.preparedProfiles.set(entityId, draft);
  const { domain, types, message } = getProfileRuntimeRouteTypedData(draft);
  return {
    status: 'awaitingRouteSignature', digest: computeProfileRouteHash(draft), profile: draft,
    typedData: TypedDataEncoder.getPayload(domain, types, message),
  };
};

export const publishHostedRoute = async (env: RuntimeReplica, wallet: string, session: Session, body: Record<string, unknown>) => {
  const { p2p, replica, entityId } = resolveRouteContext(env, wallet, body, true);
  const draft = session.preparedProfiles.get(entityId);
  if (!draft || computeProfileRouteHash(draft) !== body['digest']) {
    throw new HostedWalletRequestError(409, 'HOSTED_ROUTE_NOT_PREPARED');
  }
  const runtimeSignature = readHostedWalletSignature(body['signature'], 'HOSTED_ROUTE_SIGNATURE_INVALID');
  if (!await tryOpenRuntimeInfraDb(env)) throw new HostedWalletRequestError(503, 'HOSTED_ROUTE_STORAGE_UNAVAILABLE');
  const profile = canonicalizeProfile({ ...draft, runtimeSignature });
  const result = await p2p.publishSignedLocalProfileRoute(replica, profile);
  if (result === 'unavailable') throw new HostedWalletRequestError(503, 'HOSTED_ROUTE_TRANSPORT_UNAVAILABLE');
  if (result === 'stale') throw new HostedWalletRequestError(409, 'HOSTED_ROUTE_STALE');
  if (result === 'invalid') throw new HostedWalletRequestError(403, 'HOSTED_ROUTE_SIGNATURE_REJECTED');
  await drainInfraDbWrites(env);
  if (env.infrastructure?.halted) throw new HostedWalletRequestError(503, 'HOSTED_ROUTE_STORAGE_UNAVAILABLE');
  requestRuntimeLoopWake(env);
  return { status: 'accepted', digest: body['digest'], profile };
};
