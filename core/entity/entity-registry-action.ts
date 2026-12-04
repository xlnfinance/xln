import { ethers } from 'ethers';

import type {
  EntityRegistryActionIntent,
  EntityRegistryExecutableActionKind,
  EntityRegistryActionKind,
} from '../types/entity-registry-actions';
import {
  hashCancelEntityRegistryActionHankoPayload,
  hashEntityTransferHankoPayload,
  hashReleaseControlSharesHankoPayload,
} from '../hanko/onchain-domain';

const BYTES32 = /^0x[0-9a-f]{64}$/;
const ZERO_ADDRESS = '0x0000000000000000000000000000000000000000';

export const entityRegistryActionKindCode = (kind: EntityRegistryExecutableActionKind): 0 | 1 => {
  switch (kind) {
    case 'entityTransferTokens': return 0;
    case 'releaseControlShares': return 1;
    default: {
      const exhaustive: never = kind;
      throw new Error(`ENTITY_REGISTRY_ACTION_KIND_INVALID:${String(exhaustive)}`);
    }
  }
};

const requireIntentAddress = (value: unknown, code: string): string => {
  const raw = String(value ?? '').trim();
  if (!ethers.isAddress(raw) || raw.toLowerCase() === ZERO_ADDRESS) {
    throw new Error(`${code}:${raw || 'missing'}`);
  }
  return ethers.getAddress(raw).toLowerCase();
};

const requireIntentUint = (value: unknown, code: string, allowZero = true): bigint => {
  if (
    typeof value !== 'bigint' ||
    value < 0n ||
    value > ethers.MaxUint256 ||
    (!allowZero && value === 0n)
  ) throw new Error(`${code}:${String(value)}`);
  return value;
};

type TrustedEntityRegistryDomain = {
  chainId: number | bigint;
  entityRegistryAddress: string;
  depositoryAddress: string;
  entityId?: string;
  expectedKind?: EntityRegistryActionKind;
  boardEpoch?: number | bigint;
};

const normalizeTrustedDomain = (
  trusted: TrustedEntityRegistryDomain,
): { chainId: bigint; provider: string; depository: string } => {
  const chainId = BigInt(trusted.chainId);
  const provider = ethers.isAddress(trusted.entityRegistryAddress)
    ? ethers.getAddress(trusted.entityRegistryAddress).toLowerCase()
    : '';
  const depository = ethers.isAddress(trusted.depositoryAddress)
    ? ethers.getAddress(trusted.depositoryAddress).toLowerCase()
    : '';
  if (
    chainId <= 0n ||
    chainId > ethers.MaxUint256 ||
    !provider ||
    provider === ZERO_ADDRESS ||
    !depository ||
    depository === ZERO_ADDRESS
  ) {
    throw new Error('ENTITY_REGISTRY_ACTION_TRUSTED_DOMAIN_INVALID');
  }
  return { chainId, provider, depository };
};

const assertIntentEnvelope = (
  intent: EntityRegistryActionIntent,
  trusted: TrustedEntityRegistryDomain,
  domain: ReturnType<typeof normalizeTrustedDomain>,
): void => {
  if (
    intent.version !== 1 ||
    typeof intent.entityId !== 'string' ||
    typeof intent.entityNumber !== 'bigint' ||
    intent.entityNumber <= 0n ||
    intent.entityNumber > ethers.MaxUint256 ||
    intent.entityId.toLowerCase() !== ethers.zeroPadValue(ethers.toBeHex(intent.entityNumber), 32).toLowerCase() ||
    (trusted.entityId !== undefined && intent.entityId.toLowerCase() !== trusted.entityId.toLowerCase()) ||
    intent.chainId !== domain.chainId ||
    typeof intent.entityRegistryAddress !== 'string' ||
    intent.entityRegistryAddress.toLowerCase() !== domain.provider ||
    typeof intent.boardEpoch !== 'bigint' ||
    intent.boardEpoch < 0n ||
    intent.boardEpoch > ethers.MaxUint256 ||
    (trusted.boardEpoch !== undefined && intent.boardEpoch !== BigInt(trusted.boardEpoch)) ||
    typeof intent.actionNonce !== 'bigint' ||
    intent.actionNonce <= 0n ||
    intent.actionNonce > ethers.MaxUint256 ||
    !Number.isSafeInteger(intent.generation) ||
    intent.generation <= 0 ||
    !Number.isSafeInteger(intent.createdAt) ||
    intent.createdAt < 0 ||
    typeof intent.actionHash !== 'string' ||
    !BYTES32.test(intent.actionHash.toLowerCase()) ||
    !intent.payload ||
    typeof intent.payload !== 'object' ||
    Array.isArray(intent.payload)
  ) {
    throw new Error('ENTITY_REGISTRY_ACTION_INTENT_INVALID');
  }
};

