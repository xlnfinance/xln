import { ethers } from 'ethers';
import { getLocalSignerPrivateKey } from '../../account/crypto';
import { assertBrowserVMJurisdiction } from '../../jurisdiction/adapter/browservm/browservm-registry';
import {
  findWatcherJurisdictionReplica,
  isEntityReplicaRelevantToWatcher,
} from '../../jurisdiction/adapter/watcher/observe/watcher-replica';
import { requireDurableJurisdictionStack } from '../../jurisdiction/machine/contract-address';
import { getJurisdictionIdentityRef } from '../../jurisdiction/machine/jurisdiction-runtime';
import type { EntityReplica } from '../../entity/types';
import type { RuntimeReplica, RuntimeTx } from '../types';
import type { JReplica } from '../../types/jurisdiction-runtime';
import { createStructuredLogger } from '../../support/logger';
import { assertJAdapterMatchesReplica, ensureLiveJAdapterForReplica } from './j-adapter-restore';
import { attachLiveJAdapter, getLiveJAdapter, getLiveJAdapterEntries } from '../j-submit/live-jadapters';

const runtimeLog = createStructuredLogger('runtime');

export const assertPersistedContractConfigReady = (
  env: RuntimeReplica,
  label: string,
): void => {
  for (const [name, replica] of env.state.jReplicas.entries()) {
    try {
      requireDurableJurisdictionStack(replica);
    } catch (cause) {
      const reason = cause instanceof Error ? cause.message : String(cause);
      throw new Error(`${reason}:${label}:${name}`, { cause });
    }
  }
};

const findJurisdictionByName = (
  env: RuntimeReplica,
  name: string,
): [string, JReplica] | null => {
  const expected = String(name || '').trim().toLowerCase();
  for (const entry of env.state.jReplicas.entries()) {
    if (String(entry[0] || '').trim().toLowerCase() === expected) {
      return entry;
    }
  }
  return null;
};

const registerSingleSignerWallet = (
  env: RuntimeReplica,
  replica: EntityReplica,
): void => {
  const validators = replica.state.config.validators;
  if (validators.length !== 1 || replica.state.config.threshold !== 1n) return;
  const signerId = String(validators[0] || '').trim().toLowerCase();
  if (!signerId) {
    throw new Error(`ENTITY_SINGLE_SIGNER_MISSING:${replica.entityId}`);
  }
  if (String(replica.signerId || '').trim().toLowerCase() !== signerId) {
    // A board rotation keeps retired validator replicas as durable observers:
    // their Account proofs and Entity history remain part of the recoverable
    // machine, while only the replica owned by the current one-member board
    // may bind that board's key to BrowserVM. A signer mismatch is therefore
    // expected historical state, not corruption and not wallet authority.
    return;
  }
  const privateKey = getLocalSignerPrivateKey(env, signerId);
  if (privateKey === null) return;
  const jurisdiction = replica.state.config.jurisdiction;
  if (!jurisdiction?.depositoryAddress || !jurisdiction.chainId) {
    throw new Error(
      `ENTITY_JURISDICTION_BINDING_INCOMPLETE:${replica.entityId}`,
    );
  }
  const jurisdictionReplica = findWatcherJurisdictionReplica(
    env,
    jurisdiction.depositoryAddress,
    jurisdiction.chainId,
  );
  if (!jurisdictionReplica) {
    throw new Error(
      `ENTITY_JURISDICTION_REPLICA_MISSING:${replica.entityId}:` +
      `${jurisdiction.chainId}:${jurisdiction.depositoryAddress}`,
    );
  }
  const hasExternalRpc = (jurisdictionReplica.rpcs ?? []).some(rpc => {
    const value = String(rpc || '').trim().toLowerCase();
    return value.length > 0 && !value.startsWith('browservm:');
  });
  const jurisdictionName = [...env.state.jReplicas]
    .find(([, candidate]) => candidate === jurisdictionReplica)?.[0];
  const adapter = jurisdictionName
    ? getLiveJAdapter(env, jurisdictionName)
    : undefined;
  if (!adapter) {
    // RPC submission carries an assembled Hanko and is signed by the
    // jurisdiction transaction sender. Entity private keys must never leak
    // into an RPC adapter; only the in-process BrowserVM needs this binding.
    if (hasExternalRpc) return;
    runtimeLog.debug('browservm.wallet_bind_deferred', {
      entityId: replica.entityId,
      chainId: jurisdiction.chainId,
      depositoryAddress: jurisdiction.depositoryAddress,
    });
    return;
  }
  // BrowserVM is the only adapter that executes entity-authorized calls
  // in-process and therefore the only adapter allowed to receive entity keys.
  // RPC, Anvil and Tron adapters submit already-authorized Hankos; inferring
  // key authority from an empty `rpcs` list or method presence would both
  // crash valid RPC stacks and leak keys to future adapter implementations.
  if (adapter.mode !== 'browservm') return;
  if (!adapter.registerEntityWallet) {
    throw new Error(
      `ENTITY_JURISDICTION_WALLET_BINDER_MISSING:${replica.entityId}`,
    );
  }
  adapter.registerEntityWallet(replica.entityId, ethers.hexlify(privateKey));
};

