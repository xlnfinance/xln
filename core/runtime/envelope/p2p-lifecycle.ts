/**
 * Owns the process-local RuntimeP2P lifecycle and binds network callbacks to
 * one Runtime replica. It restores signed discovery records but never moves
 * transport state into deterministic Runtime/Entity/Account state. [91/100]
 */

import type { RuntimeReplica, RoutedEntityInput, RuntimeEntityInputsEnvelope } from '../types';
import { createStructuredLogger, shortId } from '../../support/logger';
import type { RuntimeP2P, GossipProfileFetchOptions, P2PConfig } from '../../node/network/p2p/p2p';
import type {
  getConfiguredOfficialFoundationSignerId,
  loadJurisdictions,
} from '../../jurisdiction/adapter/kernel/jurisdiction-loader';
import { isRuntimeId } from '../../protocol/identity/runtime-id';
import {
  provisionEntityEncryptionKey,
  requireEntityEncryptionPrivateKey,
} from '../../entity/auth/crypto';
import type { RuntimeInboundEntityInputsResult, RuntimeInboundEntityInputOptions } from '../delivery/topology/entity-routing';
import { ensureRuntimeInfrastructure } from './replica-envelope';
import { notifyRuntimeStateChanged } from '../frame/notifications';
import { requestRuntimeLoopWake } from '../mempool/input-queue';
import { enqueuePeerReadyProposeAccountsNow } from '../mempool/propose-accounts-now';
import { refreshScheduledWakeIndex } from '../mempool/scheduled-wake';
import { isInboundReleaseStopped, silentEntityIds, touchesSilentEntity } from '../replica/lifecycle';
import { collectBoardsBehindChain } from '../j-submit/j-submit-state';
import { enqueuePeerReadyBoardSync } from '../delivery/topology/board-sync';
import { remoteBoardSeatEntityIds } from '../delivery/topology/board-seat';

export type { P2PConfig } from '../../node/network/p2p/p2p';

export type RuntimeP2PLifecycleDeps = {
  ensureRuntimeInfrastructure: (env: RuntimeReplica) => NonNullable<RuntimeReplica['infrastructure']>;
  notifyEnvChange: (env: RuntimeReplica) => void;
  handleInboundP2PEntityInputs: (
    env: RuntimeReplica,
    from: string,
    envelope: RuntimeEntityInputsEnvelope,
    ingressTimestamp?: number,
    options?: RuntimeInboundEntityInputOptions,
  ) => RuntimeInboundEntityInputsResult;
  enqueueRuntimeInputs: (env: RuntimeReplica, inputs: RoutedEntityInput[]) => void;
  createP2P?: (options: ConstructorParameters<typeof RuntimeP2P>[0]) => RuntimeP2P;
  loadJurisdictions?: typeof loadJurisdictions;
  getConfiguredOfficialFoundationSignerId?: typeof getConfiguredOfficialFoundationSignerId;
};

export type P2PConnectionState = {
  connected: boolean;
  reconnect: ReturnType<RuntimeP2P['getReconnectState']>;
  queue: { targetCount: number; totalMessages: number; oldestEntryAge: number; perTarget: Record<string, number> };
  directPeers?: Array<{ runtimeId: string; endpoint: string; open: boolean }>;
};

type P2Pish = {
  matchesIdentity?: (runtimeId: string, signerId?: string) => boolean;
  updateConfig?: (config: P2PConfig) => void;
  isConnected?: () => boolean;
  isConnecting?: () => boolean;
  connect?: () => void;
  close?: () => void;
  closeAndWait?: (timeoutMs?: number) => Promise<void>;
};

type HeldEntityInputs = NonNullable<NonNullable<RuntimeReplica['infrastructure']>['fencedInboundEntityInputs']>;

const p2pLifecycleLog = createStructuredLogger('p2p.lifecycle');
const ENV_P2P_SINGLETON_KEY = Symbol.for('xln.runtime.env.p2p.singleton');
type RuntimeStateWithP2PSingleton = RuntimeReplica & {
  [ENV_P2P_SINGLETON_KEY]?: P2Pish;
};

