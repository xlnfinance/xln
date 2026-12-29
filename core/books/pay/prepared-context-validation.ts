import {
  isHtlcRefusalReason, preparedHtlcBindingKey, type HtlcPreparedInfraContext, type PreparedHtlcEntry,
} from '../../types/entity/htlc-infra-context';
import { assertOpaqueHtlcCiphertext } from '../../protocol/htlc/multi-recipient';
import { hashHtlcSecret, routeHasLoop } from '../../protocol/htlc/utils';
import { UINT256_MAX } from '../../protocol/boundary/integer-ranges';
import { cloneIsolatedProtocolValue } from '../../protocol/state/isolated-value-clone';
import { LIMITS, TOKENS } from '../../config/constants';
import { normalizeAccountStateDomain } from '../../account/commitment/state-root';

const bytes32 = (value: unknown, code: string): string => {
  const normalized = String(value || '').trim().toLowerCase();
  if (!/^0x[0-9a-f]{64}$/.test(normalized)) throw new Error(code);
  if (value !== normalized) throw new Error(`${code}_NON_CANONICAL`);
  return normalized;
};

const requireExactKeys = (value: object, keys: readonly string[], code: string): void => {
  const present = Object.keys(value);
  if (present.length !== keys.length || !keys.every(key => present.includes(key))) throw new Error(code);
};

const isIntegerFrom = (value: unknown, minimum: number, maximum = Number.MAX_SAFE_INTEGER): boolean =>
  Number.isSafeInteger(value) && Number(value) >= minimum && Number(value) <= maximum;

const isPositiveAmount = (value: unknown): boolean =>
  typeof value === 'bigint' && value > 0n && value <= UINT256_MAX;

const isPaymentNote = (value: unknown): boolean => typeof value === 'string'
  && new TextEncoder().encode(value).byteLength <= LIMITS.MAX_ENTITY_HTLC_NOTE_LENGTH;

export const validatePreparedHtlcBinding = (binding: PreparedHtlcEntry['binding']): string => {
  requireExactKeys(binding, [
    'accountFrameHash', 'accountHeight', 'amount', 'domain', 'envelopeHash', 'fromEntityId',
    'hashlock', 'revealBeforeHeight', 'timelock', 'toEntityId', 'tokenId',
  ], 'HTLC_PREPARED_BINDING_FIELDS_INVALID');
  bytes32(binding.fromEntityId, 'HTLC_PREPARED_FROM_ENTITY_INVALID');
  bytes32(binding.toEntityId, 'HTLC_PREPARED_TO_ENTITY_INVALID');
  bytes32(binding.accountFrameHash, 'HTLC_PREPARED_ACCOUNT_FRAME_INVALID');
  bytes32(binding.envelopeHash, 'HTLC_PREPARED_ENVELOPE_HASH_INVALID');
  bytes32(binding.hashlock, 'HTLC_PREPARED_HASHLOCK_INVALID');
  if (!isIntegerFrom(binding.accountHeight, 1)) throw new Error('HTLC_PREPARED_ACCOUNT_HEIGHT_INVALID');
  if (!isIntegerFrom(binding.tokenId, 0, TOKENS.MAX_TOKEN_ID)) throw new Error('HTLC_PREPARED_TOKEN_INVALID');
  if (!isPositiveAmount(binding.amount)) throw new Error('HTLC_PREPARED_AMOUNT_INVALID');
  if (!isPositiveAmount(binding.timelock)) throw new Error('HTLC_PREPARED_TIMELOCK_INVALID');
  if (!isIntegerFrom(binding.revealBeforeHeight, 1)) throw new Error('HTLC_PREPARED_REVEAL_HEIGHT_INVALID');
  const normalizedDomain = normalizeAccountStateDomain(binding.domain, 'HTLC_PREPARED_DOMAIN');
  if (normalizedDomain.depositoryAddress !== binding.domain.depositoryAddress) {
    throw new Error('HTLC_PREPARED_DOMAIN_NON_CANONICAL');
  }
  return preparedHtlcBindingKey(binding);
};

