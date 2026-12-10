import type { AccountState } from '../../types/account';

export type AccountDisputeConfig = AccountState['disputeConfig'];
export type AccountRoleEvidenceSource =
  | 'committed-profile'
  | 'verified-gossip-profile'
  | 'operator-config';
export type AccountRoleEvidence = {
  entityId: string;
  isHub: boolean;
  source: AccountRoleEvidenceSource;
};

const HUB_RESPONSE_SECONDS = 60 * 60;
const USER_RESPONSE_SECONDS = 24 * 60 * 60;
const MAX_ACCOUNT_DISPUTE_SECONDS = 365 * 24 * 60 * 60;
const MAX_ERROR_VALUE_CHARS = 64;

const formatErrorValue = (value: unknown): string => {
  let text: string;
  if (typeof value === 'string') {
    text = value;
  } else if (typeof value === 'symbol') {
    text = value.toString();
  } else if (value === null || value === undefined || typeof value !== 'object') {
    text = String(value);
  } else {
    try {
      text = String(value);
    } catch {
      text = '[unstringifiable]';
    }
  }
  return text.length > MAX_ERROR_VALUE_CHARS ? `${text.slice(0, MAX_ERROR_VALUE_CHARS)}...` : text;
};

const isPlainObject = (value: unknown): value is Record<string, unknown> =>
  Boolean(value) && typeof value === 'object' && !Array.isArray(value);

const requireResponseSeconds = (value: unknown, side: 'left' | 'right'): number => {
  if (typeof value !== 'number' || !Number.isSafeInteger(value) || value < 0 || value > 0xffff_ffff) {
    throw new Error(`ACCOUNT_DISPUTE_${side.toUpperCase()}_RESPONSE_SECONDS_INVALID:${formatErrorValue(value)}`);
  }
  return value;
};

/**
 * Validate the exact bilateral clock committed by every Account state root.
 * Zero is shape-valid: a party may waive its own window. Inbound genesis never
 * adopts a peer-chosen own window below the receiver's committed floor
 * (`accountDisputeOwnFloorSeconds`). The only
 * protocol ceiling prevents an accidental account from remaining disputed for
 * more than one year; there is deliberately no jurisdiction-wide substitute.
 */
export const canonicalAccountDisputeConfig = (value: AccountDisputeConfig): AccountDisputeConfig => {
  if (!isPlainObject(value)) {
    throw new Error(`ACCOUNT_DISPUTE_CONFIG_INVALID:${formatErrorValue(value)}`);
  }
  if (!Object.hasOwn(value, 'leftResponseSeconds') || !Object.hasOwn(value, 'rightResponseSeconds')) {
    throw new Error('ACCOUNT_DISPUTE_CONFIG_INVALID:missing_own_fields');
  }
  const leftResponseSeconds = requireResponseSeconds(value.leftResponseSeconds, 'left');
  const rightResponseSeconds = requireResponseSeconds(value.rightResponseSeconds, 'right');
  if (leftResponseSeconds + rightResponseSeconds > MAX_ACCOUNT_DISPUTE_SECONDS) {
    throw new Error(
      `ACCOUNT_DISPUTE_RESPONSE_TOTAL_EXCEEDED:${leftResponseSeconds + rightResponseSeconds}`,
    );
  }
  return { leftResponseSeconds, rightResponseSeconds };
};

/**
 * The lowest own-side response window this Entity accepts from a peer-proposed
 * Account genesis. It comes only from the receiver's committed policy: an
 * explicit `accountDisputeFloorSeconds` in its committed jurisdiction config,
 * else its role default. A floor below one second is never valid: a zero own
 * window leaves no block in which to counter a stale-proof dispute.
 */
export const canonicalAccountDisputeFloorSeconds = (value: unknown): number => {
  if (
    typeof value !== 'number'
    || !Number.isSafeInteger(value)
    || value < 1
    || value > MAX_ACCOUNT_DISPUTE_SECONDS
  ) {
    throw new Error(`ACCOUNT_DISPUTE_FLOOR_SECONDS_INVALID:${formatErrorValue(value)}`);
  }
  return value;
};

export const accountDisputeOwnFloorSeconds = (
  isHub: boolean,
  configuredFloorSeconds: number | undefined,
): number => {
  if (typeof isHub !== 'boolean') {
    throw new Error(`ACCOUNT_DISPUTE_ROLE_INVALID:${formatErrorValue(isHub)}`);
  }
  return configuredFloorSeconds === undefined
    ? (isHub ? HUB_RESPONSE_SECONDS : USER_RESPONSE_SECONDS)
    : canonicalAccountDisputeFloorSeconds(configuredFloorSeconds);
};

/** Defaults are materialized once at account creation and then signed. */
const defaultAccountDisputeConfig = (
  leftIsHub: boolean,
  rightIsHub: boolean,
): AccountDisputeConfig => ({
  leftResponseSeconds: leftIsHub ? HUB_RESPONSE_SECONDS : USER_RESPONSE_SECONDS,
  rightResponseSeconds: rightIsHub ? HUB_RESPONSE_SECONDS : USER_RESPONSE_SECONDS,
});