const p2pState = (env: RuntimeReplica): RuntimeStateWithP2PSingleton => env;

const prepareCommittedPeerRoutes = (env: RuntimeReplica): void => {
  const state = ensureRuntimeInfrastructure(env);
  const p2p = state.p2p;
  if (!p2p || state.directEntityInputsDispatch) return;
  // Recovery restores outputs before any direct session exists. Waiting for
  // canDeliver before dialing would strand an idle Runtime forever. Only open
  // authenticated routes here; the Runtime writer still owns every send.
  const targets = new Set((env.pendingNetworkOutputs ?? []).map(output => output.entityId));
  // A restored receiver may have no outbox. Its existing Accounts still need
  // inbound delivery, and a browser must dial the Hub before the Hub can send.
  for (const replica of env.state.eReplicas.values()) {
    for (const counterpartyId of replica.state.accounts.keys()) targets.add(counterpartyId);
    for (const seatEntityId of remoteBoardSeatEntityIds(env, replica)) targets.add(seatEntityId);
  }
  for (const entityId of targets) p2p.prepareEntityRoutes([entityId]);
};

/**
 * The startup owner opens this fence after its local J-catchup barrier. A wallet opens it with the
 * first network that caught up and names the others as silent: their Entities stay behind it until
 * a later call no longer names their network (silentEntityIds).
 */
export const setRuntimeDeliveryReady = (
  env: RuntimeReplica,
  ready: boolean,
  silentJurisdictions: ReadonlySet<string> = new Set(),
): void => {
  const state = ensureRuntimeInfrastructure(env);
  const wasClosed = state.entityInputsReady === false;
  const wasSilent = silentEntityIds(env);
  if (!ready) delete state.boardsBehindChain;
  else if (wasClosed || wasSilent.size > 0) {
    // Each board is measured when its own network opens. History that arrives later extends no wait.
    const opened = [...collectBoardsBehindChain(env)].filter(([entityId]) => wasClosed || wasSilent.has(entityId));
    state.boardsBehindChain = new Map([...(wasClosed ? [] : state.boardsBehindChain ?? []), ...opened]);
  }
  state.entityInputsReady = ready;
  if (ready && silentJurisdictions.size > 0) state.silentJurisdictions = silentJurisdictions;
  else delete state.silentJurisdictions;
  // The deadlines of a silent network leave the wake index and return when it opens.
  const moved = new Set([...wasSilent, ...silentEntityIds(env)]);
  if (moved.size > 0) refreshScheduledWakeIndex(env, moved);
  // Delivery opens only once every held inbound entity input reached the mempool.
  let deliverable = ready;
  try {
    if (ready) deliverable = releaseFencedInboundEntityInputs(env);
  } finally {
    state.p2p?.setReady(deliverable);
    prepareCommittedPeerRoutes(env);
    requestRuntimeLoopWake(env);
    // Command readiness is part of the published notice; observers must not
    // keep showing a fence that already opened (or admit work through one).
    notifyRuntimeStateChanged(env);
  }
};

/**
 * Enqueue inbound entity inputs held behind the j-catchup fence, in arrival order. They
 * were charged against capacity when held, so they skip it now. The only way
 * an enqueue throws is a persistence pause; the release then stops, keeps the
 * failed entry and the tail held (never dropped), and returns false so the
 * transport stays not-ready. The next runtime loop start retries it.
 * Input for a silent network stays held and leaves the transport ready.
 */