const validatePreparedOutcome = ({ binding, outcome }: PreparedHtlcEntry): void => {
  if (outcome.kind === 'forward') {
    requireExactKeys(outcome, ['forwardAmount', 'innerEnvelope', 'kind', 'nextHopEntityId'], 'HTLC_PREPARED_FORWARD_FIELDS_INVALID');
    bytes32(outcome.nextHopEntityId, 'HTLC_PREPARED_NEXT_HOP_INVALID');
    if (!isPositiveAmount(outcome.forwardAmount) || outcome.forwardAmount > binding.amount) {
      throw new Error('HTLC_PREPARED_FORWARD_AMOUNT_INVALID');
    }
    assertOpaqueHtlcCiphertext(outcome.innerEnvelope);
  } else if (outcome.kind === 'final') {
    const allowed = new Set(['kind', 'secret', 'description', 'startedAtMs']);
    if (Object.keys(outcome).some(keyName => !allowed.has(keyName))) throw new Error('HTLC_PREPARED_FINAL_FIELDS_INVALID');
    bytes32(outcome.secret, 'HTLC_PREPARED_FINAL_SECRET_INVALID');
    if (hashHtlcSecret(outcome.secret) !== binding.hashlock) throw new Error('HTLC_PREPARED_FINAL_SECRET_MISMATCH');
    if (outcome.description !== undefined && !isPaymentNote(outcome.description)) throw new Error('HTLC_PREPARED_DESCRIPTION_INVALID');
    if (outcome.startedAtMs !== undefined && !isIntegerFrom(outcome.startedAtMs, 0)) throw new Error('HTLC_PREPARED_STARTED_AT_INVALID');
  } else if (outcome.kind === 'reject') {
    requireExactKeys(outcome, ['kind', 'reason'], 'HTLC_PREPARED_REJECT_FIELDS_INVALID');
    if (!isHtlcRefusalReason(outcome.reason)) throw new Error('HTLC_PREPARED_REJECT_REASON_INVALID');
  } else throw new Error('HTLC_PREPARED_OUTCOME_INVALID');
};

const validatePreparedEntries = (context: HtlcPreparedInfraContext): void => {
  let previousKey = '';
  for (const entry of context.entries) {
    if (!entry || typeof entry !== 'object' || !entry.binding || !entry.outcome) throw new Error('HTLC_PREPARED_ENTRY_INVALID');
    requireExactKeys(entry, ['binding', 'outcome'], 'HTLC_PREPARED_ENTRY_FIELDS_INVALID');
    const key = validatePreparedHtlcBinding(entry.binding);
    if (key <= previousKey) throw new Error(key === previousKey ? 'HTLC_PREPARED_BINDING_DUPLICATE' : 'HTLC_PREPARED_ENTRIES_NOT_SORTED');
    previousKey = key;
    validatePreparedOutcome(entry);
  }
};

const validateOriginRoute = (origin: HtlcPreparedInfraContext['originated'][number]): void => {
  if (!Array.isArray(origin.route) || origin.route.length < 2 || origin.route.length > 101) {
    throw new Error('HTLC_PREPARED_ORIGIN_ROUTE_INVALID');
  }
  origin.route.forEach((routeEntityId: string) => bytes32(routeEntityId, 'HTLC_PREPARED_ORIGIN_ROUTE_ENTITY_INVALID'));
  if (routeHasLoop(origin.route)) throw new Error('HTLC_PREPARED_ORIGIN_ROUTE_LOOP');
  if (origin.targetEntityId !== origin.route.at(-1) || origin.nextHopEntityId !== origin.route[1]) {
    throw new Error('HTLC_PREPARED_ORIGIN_ROUTE_BINDING_INVALID');
  }
};

