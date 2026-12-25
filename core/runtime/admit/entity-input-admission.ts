import { entityInputHasCrossJurisdictionIntraRuntimeTx } from '../../extensions/cross-j/boundary.ts';
import { safeStringify } from '../../protocol/serialization';
import type { EntityReplica } from '../../entity/types.ts';
import type { RoutedEntityInput, RuntimeReplica, RuntimeTx } from '../types.ts';
import { RuntimeEntityInputApplyError } from './entity-input-contract.ts';

export const assertRuntimeEntityIngress: (
  condition: unknown,
  code: string,
  message: string,
  details?: Record<string, unknown>,
) => asserts condition = (
  condition,
  code,
  message,
  details,
) => {
  if (condition) return;
  const detailText = details ? ` ${safeStringify(details)}` : '';
  throw new Error(`${code}: ${message}${detailText}`);
};

export const assertExternalEntityInputAllowed = (
  entityInput: RoutedEntityInput,
): void => {
  const hasRuntimeOutput = (entityInput.entityTxs ?? [])
    .some(tx => tx.type === 'runtimeOutput');
  if (hasRuntimeOutput) {
    if (
      !entityInput.from ||
      !entityInput.sourceRuntimeFrame ||
      entityInput.entityTxs?.length !== 1
    ) {
      throw new Error(
        `RUNTIME_CROSS_J_EXTERNAL_INGRESS_FORBIDDEN:entity=${entityInput.entityId}`,
      );
    }
    // P2P admission already authenticated and signer-bound this exact Runtime
    // envelope. `from` + sourceRuntimeFrame are retained in Runtime WAL so the
    // identical input remains admissible during deterministic replay.
    return;
  }
  // j_rebroadcast inspects validator-local jSubmitState and can only be initiated locally.
  if (entityInput.from && (entityInput.entityTxs ?? []).some(tx => tx.type === 'j_rebroadcast')) {
    assertRuntimeEntityIngress(
      false,
      'RUNTIME_J_REBROADCAST_EXTERNAL_FORBIDDEN',
      'j_rebroadcast Entity inputs cannot be submitted by external peers',
      {
        entityId: entityInput.entityId,
        from: entityInput.from,
      },
    );
  }
  if (!entityInput.from || !entityInputHasCrossJurisdictionIntraRuntimeTx(entityInput)) return;
  assertRuntimeEntityIngress(
    false,
    'RUNTIME_CROSS_J_EXTERNAL_INGRESS_FORBIDDEN',
    'Cross-j Entity inputs require a committed authenticated runtimeOutput envelope',
    {
      entityId: entityInput.entityId,
      from: entityInput.from,
      txTypes: (entityInput.entityTxs || []).map(tx => tx.type),
    },
  );
};

const importedReplicaKeys = (
  runtimeTxs: readonly RuntimeTx[],
): Set<string> =>
  new Set(
    runtimeTxs.flatMap(tx =>
      tx.type === 'importReplica'
        ? [
            `${tx.entityId.trim().toLowerCase()}:${tx.signerId
              .trim()
              .toLowerCase()}`,
          ]
        : [],
    ),
  );

const replicaKeysForEntity = (
  env: RuntimeReplica,
  entityId: string,
  imports: ReadonlySet<string>,
): string[] => {
  const prefix = `${entityId}:`;
  return [...env.state.eReplicas.keys(), ...imports].filter(key =>
    key.startsWith(prefix),
  );
};

/**
 * Prove every external Entity target before Runtime mutates.
 *
 * Imports in the same Runtime frame are included in the projected replica
 * set. The reducer resolves the concrete replica again after imports apply.
 */
export const validateExternalEntityInputTargets = (
  env: RuntimeReplica,
  inputs: readonly RoutedEntityInput[],
  runtimeTxs: readonly RuntimeTx[],
): void => {
  const imports = importedReplicaKeys(runtimeTxs);
  for (let index = 0; index < inputs.length; index += 1) {
    const input = inputs[index];
    if (!input) continue;
    try {
      assertExternalEntityInputAllowed(input);
      const entityId = input.entityId.trim().toLowerCase();
      const signerId = input.signerId.trim().toLowerCase();
      const replicaKey = `${entityId}:${signerId}`;
      if (env.state.eReplicas.has(replicaKey) || imports.has(replicaKey)) continue;
      const siblingKeys = replicaKeysForEntity(env, entityId, imports);
      const mayRetargetEmptyProtocolInput =
        siblingKeys.length === 1 && (input.entityTxs?.length ?? 0) === 0;
      assertRuntimeEntityIngress(
        mayRetargetEmptyProtocolInput,
        siblingKeys.length === 0
          ? 'RUNTIME_ENTITY_INPUT_UNKNOWN_TARGET'
          : 'RUNTIME_REPLICA_NOT_FOUND',
        'Entity input target replica missing from projected Runtime frame',
        { entityId, signerId, siblingKeys },
      );
    } catch (error) {
      throw new RuntimeEntityInputApplyError(
        input,
        false,
        error,
        'unroutable-ingress',
        index,
      );
    }
  }
};