const releaseFencedInboundEntityInputs = (env: RuntimeReplica): boolean => {
  const state = ensureRuntimeInfrastructure(env);
  const held = state.fencedInboundEntityInputs;
  if (!held) return true;
  const silent = silentEntityIds(env);
  const waiting: HeldEntityInputs['entries'] = [];
  const keep = (entries: HeldEntityInputs['entries']): void => {
    state.fencedInboundEntityInputs = { count: entries.reduce((sum, item) => sum + item.count, 0), entries };
  };
  for (const [index, entry] of held.entries.entries()) {
    if (touchesSilentEntity(silent, entry.inputs)) {
      waiting.push(entry);
      continue;
    }
    try {
      entry.enqueue({ localContinuation: true });
    } catch (error) {
      const tail = held.entries.slice(index);
      keep([...waiting, ...tail]);
      p2pLifecycleLog.error('fenced_inbound.release_blocked', {
        released: index - waiting.length,
        held: tail.length,
        error: error instanceof Error ? error.message : String(error),
      });
      return false;
    }
  }
  if (waiting.length > 0) keep(waiting);
  else delete state.fencedInboundEntityInputs;
  return true;
};

const reconnectP2P = (p2p: P2Pish): void => {
  const connecting = p2p.isConnecting?.() === true;
  if (p2p.isConnected?.() === false && !connecting) p2p.connect?.();
};

const reuseProcessP2P = (
  env: RuntimeReplica,
  state: NonNullable<RuntimeReplica['infrastructure']>,
  config: P2PConfig,
  runtimeId: string,
): RuntimeP2P | null => {
  const singleton = p2pState(env)[ENV_P2P_SINGLETON_KEY];
  if (!singleton || singleton === state.p2p) return null;
  if (singleton.matchesIdentity?.(runtimeId, config.signerId) !== true) {
    throw new Error(
      `P2P_SINGLETON_VIOLATION: attempted second p2p attachment for env runtimeId=${runtimeId}`,
    );
  }
  singleton.updateConfig?.(config);
  reconnectP2P(singleton);
  state.p2p = singleton as RuntimeP2P;
  return state.p2p;
};

const reuseAttachedP2P = (
  state: NonNullable<RuntimeReplica['infrastructure']>,
  config: P2PConfig,
  runtimeId: string,
): RuntimeP2P | null => {
  const attached = state.p2p;
  if (!attached) return null;
  if (!attached.matchesIdentity(runtimeId, config.signerId)) {
    attached.close();
    return null;
  }
  attached.updateConfig(config);
  reconnectP2P(attached);
  return attached;
};

const buildRuntimeP2POptions = (
  env: RuntimeReplica,
  config: P2PConfig,
  runtimeId: string,
  deps: RuntimeP2PLifecycleDeps,
): ConstructorParameters<typeof RuntimeP2P>[0] => {
  const discovery = typeof window === 'undefined'
    ? (deps.loadJurisdictions?.() ?? null)
    : null;
  const officialFoundationSignerId = typeof window === 'undefined'
    ? deps.getConfiguredOfficialFoundationSignerId?.()
    : undefined;
  for (const announcement of discovery?.jurisdictionAnnouncements ?? []) {
    env.gossip.announceJurisdiction(announcement, officialFoundationSignerId);
  }
  const options: ConstructorParameters<typeof RuntimeP2P>[0] = {
    env,
    runtimeId,
    onEntityInputs: (from, envelope, ingressTimestamp, options) => {
      deps.handleInboundP2PEntityInputs(env, from, envelope, ingressTimestamp, options);
    },
    onGossipProfiles: (_from, profiles) => {
      if (profiles.length === 0) return;
      prepareCommittedPeerRoutes(env);
      deps.notifyEnvChange(env);
      env.info('network', 'GOSSIP_PROFILE_UPDATE', {
        count: profiles.length,
        entityIds: profiles.map(profile => profile.entityId),
      });
      if (env.quietRuntimeLogs !== true) {
        p2pLifecycleLog.info('gossip.accepted', {
          count: profiles.length,
          entities: profiles.map(profile => shortId(profile.entityId, 6)),
        });
      }
    },
    onGossipJurisdictions: (_from, announcements) => {
      if (announcements.length === 0) return;
      deps.notifyEnvChange(env);
      env.info('network', 'GOSSIP_JURISDICTION_UPDATE', {
        count: announcements.length,
        keys: announcements.map(announcement => announcement.key),
      });
    },
  };
  if (officialFoundationSignerId !== undefined) {
    options.officialFoundationSignerId = officialFoundationSignerId;
  }
  if (config.signerId !== undefined) options.signerId = config.signerId;
  if (config.relayUrls !== undefined) options.relayUrls = config.relayUrls;
  if (config.advertisedRelayUrls !== undefined) options.advertisedRelayUrls = config.advertisedRelayUrls;
  const wsUrl = (config as P2PConfig & { wsUrl?: string | null }).wsUrl;
  if (wsUrl !== undefined) options.wsUrl = wsUrl;
  if (config.seedRuntimeIds !== undefined) options.seedRuntimeIds = config.seedRuntimeIds;
  if (config.advertiseEntityIds !== undefined) options.advertiseEntityIds = config.advertiseEntityIds;
  if (config.gossipPollMs !== undefined) options.gossipPollMs = config.gossipPollMs;
  if (config.gossipSet !== undefined) options.gossipSet = config.gossipSet;
  if (config.profileHeartbeatMs !== undefined) options.profileHeartbeatMs = config.profileHeartbeatMs;
  return options;
};


