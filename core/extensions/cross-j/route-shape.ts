/** Exact untrusted-bytes decoder for the canonical cross-j route. */

import type { CrossJurisdictionSwapRoute } from '../../types/cross-jurisdiction';
import {
  requireArray,
  requireBigInt,
  requireBoundaryInteger,
  requireBoundaryRecord,
  requireExactBoundaryKeys,
  requireString,
} from '../../protocol/boundary/boundary-primitives';

const hasOwn = Object.prototype.hasOwnProperty;

const ownField = (record: Record<string, unknown>, key: string): unknown =>
  hasOwn.call(record, key) ? record[key] : undefined;

const REQUIRED = [
  'orderId', 'makerEntityId', 'hubEntityId', 'source', 'target',
  'sourceDisputeConfig', 'targetDisputeConfig', 'status', 'createdAt', 'updatedAt',
] as const;
const OPTIONAL = [
  'routeHash', 'bookOwnerEntityId', 'venueId', 'sourceSignerId', 'sourceHubSignerId',
  'targetHubSignerId', 'targetSignerId', 'bookHubSignerId', 'sourcePull', 'targetPull',
  'sourceCloseProof', 'targetCloseProof', 'priceTicks', 'fillSeq', 'cumulativeFillRatio',
  'fillNumerator', 'fillDenominator', 'filledSourceAmount', 'filledTargetAmount',
  'executionSourceAmount', 'executionTargetAmount',
  'pendingClearRequestedAt', 'domain',
  'timePolicy', 'clearingPolicy', 'riskMode', 'claimedRatio',
  'sourceRegistryFillRatio', 'targetRegistryFillRatio', 'sourceRegistryRecord',
  'targetRegistryRecord', 'pendingSourceRegistryReveal', 'pendingTargetRegistryReveal',
  'sourceClaimed', 'targetClaimed', 'expiresAt', 'settledAt', 'error', 'memo',
] as const;

const stringFields = [
  'orderId', 'makerEntityId', 'hubEntityId', 'routeHash', 'bookOwnerEntityId', 'venueId',
  'sourceSignerId', 'sourceHubSignerId', 'targetHubSignerId', 'targetSignerId',
  'bookHubSignerId', 'error', 'memo',
] as const;
const integerFields = [
  'createdAt', 'updatedAt', 'fillSeq', 'cumulativeFillRatio', 'pendingClearRequestedAt',
  'claimedRatio', 'sourceRegistryFillRatio', 'targetRegistryFillRatio', 'expiresAt', 'settledAt',
] as const;
const bigintFields = [
  'priceTicks', 'fillNumerator', 'fillDenominator', 'filledSourceAmount',
  'filledTargetAmount', 'sourceClaimed', 'targetClaimed',
  'executionSourceAmount', 'executionTargetAmount',
] as const;

const requireLiteral = (value: unknown, allowed: readonly string[], code: string): void => {
  if (typeof value !== 'string' || !allowed.includes(value)) throw new Error(code);
};

const validateLeg = (value: unknown, code: string): void => {
  const leg = requireBoundaryRecord(value, code);
  requireExactBoundaryKeys(
    leg,
    ['jurisdiction', 'entityId', 'counterpartyEntityId', 'tokenId', 'amount'],
    [],
    `${code}_FIELDS`,
  );
  requireString(ownField(leg, 'jurisdiction'), `${code}_JURISDICTION`);
  requireString(ownField(leg, 'entityId'), `${code}_ENTITY`);
  requireString(ownField(leg, 'counterpartyEntityId'), `${code}_COUNTERPARTY`);
  requireBoundaryInteger(ownField(leg, 'tokenId'), `${code}_TOKEN`, 1);
  requireBigInt(ownField(leg, 'amount'), `${code}_AMOUNT`, 1n);
};

const validateDisputeConfig = (value: unknown, code: string): void => {
  const config = requireBoundaryRecord(value, code);
  requireExactBoundaryKeys(config, ['leftResponseSeconds', 'rightResponseSeconds'], [], `${code}_FIELDS`);
  requireBoundaryInteger(ownField(config, 'leftResponseSeconds'), `${code}_LEFT`, 0);
  requireBoundaryInteger(ownField(config, 'rightResponseSeconds'), `${code}_RIGHT`, 0);
};

