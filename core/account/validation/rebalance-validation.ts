import { validTermNoticeSeconds } from '../config/term-notice';
import { TOKENS } from '../../config/constants';
import { UINT256_MAX } from '../../protocol/boundary/integer-ranges';
import {
  FinancialDataCorruptionError,
  validateNumber,
  validateObject,
} from '../../protocol/boundary/validation-primitives';
import { validateAccountStateCollection } from './collection-validation';

const POLICY_SIDES = new Set(['left', 'right']);
const POLICY_FIELDS = new Set([
  'policyVersion',
  'baseFee',
  'liquidityFeeBps',
  'gasFee',
  'updatedAt',
  'noticePeriodSeconds',
  'effectiveAt',
  'previous',
]);

const assertExactFields = (value: Record<string, unknown>, allowed: ReadonlySet<string>, context: string): void => {
  const unexpected = Object.keys(value).filter(field => !allowed.has(field));
  if (unexpected.length > 0) {
    throw new FinancialDataCorruptionError(`${context} contains unexpected fields: ${unexpected.sort().join(',')}`);
  }
};

const requireUint256 = (value: unknown, item: string, details?: Record<string, unknown>): void => {
  if (typeof value !== 'bigint') {
    throw new FinancialDataCorruptionError(`${item} must be bigint`, details);
  }
  if (value < 0n || value > UINT256_MAX) {
    throw new FinancialDataCorruptionError(`${item} out of uint256 range`, details);
  }
};

export const validateRequestedRebalanceAmounts = (value: unknown, context: string): void => {
  for (const [tokenId, amount] of validateAccountStateCollection(value, context)) {
    const key = String(tokenId);
    requireUint256(amount, `${context}[${key}]`, { key, value: typeof amount === 'bigint' ? amount.toString() : amount });
  }
};

export const validateRequestedRebalanceFeeState = (value: unknown, context: string): void => {
  const states = validateAccountStateCollection(value, context);
  for (const [tokenId, rawState] of states) {
    const item = `${context}[${String(tokenId)}]`;
    const state = validateObject(rawState, item);
    const feeTokenId = validateNumber(state['feeTokenId'], `${item}.feeTokenId`);
    if (!Number.isSafeInteger(feeTokenId) || feeTokenId < 0 || feeTokenId > TOKENS.MAX_TOKEN_ID) {
      throw new FinancialDataCorruptionError(`${item}.feeTokenId out of range`);
    }
    requireUint256(state['feePaidUpfront'], `${item}.feePaidUpfront`);
    requireUint256(state['requestedAmount'], `${item}.requestedAmount`);
    validateNumber(state['policyVersion'], `${item}.policyVersion`);
    validateNumber(state['requestedAt'], `${item}.requestedAt`);
    if (typeof state['requestedByLeft'] !== 'boolean') {
      throw new FinancialDataCorruptionError(`${item}.requestedByLeft must be boolean`);
    }
  }
};

export const validateRebalanceFeePolicySnapshot = (value: unknown, context: string, previous = false): void => {
  const policy = validateObject(value, context);
  assertExactFields(
    policy,
    previous
      ? new Set([...POLICY_FIELDS].filter(field => field !== 'previous' && field !== 'effectiveAt'))
      : POLICY_FIELDS,
    context,
  );
  const noticePeriod = policy['noticePeriodSeconds'];
  if (noticePeriod === undefined) {
    throw new FinancialDataCorruptionError(
      `${context}.noticePeriodSeconds is missing: unsupported policy snapshot; testnet chain reset required`,
    );
  }
  if (typeof noticePeriod !== 'number' || !validTermNoticeSeconds(noticePeriod)) {
    throw new FinancialDataCorruptionError(`${context}.noticePeriodSeconds is invalid`);
  }
  if (!previous) {
    if (!Number.isSafeInteger(policy['effectiveAt']) || Number(policy['effectiveAt']) < Number(policy['updatedAt'])) {
      throw new FinancialDataCorruptionError(`${context}.effectiveAt is invalid`);
    }
    if (policy['previous'] !== undefined) {
      validateRebalanceFeePolicySnapshot(policy['previous'], `${context}.previous`, true);
      const old = validateObject(policy['previous'], `${context}.previous`);
      if (
        Number(old['policyVersion']) >= Number(policy['policyVersion']) ||
        Number(old['updatedAt']) > Number(policy['updatedAt']) ||
        Number(policy['effectiveAt']) < Number(policy['updatedAt']) + Number(old['noticePeriodSeconds']) * 1000
      ) {
        throw new FinancialDataCorruptionError(`${context}.notice is too short`);
      }
    } else if (policy['effectiveAt'] !== policy['updatedAt']) {
      throw new FinancialDataCorruptionError(`${context}.previous is missing`);
    }
  }
  if (!Number.isSafeInteger(policy['policyVersion']) || Number(policy['policyVersion']) <= 0) {
    throw new FinancialDataCorruptionError(`${context}.policyVersion is invalid`);
  }
  if (!Number.isSafeInteger(policy['updatedAt']) || Number(policy['updatedAt']) < 0) {
    throw new FinancialDataCorruptionError(`${context}.updatedAt is invalid`);
  }
  for (const fee of ['baseFee', 'liquidityFeeBps', 'gasFee'] as const) {
    if (typeof policy[fee] !== 'bigint' || policy[fee] < 0n) {
      throw new FinancialDataCorruptionError(`${context}.${fee} is invalid`);
    }
  }
  const { liquidityFeeBps } = policy;
  if (typeof liquidityFeeBps === 'bigint' && liquidityFeeBps > 10_000n) {
    throw new FinancialDataCorruptionError(`${context}.liquidityFeeBps exceeds 10000`);
  }
};

export const validateRebalanceFeePolicies = (value: unknown, context: string): void => {
  const policies = validateAccountStateCollection(value, context);
  for (const [tokenId, rawSides] of policies) {
    if (!Number.isSafeInteger(tokenId) || Number(tokenId) <= 0 || Number(tokenId) > TOKENS.MAX_TOKEN_ID) {
      throw new FinancialDataCorruptionError(`${context} contains invalid tokenId ${String(tokenId)}`);
    }
    const item = `${context}[${String(tokenId)}]`;
    const sides = validateObject(rawSides, item);
    assertExactFields(sides, POLICY_SIDES, item);
    if (sides['left'] === undefined && sides['right'] === undefined) {
      throw new FinancialDataCorruptionError(`${item} must contain left or right policy`);
    }
    for (const side of POLICY_SIDES) {
      if (sides[side] !== undefined) validateRebalanceFeePolicySnapshot(sides[side], `${item}.${side}`);
    }
  }
};
