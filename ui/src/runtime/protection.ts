import { isRecord } from '@xln/core/support/boundary-guards';
import { isAddress, verifyMessage } from 'ethers';
import type { RuntimeReplica, TowerReceiptV1, XLNModule } from '@xln/core/node/api/public/runtime-module';
import { withRuntimeCommittedRead } from '@xln/core/runtime/frame/lifecycle/writer-lock';
import { buildWatchtowerReceiptMessage } from '@xln/core/node/storage/recovery/bundle/crypto';
import {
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
};
export type ProtectionResult = { receipts: ProtectionReceipt[]; errors: string[] };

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
    const rpc = jurisdiction.rpcs?.[0];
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
      rpcUrl: new URL(rpc, window.location.origin).toString(),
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
  if (!value || typeof value !== 'object') throw new Error('TOWER_RECEIPT_MISSING');
  const receipt = value as TowerReceiptV1;
  if (
    receipt.type !== 'tower_receipt' ||
    receipt.version !== 1 ||
    receipt.towerMode !== 'delayed_last_resort' ||
    receipt.lookupKey !== appointment.lookupKey ||
    receipt.runtimeId !== appointment.bundle.runtimeId ||
    receipt.bundleHash !== appointment.bundle.bundleHash ||
    receipt.height !== appointment.bundle.height ||
    receipt.appointmentSequence !== appointment.lastResortPayload?.appointmentSequence ||
    receipt.quotaOk !== true ||
    !Number.isSafeInteger(receipt.expiresAt) ||
    Number(receipt.expiresAt) <= Date.now()
  ) {
    throw new Error('TOWER_PROTECTION_RECEIPT_MISMATCH_OR_EXPIRED');
  }
  if (expectedTowerSignerAddress) {
    let recovered = '';
    try {
      recovered = typeof receipt.towerSignature === 'string'
        ? verifyMessage(buildWatchtowerReceiptMessage(receipt), receipt.towerSignature).toLowerCase()
        : '';
    } catch {
      recovered = '';
    }
    if (!recovered || recovered !== expectedTowerSignerAddress.toLowerCase()) {
      throw new Error('TOWER_PROTECTION_RECEIPT_SIGNATURE_INVALID');
    }
  }
  return receipt;
}

const MAX_PAIR_FLOOR_CONCURRENCY = 16;

const isMapLike = (value: unknown): value is ReadonlyMap<unknown, unknown> => {
  if (!value || typeof value !== 'object' || Array.isArray(value)) return false;
  const candidate = value as Partial<ReadonlyMap<unknown, unknown>> & { size?: unknown };
  return typeof candidate.keys === 'function'
    && typeof candidate.get === 'function'
    && typeof candidate.size === 'number';
};

/** Resolve entities with fail-closed `watchtowerMinSequence` check for every configured registry. */
export async function resolveProtectedEntities(
  env: RuntimeReplica,
  seed: string,
  fetchFn: typeof fetch = fetch,
): Promise<{ entities: LastResortEntityContext[]; errors: string[] }> {
  const baseEntities = watchedEntities(env, seed);
  const entities: LastResortEntityContext[] = [];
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
        entities.push({
          ...entity,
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

/** Core owns signing and the exact remedy. The wallet resolves owned entities and transports envelopes. */
export async function appointProtection(
  xln: XLNModule,
  env: RuntimeReplica,
  seed: string,
  towers: string[],
): Promise<ProtectionResult> {
  const encryptedBundle = await encryptTip(xln, env, seed);
  if (!encryptedBundle) throw new Error('No committed state to protect yet.');
  const { entities: entitiesWithMinSequence, errors: preflightErrors } = await resolveProtectedEntities(env, seed);
  const result: ProtectionResult = { receipts: [], errors: [...preflightErrors] };
  if (entitiesWithMinSequence.length === 0) {
    return result;
  }
  for (const url of towers) {
    try {
      const health = await towerHealth(url);
      if (!isAddress(health.signerAddress)) throw new Error('TOWER_SIGNER_ADDRESS_INVALID');
      const { uploads, failures } = await withRuntimeCommittedRead(env, () =>
        xln.buildDelayedLastResortAppointments(
          {
            runtimeId: String(env.runtimeId).toLowerCase(),
            seed,
            jReplicas: env.state.jReplicas,
            tower: { url },
            towerSignerAddress: health.signerAddress,
            encryptedBundle,
          },
          entitiesWithMinSequence,
        ),
      );
      // An account that cannot be appointed is reported; the others still upload.
      for (const failure of failures) {
        result.errors.push(`${url}: ${failure.entityId}:${failure.counterpartyId}:${failure.error}`);
      }
      if (uploads.length === 0 && failures.length === 0) {
        throw new Error('No eligible signed account proofs. Make a payment and try again.');
      }
      for (const { appointment } of uploads) {
        const response = await fetch(towerRequestUrl(url, '/api/tower/appointment'), {
          method: 'PUT',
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
        const receipt = acceptProtectionReceipt(rawPayload['receipt'], appointment, health.signerAddress);
        const scope = appointment.lastResortPayload;
        if (!scope) throw new Error('APPOINTMENT_LAST_RESORT_PAYLOAD_MISSING');
        result.receipts.push({
          url,
          entityId: scope.watch.watchedEntityId,
          counterparty: scope.watch.counterentity,
          proofHash: scope.proofBodyHash,
          proofNonce: scope.proofNonce,
          windowSeconds: scope.lastResortWindowSeconds,
          receipt,
          automaticResponseEnabled: health.sweepEnabled,
        });
      }
    } catch (error) {
      result.errors.push(`${url}: ${error instanceof Error ? error.message : String(error)}`);
    }
  }
  return result;
}