export const defaultAccountDisputeConfigForParties = (
  firstEntityId: string,
  firstIsHub: boolean,
  secondEntityId: string,
  secondIsHub: boolean,
): AccountDisputeConfig => {
  if (typeof firstEntityId !== 'string' || typeof secondEntityId !== 'string') {
    throw new Error('ACCOUNT_DISPUTE_PARTIES_INVALID');
  }
  if (typeof firstIsHub !== 'boolean' || typeof secondIsHub !== 'boolean') {
    throw new Error('ACCOUNT_DISPUTE_PARTY_ROLE_INVALID');
  }
  const first = firstEntityId.trim().toLowerCase();
  const second = secondEntityId.trim().toLowerCase();
  if (!first || !second || first === second) throw new Error('ACCOUNT_DISPUTE_PARTIES_INVALID');
  return first < second
    ? defaultAccountDisputeConfig(firstIsHub, secondIsHub)
    : defaultAccountDisputeConfig(secondIsHub, firstIsHub);
};

/**
 * Bind role provenance at the command boundary. Remote peers do not need a
 * local replica, but their role must come from exactly one authenticated
 * authority. If a committed replica is available it is the final conflict
 * check; orderbook capability is intentionally not role evidence.
 */
export const canonicalAccountRoleEvidence = (
  evidence: AccountRoleEvidence,
  expectedEntityId: string,
  committedIsHub?: boolean,
): AccountRoleEvidence => {
  if (!isPlainObject(evidence)) {
    throw new Error(`ACCOUNT_ROLE_EVIDENCE_INVALID:${formatErrorValue(expectedEntityId)}`);
  }
  if (typeof expectedEntityId !== 'string') {
    throw new Error(`ACCOUNT_ROLE_EVIDENCE_INVALID:${formatErrorValue(expectedEntityId)}`);
  }
  const expected = expectedEntityId.trim().toLowerCase();
  const rawEntityId = Object.hasOwn(evidence, 'entityId') ? evidence.entityId : undefined;
  const rawIsHub = Object.hasOwn(evidence, 'isHub') ? evidence.isHub : undefined;
  const rawSource = Object.hasOwn(evidence, 'source') ? evidence.source : undefined;
  const entityId = typeof rawEntityId === 'string' ? rawEntityId.trim().toLowerCase() : '';
  if (!entityId || entityId !== expected || typeof rawIsHub !== 'boolean') {
    throw new Error(`ACCOUNT_ROLE_EVIDENCE_INVALID:${expected || formatErrorValue(expectedEntityId)}`);
  }
  if (
    rawSource !== 'committed-profile'
    && rawSource !== 'verified-gossip-profile'
    && rawSource !== 'operator-config'
  ) {
    throw new Error(`ACCOUNT_ROLE_EVIDENCE_SOURCE_INVALID:${formatErrorValue(rawSource)}`);
  }
  if (committedIsHub !== undefined && typeof committedIsHub !== 'boolean') {
    throw new Error(`ACCOUNT_ROLE_EVIDENCE_COMMITTED_INVALID:${entityId}`);
  }
  if (typeof committedIsHub === 'boolean' && committedIsHub !== rawIsHub) {
    throw new Error(`ACCOUNT_ROLE_EVIDENCE_COMMITTED_CONFLICT:${entityId}`);
  }
  if (rawSource === 'committed-profile' && typeof committedIsHub !== 'boolean') {
    throw new Error(`ACCOUNT_ROLE_EVIDENCE_COMMITTED_MISSING:${entityId}`);
  }
  return { entityId, isHub: rawIsHub, source: rawSource };
};

export const defaultAccountDisputeConfigForRoleEvidence = (
  first: AccountRoleEvidence,
  second: AccountRoleEvidence,
  committedRoles?: ReadonlyMap<string, boolean>,
): AccountDisputeConfig => {
  if (committedRoles !== undefined && !(committedRoles instanceof Map)) {
    throw new Error('ACCOUNT_ROLE_EVIDENCE_COMMITTED_ROLES_INVALID');
  }
  const firstEntityId =
    isPlainObject(first) && Object.hasOwn(first, 'entityId') && typeof first.entityId === 'string'
      ? first.entityId.trim().toLowerCase()
      : '';
  const secondEntityId =
    isPlainObject(second) && Object.hasOwn(second, 'entityId') && typeof second.entityId === 'string'
      ? second.entityId.trim().toLowerCase()
      : '';
  const canonicalFirst = canonicalAccountRoleEvidence(
    first,
    firstEntityId,
    committedRoles?.get(firstEntityId),
  );
  const canonicalSecond = canonicalAccountRoleEvidence(
    second,
    secondEntityId,
    committedRoles?.get(secondEntityId),
  );
  return defaultAccountDisputeConfigForParties(
    canonicalFirst.entityId,
    canonicalFirst.isHub,
    canonicalSecond.entityId,
    canonicalSecond.isHub,
  );
};
