import { haltRuntimeFailure } from "../../protocol/errors/failure-taxonomy";

import type { CrossJurisdictionSwapRoute } from '../../types/cross-jurisdiction';
import type { EntityState } from '../../entity/types';
import {
  cloneCrossJurisdictionRoute,
  deriveCrossJurisdictionPullId,
  signedCrossJurisdictionAmountForBeneficiary,
  withCanonicalCrossJurisdictionRouteHash,
} from './index';
import { TIMING } from '../../config/constants';

const assertBytes32 = (value: unknown, code: string): string => {
  const normalized = String(value ?? '');
  if (!/^0x[0-9a-f]{64}$/.test(normalized)) throw new Error(code);
  return normalized;
};

const assertEqual = (actual: unknown, expected: unknown, code: string): void => {
  if (actual !== expected) throw new Error(`${code}:expected=${String(expected)}:actual=${String(actual)}`);
};

/** Validate only public, signed preparation data; private ladder seeds never enter replay. */
export const validatePreparedCrossJurisdictionRoute = (
  state: EntityState,
  rawRoute: CrossJurisdictionSwapRoute,
): CrossJurisdictionSwapRoute => {
  const route = withCanonicalCrossJurisdictionRouteHash(rawRoute);
  const sourcePull = route.sourcePull;
  const targetPull = route.targetPull;
  if (!sourcePull || !targetPull) throw haltRuntimeFailure("CROSS_J_PREPARED_PULLS_MISSING", `CROSS_J_PREPARED_PULLS_MISSING:${route.orderId}`);
  assertEqual(route.status, 'target_prepared', 'CROSS_J_PREPARED_STATUS_INVALID');
  const preparedAt = Number(route.updatedAt);
  const currentTimestamp = Number(state.timestamp);
  if (!Number.isSafeInteger(preparedAt) || preparedAt <= 0) {
    throw haltRuntimeFailure("CROSS_J_PREPARED_TIMESTAMP_INVALID", `CROSS_J_PREPARED_TIMESTAMP_INVALID:${route.orderId}`);
  }
  // Independent Runtimes cannot share an exact millisecond clock. Bound the
  // proposer-controlled time like an Entity frame so it cannot come from the future.
  if (
    !Number.isSafeInteger(currentTimestamp) ||
    preparedAt - currentTimestamp > TIMING.TIMESTAMP_DRIFT_MS
  ) {
    throw haltRuntimeFailure("CROSS_J_PREPARED_TIMESTAMP_FUTURE", `CROSS_J_PREPARED_TIMESTAMP_FUTURE:${route.orderId}`);
  }
  assertEqual(sourcePull.pullId, deriveCrossJurisdictionPullId(route, 'source'), 'CROSS_J_PREPARED_SOURCE_PULL_ID');
  assertEqual(targetPull.pullId, deriveCrossJurisdictionPullId(route, 'target'), 'CROSS_J_PREPARED_TARGET_PULL_ID');
  assertEqual(sourcePull.tokenId, Number(route.source.tokenId), 'CROSS_J_PREPARED_SOURCE_TOKEN');
  assertEqual(targetPull.tokenId, Number(route.target.tokenId), 'CROSS_J_PREPARED_TARGET_TOKEN');
  assertEqual(sourcePull.amount, BigInt(route.source.amount), 'CROSS_J_PREPARED_SOURCE_AMOUNT');
  assertEqual(targetPull.amount, BigInt(route.target.amount), 'CROSS_J_PREPARED_TARGET_AMOUNT');
  assertEqual(
    sourcePull.signedAmount,
    signedCrossJurisdictionAmountForBeneficiary(
      route.source.counterpartyEntityId,
      route.source.entityId,
      BigInt(route.source.amount),
    ),
    'CROSS_J_PREPARED_SOURCE_SIGNED_AMOUNT',
  );
  assertEqual(
    targetPull.signedAmount,
    signedCrossJurisdictionAmountForBeneficiary(
      route.target.counterpartyEntityId,
      route.target.entityId,
      BigInt(route.target.amount),
    ),
    'CROSS_J_PREPARED_TARGET_SIGNED_AMOUNT',
  );
  const fullHash = assertBytes32(sourcePull.fullHash, 'CROSS_J_PREPARED_FULL_HASH_INVALID');
  const partialRoot = assertBytes32(sourcePull.partialRoot, 'CROSS_J_PREPARED_PARTIAL_ROOT_INVALID');
  assertEqual(assertBytes32(targetPull.fullHash, 'CROSS_J_PREPARED_FULL_HASH_INVALID'), fullHash, 'CROSS_J_PREPARED_FULL_HASH_MISMATCH');
  assertEqual(assertBytes32(targetPull.partialRoot, 'CROSS_J_PREPARED_PARTIAL_ROOT_INVALID'), partialRoot, 'CROSS_J_PREPARED_PARTIAL_ROOT_MISMATCH');
  return cloneCrossJurisdictionRoute(route);
};