const validatePull = (value: unknown, code: string): void => {
  const pull = requireBoundaryRecord(value, code);
  requireExactBoundaryKeys(
    pull,
    ['pullId', 'tokenId', 'amount', 'signedAmount', 'fullHash', 'partialRoot', 'deadline'],
    [],
    `${code}_FIELDS`,
  );
  for (const field of ['pullId', 'fullHash', 'partialRoot']) requireString(ownField(pull, field), `${code}_${field}`);
  requireBoundaryInteger(ownField(pull, 'deadline'), `${code}_DEADLINE`, 1);
  requireBoundaryInteger(ownField(pull, 'tokenId'), `${code}_TOKEN`, 1);
  requireBigInt(ownField(pull, 'amount'), `${code}_AMOUNT`, 0n);
  requireBigInt(ownField(pull, 'signedAmount'), `${code}_SIGNED_AMOUNT`);
};

const validateCloseProof = (value: unknown, code: string): void => {
  const proof = requireBoundaryRecord(value, code);
  requireExactBoundaryKeys(proof, [
    'orderId', 'routeHash', 'sourcePullId', 'targetPullId', 'fillRatio',
    'cumulativeSourceAmount', 'cumulativeTargetAmount', 'binaryHash', 'closeMode',
  ], [], `${code}_FIELDS`);
  for (const field of ['orderId', 'routeHash', 'sourcePullId', 'targetPullId', 'binaryHash']) {
    requireString(ownField(proof, field), `${code}_${field}`);
  }
  requireBoundaryInteger(ownField(proof, 'fillRatio'), `${code}_RATIO`, 0);
  requireBigInt(ownField(proof, 'cumulativeSourceAmount'), `${code}_SOURCE`, 0n);
  requireBigInt(ownField(proof, 'cumulativeTargetAmount'), `${code}_TARGET`, 0n);
  requireLiteral(ownField(proof, 'closeMode'), ['full', 'partial_cancel_remainder', 'pure_cancel'], `${code}_MODE`);
};

const validateDomain = (value: unknown, code: string): void => {
  const domain = requireBoundaryRecord(value, code);
  requireExactBoundaryKeys(domain, [
    'protocol', 'hashSchema', 'sourceStackId', 'targetStackId', 'sourceAssetRef', 'targetAssetRef',
  ], [
    'sourceEntityRegistryAddress', 'targetEntityRegistryAddress',
    'sourceClauseEvaluatorAddress', 'targetClauseEvaluatorAddress',
  ], `${code}_FIELDS`);
  requireLiteral(ownField(domain, 'protocol'), ['xln-cross-j'], `${code}_PROTOCOL`);
  requireLiteral(ownField(domain, 'hashSchema'), ['route-domain'], `${code}_SCHEMA`);
  for (const field of Object.keys(domain)) {
    if (field !== 'protocol' && field !== 'hashSchema') requireString(ownField(domain, field), `${code}_${field}`);
  }
};

const validateTimePolicy = (value: unknown, code: string): void => {
  const policy = requireBoundaryRecord(value, code);
  requireExactBoundaryKeys(policy, [
    'runtimeClock', 'settlementClock', 'deadlineConversion', 'runtimeExpiresAtMs', 'finalityPolicy',
  ], [], `${code}_FIELDS`);
  requireLiteral(ownField(policy, 'runtimeClock'), ['unix_ms'], `${code}_RUNTIME_CLOCK`);
  requireLiteral(ownField(policy, 'settlementClock'), ['unix_seconds'], `${code}_SETTLEMENT_CLOCK`);
  requireLiteral(ownField(policy, 'deadlineConversion'), ['floor_ms_to_unix_seconds'], `${code}_CONVERSION`);
  requireLiteral(ownField(policy, 'finalityPolicy'), ['absolute_pull_deadlines'], `${code}_FINALITY`);
  requireBoundaryInteger(ownField(policy, 'runtimeExpiresAtMs'), `${code}_EXPIRES`, 0);
};

const validateRegistryRecord = (value: unknown, code: string): void => {
  const record = requireBoundaryRecord(value, code);
  requireExactBoundaryKeys(record, ['fillRatio', 'revealedAt'], [], `${code}_FIELDS`);
  requireBoundaryInteger(ownField(record, 'fillRatio'), `${code}_RATIO`, 0);
  requireBoundaryInteger(ownField(record, 'revealedAt'), `${code}_REVEALED_AT`, 0);
};

const validatePendingReveal = (value: unknown, code: string): void => {
  const reveal = requireBoundaryRecord(value, code);
  requireExactBoundaryKeys(reveal, ['fillRatio', 'fullSecret', 'reveals'], [], `${code}_FIELDS`);
  requireBoundaryInteger(ownField(reveal, 'fillRatio'), `${code}_RATIO`, 0);
  requireString(ownField(reveal, 'fullSecret'), `${code}_SECRET`);
  const reveals = requireArray(ownField(reveal, 'reveals'), `${code}_REVEALS`);
  if (reveals.length !== 4) throw new Error(`${code}_REVEALS_LENGTH`);
  for (let index = 0; index < 4; index += 1) {
    if (!hasOwn.call(reveals, index)) throw new Error(`${code}_REVEAL_${index}`);
    requireString(reveals[index], `${code}_REVEAL_${index}`);
  }
};

