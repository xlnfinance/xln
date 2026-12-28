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

/** The lowercase address, or nothing for what is no address or the zero one. */
const canonicalAddress = (value: unknown): string | undefined => {
  if (typeof value !== 'string' || !ethers.isAddress(value)) return undefined;
  const address = ethers.getAddress(value).toLowerCase();
  return address === ZERO_ADDRESS ? undefined : address;
};

const isUint256 = (value: unknown, minimum = 0n): value is bigint =>
  typeof value === 'bigint' && value >= minimum && value <= ethers.MaxUint256;

const requireIntentAddress = (value: unknown, code: string): void => {
  const raw = String(value ?? '').trim();
  if (!canonicalAddress(raw)) throw new Error(`${code}:${raw || 'missing'}`);
};

const requireIntentUint = (value: unknown, code: string, minimum = 0n): bigint => {
  if (!isUint256(value, minimum)) throw new Error(`${code}:${String(value)}`);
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
): { chainId: bigint; provider: string } => {
  const chainId = BigInt(trusted.chainId);
  const provider = canonicalAddress(trusted.entityRegistryAddress);
  if (!isUint256(chainId, 1n) || !provider || !canonicalAddress(trusted.depositoryAddress)) {
    throw new Error('ENTITY_REGISTRY_ACTION_TRUSTED_DOMAIN_INVALID');
  }
  return { chainId, provider };
};

const assertIntentEnvelope = (
  intent: EntityRegistryActionIntent,
  trusted: TrustedEntityRegistryDomain,
  domain: ReturnType<typeof normalizeTrustedDomain>,
): void => {
  if (
    intent.version !== 1 ||
    typeof intent.entityId !== 'string' ||
    !isUint256(intent.entityNumber, 1n) ||
    intent.entityId.toLowerCase() !== ethers.zeroPadValue(ethers.toBeHex(intent.entityNumber), 32).toLowerCase() ||
    (trusted.entityId !== undefined && intent.entityId.toLowerCase() !== trusted.entityId.toLowerCase()) ||
    intent.chainId !== domain.chainId ||
    typeof intent.entityRegistryAddress !== 'string' ||
    intent.entityRegistryAddress.toLowerCase() !== domain.provider ||
    !isUint256(intent.boardEpoch) ||
    (trusted.boardEpoch !== undefined && intent.boardEpoch !== BigInt(trusted.boardEpoch)) ||
    !isUint256(intent.actionNonce, 1n) ||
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
    requireIntentUint(intent.payload.transfer?.amount, 'ENTITY_REGISTRY_ACTION_AMOUNT_INVALID', 1n);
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

const JTX_ACTION_KIND = {
  entityRegistryTransfer: 'entityTransferTokens',
  entityRegistryReleaseControlShares: 'releaseControlShares',
  entityRegistryCancelAction: 'cancelPendingAction',
} as const satisfies Readonly<Record<string, EntityRegistryActionKind>>;

export const assertEntityRegistryActionJTxBinding = (
  jTx: {
    type: keyof typeof JTX_ACTION_KIND;
    entityId: string;
    data: { intent: EntityRegistryActionIntent };
  },
  trusted: Pick<TrustedEntityRegistryDomain, 'chainId' | 'entityRegistryAddress' | 'depositoryAddress'>,
): void => {
  if (!Object.hasOwn(JTX_ACTION_KIND, jTx.type)) throw new Error(`ENTITY_REGISTRY_ACTION_JTX_TYPE_INVALID:${jTx.type}`);
  assertEntityRegistryActionIntent(jTx.data.intent, {
    ...trusted,
    entityId: jTx.entityId,
    expectedKind: JTX_ACTION_KIND[jTx.type],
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
  const wasCancelled = receipt.name === 'EntityRegistryActionCancelled';
  if (!wasCancelled && receipt.name !== 'EntityRegistryActionExecuted') {
    throw new Error(`ENTITY_REGISTRY_ACTION_RECEIPT_KIND_INVALID:${receipt.name}`);
  }
  const names = (field: string, hash: string): boolean =>
    String(receipt.args[field] ?? '').toLowerCase() === hash.toLowerCase();
  const kind = receipt.args[wasCancelled ? 'cancelledActionKind' : 'actionKind'];
  if (
    !names(wasCancelled ? 'cancelledActionHash' : 'actionHash', executable.cancelledActionHash) ||
    Number(kind) !== executable.cancelledActionKind ||
    (wasCancelled && intent.payload.kind === 'cancelPendingAction' && !names('cancelHash', intent.actionHash))
  ) throw new Error(`ENTITY_REGISTRY_ACTION_NONCE_CONFLICT:${intent.entityId}:${intent.actionNonce.toString()}`);
};
