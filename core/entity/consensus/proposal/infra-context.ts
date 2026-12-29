import { resolveEntityProposalTimestamp } from './clock';
import { isRefusedInput, MalformedEntityFrameInputError } from '../../tx/processing/invariant-errors';
import type { EntityInfraContext } from '../../../types/entity/infra-context';
import type { EntityRuntimeContext } from '../../runtime-context';
import type { EntityReplica } from '../../types';
import type { EntityTx } from '../../../types/entity-tx';
import { compareStableText } from '../../../protocol/serialization';
import { rejectFailure } from '../../../protocol/errors/failure-taxonomy';
import { timePerfPhase } from '../../../support/performance/profile';
import { getPrevFrameHash } from '../frame/lineage';


import {
  getEffectiveHtlcFrameTxs,
  materializeHtlcPreparedInfraContext,
} from '../../../books/pay/materialize-context';
import { requireEntityEncryptionPrivateKey } from '../../auth/crypto';
import {
  assertEntityInfraContextAuthority,
  getProfileAuthorityRefusal,
  validateEntityInfraContext,
} from '../frame/infra-context-validation';

type ProposerInfraContext = EntityRuntimeContext & {
  gossip?: {
    getProfiles?: () => import('../../profile').Profile[];
    getProfile?: (entityId: string) => import('../../profile').Profile | undefined;
    getNetworkGraph?: () => {
      findPaths: (source: string, target: string, amount?: bigint, tokenId?: number) =>
        Promise<Array<{ path: string[] }>>;
    };
  };
};

type InfraProfile = import('../../profile').Profile;

type OnlineObservation = Readonly<{
  observed: Map<string, boolean>;
  missing: Set<string>;
  /** Undefined without a profile: no route is known, so nothing can wait for this peer either. */
  isOnline(peerEntityId: string): boolean | undefined;
}>;

const entityTxNeedsHtlcInfra = (tx: EntityTx): boolean =>
  tx.type === 'htlcPayment' ||
  (tx.type === 'accountInput' && 'proposal' in tx.data &&
    tx.data.proposal.frame.accountTxs.some(accountTx =>
      accountTx.type === 'htlc_lock' || accountTx.type === 'htlc_resolve'));

/** True while journal replay owns this frame: every proposer commit must then
 * consume its persisted context; nothing is materialized from live infra. */
export const replayEntityContextsInstalled = (env: EntityRuntimeContext): boolean =>
  env.infrastructure?.replayEntityContexts !== undefined;

/** Only these attempts read anything outside of State. The context of every other attempt is a pure function of State. */
export const proposalNeedsHtlcInfra = (state: EntityReplica['state'], txs: readonly EntityTx[]): boolean =>
  getEffectiveHtlcFrameTxs(state, txs).some(entityTxNeedsHtlcInfra);

/** The transactions that a refused attempt takes out, by position; empty when the failure names none of them. */
export const refusedTxIndexes = (txs: readonly EntityTx[], error: MalformedEntityFrameInputError): number[] =>
  txs.includes(error.frameTx as EntityTx)
    ? txs.flatMap((tx, index) => tx === error.frameTx || isRefusedInput(tx, error.refusedInputs) ? [index] : [])
    : [];

/**
 * Keep the outcome of a failed attempt that replay could not derive from State, one record for each
 * transaction that it refused.
 */
export const recordFailedEntityProposal = (
  env: EntityRuntimeContext,
  replica: EntityReplica,
  txs: readonly EntityTx[],
  error: unknown,
): void => {
  if (!(error instanceof MalformedEntityFrameInputError)) return;
  const remaining = [...txs];
  const indexes = refusedTxIndexes(txs, error);
  for (const [removed, index] of indexes.entries()) {
    // Evaluate HTLC infra dependency on the actual remaining transactions so
    // cumulative multi-vote approvals keep journaling refused account inputs.
    if (removed > 0 && !proposalNeedsHtlcInfra(replica.state, remaining)) return;
    env.infrastructure?.failedEntityProposals?.recorded.push({
      entityId: replica.entityId, signerId: replica.signerId, height: replica.state.height + 1,
      txCount: txs.length - removed, rejectedIndex: index - removed,
    });
    remaining.splice(index - removed, 1);
  }
};

