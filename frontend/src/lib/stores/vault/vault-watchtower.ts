import type { EncryptedRuntimeRecoveryBundleV1, RuntimeReplica } from '@xln/core/node/api/public/runtime-module';
import { offerRevealPorts } from '@xln/core/node/watchtower/client';
import {
  buildDelayedLastResortAppointments,
  type LastResortEntityContext,
  type LastResortTowerAppointmentUpload,
} from '@xln/core/node/watchtower/last-resort-appointment';
import {
  readOnchainWatchtowerMinSequence,
  readOnchainWatchtowerPairMinSequence,
} from '@xln/core/node/watchtower/min-sequence';
import { revealPortOrdersOf } from '@xln/core/node/watchtower/reveal-port';
import { withRuntimeCommittedRead } from '@xln/core/runtime/frame/lifecycle/writer-lock';
import { derived, writable } from 'svelte/store';
import { isMapLike } from '#lib/utils/runtime/liveRuntimeEnv.ts';
import { resolveRpcUrl } from './vault-helpers';
import {
  currentPageUrl,
  findEntityReplicaByEntityAndSigner,
  findJReplicaByName,
  getConfiguredRecoveryTowers,
  getEntityReplicaJurisdictionName,
  getJReplicaContractAddress,
  getSignerDerivationIndex,
  normalizeEntityId,
  normalizeRuntimeId,
  type RecoveryTowerConfig,
  type Runtime,
} from './vault-recovery';

export type { LastResortTowerAppointmentUpload };

const MAX_PAIR_FLOOR_CONCURRENCY = 16;

/**
 * Vault-side adapter for the canonical last-resort appointment builder.
 *
 * The proof, remedy, owner authorization and appointment envelope are built in
 * `core/node/watchtower/last-resort-appointment`, shared with every other wallet.
 * What is vault-specific is only the walk: this vault knows which signer owns
 * which Entity, and which browser-reachable RPC URL that Entity's jurisdiction
 * is behind.
 */
