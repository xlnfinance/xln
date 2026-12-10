import { resolveHtlcTimingProfile } from '../../config/constants';
import { rejectFailure } from '../errors/failure-taxonomy';
import {
  paymentExpiryBlocks,
  ASYNC_PAYMENT_EXPIRY_MS,
  type PaymentDeliveryMode,
} from '../../types/finance/payment';
import { toJHeight, type JHeight, type UnixMs } from '../units';

type ConditionalPaymentMode = Extract<PaymentDeliveryMode, 'instant' | 'async'>;

const safeLabel = (value: unknown): string => {
  if (typeof value === 'string') return value.length > 128 ? `${value.slice(0, 128)}...` : value;
  if (value === null || value === undefined) return '';
  if (typeof value === 'number' || typeof value === 'boolean' || typeof value === 'bigint') {
    return String(value);
  }
  if (typeof value === 'symbol') return '[symbol]';
  return '[object]';
};

const isNonBlankString = (value: unknown): value is string =>
  typeof value === 'string' && value.trim().length > 0;

export const resolvePaymentDeadlineWindow = (input: {
  mode: ConditionalPaymentMode;
  runtimeJHeight: JHeight;
  timestamp: UnixMs;
  totalHops: number;
  blockTimeMs: number | undefined;
  chainId?: number | undefined;
}): { baseTimelock: bigint; baseHeight: JHeight } => {
  if (!input || typeof input !== 'object') {
    throw rejectFailure('PAYMENT_DEADLINE_INPUT_INVALID', 'PAYMENT_DEADLINE_INPUT_INVALID:expected object');
  }
  if (input.mode !== 'instant' && input.mode !== 'async') {
    throw rejectFailure(
      'PAYMENT_DELIVERY_MODE_INVALID',
      `PAYMENT_DELIVERY_MODE_INVALID:mode=${safeLabel(input.mode)}`,
    );
  }
  if (!Number.isSafeInteger(input.totalHops) || input.totalHops < 1) {
    throw rejectFailure(
      'PAYMENT_DEADLINE_HOPS_INVALID',
      `PAYMENT_DEADLINE_HOPS_INVALID:totalHops=${safeLabel(input.totalHops)}`,
    );
  }
  if (!Number.isSafeInteger(input.timestamp) || input.timestamp < 0) {
    throw rejectFailure(
      'PAYMENT_DEADLINE_TIMESTAMP_INVALID',
      `PAYMENT_DEADLINE_TIMESTAMP_INVALID:timestamp=${safeLabel(input.timestamp)}`,
    );
  }
  if (!Number.isSafeInteger(input.runtimeJHeight) || input.runtimeJHeight < 0) {
    throw rejectFailure(
      'PAYMENT_DEADLINE_HEIGHT_INVALID',
      `PAYMENT_DEADLINE_HEIGHT_INVALID:runtimeJHeight=${safeLabel(input.runtimeJHeight)}`,
    );
  }

  const { minTimelockDeltaMs, enforcementReserveMs } = resolveHtlcTimingProfile(input.chainId);
  const minExpiryMs = input.totalHops * minTimelockDeltaMs + enforcementReserveMs + minTimelockDeltaMs;
  if (!Number.isSafeInteger(minExpiryMs) || minExpiryMs <= 0) {
    throw rejectFailure(
      'PAYMENT_DEADLINE_OVERFLOW',
      `PAYMENT_DEADLINE_OVERFLOW:totalHops=${input.totalHops}`,
    );
  }
  const expiryMs = input.mode === 'async'
    ? Math.max(ASYNC_PAYMENT_EXPIRY_MS, minExpiryMs)
    : Math.max(120_000, minExpiryMs);
  const timelockMs = input.timestamp + expiryMs;
  if (!Number.isSafeInteger(timelockMs)) {
    throw rejectFailure(
      'PAYMENT_DEADLINE_OVERFLOW',
      `PAYMENT_DEADLINE_OVERFLOW:timestamp=${input.timestamp}:expiryMs=${expiryMs}`,
    );
  }
  const expiryBlocks = paymentExpiryBlocks(expiryMs, input.blockTimeMs);
  const targetHeight = input.runtimeJHeight + expiryBlocks;
  if (!Number.isSafeInteger(targetHeight)) {
    throw rejectFailure(
      'PAYMENT_DEADLINE_OVERFLOW',
      `PAYMENT_DEADLINE_OVERFLOW:runtimeJHeight=${input.runtimeJHeight}:expiryBlocks=${expiryBlocks}`,
    );
  }
  return {
    baseTimelock: BigInt(timelockMs),
    baseHeight: toJHeight(targetHeight),
  };
};

export const requireTrustedPaymentGateway = (
  route: readonly string[],
  targetEntityId: string,
  declaredGatewayEntityId: string | undefined,
): string => {
  const validArray = Array.isArray(route) && route.length === 3 && 0 in route && 1 in route && 2 in route;
  const routeSource = validArray ? route[0] : undefined;
  const routeGateway = validArray ? route[1] : undefined;
  const routeTarget = validArray ? route[2] : undefined;
  if (
    !validArray
    || !isNonBlankString(routeSource)
    || !isNonBlankString(routeGateway)
    || !isNonBlankString(routeTarget)
    || !isNonBlankString(targetEntityId)
    || !isNonBlankString(declaredGatewayEntityId)
    || routeTarget !== targetEntityId
    || routeGateway !== declaredGatewayEntityId
    || routeGateway === routeSource
    || routeGateway === routeTarget
  ) {
    throw rejectFailure('TRUSTED_PAYMENT_GATEWAY_INVALID',
      `TRUSTED_PAYMENT_GATEWAY_INVALID:declared=${safeLabel(declaredGatewayEntityId)}:` +
        `routeGateway=${safeLabel(routeGateway)}:routeTarget=${safeLabel(routeTarget)}:target=${safeLabel(targetEntityId)}`,
    );
  }
  return routeGateway;
};