/**
 * Runtime P2P is process-local infrastructure, not consensus state.
 * Keep the singleton outside storage/projection paths: encrypted entity_input
 * enters through RuntimeP2P and is normalized before it reaches RuntimeReplica.
 */
export const startRuntimeP2P = (
  env: RuntimeReplica,
  config: P2PConfig = {},
  deps: RuntimeP2PLifecycleDeps,
): RuntimeP2P | null => {
  p2pLifecycleLog.debug('start', {
    runtime: shortId(config.runtimeId || env.runtimeId || 'none', 8),
    relays: config.relayUrls?.length ?? 0,
  });
  const state = deps.ensureRuntimeInfrastructure(env);
  state.lastP2PConfig = config;
  for (const replica of env.state.eReplicas.values()) {
    const publicKey = provisionEntityEncryptionKey(
      env,
      replica.entityId,
      requireEntityEncryptionPrivateKey(env, replica.entityId),
    );
    if (publicKey !== replica.state.entityEncryptionPublicKey) {
      throw new Error(`ENTITY_ENCRYPTION_KEY_MISMATCH:entity=${replica.entityId}`);
    }
  }
  const resolvedRuntimeId = config.runtimeId || env.runtimeId;
  if (!resolvedRuntimeId || !isRuntimeId(resolvedRuntimeId)) {
    p2pLifecycleLog.debug('start.pending_runtime_id');
    state.pendingP2PConfig = config;
    return null;
  }

  const reusable = reuseProcessP2P(env, state, config, resolvedRuntimeId) ??
    reuseAttachedP2P(state, config, resolvedRuntimeId);
  if (reusable) {
    prepareCommittedPeerRoutes(env);
    return reusable;
  }

  if (!deps.createP2P) {
    throw new Error('P2P_LIFECYCLE_CREATE_P2P_MISSING');
  }
  state.p2p = deps.createP2P(buildRuntimeP2POptions(env, config, resolvedRuntimeId, deps));
  state.p2p.setReady(state.entityInputsReady !== false && !isInboundReleaseStopped(env));
  // Offline -> online edge only: the transport fires this callback on change.
  // A peer that never received our proposal is owed one explicit, consensus
  // visible re-emission, never a silent transport resend.
  state.p2p.onDeliveryReadyChange((peerRuntimeId, ready) => {
    enqueuePeerReadyProposeAccountsNow(env, peerRuntimeId, ready);
    enqueuePeerReadyBoardSync(env, peerRuntimeId, ready);
    requestRuntimeLoopWake(env);
  });
  state.observeOnlineEntityIds = entityIds => {
    const online = new Set(state.p2p?.observeOnlineEntityIds(entityIds) ?? []);
    for (const entityId of state.observeDirectOnlineEntityIds?.(entityIds) ?? []) {
      online.add(entityId);
    }
    return online;
  };
  p2pState(env)[ENV_P2P_SINGLETON_KEY] = state.p2p;
  state.p2p.connect();
  prepareCommittedPeerRoutes(env);
  return state.p2p;
};

