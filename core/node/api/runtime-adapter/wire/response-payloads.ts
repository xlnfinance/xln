import type {
  RuntimeAdapterBrainVaultRecovery,
  RuntimeAdapterBrainVaultResult,
  NumberedRegistrationCommandResult,
} from '../types';
import { RuntimeAdapterError } from '../errors';

// Client-side parsers for the payloads a remote runtime-adapter node answers:
// each rejects a malformed or contradictory payload with a typed error.

const recordOrNull = (value: unknown): Record<string, unknown> | null =>
  value && typeof value === 'object' && !Array.isArray(value) ? value as Record<string, unknown> : null;

export const parseBrainVaultResult = (value: unknown): RuntimeAdapterBrainVaultResult => {
  const result = recordOrNull(value);
  if (!result) throw new RuntimeAdapterError('E_INTERNAL', 'BrainVault node returned an invalid result');
  for (const key of ['specId', 'ethereumAddress', 'entityId'] as const) {
    if (typeof result[key] !== 'string' || !result[key]) {
      throw new RuntimeAdapterError('E_INTERNAL', `BrainVault node omitted ${key}`);
    }
  }
  if (result['backend'] !== 'native-node') {
    throw new RuntimeAdapterError('E_INTERNAL', 'BrainVault node returned the wrong backend');
  }
  for (const key of ['shardCount', 'factor', 'workers', 'derivationTimeMs', 'height'] as const) {
    if (!Number.isSafeInteger(result[key]) || Number(result[key]) < 0) {
      throw new RuntimeAdapterError('E_INTERNAL', `BrainVault node returned invalid ${key}`);
    }
  }
  if (typeof result['created'] !== 'boolean') {
    throw new RuntimeAdapterError('E_INTERNAL', 'BrainVault node returned invalid owner state');
  }
  return result as RuntimeAdapterBrainVaultResult;
};

export const parseBrainVaultRecovery = (value: unknown): RuntimeAdapterBrainVaultRecovery => {
  const result = recordOrNull(value);
  if (!result || typeof result['mnemonic24'] !== 'string' || !result['mnemonic24'].trim()) {
    throw new RuntimeAdapterError('E_INTERNAL', 'BrainVault node returned an invalid mnemonic');
  }
  return { mnemonic24: result['mnemonic24'] };
};

export const parseNumberedRegistrationResult = (value: unknown): NumberedRegistrationCommandResult => {
  const result = recordOrNull(value);
  if (
    !result ||
    typeof result['intentId'] !== 'string' ||
    typeof result['transactionHash'] !== 'string' ||
    !Number.isSafeInteger(result['committedHeight']) ||
    !Array.isArray(result['entities'])
  ) {
    throw new RuntimeAdapterError('E_INTERNAL', 'numbered registration returned an invalid result');
  }
  for (const entity of result['entities']) {
    const record = recordOrNull(entity);
    if (
      !record ||
      typeof record['entityId'] !== 'string' ||
      !Number.isSafeInteger(record['entityNumber']) ||
      !recordOrNull(record['config']) ||
      (record['localSignerId'] !== null && typeof record['localSignerId'] !== 'string') ||
      typeof record['isProposer'] !== 'boolean' ||
      typeof record['imported'] !== 'boolean'
    ) {
      throw new RuntimeAdapterError('E_INTERNAL', 'numbered registration returned an invalid entity');
    }
  }
  return result as NumberedRegistrationCommandResult;
};

const safeNonNegativeInt = (value: unknown): number | null =>
  typeof value === 'number' && Number.isSafeInteger(value) && value >= 0 ? value : null;

const positiveSafeInt = (value: unknown): number | null => {
  const n = safeNonNegativeInt(value);
  return n !== null && n > 0 ? n : null;
};

const RUNTIME_HEIGHT_READ_PATHS = new Set([
  'head',
  'view-frame',
  'graph-frame',
  'timeline-index',
  'activity',
  'solvency-summary',
]);