const validateOriginEconomics = (origin: HtlcPreparedInfraContext['originated'][number]): void => {
  if (!isIntegerFrom(origin.tokenId, 0, TOKENS.MAX_TOKEN_ID)) throw new Error('HTLC_PREPARED_ORIGIN_TOKEN_INVALID');
  if (
    !isPositiveAmount(origin.recipientAmount)
    || !isPositiveAmount(origin.senderLockAmount) || origin.senderLockAmount < origin.recipientAmount
    || !isPositiveAmount(origin.maxSenderDebit) || origin.maxSenderDebit < origin.senderLockAmount
    || typeof origin.totalFee !== 'bigint' || origin.totalFee !== origin.senderLockAmount - origin.recipientAmount
    || !isPositiveAmount(origin.timelock)
  ) throw new Error('HTLC_PREPARED_ORIGIN_ECONOMICS_INVALID');
  if (origin.deliveryMode !== 'instant' && origin.deliveryMode !== 'async') throw new Error('HTLC_PREPARED_ORIGIN_MODE_INVALID');
  if (!isIntegerFrom(origin.startedAtMs, 1)) throw new Error('HTLC_PREPARED_ORIGIN_STARTED_AT_INVALID');
  if (!isIntegerFrom(origin.revealBeforeHeight, 1)) throw new Error('HTLC_PREPARED_ORIGIN_HEIGHT_INVALID');
  if (!isPaymentNote(origin.description)) throw new Error('HTLC_PREPARED_ORIGIN_DESCRIPTION_INVALID');
};

const validatePreparedOrigins = (context: HtlcPreparedInfraContext): void => {
  let previousOriginHash = '';
  for (const origin of context.originated) {
    if (!origin || typeof origin !== 'object') throw new Error('HTLC_PREPARED_ORIGIN_FIELDS_INVALID');
    requireExactKeys(origin, [
      'deliveryMode', 'description', 'envelope', 'hashlock', 'maxSenderDebit', 'nextHopEntityId',
      'recipientAmount', 'revealBeforeHeight', 'route', 'senderLockAmount', 'startedAtMs', 'targetEntityId',
      'timelock', 'tokenId', 'totalFee', 'txHash',
    ], 'HTLC_PREPARED_ORIGIN_FIELDS_INVALID');
    bytes32(origin.txHash, 'HTLC_PREPARED_ORIGIN_TX_HASH_INVALID');
    bytes32(origin.targetEntityId, 'HTLC_PREPARED_ORIGIN_TARGET_INVALID');
    bytes32(origin.hashlock, 'HTLC_PREPARED_ORIGIN_HASHLOCK_INVALID');
    bytes32(origin.nextHopEntityId, 'HTLC_PREPARED_ORIGIN_NEXT_HOP_INVALID');
    if (origin.txHash <= previousOriginHash) {
      throw new Error(origin.txHash === previousOriginHash
        ? 'HTLC_PREPARED_ORIGIN_DUPLICATE'
        : 'HTLC_PREPARED_ORIGIN_NOT_SORTED');
    }
    previousOriginHash = origin.txHash;
    validateOriginRoute(origin);
    validateOriginEconomics(origin);
    assertOpaqueHtlcCiphertext(origin.envelope);
  }
};

export const validateHtlcPreparedInfraContext = (value: unknown): HtlcPreparedInfraContext => {
  if (!value || typeof value !== 'object' || Array.isArray(value)) throw new Error('HTLC_PREPARED_CONTEXT_INVALID');
  const context = value as HtlcPreparedInfraContext;
  requireExactKeys(context, ['entries', 'originated', 'version'], 'HTLC_PREPARED_CONTEXT_INVALID');
  if (
    context.version !== 1 || !Array.isArray(context.entries) || !Array.isArray(context.originated)
  ) throw new Error('HTLC_PREPARED_CONTEXT_INVALID');
  validatePreparedEntries(context);
  validatePreparedOrigins(context);
  // One spanning structuredClone of a Hub HTLC graph re-arms Bun 1.3.x
  // repeated-ref corruption when follow-up/payment alias innerEnvelope.
  // Isolate per graph so aliases become distinct copies; canonical bytes stay equal.
  return cloneIsolatedProtocolValue(context, 'HTLC_PREPARED_CONTEXT_CLONE');
};
