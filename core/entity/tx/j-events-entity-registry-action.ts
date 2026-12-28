import type { EntityState } from '../types';
import type {
  EntityRegistryActionCancelledData,
  EntityRegistryActionExecutedData,
  EntityRegistryActionIntent,
  EntityRegistryActionState,
} from '../../types/entity-registry-actions';
import { addMessage } from '../frame-events';
import { entityRegistryActionKindCode } from '../entity-registry-action';

const MAX_UINT256 = (1n << 256n) - 1n;

const bytes32 = (value: unknown, code: string): string => {
  const normalized = String(value ?? '').trim().toLowerCase();
  if (!/^0x[0-9a-f]{64}$/.test(normalized)) throw new Error(`${code}:${normalized || 'missing'}`);
  return normalized;
};

const currentActionState = (state: EntityState): EntityRegistryActionState => {
  const current = state.entityRegistryActionState ?? {
    version: 1 as const,
    confirmedNonce: 0n,
    generation: 0,
  };
  if (
    current.version !== 1 ||
    current.confirmedNonce < 0n ||
    current.confirmedNonce >= MAX_UINT256 ||
    !Number.isSafeInteger(current.generation) ||
    current.generation < 0
  ) throw new Error('ENTITY_REGISTRY_ACTION_STATE_CORRUPT');
  return current;
};

type ExecutableAction = { hash: string; kind: 0 | 1 | 2 | 3 };

const executableIdentity = ({ actionHash, payload }: EntityRegistryActionIntent): ExecutableAction =>
  payload.kind === 'cancelPendingAction'
    ? { hash: payload.cancel.cancelledActionHash.toLowerCase(), kind: payload.cancel.cancelledActionKind }
    : { hash: actionHash.toLowerCase(), kind: entityRegistryActionKindCode(payload.kind) };

/**
 * Executing or cancelling an action uses its nonce up. The event must name the next nonce, and exactly the action that
 * waits here, if one does. `cancelHash` is the hash of the cancellation itself; our own one must be the one that waited.
 */
const finishRegistryAction = (
  state: EntityState,
  code: 'ENTITY_REGISTRY_ACTION' | 'ENTITY_REGISTRY_CANCEL',
  event: { entityId: string; actionNonce: string | bigint; action: ExecutableAction; cancelHash?: string },
): bigint => {
  const { action, cancelHash } = event;
  const entityId = bytes32(event.entityId, `${code}_EVENT_ENTITY_INVALID`);
  if (entityId !== state.entityId.toLowerCase()) {
    throw new Error(`${code}_EVENT_ENTITY_MISMATCH:${entityId}:${state.entityId}`);
  }
  if (![0, 1, 2, 3].includes(action.kind)) throw new Error(`${code}_EVENT_KIND_INVALID:${String(action.kind)}`);
  const actionNonce = BigInt(event.actionNonce);
  if (actionNonce < 1n || actionNonce > MAX_UINT256) {
    throw new Error(`ENTITY_REGISTRY_ACTION_EVENT_NONCE_INVALID:${actionNonce}`);
  }
  const { confirmedNonce, generation, pending } = currentActionState(state);
  if (actionNonce !== confirmedNonce + 1n) {
    throw new Error(`${code}_EVENT_NONCE_MISMATCH:${actionNonce}:${confirmedNonce + 1n}`);
  }
  if (pending) {
    const expected = executableIdentity(pending);
    const ownCancel = cancelHash !== undefined && pending.payload.kind === 'cancelPendingAction'
      ? pending.actionHash.toLowerCase() : undefined;
    if (
      pending.actionNonce !== actionNonce ||
      expected.hash !== action.hash ||
      expected.kind !== action.kind ||
      (ownCancel !== undefined && ownCancel !== cancelHash)
    ) {
      const facts = (nonce: bigint, { hash, kind }: ExecutableAction, cancel: string): string =>
        `${nonce}:${hash}:${kind}${cancelHash === undefined ? '' : `:${cancel}`}`;
      throw new Error(
        `${code}_RECEIPT_MISMATCH:` +
        `expected=${facts(pending.actionNonce, expected, ownCancel ?? 'external-cancel')}:` +
        `received=${facts(actionNonce, action, cancelHash ?? '')}`,
      );
    }
  }
  state.entityRegistryActionState = { version: 1, confirmedNonce: actionNonce, generation };
  return actionNonce;
};

export const applyEntityRegistryActionExecuted = (
  state: EntityState,
  { entityId, actionNonce, actionHash, actionKind }: EntityRegistryActionExecutedData,
  blockNumber: number,
): void => {
  const hash = bytes32(actionHash, 'ENTITY_REGISTRY_ACTION_EVENT_HASH_INVALID');
  const nonce = finishRegistryAction(state, 'ENTITY_REGISTRY_ACTION', {
    entityId, actionNonce, action: { hash, kind: actionKind },
  });
  addMessage(state, `✅ EntityRegistry action finalized (nonce ${nonce}) | Block ${blockNumber}`);
};

export const applyEntityRegistryActionCancelled = (
  state: EntityState,
  { entityId, actionNonce, cancelledActionHash, cancelledActionKind, cancelHash }: EntityRegistryActionCancelledData,
  blockNumber: number,
): void => {
  const hash = bytes32(cancelledActionHash, 'ENTITY_REGISTRY_CANCEL_EVENT_ACTION_HASH_INVALID');
  const nonce = finishRegistryAction(state, 'ENTITY_REGISTRY_CANCEL', {
    entityId, actionNonce, action: { hash, kind: cancelledActionKind },
    cancelHash: bytes32(cancelHash, 'ENTITY_REGISTRY_CANCEL_EVENT_HASH_INVALID'),
  });
  addMessage(state, `🛑 EntityRegistry action cancelled (nonce ${nonce}) | Block ${blockNumber}`);
};