const assertReleaseControlShares = (
  intent: Extract<EntityRegistryActionIntent['payload'], { kind: 'releaseControlShares' }>,
): void => {
  requireIntentAddress(intent.release?.recipientAddress, 'ENTITY_REGISTRY_ACTION_RECIPIENT_INVALID');
  const control = requireIntentUint(
    intent.release?.controlAmount,
    'ENTITY_REGISTRY_ACTION_CONTROL_AMOUNT_INVALID',
  );
  const dividend = requireIntentUint(
    intent.release?.dividendAmount,
    'ENTITY_REGISTRY_ACTION_DIVIDEND_AMOUNT_INVALID',
  );
  if (control === 0n && dividend === 0n) {
    throw new Error('ENTITY_REGISTRY_ACTION_RELEASE_AMOUNT_EMPTY');
  }
  if (typeof intent.release?.purpose !== 'string') {
    throw new Error('ENTITY_REGISTRY_ACTION_PURPOSE_INVALID:not-string');
  }
  const purposeBytes = new TextEncoder().encode(intent.release.purpose).byteLength;
  if (purposeBytes > 1_024) {
    throw new Error(`ENTITY_REGISTRY_ACTION_PURPOSE_OVERSIZED:${purposeBytes}:1024`);
  }
};

const assertIntentPayload = (intent: EntityRegistryActionIntent): void => {
  if (intent.payload.kind === 'entityTransferTokens') {
    requireIntentAddress(intent.payload.transfer?.to, 'ENTITY_REGISTRY_ACTION_RECIPIENT_INVALID');
    requireIntentUint(intent.payload.transfer?.tokenId, 'ENTITY_REGISTRY_ACTION_TOKEN_ID_INVALID');
    requireIntentUint(intent.payload.transfer?.amount, 'ENTITY_REGISTRY_ACTION_AMOUNT_INVALID', false);
    return;
  }
  if (intent.payload.kind === 'releaseControlShares') {
    assertReleaseControlShares(intent.payload);
    return;
  }
  if (intent.payload.kind === 'cancelPendingAction') {
    const cancelledHash = String(intent.payload.cancel?.cancelledActionHash ?? '').toLowerCase();
    if (!BYTES32.test(cancelledHash) || cancelledHash === `0x${'00'.repeat(32)}`) {
      throw new Error(`ENTITY_REGISTRY_ACTION_CANCELLED_HASH_INVALID:${cancelledHash || 'missing'}`);
    }
    const cancelledKind = intent.payload.cancel?.cancelledActionKind;
    if (cancelledKind !== 0 && cancelledKind !== 1 && cancelledKind !== 2) {
      throw new Error(`ENTITY_REGISTRY_ACTION_CANCELLED_KIND_INVALID:${String(cancelledKind)}`);
    }
    return;
  }
  throw new Error(
    `ENTITY_REGISTRY_ACTION_KIND_INVALID:${String((intent.payload as { kind?: unknown }).kind)}`,
  );
};

export const recomputeEntityRegistryActionHash = (
  intent: Omit<EntityRegistryActionIntent, 'actionHash'> | EntityRegistryActionIntent,
): string => {
  const domain = {
    chainId: intent.chainId,
    entityRegistryAddress: intent.entityRegistryAddress,
    boardEpoch: intent.boardEpoch,
  };
  if (intent.payload.kind === 'entityTransferTokens') {
    return hashEntityTransferHankoPayload(domain, {
      entityNumber: intent.entityNumber,
      ...intent.payload.transfer,
      actionNonce: intent.actionNonce,
    }).toLowerCase();
  }
  if (intent.payload.kind === 'releaseControlShares') {
    return hashReleaseControlSharesHankoPayload(domain, {
      entityNumber: intent.entityNumber,
      ...intent.payload.release,
      actionNonce: intent.actionNonce,
    }).toLowerCase();
  }
  return hashCancelEntityRegistryActionHankoPayload(domain, {
    entityNumber: intent.entityNumber,
    actionNonce: intent.actionNonce,
    ...intent.payload.cancel,
  }).toLowerCase();
};

