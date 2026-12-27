/** Exact untrusted-bytes decoder for the canonical cross-j route. */

import type { CrossJurisdictionSwapRoute } from '../../types/cross-jurisdiction';
import { requireCrossJurisdictionOpeningRefusal } from './status';
import {
  requireArray,
  requireBigInt,
  requireBoundaryInteger,
  requireBoundaryRecord,
  requireExactBoundaryKeys,
  requireString,
} from '../../protocol/boundary-validation';

const REQUIRED = ['orderId', 'source', 'target', 'status', 'createdAt', 'updatedAt'] as const;
const OPTIONAL = [
  'routeHash', 'sourceSignerId', 'sourceHubSignerId', 'targetHubSignerId', 'targetSignerId', 'sourcePull', 'targetPull',
  'fillSeq', 'cumulativeFillRatio',
  'executionSourceAmount', 'executionTargetAmount',
  'sourceRegistryFillRatio', 'targetRegistryFillRatio', 'sourceReveal', 'openingRefusal',
] as const;

const optionalIdentityFields = [
  'routeHash', 'sourceSignerId', 'sourceHubSignerId', 'targetHubSignerId', 'targetSignerId',
] as const;
const optionalIntegerFields = [
  'fillSeq', 'cumulativeFillRatio', 'sourceRegistryFillRatio', 'targetRegistryFillRatio',
] as const;
const bigintFields = ['executionSourceAmount', 'executionTargetAmount'] as const;

// An intent states opening terms only. The route hash does not cover these fields,
// so a sender could otherwise claim progress that nobody made.
const CROSS_J_ROUTE_PROGRESS_FIELDS = [
  'fillSeq', 'cumulativeFillRatio', 'executionSourceAmount', 'executionTargetAmount',
  'sourceRegistryFillRatio', 'targetRegistryFillRatio', 'sourceReveal', 'openingRefusal',
] as const;

/** What both Accounts sign and the book admits: an order that nobody has traded or closed yet. */
export const isCrossJurisdictionOpeningRoute = (route: CrossJurisdictionSwapRoute): boolean =>
  route.status === 'resting' && CROSS_J_ROUTE_PROGRESS_FIELDS.every(field => route[field] === undefined);

const requireLiteral = (value: unknown, allowed: readonly string[], code: string): void => {
  if (typeof value !== 'string' || !allowed.includes(value)) throw new Error(code);
};

// The route hash trims and lower-cases identity text. Visible ASCII makes both
// steps exact in either engine, so a stored route still matches its own hash.
const requireIdentity = (value: unknown, code: string): void => {
  if (!/^[!-~]+$/.test(requireString(value, code))) throw new Error(code);
};

/** The one spelling of a stack. Another spelling names the same chain under a different hash. */
const requireStack = (value: unknown, code: string): void => {
  const match = /^stack:([1-9]\d*):0x[0-9a-f]{40}$/.exec(requireString(value, code));
  if (!match || !Number.isSafeInteger(Number(match[1]))) throw new Error(code);
};

const validateLeg = (value: unknown, code: string): void => {
  const leg = requireBoundaryRecord(value, code);
  requireExactBoundaryKeys(
    leg,
    ['jurisdiction', 'entityId', 'counterpartyEntityId', 'tokenId', 'amount'],
    [],
    `${code}_FIELDS`,
  );
  requireStack(leg['jurisdiction'], `${code}_JURISDICTION`);
  requireString(leg['entityId'], `${code}_ENTITY`);
  requireString(leg['counterpartyEntityId'], `${code}_COUNTERPARTY`);
  requireBoundaryInteger(leg['tokenId'], `${code}_TOKEN`, 1);
  requireBigInt(leg['amount'], `${code}_AMOUNT`, 1n);
};

const validatePull = (value: unknown, code: string): void => {
  const pull = requireBoundaryRecord(value, code);
  requireExactBoundaryKeys(
    pull,
    ['pullId', 'tokenId', 'amount', 'signedAmount', 'fullHash', 'partialRoot'],
    [],
    `${code}_FIELDS`,
  );
  for (const field of ['pullId', 'fullHash', 'partialRoot']) requireString(pull[field], `${code}_${field}`);
  requireBoundaryInteger(pull['tokenId'], `${code}_TOKEN`, 1);
  requireBigInt(pull['amount'], `${code}_AMOUNT`, 0n);
  requireBigInt(pull['signedAmount'], `${code}_SIGNED_AMOUNT`);
};

const validateRevealWitness = (value: unknown, code: string): void => {
  const reveal = requireBoundaryRecord(value, code);
  requireExactBoundaryKeys(reveal, ['fillRatio', 'fullSecret', 'reveals'], [], `${code}_FIELDS`);
  requireBoundaryInteger(reveal['fillRatio'], `${code}_RATIO`, 0);
  requireString(reveal['fullSecret'], `${code}_SECRET`);
  const reveals = requireArray(reveal['reveals'], `${code}_REVEALS`);
  if (reveals.length !== 4) throw new Error(`${code}_REVEALS_LENGTH`);
  reveals.forEach((entry, index) => requireString(entry, `${code}_REVEAL_${index}`));
};

export function assertCrossJurisdictionSwapRoute(
  value: unknown,
  code: string,
): asserts value is CrossJurisdictionSwapRoute {
  const route = requireBoundaryRecord(value, code);
  requireExactBoundaryKeys(route, REQUIRED, OPTIONAL, `${code}_FIELDS`);
  requireIdentity(route['orderId'], `${code}_orderId`);
  for (const field of optionalIdentityFields) if (route[field] !== undefined) requireIdentity(route[field], `${code}_${field}`);
  requireBoundaryInteger(route['createdAt'], `${code}_createdAt`, 1);
  requireBoundaryInteger(route['updatedAt'], `${code}_updatedAt`, 0);
  for (const field of optionalIntegerFields) if (route[field] !== undefined) requireBoundaryInteger(route[field], `${code}_${field}`, 0);
  for (const field of ['cumulativeFillRatio', 'sourceRegistryFillRatio', 'targetRegistryFillRatio']) {
    if (Number(route[field] ?? 0) > 0xffff) throw new Error(`${code}_${field}`);
  }
  for (const field of bigintFields) if (route[field] !== undefined) requireBigInt(route[field], `${code}_${field}`);
  validateLeg(route['source'], `${code}_SOURCE`);
  validateLeg(route['target'], `${code}_TARGET`);
  if (route['sourcePull'] !== undefined) validatePull(route['sourcePull'], `${code}_SOURCE_PULL`);
  if (route['targetPull'] !== undefined) validatePull(route['targetPull'], `${code}_TARGET_PULL`);
  if (route['sourceReveal'] !== undefined) validateRevealWitness(route['sourceReveal'], `${code}_SOURCE_REVEAL`);
  requireLiteral(route['status'], [
    'intent', 'target_prepared', 'resting', 'partially_filled', 'clear_requested',
    'clearing', 'settled', 'cancelled',
  ], `${code}_STATUS`);
  if (route['openingRefusal'] !== undefined) {
    requireCrossJurisdictionOpeningRefusal(route['openingRefusal'], `${code}_openingRefusal`);
    if (route['status'] !== 'cancelled') throw new Error(`${code}_openingRefusal_STATUS`);
  }
  if (route['status'] === 'intent') {
    for (const field of CROSS_J_ROUTE_PROGRESS_FIELDS) if (route[field] !== undefined) throw new Error(`${code}_INTENT_${field}`);
  }
}