const isRuntimeHeightReadPath = (path: string): boolean => {
  const normalized = path.trim().replace(/^\/+|\/+$/g, '');
  if (!normalized) return false;
  if (RUNTIME_HEIGHT_READ_PATHS.has(normalized)) return true;
  const parts = normalized.split('/');
  if (parts.length === 2 && parts[0] === 'frame' && Boolean(parts[1]?.trim())) return true;
  if (parts.length === 3 && parts[0] === 'entity' && Boolean(parts[1]?.trim()) && parts[2] === 'queued-payment') return true;
  return false;
};

const isEntityLendingReadPath = (path: string): boolean => {
  const parts = path.trim().replace(/^\/+|\/+$/g, '').split('/');
  return parts.length === 3 && parts[0] === 'entity' && Boolean(parts[1]?.trim()) && parts[2] === 'lending';
};

const isEntityCrossOrderReadPath = (path: string): boolean => {
  const parts = path.trim().replace(/^\/+|\/+$/g, '').split('/');
  return parts.length === 4 && parts[0] === 'entity' && Boolean(parts[1]?.trim()) && parts[2] === 'cross-order' && Boolean(parts[3]?.trim());
};

export const heightFromPayload = (payload: unknown): number => {
  const record = recordOrNull(payload);
  if (!record) return 0;
  const direct = safeNonNegativeInt(record['latestHeight'] ?? record['height']) ?? 0;
  const head = recordOrNull(record['head']);
  const headHeight = safeNonNegativeInt(head?.['latestHeight']) ?? 0;
  return Math.max(direct, headHeight);
};

/**
 * Extracts a canonical Runtime height from a reply strictly per operation/path
 * response contract. Returns `null` when the reply does not carry a canonical
 * Runtime height or when the field is not a positive safe integer.
 */
export const runtimeHeightFromReply = (
  request: { op: string; path?: string | undefined; controlAction?: string | undefined },
  payload: unknown,
): number | null => {
  const record = recordOrNull(payload);
  if (!record) return null;

  if (request.op === 'numbered-registration') {
    return positiveSafeInt(record['committedHeight']);
  }
  if (request.op === 'control') {
    if (request.controlAction === 'verify-chain') return positiveSafeInt(record['latestHeight']);
    if (request.controlAction === 'authorize-evm-fees') return positiveSafeInt(record['height']);
    if (request.controlAction === 'settlement-evidence') return positiveSafeInt(record['runtimeHeight']);
    return null;
  }
  if (request.op === 'read' && typeof request.path === 'string') {
    if (isEntityLendingReadPath(request.path)) return positiveSafeInt(record['atHeight']);
    if (isEntityCrossOrderReadPath(request.path)) return positiveSafeInt(record['runtimeHeight']);
    if (!isRuntimeHeightReadPath(request.path)) return null;
    const height = heightFromPayload(record);
    return height > 0 ? height : null;
  }
  if (request.op === 'send' || request.op === 'brainvault-derive') {
    const height = heightFromPayload(record);
    return height > 0 ? height : null;
  }
  return null;
};

export const parseCommandReadiness = (
  value: Record<string, unknown>,
): { ready: boolean; reason: string | null } => {
  const ready = value['commandReady'];
  const reason = value['commandReadyReason'];
  if (typeof ready !== 'boolean') {
    throw new RuntimeAdapterError('E_UNAUTHORIZED', 'runtime adapter server omitted canonical command readiness');
  }
  if (ready) {
    if (reason !== null) {
      throw new RuntimeAdapterError('E_UNAUTHORIZED', 'runtime adapter server returned contradictory command readiness');
    }
    return { ready: true, reason: null };
  }
  if (typeof reason !== 'string' || !reason.trim()) {
    throw new RuntimeAdapterError('E_UNAUTHORIZED', 'runtime adapter server omitted command readiness reason');
  }
  return { ready: false, reason: reason.trim() };
};