export const assertEntityRegistryActionIntent = (
  value: unknown,
  trusted: TrustedEntityRegistryDomain,
): void => {
  if (!value || typeof value !== 'object' || Array.isArray(value)) {
    throw new Error('ENTITY_REGISTRY_ACTION_INTENT_INVALID');
  }
  // This is the sole untrusted boundary for the intent. Every field is checked
  // below before the candidate can escape into consensus or J submission.
  const intent = value as EntityRegistryActionIntent;
  const domain = normalizeTrustedDomain(trusted);
  assertIntentEnvelope(intent, trusted, domain);
  if (trusted.expectedKind && intent.payload.kind !== trusted.expectedKind) {
    throw new Error(
      `ENTITY_REGISTRY_ACTION_KIND_MISMATCH:${intent.payload.kind}:${trusted.expectedKind}`,
    );
  }
  assertIntentPayload(intent);
  const recomputed = recomputeEntityRegistryActionHash(intent);
  if (recomputed !== intent.actionHash.toLowerCase()) {
    throw new Error(`ENTITY_REGISTRY_ACTION_HASH_MISMATCH:${intent.actionHash}:${recomputed}`);
  }
};

export const assertEntityRegistryActionJTxBinding = (
  jTx: {
    type: 'entityRegistryTransfer' | 'entityRegistryReleaseControlShares' | 'entityRegistryCancelAction';
    entityId: string;
    data: { intent: EntityRegistryActionIntent };
  },
  trusted: {
    chainId: number | bigint;
    entityRegistryAddress: string;
    depositoryAddress: string;
  },
): void => {
  const expectedKind = jTx.type === 'entityRegistryTransfer'
    ? 'entityTransferTokens'
    : jTx.type === 'entityRegistryReleaseControlShares'
      ? 'releaseControlShares'
      : jTx.type === 'entityRegistryCancelAction'
        ? 'cancelPendingAction'
        : (() => {
            const exhaustive: never = jTx.type;
            throw new Error(`ENTITY_REGISTRY_ACTION_JTX_TYPE_INVALID:${String(exhaustive)}`);
          })();
  assertEntityRegistryActionIntent(jTx.data.intent, {
    ...trusted,
    entityId: jTx.entityId,
    expectedKind,
  });
};

export const assertEntityRegistryActionResolutionReceipt = (
  intent: EntityRegistryActionIntent,
  receipt: { name: string; args: Record<string, unknown> },
): void => {
  const entityId = String(receipt.args['entityId'] ?? '').toLowerCase();
  const actionNonce = BigInt(String(receipt.args['actionNonce'] ?? '-1'));
  if (entityId !== intent.entityId.toLowerCase() || actionNonce !== intent.actionNonce) {
    throw new Error(
      `ENTITY_REGISTRY_ACTION_RECEIPT_IDENTITY_MISMATCH:` +
      `${entityId}:${actionNonce.toString()}:${intent.entityId}:${intent.actionNonce.toString()}`,
    );
  }
  const executable = intent.payload.kind === 'cancelPendingAction'
    ? intent.payload.cancel
    : {
        cancelledActionHash: intent.actionHash,
        cancelledActionKind: entityRegistryActionKindCode(intent.payload.kind),
      };
  if (receipt.name === 'EntityRegistryActionExecuted') {
    if (
      String(receipt.args['actionHash'] ?? '').toLowerCase() !== executable.cancelledActionHash.toLowerCase() ||
      Number(receipt.args['actionKind']) !== executable.cancelledActionKind
    ) throw new Error(`ENTITY_REGISTRY_ACTION_NONCE_CONFLICT:${intent.entityId}:${intent.actionNonce.toString()}`);
    return;
  }
  if (receipt.name === 'EntityRegistryActionCancelled') {
    if (
      String(receipt.args['cancelledActionHash'] ?? '').toLowerCase() !== executable.cancelledActionHash.toLowerCase() ||
      Number(receipt.args['cancelledActionKind']) !== executable.cancelledActionKind ||
      (
        intent.payload.kind === 'cancelPendingAction' &&
        String(receipt.args['cancelHash'] ?? '').toLowerCase() !== intent.actionHash.toLowerCase()
      )
    ) throw new Error(`ENTITY_REGISTRY_ACTION_NONCE_CONFLICT:${intent.entityId}:${intent.actionNonce.toString()}`);
    return;
  }
  throw new Error(`ENTITY_REGISTRY_ACTION_RECEIPT_KIND_INVALID:${receipt.name}`);
};
