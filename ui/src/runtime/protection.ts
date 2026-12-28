import { siteOrigin } from '@xln/core/support/site-origin';
import { XLNC_MAINNET_CHAIN_ID } from '@xln/core/jurisdiction/adapter/chain-ids';
import { requireXlncObserverReady, xlncWalletRpc } from '@xln/core/jurisdiction/adapter/kernel/xlnc-rpc';
import { isRecord } from '@xln/core/support/boundary-guards';
import { isAddress } from 'ethers';
import type { RuntimeReplica, TowerReceiptV1, XLNModule } from '@xln/core/node/api/public/runtime-module';
import { withTowerDeadline } from '@xln/core/node/storage/recovery/discovery/tower-http';
import { withRuntimeCommittedRead } from '@xln/core/runtime/frame/lifecycle/writer-lock';
import { verifyTowerReceipt } from '@xln/core/node/watchtower/client';
import {
  readOnchainBoardEpoch,
  readOnchainWatchtowerMinSequence,
  readOnchainWatchtowerPairMinSequence,
} from '@xln/core/node/watchtower/min-sequence';
import type {
  LastResortEntityContext,
  LastResortTowerAppointmentUpload,
} from '@xln/core/node/watchtower/last-resort-appointment';
import { encryptTip, recoverySigners, towerHealth, towerRequestUrl } from './recovery';

export type ProtectionReceipt = {
  url: string;
  entityId: string;
  counterparty: string;
  proofHash: string;
  proofNonce: number;
  windowSeconds: number;
  receipt: TowerReceiptV1;
  automaticResponseEnabled: boolean;
  authority: string;
  proposerIsLeft: boolean;
  /** Only the person may renew this pair: its rules changed or its receipt expired. */
  ended: boolean;
};
type ProtectionResult = { receipts: ProtectionReceipt[]; ended: ProtectionReceipt[]; errors: string[] };

const pairOf = (entityId: string, peer: string): string => `${entityId.toLowerCase()} ↔ ${peer.toLowerCase()}`;

/** Exact wallet-wide scope shown before an appointment, independent of map order. */
export function protectionAccounts(env: RuntimeReplica, shown?: readonly string[]): string[] {
  const pairs = new Set<string>();
  for (const { entityId, state } of env.state.eReplicas.values()) {
    for (const peer of state.accounts.keys()) pairs.add(pairOf(entityId, peer));
  }
  const current = [...pairs].sort();
  if (shown && (!current.length || current.length !== shown.length ||
      current.some((pair, index) => pair !== shown[index]))) throw new Error(REAPPOINT);
  return current;
}

/** A finished dispute closes the Account for good and leaves its tower nothing to defend. */
export function defendedReceipts(env: RuntimeReplica, rows: readonly ProtectionReceipt[]): ProtectionReceipt[] {
  const replicas = [...env.state.eReplicas.values()];
  return rows.filter(row => {
    const replica = replicas.find(value => value.entityId.toLowerCase() === row.entityId);
    const account = replica?.state.accounts.get(row.counterparty);
    return account?.status !== 'disputed' || Boolean(account.activeDispute);
  });
}

/**
 * The appointments after one run. A run that did not reach a pair leaves its receipt in force.
 * `shown` is the scope of a new appointment: a pair outside it has left the wallet.
 */
export function mergeProtection(
  rows: readonly ProtectionReceipt[], result: ProtectionResult, shown?: readonly string[],
): ProtectionReceipt[] {
  const same = (left: ProtectionReceipt, right: ProtectionReceipt): boolean =>
    left.url === right.url && left.entityId === right.entityId && left.counterparty === right.counterparty;
  return [
    ...rows.filter(row => !shown || shown.includes(pairOf(row.entityId, row.counterparty)))
      .map(row => result.receipts.find(next => same(next, row)) ??
        (result.ended.includes(row) ? { ...row, ended: true } : row)),
    ...result.receipts.filter(next => !rows.some(row => same(next, row))),
  ];
}