export const findEntityReplicaKey = (
  env: RuntimeReplica,
  entityId: string,
  signerId?: string | null,
): string | null => {
  const entityNorm = String(entityId || '').toLowerCase();
  const signerNorm = signerId ? String(signerId).toLowerCase() : null;
  if (signerNorm) {
    const directKey = `${entityNorm}:${signerNorm}`;
    if (env.state.eReplicas.has(directKey)) return directKey;
  }
  for (const key of env.state.eReplicas.keys()) {
    const [repEntityId, repSignerId] = String(key).split(':');
    if (!repEntityId || repEntityId.toLowerCase() !== entityNorm) continue;
    if (!signerNorm || repSignerId?.toLowerCase() === signerNorm) return key;
  }
  return null;
};

const findEntityReplicaKeys = (
  env: RuntimeReplica,
  entityId: string,
): string[] => {
  const entityNorm = String(entityId || '').toLowerCase();
  return Array.from(env.state.eReplicas.keys()).filter(key => {
    const [repEntityId] = String(key).split(':');
    return Boolean(repEntityId && repEntityId.toLowerCase() === entityNorm);
  });
};

export const resolveEntityInputReplica = (
  env: RuntimeReplica,
  entityInput: RoutedEntityInput,
): { signerId: string; replicaKey: string; replica: EntityReplica } => {
  const entityId = entityInput.entityId.trim().toLowerCase();
  const signerId = entityInput.signerId.trim().toLowerCase();
  assertRuntimeEntityIngress(
    signerId.length > 0,
    'RUNTIME_SIGNER_MISSING',
    'Entity input missing mandatory signerId',
    { entityId: entityInput.entityId, providedSignerId: entityInput.signerId },
  );

  let replicaKey = `${entityId}:${signerId}`;
  let replica = env.state.eReplicas.get(replicaKey);
  const txTypes = (entityInput.entityTxs || []).map(tx => tx.type);
  const localReplicaKeys =
    replica || txTypes.length > 0
      ? []
      : findEntityReplicaKeys(env, entityId);
  if (!replica && txTypes.length > 0) {
    const details = { entityId, signerId: entityInput.signerId, txTypes };
    env.error(
      'network',
      'REJECT_ENTITY_INPUT_UNKNOWN_ENTITY',
      details,
      entityId,
    );
    assertRuntimeEntityIngress(
      false,
      'RUNTIME_REPLICA_NOT_FOUND',
      'Entity input target replica missing for exact canonical key',
      details,
    );
  }
  const [singleReplicaKey] = localReplicaKeys;
  if (!replica && localReplicaKeys.length === 1 && singleReplicaKey && txTypes.length === 0) {
    replicaKey = singleReplicaKey;
    replica = env.state.eReplicas.get(replicaKey);
    env.warn(
      'network',
      'ENTITY_INPUT_SIGNER_HINT_RETARGETED',
      {
        entityId: entityInput.entityId,
        inputSignerId: entityInput.signerId,
        resolvedReplicaKey: replicaKey,
        txTypes,
      },
      entityInput.entityId,
    );
  }
  if (!replica) {
    const details = {
      entityId: entityInput.entityId,
      resolvedSignerId: signerId,
      inputSignerId: entityInput.signerId,
      knownReplicas: localReplicaKeys,
    };
    env.error(
      'network',
      'REJECT_ENTITY_INPUT_REPLICA_NOT_FOUND',
      details,
      entityInput.entityId,
    );
    assertRuntimeEntityIngress(
      false,
      'RUNTIME_REPLICA_NOT_FOUND',
      'Entity input target replica missing for exact signerId',
      details,
    );
  }
  return { signerId, replicaKey, replica };
};