export const startPendingRuntimeP2PIfReady = (
  env: RuntimeReplica,
  deps: RuntimeP2PLifecycleDeps,
): void => {
  const state = deps.ensureRuntimeInfrastructure(env);
  if (!state.pendingP2PConfig || !env.runtimeId) return;
  const config = state.pendingP2PConfig;
  state.pendingP2PConfig = null;
  p2pLifecycleLog.debug('start.pending_config_ready', {
    runtime: shortId(env.runtimeId, 8),
    relays: config.relayUrls?.length ?? 0,
  });
  startRuntimeP2P(env, config, deps);
};

/**
 * Initiate terminal shutdown without releasing transport ownership.
 * Clearing the singleton here would make a later awaited drain blind to a
 * socket that can still write into Vite's relay proxy during browser teardown.
 */
export const stopRuntimeP2P = (env: RuntimeReplica, deps: RuntimeP2PLifecycleDeps): void => {
  const state = deps.ensureRuntimeInfrastructure(env);
  state.pendingP2PConfig = null;
  if (state.p2p) {
    state.p2p.close();
    return;
  }
  state.lastP2PConfig = null;
};

export const stopRuntimeP2PAndWait = async (
  env: RuntimeReplica,
  deps: RuntimeP2PLifecycleDeps,
  timeoutMs = 1_000,
): Promise<void> => {
  const state = deps.ensureRuntimeInfrastructure(env);
  const p2p = state.p2p;
  state.pendingP2PConfig = null;
  if (!p2p) {
    state.lastP2PConfig = null;
    return;
  }
  if (typeof p2p.closeAndWait !== 'function') {
    throw new Error('P2P_CLOSE_AND_WAIT_UNAVAILABLE');
  }
  await p2p.closeAndWait(timeoutMs);
  const singleton = p2pState(env)[ENV_P2P_SINGLETON_KEY];
  if (singleton === p2p) delete p2pState(env)[ENV_P2P_SINGLETON_KEY];
  if (state.p2p === p2p) state.p2p = null;
  state.lastP2PConfig = null;
};

export const getRuntimeP2P = (env: RuntimeReplica, deps: RuntimeP2PLifecycleDeps): RuntimeP2P | null =>
  deps.ensureRuntimeInfrastructure(env).p2p ?? null;

export const getRuntimeP2PState = (env: RuntimeReplica, deps: RuntimeP2PLifecycleDeps): P2PConnectionState => {
  const p2p = getRuntimeP2P(env, deps);
  if (!p2p) {
    return {
      connected: false,
      reconnect: null,
      queue: { targetCount: 0, totalMessages: 0, oldestEntryAge: 0, perTarget: {} },
      directPeers: [],
    };
  }
  return {
    connected: p2p.isConnected(),
    reconnect: p2p.getReconnectState(),
    queue: p2p.getQueueState(),
    directPeers: typeof (p2p as RuntimeP2P & { getDirectPeerState?: () => Array<{ runtimeId: string; endpoint: string; open: boolean }> }).getDirectPeerState === 'function'
      ? (p2p as RuntimeP2P & { getDirectPeerState: () => Array<{ runtimeId: string; endpoint: string; open: boolean }> }).getDirectPeerState()
      : [],
  };
};

export const refreshRuntimeGossip = (env: RuntimeReplica, deps: RuntimeP2PLifecycleDeps): void => {
  const state = deps.ensureRuntimeInfrastructure(env);
  if (state.p2p) {
    state.p2p.refreshGossip();
  }
};

export const ensureRuntimeGossipProfiles = async (
  env: RuntimeReplica,
  deps: RuntimeP2PLifecycleDeps,
  entityIds: string[],
  options: GossipProfileFetchOptions = {},
): Promise<boolean> => {
  const state = deps.ensureRuntimeInfrastructure(env);
  if (!state.p2p) return false;
  return state.p2p.ensureProfiles(entityIds, 1, options);
};
