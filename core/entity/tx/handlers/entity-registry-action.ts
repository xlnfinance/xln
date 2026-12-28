import { ethers } from 'ethers';

import type { EntityState } from '../../types';
import type { EntityRuntimeContext } from '../../runtime-context';
import type {
  EntityRegistryActionIntent,
  EntityRegistryActionPayload,
  EntityRegistryActionState,
} from '../../../types/entity-registry-actions';
import {
  assertEntityRegistryActionIntent,
  entityRegistryActionKindCode,
  recomputeEntityRegistryActionHash,
} from '../../entity-registry-action';
import { requireUsableContractAddress } from '../../../jurisdiction/machine/contract-address';
import { addMessage } from '../../frame-events';
import { getEntityLeaderState } from '../../consensus/leader';
import {
  getCertifiedBoardNodeStore,
  resolveObserverCertifiedBoardRecord,
} from '../../../jurisdiction/machine/board-registry';
import type { EntityTxHandler, EntityTxOf, EntityTxReducerResult } from '../apply';
import { requireRegistryDomain } from './j-batch/configured-jurisdiction';

const ZERO_ADDRESS = '0x0000000000000000000000000000000000000000';
const MAX_PURPOSE_BYTES = 1_024;

const requireUint = (value: bigint, label: string, allowZero = true): bigint => {
  if (typeof value !== 'bigint' || value < 0n || (!allowZero && value === 0n)) {
    throw new Error(`ENTITY_REGISTRY_ACTION_${label}_INVALID:${String(value)}`);
  }
  return value;
};

const requireAddress = (value: unknown, label: string): string => {
  const raw = String(value ?? '').trim();
  if (!ethers.isAddress(raw) || raw.toLowerCase() === ZERO_ADDRESS) {
    throw new Error(`ENTITY_REGISTRY_ACTION_${label}_INVALID:${raw || 'missing'}`);
  }
  return ethers.getAddress(raw).toLowerCase();
};

const requireNumberedEntity = (entityId: string): bigint => {
  let value: bigint;
  try {
    value = BigInt(entityId);
  } catch {
    throw new Error(`ENTITY_REGISTRY_ACTION_ENTITY_ID_INVALID:${entityId}`);
  }
  if (value <= 0n || value > ethers.MaxUint256) {
    throw new Error(`ENTITY_REGISTRY_ACTION_ENTITY_NUMBER_INVALID:${entityId}`);
  }
  return value;
};

const requireCertifiedBoardEpoch = (state: EntityState, env: EntityRuntimeContext): bigint => {
  const record = resolveObserverCertifiedBoardRecord(
    state,
    getCertifiedBoardNodeStore(env),
    state.entityId,
  );
  if (!record) throw new Error(`ENTITY_REGISTRY_ACTION_BOARD_AUTHORITY_MISSING:${state.entityId}`);
  return BigInt(record.boardEpoch);
};

const currentActionState = (state: EntityState): EntityRegistryActionState => {
  const current = state.entityRegistryActionState;
  if (!current) return { version: 1, confirmedNonce: 0n, generation: 0 };
  if (
    current.version !== 1 ||
    typeof current.confirmedNonce !== 'bigint' ||
    current.confirmedNonce < 0n ||
    current.confirmedNonce > ethers.MaxUint256 ||
    !Number.isSafeInteger(current.generation) ||
    current.generation < 0
  ) {
    throw new Error('ENTITY_REGISTRY_ACTION_STATE_INVALID');
  }
  return current;
};

const transferPayload = ({ data }: EntityTxOf<'entityRegistryTransfer'>): EntityRegistryActionPayload => ({
  kind: 'entityTransferTokens',
  transfer: {
    to: requireAddress(data.to, 'RECIPIENT'),
    tokenId: requireUint(data.tokenId, 'TOKEN_ID'),
    amount: requireUint(data.amount, 'AMOUNT', false),
  },
});

const releasePayload = ({ data }: EntityTxOf<'entityRegistryReleaseControlShares'>): EntityRegistryActionPayload => {
  const controlAmount = requireUint(data.controlAmount, 'CONTROL_AMOUNT');
  const dividendAmount = requireUint(data.dividendAmount, 'DIVIDEND_AMOUNT');
  if (controlAmount === 0n && dividendAmount === 0n) {
    throw new Error('ENTITY_REGISTRY_ACTION_RELEASE_AMOUNT_EMPTY');
  }
  if (typeof data.purpose !== 'string') {
    throw new Error('ENTITY_REGISTRY_ACTION_PURPOSE_INVALID:not-string');
  }
  const purposeBytes = new TextEncoder().encode(data.purpose).byteLength;
  if (purposeBytes > MAX_PURPOSE_BYTES) {
    throw new Error(`ENTITY_REGISTRY_ACTION_PURPOSE_OVERSIZED:${purposeBytes}:${MAX_PURPOSE_BYTES}`);
  }
  return {
    kind: 'releaseControlShares',
    release: {
      recipientAddress: requireAddress(data.recipientAddress, 'RECIPIENT'),
      controlAmount,
      dividendAmount,
      purpose: data.purpose,
    },
  };
};

const resolveActionDomain = (state: EntityState, env: EntityRuntimeContext) => {
  const domain = requireRegistryDomain(env, state, 'ENTITY_REGISTRY_ACTION');
  return {
    ...domain,
    depositoryAddress: requireUsableContractAddress(
      'depository',
      domain.jurisdiction.depositoryAddress,
    ).toLowerCase(),
  };
};