/** Replay: when the journal says that this attempt failed, reject the same transaction without running it. */
export const repeatFailedEntityProposal = (
  env: EntityRuntimeContext,
  replica: EntityReplica,
  selection: { proposalTxs: EntityTx[] },
): void => {
  const journaled = env.infrastructure?.failedEntityProposals?.journaled;
  const failed = journaled?.[0];
  if (
    !journaled || !failed || failed.entityId !== replica.entityId || failed.signerId !== replica.signerId
    || failed.height !== replica.state.height + 1
  ) return;
  journaled.shift();
  // The live attempt may have been cut to the wire budget first, and its next round starts from that prefix.
  selection.proposalTxs = selection.proposalTxs.slice(0, failed.txCount);
  const tx = selection.proposalTxs[failed.rejectedIndex];
  if (!tx) throw new Error(`ENTITY_REPLAY_FAILED_PROPOSAL_TX_MISSING:${replica.entityId}:${failed.height}:${failed.rejectedIndex}`);
  const rejected = new MalformedEntityFrameInputError(tx.type, 'ENTITY_PROPOSAL_REJECTED_IN_JOURNAL');
  rejected.frameTx = tx;
  throw rejected;
};

/** WAL contexts are bound to the exact applying replica and certified height.
 * Replay never falls back to live materialization: a missing context means the
 * journal is incomplete, and re-materializing would be a second source of
 * truth that native replay cannot reproduce. */
const requireReplayEntityContext = (
  env: EntityRuntimeContext,
  replicaId: string,
  height: number,
): EntityInfraContext => {
  const contexts = env.infrastructure?.replayEntityContexts;
  if (!contexts) throw new Error(`ENTITY_REPLAY_CONTEXTS_NOT_INSTALLED:${replicaId}:${height}`);
  const context = contexts.get(`${replicaId}:${height}`);
  if (!context) throw new Error(`ENTITY_REPLAY_CONTEXT_MISSING:${replicaId}:${height}`);
  return context;
};

const createOnlineObservation = (
  hasProfile: (entityId: string) => boolean,
  observeOnlineEntityIds: (ids: readonly string[]) => ReadonlySet<string>,
): OnlineObservation => {
  const observed = new Map<string, boolean>();
  const missing = new Set<string>();
  return {
    observed,
    missing,
    isOnline(peerEntityId) {
      const canonical = peerEntityId.toLowerCase();
      const existing = observed.get(canonical);
      if (existing !== undefined) return existing;
      if (!hasProfile(canonical)) {
        missing.add(canonical);
        return undefined;
      }
      const online = observeOnlineEntityIds([canonical]).has(canonical);
      observed.set(canonical, online);
      return online;
    },
  };
};

const selectInfraProfiles = (
  entityId: string,
  htlcTxs: readonly EntityTx[],
  getProfile: (entityId: string) => InfraProfile | undefined,
  allProfiles: readonly InfraProfile[],
): { profiles: InfraProfile[]; needsRouteResolution: boolean } => {
  const routeEntityIds = new Set(htlcTxs.flatMap(tx =>
    tx.type === 'htlcPayment' ? tx.data.route.map(value => String(value).toLowerCase()) : []));
  const needsRouteResolution = htlcTxs.some(
    tx => tx.type === 'htlcPayment' && tx.data.route.length === 0,
  );
  const originatedPeerIds = new Set<string>([entityId, ...routeEntityIds]);
  return {
    needsRouteResolution,
    profiles: needsRouteResolution
      ? [...allProfiles]
      : [...originatedPeerIds].flatMap(id => {
          const profile = getProfile(id);
          return profile ? [profile] : [];
        }),
  };
};

