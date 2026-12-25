import { assertTypeScriptAccountExecution } from '../config/account-execution';
import { getSignerPrivateKeyIfAvailable, prewarmSignerKeyCache } from '../../account/crypto';
import { createStructuredLogger } from '../../support/logger';
import { extractEntityId, extractSignerId } from '../../protocol/identity';
import { attachEventEmitters } from '../observability/env-events';
import { requireRuntimeMempool } from '../mempool/input-queue';
import { deleteGossipProfileFromInfraDb, persistGossipProfileToInfraDb } from '../envelope/gossip-store';
import { ensureRuntimeInfrastructure } from '../envelope/replica-envelope';
import { createGossipLayer } from '../envelope/gossip/layer';
import { createReferencedEntitiesView } from '../envelope/gossip/referenced-entities';
import type { Profile } from '../../entity/profile';
import { buildLocalEntityProfile } from '../envelope/gossip/profile';
import { normalizeDbNamespace } from './db-namespace';
import type { RuntimeReplica } from '../types';
import {
  createRuntimeConfig,
  ENV_REPLAY_MODE_KEY,
  readRuntimeMetadata,
} from './environment';

const runtimeLog = createStructuredLogger('runtime');

export type RuntimeStateCreateDeps = {
  ensureRuntimeConfig(env: RuntimeReplica): NonNullable<RuntimeReplica['runtimeConfig']>;
  infraGossipDbAccess: Parameters<typeof persistGossipProfileToInfraDb>[1];
  trackInfraDbWrite(env: RuntimeReplica, promise: Promise<void>): void;
};

const prewarmRuntimeSignerCache = (seedText: string, count = 20): string[] => {
  try {
    return prewarmSignerKeyCache(seedText, count);
  } catch (error) {
    runtimeLog.error('signer_cache.prewarm_failed', {
      error: error instanceof Error ? error.message : String(error),
    });
    throw error;
  }
};

export const createRuntimeStateApi = (deps: RuntimeStateCreateDeps) => {
  const createEmptyEnv = (
    seed?: Uint8Array | string | null,
    numericSignerPrewarmCount = 20,
  ): RuntimeReplica => {
    assertTypeScriptAccountExecution();
    const normalizedSeed = Array.isArray(seed) ? new Uint8Array(seed) : seed;
    const seedText =
      normalizedSeed !== undefined && normalizedSeed !== null
        ? typeof normalizedSeed === 'string'
          ? normalizedSeed
          : new TextDecoder().decode(normalizedSeed)
        : '';
    // Numeric signer 1 is the Runtime identity. Prewarm it once and reuse its
    // address instead of repeating the same BIP-39 derivation for runtimeId.
    const prewarmedSignerIds = seedText
      ? prewarmRuntimeSignerCache(seedText, numericSignerPrewarmCount)
      : [];
    const derivedRuntimeId = prewarmedSignerIds[0] ?? null;
    const resolvedRuntimeId = derivedRuntimeId?.toLowerCase() ?? null;
    const dbNamespace = resolvedRuntimeId ? normalizeDbNamespace(resolvedRuntimeId) : undefined;

    let env!: RuntimeReplica;
    const gossip = createGossipLayer({
      onAnnounce: profile => {
        if (
          !env ||
          env.infrastructure?.infraDbClosing ||
          readRuntimeMetadata(env, ENV_REPLAY_MODE_KEY) === true
        ) return;
        const write = persistGossipProfileToInfraDb(env, deps.infraGossipDbAccess, profile);
        deps.trackInfraDbWrite(env, write);
      },
      viewReferencedEntities: createReferencedEntitiesView(() => env),
      hasOpenSession: runtimeId =>
        env.infrastructure?.hasOpenDirectSession?.(runtimeId) === true
        || env.infrastructure?.p2p?.hasOpenDirectClient?.(runtimeId) === true,
      onEvict: entityId => {
        env.infrastructure?.verifiedProfileRoutes?.delete(entityId);
        if (env.infrastructure?.infraDbClosing || readRuntimeMetadata(env, ENV_REPLAY_MODE_KEY) === true) return;
        deps.trackInfraDbWrite(env, deleteGossipProfileFromInfraDb(env, deps.infraGossipDbAccess, entityId));
      },
      getLiveProfiles: () => {
        if (!env?.state.eReplicas?.size) return [];
        const profiles = new Map<string, Profile>();
        for (const [replicaKey, replica] of env.state.eReplicas) {
          const entityId = extractEntityId(replicaKey);
          const signerId = extractSignerId(replicaKey);
          if (
            !entityId ||
            !signerId ||
            // Never shadow a certified hub profile with an unsigned local draft.
            replica.state.profile.isHub ||
            getSignerPrivateKeyIfAvailable(env, signerId) === null ||
            profiles.has(entityId)
          ) {
            continue;
          }
          const existingTimestamp =
            env.gossip?.getProfiles?.().find(profile => profile.entityId === entityId)?.lastUpdated ?? 0;
          profiles.set(
            entityId,
            buildLocalEntityProfile(env, replica.state, Math.max(existingTimestamp + 1, env.state.timestamp || 1)),
          );
        }
        return [...profiles.values()];
      },
    });

    env = {
      state: {
        eReplicas: new Map(),
        jReplicas: new Map(),
        height: 0,
        timestamp: 0,
      },
      runtimeSeed: seedText,
      ...(resolvedRuntimeId ? { runtimeId: resolvedRuntimeId } : {}),
      ...(dbNamespace ? { dbNamespace } : {}),
      runtimeMempool: { runtimeTxs: [], entityInputs: [] },
      runtimeConfig: createRuntimeConfig(),
      infrastructure: undefined,
      gossip,
      pendingNetworkOutputs: [],
      log: () => {},
      info: () => {},
      warn: () => {},
      error: () => {},
      emit: () => {},
    };

    attachEventEmitters(env);
    requireRuntimeMempool(env);
    deps.ensureRuntimeConfig(env);
    ensureRuntimeInfrastructure(env);
    return env;
  };

  return { createEmptyEnv, prewarmRuntimeSignerCache };
};
