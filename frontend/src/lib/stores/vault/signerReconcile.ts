export interface ReconcilableSigner {
  address?: string;
  entityId?: string;
}

export interface SignerReconcileUpdate {
  index: number;
  address: string;
  previousEntityId: string | undefined;
  nextEntityId: string;
}

export interface SignerReconcileResult {
  updates: SignerReconcileUpdate[];
  missing: Array<{ index: number; address: string; entityId: string }>;
}

const normalizeId = (value: string | undefined | null): string => String(value || '').trim().toLowerCase();

/**
 * Plan signer entityId reconciliation against a restored runtime WITHOUT mutating
 * signer objects or persisting vault metadata before the strict check succeeds.
 *
 * Rules:
 * - If the stored entityId already has a replica in the restored runtime, keep it.
 * - Switch to the canonical lazy entityId only when the stored id has no replica
 *   and the lazy entityId's replica exists (or when the runtime is fresh / restored from tower).
 * - If neither stored nor lazy id has a replica on a strict local restore, record it
 *   in `missing` so the caller fails without mutating or persisting the vault.
 */
export function planSignerEntityReconciliation(
  signers: readonly ReconcilableSigner[],
  generateLazyEntityId: (address: string) => string,
  hasEntityReplica: (entityId: string) => boolean,
  options: { strictCheck: boolean },
): SignerReconcileResult {
  const updates: SignerReconcileUpdate[] = [];
  const missing: Array<{ index: number; address: string; entityId: string }> = [];

  for (let i = 0; i < signers.length; i++) {
    const signer = signers[i];
    if (!signer?.address) continue;

    const storedId = normalizeId(signer.entityId);
    const canonicalLazyId = normalizeId(generateLazyEntityId(signer.address));

    if (!options.strictCheck) {
      if (storedId !== canonicalLazyId) {
        updates.push({
          index: i,
          address: signer.address,
          previousEntityId: signer.entityId,
          nextEntityId: canonicalLazyId,
        });
      }
      continue;
    }

    if (storedId && hasEntityReplica(storedId)) {
      continue;
    }

    if (canonicalLazyId && hasEntityReplica(canonicalLazyId)) {
      if (storedId !== canonicalLazyId) {
        updates.push({
          index: i,
          address: signer.address,
          previousEntityId: signer.entityId,
          nextEntityId: canonicalLazyId,
        });
      }
      continue;
    }

    missing.push({
      index: i,
      address: signer.address,
      entityId: storedId || canonicalLazyId,
    });
  }

  return { updates, missing };
}