const requestMissingProfiles = (
  env: EntityRuntimeContext,
  entityId: string,
  missingProfilePeers: ReadonlySet<string>,
): void => {
  if (missingProfilePeers.size === 0) return;
  const missing = [...missingProfilePeers].sort(compareStableText);
  env.info('network', 'ENTITY_INFRA_NEXT_HOP_PROFILE_MISSING', { entityId, missing });
  const p2p = (env.infrastructure as {
    p2p?: { ensureProfiles?: (ids: string[]) => Promise<boolean> };
  } | undefined)?.p2p;
  void p2p?.ensureProfiles?.(missing)?.catch(error => {
    env.error('network', 'ENTITY_INFRA_PROFILE_FETCH_FAILED', { entityId, missing, error });
  });
};

const materializeFreshEntityInfraContext = async (
  env: EntityRuntimeContext,
  replica: EntityReplica,
  proposalTxs: readonly EntityTx[],
  standingVotes: ReadonlySet<EntityTx>,
): Promise<EntityInfraContext> => {
  const entityId = replica.entityId.trim().toLowerCase();
  const proposerSignerId = replica.signerId.trim().toLowerCase();
  const htlcTxs = getEffectiveHtlcFrameTxs(replica.state, proposalTxs).filter(entityTxNeedsHtlcInfra);
  const needsHtlcInfra = htlcTxs.length > 0;
  const gossip = (env as ProposerInfraContext).gossip;
  const getProfiles = gossip?.getProfiles?.bind(gossip);
  const getProfile = gossip?.getProfile?.bind(gossip);
  if (needsHtlcInfra && (!getProfiles || !getProfile)) throw new Error('ENTITY_INFRA_GOSSIP_UNAVAILABLE');
  const needsRouteResolution = htlcTxs.some(
    tx => tx.type === 'htlcPayment' && tx.data.route.length === 0,
  );
  const allProfiles = needsRouteResolution && getProfiles ? getProfiles() : [];
  const selected = selectInfraProfiles(entityId, htlcTxs, getProfile ?? (() => undefined), allProfiles);
  const observeOnlineEntityIds = env.infrastructure?.observeOnlineEntityIds;
  if (needsHtlcInfra && !observeOnlineEntityIds) {
    throw new Error('ENTITY_INFRA_LIVENESS_OBSERVER_UNAVAILABLE');
  }
  const online = createOnlineObservation(
    id => getProfile?.(id) !== undefined,
    observeOnlineEntityIds ?? (() => new Set()),
  );
  const graph = (env as ProposerInfraContext).gossip?.getNetworkGraph?.();
  if (selected.needsRouteResolution && !graph) throw new Error('ENTITY_INFRA_ROUTE_RESOLVER_UNAVAILABLE');
  const resolveRoute = async (
    tx: Extract<EntityTx, { type: 'htlcPayment' }>,
  ): Promise<readonly string[]> => {
    if (!graph) throw new Error('ENTITY_INFRA_ROUTE_RESOLVER_UNAVAILABLE');
    const routes = await graph.findPaths(entityId, tx.data.targetEntityId, tx.data.amount, tx.data.tokenId);
    const route = routes[0]?.path;
    if (!route) throw rejectFailure('HTLC_PAYMENT_INVALID', `HTLC_PAYMENT_ROUTE_NOT_FOUND:${entityId}:${tx.data.targetEntityId}`);
    return route;
  };
  // Asked per payment, so the one that is routed through a bad Profile is refused and not the whole attempt.
  const profileRefusals = new Map<string, Promise<string | undefined>>();
  const profileRefusal = (routeEntityId: string): Promise<string | undefined> => {
    const known = profileRefusals.get(routeEntityId);
    if (known) return known;
    const profile = selected.profiles.find(entry => entry.entityId.toLowerCase() === routeEntityId);
    if (!profile) throw new Error(`ENTITY_INFRA_ROUTE_PROFILE_MISSING:${routeEntityId}`);
    const refusal = getProfileAuthorityRefusal(env, profile, replica.state);
    profileRefusals.set(routeEntityId, refusal);
    return refusal;
  };
  const htlc = needsHtlcInfra
    ? await timePerfPhase('entity.infraMaterialize.htlc', () => materializeHtlcPreparedInfraContext({
        state: { ...replica.state, timestamp: resolveEntityProposalTimestamp(env, replica.state) },
        proposalTxs,
        entityEncryptionPublicKey: replica.state.entityEncryptionPublicKey,
        entityEncryptionPrivateKey: requireEntityEncryptionPrivateKey(env, entityId),
        isEntityOnline: online.isOnline,
        profiles: selected.profiles,
        parentFrameHash: getPrevFrameHash(replica.state),
        height: replica.state.height + 1,
        resolveRoute,
        assertRouteAuthority: async route => {
          for (const routeEntityId of new Set(route)) {
            const refusal = await profileRefusal(routeEntityId);
            if (refusal !== undefined) throw rejectFailure('HTLC_PAYMENT_INVALID', refusal);
          }
        },
        standingVotes,
      }))
    : { version: 1 as const, entries: [], originated: [] };
  const routeEntityIds = new Set<string>();
  for (const originated of htlc.originated) {
    for (const routeEntityId of originated.route) routeEntityIds.add(routeEntityId);
    online.isOnline(originated.nextHopEntityId);
  }
  requestMissingProfiles(env, entityId, online.missing);
  const gossipProfiles = selected.profiles
    .filter(profile => routeEntityIds.has(profile.entityId.toLowerCase()))
    .sort((left, right) => compareStableText(left.entityId, right.entityId));
  if (
    gossipProfiles.length !== routeEntityIds.size ||
    new Set(gossipProfiles.map(profile => profile.entityId)).size !== gossipProfiles.length
  ) throw new Error('ENTITY_INFRA_PROFILE_SET_INCOMPLETE');
  const peerAssertions = [...online.observed]
    .sort(([left], [right]) => compareStableText(left, right))
    .map(([peerEntityId, isOnline]) => ({ entityId: peerEntityId, online: isOnline }));
  // This also enforces MAX_FRAME_SIZE_BYTES on the canonical encoding.
  return timePerfPhase('entity.infraMaterialize.validate', () => validateEntityInfraContext({
    version: 1,
    proposerReplicaId: `${entityId}:${proposerSignerId}`,
    entityId,
    proposerSignerId,
    parentFrameHash: getPrevFrameHash(replica.state),
    height: replica.state.height + 1,
    gossipProfiles,
    peerAssertions,
    htlc,
  }));
};