function watchedEntities(env: RuntimeReplica, seed: string): LastResortEntityContext[] {
  const signers = recoverySigners(env, seed);
  return [...env.state.eReplicas.values()].map(replica => {
    const signer = signers.find(value => value.address === String(replica.signerId).toLowerCase());
    if (!signer) throw new Error(`PROTECTION_SIGNER_MISSING:${replica.entityId}`);
    const name = replica.state.config.jurisdiction?.name;
    const jurisdiction = [...env.state.jReplicas.values()].find(value => value.name === name);
    if (!jurisdiction) throw new Error(`PROTECTION_JURISDICTION_MISSING:${name}`);
    const chainId = jurisdiction.chainId;
    const depositoryAddress = jurisdiction.contracts?.depository;
    const rpc = chainId === XLNC_MAINNET_CHAIN_ID ? xlncWalletRpc() : jurisdiction.rpcs?.[0];
    if (!chainId || !Number.isSafeInteger(chainId) || !depositoryAddress || !isAddress(depositoryAddress) || !rpc) {
      throw new Error(`PROTECTION_JURISDICTION_INVALID:${name}`);
    }
    const validatorAddresses = new Set(
      (replica.state.config.validators ?? []).map(address => String(address).toLowerCase()),
    );
    const additionalSignerDerivationIndices = signers
      .filter(value => validatorAddresses.has(value.address))
      .map(value => value.derivationIndex ?? value.index);
    return {
      entityId: String(replica.entityId).toLowerCase(),
      signerDerivationIndex: signer.derivationIndex ?? signer.index,
      ...(additionalSignerDerivationIndices.length > 1 ? { additionalSignerDerivationIndices } : {}),
      chainId,
      depositoryAddress,
      rpcUrl: new URL(rpc, siteOrigin()).toString(),
      entityState: replica.state,
    };
  });
}

/** Accept only a cryptographically signed receipt for the exact submitted account proof. */
export function acceptProtectionReceipt(
  value: unknown,
  appointment: LastResortTowerAppointmentUpload['appointment'],
  expectedTowerSignerAddress?: string,
): TowerReceiptV1 {
  return verifyTowerReceipt(value, appointment, expectedTowerSignerAddress);
}

const MAX_PAIR_FLOOR_CONCURRENCY = 16;

const isMapLike = (value: unknown): value is ReadonlyMap<unknown, unknown> => {
  if (!value || typeof value !== 'object' || Array.isArray(value)) return false;
  const candidate = value as Partial<ReadonlyMap<unknown, unknown>> & { size?: unknown };
  return typeof candidate.keys === 'function'
    && typeof candidate.get === 'function'
    && typeof candidate.size === 'number';
};

type ProtectedEntity = LastResortEntityContext & { registry: string; boardEpoch: number };