export const registerCommittedSingleSignerWallets = (
  env: RuntimeReplica,
  entityIds?: ReadonlySet<string>,
): void => {
  for (const replica of env.state.eReplicas.values()) {
    if (entityIds && !entityIds.has(replica.entityId.toLowerCase())) continue;
    registerSingleSignerWallet(env, replica);
  }
};

/**
 * A watcher starts with its Jurisdiction, so it may have read the chain to its head and gone to sleep before this
 * Entity existed. The Entity stays gated until a scan covers it, and that scan must not wait for the next interval.
 */
const wakeWatchersOfImportedEntities = (env: RuntimeReplica, entityIds: ReadonlySet<string>): void => {
  const imported = [...env.state.eReplicas.values()]
    .filter(replica => entityIds.has(replica.entityId.toLowerCase()));
  for (const { name, adapter } of getLiveJAdapterEntries(env)) {
    const watcher = env.state.jReplicas.get(name);
    if (!adapter.isWatching() || !watcher) continue;
    if (imported.some(replica => isEntityReplicaRelevantToWatcher(env, replica, watcher))) adapter.wakeWatcher();
  }
};

export const reconcileRecoveryInfraEffects = async (
  env: RuntimeReplica,
  runtimeTxs: readonly RuntimeTx[],
  startJurisdictionWatchers: (env: RuntimeReplica) => void,
): Promise<void> => {
  const jurisdictionNames = new Set<string>();
  const importedEntityIds = new Set<string>();
  for (const tx of runtimeTxs) {
    if (tx.type === 'completeImportJ') jurisdictionNames.add(tx.data.name);
    if (tx.type === 'importJ' && findJurisdictionByName(env, tx.data.name)) {
      jurisdictionNames.add(tx.data.name);
    }
    if (tx.type === 'importReplica') {
      importedEntityIds.add(tx.entityId.toLowerCase());
    }
  }
  // Deduplicate by canonical replica name before concurrent reconciliation so
  // two spellings of one Jurisdiction cannot race into LIVE_JADAPTER_CONFLICT.
  const canonicalEntries = new Map<string, [string, JReplica]>();
  for (const name of jurisdictionNames) {
    const entry = findJurisdictionByName(env, name);
    if (!entry) {
      throw new Error(`COMMITTED_JURISDICTION_REPLICA_MISSING:${name}`);
    }
    const canonicalKey = entry[0].trim().toLowerCase();
    if (!canonicalEntries.has(canonicalKey)) canonicalEntries.set(canonicalKey, entry);
  }
  const closeOrAggregate = async (target: { close(): Promise<void> }, primaryError?: unknown): Promise<void> => {
    try {
      await target.close();
    } catch (closeError) {
      if (primaryError !== undefined) {
        throw new AggregateError([primaryError, closeError], 'RESTORE_PREPARED_JADAPTER_CLOSE_FAILED');
      }
      throw closeError;
    }
    if (primaryError !== undefined) throw primaryError;
  };
  await Promise.all(
    [...canonicalEntries.entries()].map(async ([preparedKey, [canonicalName, jReplica]]) => {
      let adapter = getLiveJAdapter(env, canonicalName) ?? null;
      let adapterVerified = false;
      const preparedMap = env.infrastructure?.preparedJAdapters;
      const prepared = preparedMap?.get(preparedKey);
      if (prepared) {
        preparedMap?.delete(preparedKey);
        const ref = getJurisdictionIdentityRef(jReplica).toLowerCase();
        const hasTrustedOverride =
          env.infrastructure?.trustedJurisdictionRpcUrls?.has(ref) ||
          env.infrastructure?.trustedJurisdictionTronHosts?.has(ref);
        if (!adapter && !hasTrustedOverride) {
          try {
            await assertJAdapterMatchesReplica(canonicalName, jReplica, prepared);
            attachLiveJAdapter(env, canonicalName, prepared);
            adapter = prepared;
            adapterVerified = true;
          } catch (error) {
            await closeOrAggregate(prepared, error);
          }
        } else if (prepared !== adapter) {
          await closeOrAggregate(prepared);
        }
      }
      if (adapter) {
        if (!adapterVerified) await assertJAdapterMatchesReplica(canonicalName, jReplica, adapter);
      } else {
        adapter = await ensureLiveJAdapterForReplica(env, canonicalName, {
          allowBrowserVm: true,
          context: `postcommit:${canonicalName}`,
          attempts: typeof window !== 'undefined' ? 5 : 3,
        });
      }
      if (!adapter) {
        throw new Error(`COMMITTED_JURISDICTION_ADAPTER_MISSING:${canonicalName}`);
      }
      if (adapter.mode === 'browservm') {
        const browserVM = adapter.getBrowserVM();
        if (!browserVM) {
          throw new Error(`COMMITTED_BROWSERVM_MISSING:${canonicalName}`);
        }
        assertBrowserVMJurisdiction(
          adapter.addresses.depository,
          adapter.chainId,
          browserVM,
        );
      }
    }),
  );
  if (jurisdictionNames.size > 0) {
    assertPersistedContractConfigReady(
      env,
      'postcommit jurisdiction import',
    );
    registerCommittedSingleSignerWallets(env);
    startJurisdictionWatchers(env);
  } else if (importedEntityIds.size > 0) {
    registerCommittedSingleSignerWallets(env, importedEntityIds);
  }
  if (importedEntityIds.size > 0) wakeWatchersOfImportedEntities(env, importedEntityIds);
};