export async function collectWatchedEntities(
  runtime: Runtime,
  env: RuntimeReplica,
  fetchFn: typeof fetch = fetch,
): Promise<{
  entities: LastResortEntityContext[];
  failures: Array<{ entityId: string; counterpartyId: string; error: string }>;
}> {
  const entities: LastResortEntityContext[] = [];
  const failures: Array<{ entityId: string; counterpartyId: string; error: string }> = [];
  for (const signer of runtime.signers || []) {
    const entityId = normalizeEntityId(signer.entityId);
    const signerAddress = normalizeRuntimeId(signer.address);
    if (!entityId || !signerAddress) continue;

    const replica = findEntityReplicaByEntityAndSigner(env, entityId, signerAddress);
    if (!replica) continue;
    if (!isMapLike(replica.state?.accounts)) {
      failures.push({
        entityId,
        counterpartyId: '*',
        error: 'WATCHTOWER_ACCOUNTS_INVALID',
      });
      continue;
    }

    const jurisdictionName =
      getEntityReplicaJurisdictionName(replica) ||
      String(signer.jurisdiction || '').trim() ||
      String(env.activeJurisdiction || '').trim();
    const jReplica = findJReplicaByName(env, jurisdictionName);
    if (!jReplica) continue;

    const depositoryAddress = getJReplicaContractAddress(jReplica, 'depository');
    const entityRegistryAddress = String(
      jReplica.contracts?.entityRegistry || replica.state.config.jurisdiction?.entityRegistryAddress || '',
    ).trim();
    const chainId = Number(jReplica.chainId ?? 0);
    if (!Number.isFinite(chainId) || chainId <= 0) continue;

    const rpcBase = String(jReplica.rpcs?.[0] || '').trim();
    if (!rpcBase) continue;
    const rpcUrl = resolveRpcUrl(rpcBase);

    let watchtowerMinSequence: number | undefined;
    const watchtowerPairMinSequences: Record<string, number> = {};
    if (!entityRegistryAddress) {
      failures.push({
        entityId,
        counterpartyId: '*',
        error: 'WATCHTOWER_MIN_SEQUENCE_REGISTRY_MISSING',
      });
      continue;
    }
    try {
      const minSeq = await readOnchainWatchtowerMinSequence(
        rpcUrl,
        entityRegistryAddress,
        entityId,
        fetchFn,
      );
      if (minSeq > 0) watchtowerMinSequence = minSeq;
      const counterpartyIds = [...replica.state.accounts.keys()].map(rawCounterpartyId =>
        String(rawCounterpartyId).trim().toLowerCase(),
      );
      let pairFloorFailed = false;
      for (let i = 0; i < counterpartyIds.length; i += MAX_PAIR_FLOOR_CONCURRENCY) {
        const chunk = counterpartyIds.slice(i, i + MAX_PAIR_FLOOR_CONCURRENCY);
        const pairResults = await Promise.allSettled(
          chunk.map(async counterpartyId => {
            const pairSeq = await readOnchainWatchtowerPairMinSequence(
              rpcUrl,
              entityRegistryAddress,
              entityId,
              counterpartyId,
              fetchFn,
            );
            return [counterpartyId, pairSeq] as const;
          }),
        );
        for (let j = 0; j < pairResults.length; j += 1) {
          const result = pairResults[j];
          if (!result) continue;
          if (result.status === 'fulfilled') {
            if (result.value[1] > 0) {
              watchtowerPairMinSequences[result.value[0]] = result.value[1];
            }
          } else {
            pairFloorFailed = true;
            const counterpartyId = chunk[j] ?? 'unknown';
            failures.push({
              entityId,
              counterpartyId,
              error: result.reason instanceof Error ? result.reason.message : String(result.reason),
            });
          }
        }
      }
      if (pairFloorFailed) continue;
    } catch (error) {
      failures.push({
        entityId,
        counterpartyId: '*',
        error: error instanceof Error ? error.message : String(error),
      });
      continue;
    }

    const validatorAddresses = new Set(
      (replica.state.config.validators ?? []).map(address => String(address).toLowerCase()),
    );
    const additionalSignerDerivationIndices = [
      ...new Set(
        (runtime.signers || [])
          .filter(entry => validatorAddresses.has(String(entry.address).toLowerCase()))
          .map(entry => getSignerDerivationIndex(entry)),
      ),
    ];
    entities.push({
      entityId,
      signerDerivationIndex: getSignerDerivationIndex(signer),
      ...(additionalSignerDerivationIndices.length > 1 ? { additionalSignerDerivationIndices } : {}),
      chainId,
      depositoryAddress,
      rpcUrl,
      entityState: replica.state,
      ...(watchtowerMinSequence !== undefined ? { watchtowerMinSequence } : {}),
      ...(Object.keys(watchtowerPairMinSequences).length > 0 ? { watchtowerPairMinSequences } : {}),
    });
  }
  return { entities, failures };
}

export async function buildDelayedLastResortAppointmentsForTower(
  runtime: Runtime,
  env: RuntimeReplica,
  tower: RecoveryTowerConfig,
  towerSignerAddress: string,
  encryptedBundle: EncryptedRuntimeRecoveryBundleV1,
): ReturnType<typeof buildDelayedLastResortAppointments> {
  const normalizedRuntimeId = normalizeRuntimeId(runtime.id);
  if (!normalizedRuntimeId || !runtime.seed) return { uploads: [], failures: [] };
  const { entities, failures: preflightFailures } = await collectWatchedEntities(runtime, env);
  if (entities.length === 0) {
    return { uploads: [], failures: preflightFailures };
  }
  const built = await buildDelayedLastResortAppointments(
    {
      runtimeId: normalizedRuntimeId,
      seed: runtime.seed,
      jReplicas: env.state.jReplicas,
      tower,
      towerSignerAddress,
      encryptedBundle,
    },
    entities,
  );
  return {
    uploads: built.uploads,
    failures: [...preflightFailures, ...built.failures],
  };
}

const coveredByRuntime = writable<ReadonlyMap<string, ReadonlySet<string>>>(new Map());

/** The live cross-network swaps that a tower covers while this device is offline. */
export const coveredSwapIds = derived(coveredByRuntime, all => new Set([...all.values()].flatMap(ids => [...ids])));

export async function syncRevealPorts(runtime: Runtime, env: RuntimeReplica): Promise<void> {
  const orders = await withRuntimeCommittedRead(env, () => revealPortOrdersOf(env.state.eReplicas.values()));
  const towerUrls = getConfiguredRecoveryTowers(runtime).map(tower => tower.url);
  const swapIds = await offerRevealPorts(orders, towerUrls, currentPageUrl());
  coveredByRuntime.update(all => new Map(all).set(runtime.id, swapIds));
}