/** Resolve entities with fail-closed `watchtowerMinSequence` check for every configured registry. */
export async function resolveProtectedEntities(
  env: RuntimeReplica,
  seed: string,
  fetchFn: typeof fetch = fetch,
  baseEntities = watchedEntities(env, seed),
): Promise<{ entities: ProtectedEntity[]; errors: string[] }> {
  const entities: ProtectedEntity[] = [];
  const errors: string[] = [];
  await Promise.all(
    baseEntities.map(async entity => {
      const jurisdiction = [...env.state.jReplicas.values()].find(
        value => value.name === entity.entityState.config.jurisdiction?.name,
      );
      const entityRegistry = jurisdiction?.contracts?.entityRegistry
        || entity.entityState.config.jurisdiction?.entityRegistryAddress;
      if (!entityRegistry) {
        errors.push(`${entity.entityId}:WATCHTOWER_MIN_SEQUENCE_REGISTRY_MISSING`);
        return;
      }
      try {
        const minSeq = await readOnchainWatchtowerMinSequence(
          entity.rpcUrl,
          entityRegistry,
          entity.entityId,
          fetchFn,
        );
        const accounts = entity.entityState.accounts;
        if (!isMapLike(accounts)) {
          errors.push(`${entity.entityId}:WATCHTOWER_ACCOUNTS_INVALID`);
          return;
        }
        const counterpartyIds = [...accounts.keys()].map(rawCounterpartyId =>
          String(rawCounterpartyId).trim().toLowerCase(),
        );
        const watchtowerPairMinSequences: Record<string, number> = {};
        let pairFloorFailed = false;
        for (let i = 0; i < counterpartyIds.length; i += MAX_PAIR_FLOOR_CONCURRENCY) {
          const chunk = counterpartyIds.slice(i, i + MAX_PAIR_FLOOR_CONCURRENCY);
          const pairResults = await Promise.allSettled(
            chunk.map(async counterpartyId => {
              const pairSeq = await readOnchainWatchtowerPairMinSequence(
                entity.rpcUrl,
                entityRegistry,
                entity.entityId,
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
              const reason = result.reason instanceof Error ? result.reason.message : String(result.reason);
              errors.push(`${entity.entityId}:${counterpartyId}:${reason}`);
            }
          }
        }
        if (pairFloorFailed) return;
        const boardEpoch = await readOnchainBoardEpoch(entity.rpcUrl, entityRegistry, entity.entityId, fetchFn);
        entities.push({
          ...entity,
          registry: entityRegistry,
          boardEpoch,
          allowedCounterparties: new Set(counterpartyIds),
          ...(minSeq > 0 ? { watchtowerMinSequence: minSeq } : {}),
          ...(Object.keys(watchtowerPairMinSequences).length > 0 ? { watchtowerPairMinSequences } : {}),
        });
      } catch (error) {
        errors.push(`${entity.entityId}:${error instanceof Error ? error.message : String(error)}`);
      }
    }),
  );
  return { entities, errors };
}

class ProtectionFrameChanged extends Error {}
export const REAPPOINT = 'Protection paused. Review the current accounts and appoint the tower again.';

/** Only public authority fields enter the unlocked session. Keep the two revocation floors separate. */
export function protectionAuthority(entity: ProtectedEntity, peer: string, signer: string): string {
  const { config, accounts } = entity.entityState;
  const account = accounts.get(peer);
  if (!account) throw new Error(REAPPOINT);
  const { leftResponseSeconds, rightResponseSeconds } = account.state.disputeConfig;
  return JSON.stringify([
    entity.entityId, peer, signer.toLowerCase(), entity.chainId, entity.rpcUrl,
    entity.registry.toLowerCase(), entity.depositoryAddress.toLowerCase(), config.jurisdiction?.name,
    entity.boardEpoch, String(config.threshold), config.validators.map(id => [id, String(config.shares?.[id])]),
    entity.signerDerivationIndex, entity.additionalSignerDerivationIndices ?? [],
    entity.watchtowerMinSequence ?? 0, entity.watchtowerPairMinSequences?.[peer] ?? 0,
    leftResponseSeconds, rightResponseSeconds,
  ]);
}

/** Filter before asking Core to sign. A successful receipt for another tower never grants access. */
export function protectionUpdates(
  entities: ProtectedEntity[], url: string, signer: string, prior: readonly ProtectionReceipt[],
): { selected: ProtectedEntity[]; ended: ProtectionReceipt[] } {
  const selected = new Map<ProtectedEntity, Set<string>>();
  const ended: ProtectionReceipt[] = [];
  for (const row of prior) {
    if (row.url !== url || row.ended) continue;
    const peer = row.counterparty;
    const entity = entities.find(item => item.entityId === row.entityId &&
      item.allowedCounterparties?.has(peer) && protectionAuthority(item, peer, signer) === row.authority);
    const account = entity?.entityState.accounts.get(peer);
    if (!entity || !account || !row.receipt.expiresAt || row.receipt.expiresAt <= Date.now() ||
        !account.counterpartyDisputeProofNonce || account.counterpartyDisputeProofNonce < row.proofNonce ||
        !account.counterpartyDisputeProofBodyHash || !account.counterpartyDisputeProofHanko ||
        typeof account.counterpartyDisputeProofProposerIsLeft !== 'boolean') {
      ended.push(row);
      continue;
    }
    if (account.counterpartyDisputeProofNonce === row.proofNonce &&
        account.counterpartyDisputeProofBodyHash.toLowerCase() === row.proofHash &&
        account.counterpartyDisputeProofProposerIsLeft === row.proposerIsLeft) continue;
    const peers = selected.get(entity) ?? new Set<string>();
    peers.add(peer);
    selected.set(entity, peers);
  }
  return {
    selected: Array.from(selected, ([entity, allowedCounterparties]) => ({ ...entity, allowedCounterparties })),
    ended,
  };
}

// Recheck after encryption and signing. A revocation during either must prevent the PUT.
async function confirmAuthority(entity: ProtectedEntity, peer: string, url: string, expected: string): Promise<void> {
  const { rpcUrl, registry, entityId } = entity;
  const [health, boardEpoch, global, pair] = await Promise.all([
    towerHealth(url),
    readOnchainBoardEpoch(rpcUrl, registry, entityId),
    readOnchainWatchtowerMinSequence(rpcUrl, registry, entityId),
    readOnchainWatchtowerPairMinSequence(rpcUrl, registry, entityId, peer),
  ]);
  const observed = { ...entity, boardEpoch, watchtowerMinSequence: global, watchtowerPairMinSequences: { [peer]: pair } };
  if (protectionAuthority(observed, peer, health.signerAddress) !== expected) throw new Error(REAPPOINT);
}

const failureText = (error: unknown): string => error instanceof Error ? error.message : String(error);
const TOWER_RUN_MS = 60_000;

/**
 * Core owns signing and the exact remedy. The wallet resolves owned entities and transports envelopes.
 * Every node and every tower has its own deadline and its own error, so a silent one holds back only its accounts.
 */
export async function appointProtection(
  xln: XLNModule,
  env: RuntimeReplica,
  seed: string,
  towers: string[],
  current: () => boolean,
  consent: { accounts: readonly string[] } | { prior: readonly ProtectionReceipt[] },
  signal?: AbortSignal,
): Promise<ProtectionResult> {
  const prior = 'prior' in consent ? consent.prior : undefined;
  const { height, base } = await withRuntimeCommittedRead(env, () => {
    if ('accounts' in consent) protectionAccounts(env, consent.accounts);
    const watched = watchedEntities(env, seed);
    return {
      height: env.state.height,
      base: prior ? watched.filter(entity => prior.some(row => row.entityId === entity.entityId)) : watched,
    };
  });
  const assertCurrent = (step?: AbortSignal) => {
    step?.throwIfAborted();
    if (!current()) throw new Error(REAPPOINT);
    if (env.state.height !== height) throw new ProtectionFrameChanged('Wallet changed while checking protection. Try again.');
  };
  const entities: ProtectedEntity[] = [];
  const nodeErrors: string[] = [];
  await Promise.all(base.map(async entity => {
    try {
      const resolved = await withTowerDeadline(signal, async nodeSignal => {
        if (entity.chainId === XLNC_MAINNET_CHAIN_ID) {
          await requireXlncObserverReady();
          const name = entity.entityState.config.jurisdiction?.name;
          if (!name || env.infrastructure?.liveJAdapters?.get(name)?.chainId !== entity.chainId)
            throw new Error('XLNC_OBSERVER_NOT_READY');
        }
        const response = await fetch(entity.rpcUrl, {
          method: 'POST', signal: nodeSignal, headers: { 'content-type': 'application/json' },
          body: JSON.stringify({ jsonrpc: '2.0', method: 'eth_chainId', params: [], id: 1 }),
        });
        const chain: unknown = await response.json();
        if (!response.ok || !isRecord(chain) || typeof chain['result'] !== 'string' ||
            Number(chain['result']) !== entity.chainId) throw new Error('PROTECTION_NODE_CHAIN_MISMATCH');
        return resolveProtectedEntities(env, seed, fetch, [entity]);
      });
      entities.push(...resolved.entities);
      nodeErrors.push(...resolved.errors);
    } catch (error) {
      nodeErrors.push(`${entity.entityId}:${failureText(error)}`);
    }
  }));
  if (!prior && !entities.length) return { receipts: [], ended: [], errors: nodeErrors };
  // Pairs behind a silent node stay appointed for the next run. Only an answer can end one.
  const answered = prior?.filter(row => entities.some(entity => entity.entityId === row.entityId) ||
    !base.some(entity => entity.entityId === row.entityId));
  let encrypted: ReturnType<typeof encryptTip> | undefined;
  const appointAt = async (url: string, part: ProtectionResult, towerSignal: AbortSignal): Promise<void> => {
    const health = await towerHealth(url);
    if (!isAddress(health.signerAddress)) throw new Error('TOWER_SIGNER_ADDRESS_INVALID');
    assertCurrent(towerSignal);
    const { selected, ended } = answered
      ? protectionUpdates(entities, url, health.signerAddress, answered)
      : { selected: entities, ended: [] };
    part.ended.push(...ended);
    if (!selected.length) return;
    // It still takes the proofs and can use them once its operator has helped, with fee money for example.
    if (!health.answersDisputes) part.errors.push(`${url}: this tower says that it cannot answer a dispute now`);
    encrypted ??= encryptTip(xln, env, seed);
    const encryptedBundle = await encrypted;
    if (!encryptedBundle) throw new Error('No committed state to protect yet.');
    const { uploads, failures } = await withRuntimeCommittedRead(env, () => {
      assertCurrent(towerSignal);
      return xln.buildDelayedLastResortAppointments(
        {
          runtimeId: String(env.runtimeId).toLowerCase(),
          seed,
          jReplicas: env.state.jReplicas,
          tower: { url },
          towerSignerAddress: health.signerAddress,
          encryptedBundle,
        },
        selected,
      );
    });
    // An account that cannot be appointed is reported; the others still upload.
    for (const failure of failures) {
      part.errors.push(`${url}: ${failure.entityId}:${failure.counterpartyId}:${failure.error}`);
    }
    if (uploads.length === 0 && failures.length === 0) {
      throw new Error('No eligible signed account proofs. Make a payment and try again.');
    }
    const upload = async (
      appointment: LastResortTowerAppointmentUpload['appointment'], uploadSignal: AbortSignal,
    ): Promise<ProtectionReceipt> => {
      const scope = appointment.lastResortPayload;
      if (!scope) throw new Error('APPOINTMENT_LAST_RESORT_PAYLOAD_MISSING');
      const peer = scope.watch.counterentity;
      const entity = selected.find(item => item.entityId === scope.watch.watchedEntityId &&
        item.chainId === scope.watch.chainId && item.allowedCounterparties?.has(peer));
      const account = entity?.entityState.accounts.get(peer);
      if (!entity || !account || typeof account.counterpartyDisputeProofProposerIsLeft !== 'boolean') throw new Error(REAPPOINT);
      const authority = protectionAuthority(entity, peer, health.signerAddress);
      if (prior && !prior.some(row => row.url === url && row.authority === authority &&
        row.receipt.lookupKey === appointment.lookupKey && row.windowSeconds === scope.lastResortWindowSeconds)) {
        throw new Error(REAPPOINT);
      }
      await confirmAuthority(entity, peer, url, authority);
      assertCurrent(uploadSignal);
      const response = await fetch(towerRequestUrl(url, '/api/tower/appointment'), {
        method: 'PUT', signal: uploadSignal,
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify(appointment),
      });
      const rawPayload: unknown = await response.json();
      const errorText = isRecord(rawPayload) && typeof rawPayload['error'] === 'string'
        ? rawPayload['error']
        : '';
      if (!response.ok || !isRecord(rawPayload) || rawPayload['ok'] !== true) {
        throw new Error(errorText || `HTTP_${response.status}`);
      }
      return {
        url, authority, proposerIsLeft: account.counterpartyDisputeProofProposerIsLeft,
        entityId: scope.watch.watchedEntityId,
        counterparty: scope.watch.counterentity,
        proofHash: scope.proofBodyHash,
        proofNonce: scope.proofNonce,
        windowSeconds: scope.lastResortWindowSeconds,
        receipt: acceptProtectionReceipt(rawPayload['receipt'], appointment, health.signerAddress),
        automaticResponseEnabled: health.sweepEnabled,
        ended: false,
      };
    };
    for (const { appointment } of uploads) {
      try {
        part.receipts.push(await withTowerDeadline(towerSignal, uploadSignal => upload(appointment, uploadSignal)));
      } catch (error) {
        if (towerSignal.aborted || error instanceof ProtectionFrameChanged) throw error;
        part.errors.push(`${url}: ${failureText(error)}`);
      }
    }
  };
  const parts = await Promise.all(towers.map(async url => {
    const part: ProtectionResult = { receipts: [], ended: [], errors: [] };
    try {
      await withTowerDeadline(signal, towerSignal => appointAt(url, part, towerSignal), TOWER_RUN_MS);
    } catch (error) {
      // A newer frame is no failure: the next renewal starts from it.
      if (!prior || !(error instanceof ProtectionFrameChanged)) part.errors.push(`${url}: ${failureText(error)}`);
    }
    return part;
  }));
  return {
    receipts: parts.flatMap(part => part.receipts),
    ended: parts.flatMap(part => part.ended),
    errors: [...nodeErrors, ...parts.flatMap(part => part.errors)],
  };
}