export function assertCrossJurisdictionSwapRoute(
  value: unknown,
  code: string,
): asserts value is CrossJurisdictionSwapRoute {
  const route = requireBoundaryRecord(value, code);
  requireExactBoundaryKeys(route, REQUIRED, OPTIONAL, `${code}_FIELDS`);
  for (const field of stringFields) {
    const fieldValue = ownField(route, field);
    if (fieldValue !== undefined) requireString(fieldValue, `${code}_${field}`);
  }
  for (const field of integerFields) {
    const fieldValue = ownField(route, field);
    if (fieldValue !== undefined) requireBoundaryInteger(fieldValue, `${code}_${field}`, 0);
  }
  for (const field of bigintFields) {
    const fieldValue = ownField(route, field);
    if (fieldValue !== undefined) {
      const minimum = field === 'fillDenominator' ? 1n : 0n;
      requireBigInt(fieldValue, `${code}_${field}`, minimum);
    }
  }
  const fillNumerator = ownField(route, 'fillNumerator');
  const fillDenominator = ownField(route, 'fillDenominator');
  if (typeof fillNumerator === 'bigint' && typeof fillDenominator === 'bigint' && fillNumerator > fillDenominator) {
    throw new Error(`${code}_fillNumerator`);
  }
  validateLeg(ownField(route, 'source'), `${code}_SOURCE`);
  validateLeg(ownField(route, 'target'), `${code}_TARGET`);
  validateDisputeConfig(ownField(route, 'sourceDisputeConfig'), `${code}_SOURCE_DISPUTE`);
  validateDisputeConfig(ownField(route, 'targetDisputeConfig'), `${code}_TARGET_DISPUTE`);
  const sourcePull = ownField(route, 'sourcePull');
  if (sourcePull !== undefined) validatePull(sourcePull, `${code}_SOURCE_PULL`);
  const targetPull = ownField(route, 'targetPull');
  if (targetPull !== undefined) validatePull(targetPull, `${code}_TARGET_PULL`);
  const sourceCloseProof = ownField(route, 'sourceCloseProof');
  if (sourceCloseProof !== undefined) validateCloseProof(sourceCloseProof, `${code}_SOURCE_CLOSE`);
  const targetCloseProof = ownField(route, 'targetCloseProof');
  if (targetCloseProof !== undefined) validateCloseProof(targetCloseProof, `${code}_TARGET_CLOSE`);
  const domain = ownField(route, 'domain');
  if (domain !== undefined) validateDomain(domain, `${code}_DOMAIN`);
  const timePolicy = ownField(route, 'timePolicy');
  if (timePolicy !== undefined) validateTimePolicy(timePolicy, `${code}_TIME`);
  const sourceRegistryRecord = ownField(route, 'sourceRegistryRecord');
  if (sourceRegistryRecord !== undefined) validateRegistryRecord(sourceRegistryRecord, `${code}_SOURCE_REGISTRY`);
  const targetRegistryRecord = ownField(route, 'targetRegistryRecord');
  if (targetRegistryRecord !== undefined) validateRegistryRecord(targetRegistryRecord, `${code}_TARGET_REGISTRY`);
  const pendingSourceRegistryReveal = ownField(route, 'pendingSourceRegistryReveal');
  if (pendingSourceRegistryReveal !== undefined) validatePendingReveal(pendingSourceRegistryReveal, `${code}_PENDING_SOURCE`);
  const pendingTargetRegistryReveal = ownField(route, 'pendingTargetRegistryReveal');
  if (pendingTargetRegistryReveal !== undefined) validatePendingReveal(pendingTargetRegistryReveal, `${code}_PENDING_TARGET`);
  requireLiteral(ownField(route, 'status'), [
    'intent', 'target_prepared', 'resting', 'partially_filled', 'clear_requested',
    'clearing', 'settled', 'cancelled', 'expired',
  ], `${code}_STATUS`);
  const clearingPolicy = ownField(route, 'clearingPolicy');
  if (clearingPolicy !== undefined) requireLiteral(clearingPolicy, ['manual', 'full_fill', 'cancel_and_clear'], `${code}_CLEARING`);
  const riskMode = ownField(route, 'riskMode');
  if (riskMode !== undefined) requireLiteral(riskMode, [
    'fully_collateralized', 'partially_collateralized', 'credit_line', 'unsecured_internalized',
  ], `${code}_RISK`);
}