/** Replace the pending registry action with the next generation and send it out for the board's signature. */
const queueRegistryAction = (
  newState: EntityState,
  env: EntityRuntimeContext,
  type: 'entityRegistryTransfer' | 'entityRegistryReleaseControlShares' | 'entityRegistryCancelAction',
  { jurisdiction, chainId, entityRegistryAddress }: ReturnType<typeof resolveActionDomain>,
  actionNonce: bigint,
  createPayload: () => EntityRegistryActionPayload,
): EntityTxReducerResult => {
  const { confirmedNonce, generation: previousGeneration } = currentActionState(newState);
  if (previousGeneration >= Number.MAX_SAFE_INTEGER) {
    throw new Error('ENTITY_REGISTRY_ACTION_GENERATION_EXHAUSTED');
  }
  const signerId = getEntityLeaderState(newState).activeValidatorId;
  if (!signerId) throw new Error('ENTITY_REGISTRY_ACTION_SUBMITTER_MISSING');
  const generation = previousGeneration + 1;
  const unsignedIntent = {
    version: 1 as const,
    entityId: newState.entityId.toLowerCase(),
    entityNumber: requireNumberedEntity(newState.entityId),
    chainId,
    entityRegistryAddress,
    boardEpoch: requireCertifiedBoardEpoch(newState, env),
    actionNonce,
    generation,
    createdAt: newState.timestamp,
    payload: createPayload(),
  };
  const intent: EntityRegistryActionIntent = {
    ...unsignedIntent,
    actionHash: recomputeEntityRegistryActionHash(unsignedIntent),
  };
  newState.config = { ...newState.config, jurisdiction };
  newState.entityRegistryActionState = { version: 1, confirmedNonce, generation, pending: intent };
  const { kind } = intent.payload;
  const cancels = kind === 'cancelPendingAction';
  addMessage(
    newState,
    `${cancels ? '🛑 EntityRegistry cancel' : `📤 EntityRegistry ${kind}`} → hashesToSign [nonce=${actionNonce}]`,
  );
  return {
    newState,
    outputs: [],
    jOutputs: [{
      jurisdictionName: jurisdiction.name,
      jTxs: [{ type, entityId: newState.entityId, data: { intent, signerId }, timestamp: newState.timestamp }],
    }],
    hashesToSign: [{
      hash: intent.actionHash,
      type: 'entityRegistryAction',
      context: `entityRegistryAction:${newState.entityId.slice(-4)}:${cancels ? 'cancel' : kind}:nonce:${actionNonce}`,
    }],
  };
};

export const handleEntityRegistryTransfer = (
  newState: EntityState,
  entityTx: EntityTxOf<'entityRegistryTransfer' | 'entityRegistryReleaseControlShares'>,
  env: EntityRuntimeContext,
): EntityTxReducerResult => {
  const domain = resolveActionDomain(newState, env);
  const { pending, confirmedNonce } = currentActionState(newState);
  if (pending) throw new Error(`ENTITY_REGISTRY_ACTION_PENDING:${pending.actionNonce}:${pending.actionHash}`);
  if (confirmedNonce === ethers.MaxUint256) throw new Error('ENTITY_REGISTRY_ACTION_NONCE_EXHAUSTED');
  return queueRegistryAction(newState, env, entityTx.type, domain, confirmedNonce + 1n, () =>
    entityTx.type === 'entityRegistryTransfer' ? transferPayload(entityTx) : releasePayload(entityTx));
};

export const handleEntityRegistryCancelAction: EntityTxHandler<'entityRegistryCancelAction'> = (
  newState,
  { type, data },
  env,
) => {
  const domain = resolveActionDomain(newState, env);
  const { chainId, entityRegistryAddress, depositoryAddress } = domain;
  const { pending, confirmedNonce } = currentActionState(newState);
  const boardEpoch = requireCertifiedBoardEpoch(newState, env);
  if (!pending) throw new Error('ENTITY_REGISTRY_ACTION_CANCEL_PENDING_MISSING');
  assertEntityRegistryActionIntent(pending, {
    chainId,
    entityRegistryAddress,
    depositoryAddress,
    entityId: newState.entityId,
    boardEpoch,
  });
  const { kind } = pending.payload;
  if (kind === 'cancelPendingAction') {
    throw new Error(`ENTITY_REGISTRY_ACTION_CANCEL_ALREADY_PENDING:${pending.actionHash}`);
  }
  const cancelledActionHash = pending.actionHash.toLowerCase();
  const requestedHash = String(data.actionHash ?? '').trim().toLowerCase();
  if (requestedHash !== cancelledActionHash) {
    throw new Error(
      `ENTITY_REGISTRY_ACTION_CANCEL_TARGET_MISMATCH:${requestedHash || 'missing'}:${pending.actionHash}`,
    );
  }
  if (pending.actionNonce !== confirmedNonce + 1n) {
    throw new Error(`ENTITY_REGISTRY_ACTION_PENDING_NONCE_CORRUPT:${pending.actionNonce}:${confirmedNonce + 1n}`);
  }
  return queueRegistryAction(newState, env, type, domain, pending.actionNonce, () => ({
    kind: 'cancelPendingAction',
    cancel: { cancelledActionHash, cancelledActionKind: entityRegistryActionKindCode(kind) },
  }));
};