/** Materialize public infrastructure only after the proposer fixes exact frame txs. */
export const materializeEntityInfraContext = async (
  env: EntityRuntimeContext,
  replica: EntityReplica,
  proposalTxs: readonly EntityTx[],
  // The caller must state whether these txs belong to the external Entity
  // input recorded by the WAL or to a Runtime-derived follow-up frame. A
  // default is unsafe: an omitted flag previously made multi-signer H+1
  // account-work reuse the external H context during replay.
  options: { usePersistedReplayContext: boolean; standingVotes?: ReadonlySet<EntityTx> },
): Promise<EntityInfraContext> => timePerfPhase('entity.infraMaterialize', async () => {
  const entityId = replica.entityId.trim().toLowerCase();
  const proposerSignerId = replica.signerId.trim().toLowerCase();
  if (options.usePersistedReplayContext && replayEntityContextsInstalled(env)) {
    const replayContext = requireReplayEntityContext(
      env,
      `${entityId}:${proposerSignerId}`,
      replica.state.height + 1,
    );
    const decodedReplayContext = validateEntityInfraContext(replayContext);
    await assertEntityInfraContextAuthority(env, decodedReplayContext, replica.state, proposalTxs);
    return structuredClone(decodedReplayContext);
  }
  // Every Profile in it was authenticated with the payment that needs it.
  return materializeFreshEntityInfraContext(env, replica, proposalTxs, options.standingVotes ?? new Set());
});
