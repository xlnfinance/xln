
import { resolveHtlcTimingProfile } from '../../config/constants';
import { UINT256_MAX } from '../boundary/integer-ranges';
import { rejectFailure } from '../errors/failure-taxonomy';
import {
  paymentExpiryBlocks,
  ASYNC_PAYMENT_EXPIRY_MS,
  type PaymentDeliveryMode,
} from '../../types/finance/payment';
import { toJHeight, type JHeight, type UnixMs } from '../units';

type ConditionalPaymentMode = Extract<PaymentDeliveryMode, 'instant' | 'async'>;

export const resolvePaymentDeadlineWindow = (input: {
  mode: ConditionalPaymentMode;
  runtimeJHeight: JHeight;
  timestamp: UnixMs;
  totalHops: number;
  blockTimeMs: number | undefined;
  chainId?: number | undefined;
}): { baseTimelock: bigint; baseHeight: JHeight } => {
  const { minTimelockDeltaMs, enforcementReserveMs } = resolveHtlcTimingProfile(input.chainId);
  const minExpiryMs = input.totalHops * minTimelockDeltaMs + enforcementReserveMs + minTimelockDeltaMs;
  const expiryMs = input.mode === 'async'
    ? Math.max(ASYNC_PAYMENT_EXPIRY_MS, minExpiryMs)
    : Math.max(120_000, minExpiryMs);
  const expiryBlocks = paymentExpiryBlocks(expiryMs, input.blockTimeMs);
  return {
    baseTimelock: BigInt(input.timestamp + expiryMs),
    baseHeight: toJHeight(input.runtimeJHeight + expiryBlocks),
  };
};

/** Both engines sign this text when the payer wrote no note. It is not a message, so a journal does not show it. */
export const unwrittenPaymentNote = (targetEntityId: string): string => `Payment to ${targetEntityId}`;

/** What leaves the Account of the payer. Only a Trusted payment passes a hub, so only it carries a fee. */
export const directPaymentDebit = ({ amount, deliveryMode, senderAmount }: Readonly<{
  amount: bigint;
  deliveryMode: PaymentDeliveryMode;
  senderAmount?: bigint;
}>): bigint => {
  if (deliveryMode === 'direct' && senderAmount === undefined) return amount;
  if (deliveryMode !== 'trusted' || senderAmount === undefined || senderAmount < amount || senderAmount > UINT256_MAX) {
    throw rejectFailure('DIRECT_PAYMENT_SENDER_AMOUNT_INVALID',
      `DIRECT_PAYMENT_SENDER_AMOUNT_INVALID:${deliveryMode}:${amount}:${senderAmount ?? ''}`);
  }
  return senderAmount;
};

export const requireTrustedPaymentGateway = (
  route: readonly string[],
  targetEntityId: string,
  declaredGatewayEntityId: string | undefined,
): string => {
  const routeTarget = route[route.length - 1];
  const routeGateway = route.length === 3 ? route[1] : undefined;
  const routeSource = route[0];
  if (
    routeTarget !== targetEntityId
    || !routeGateway
    || routeGateway !== declaredGatewayEntityId
    || routeGateway === routeSource
    || routeGateway === routeTarget
  ) {
    throw rejectFailure('TRUSTED_PAYMENT_GATEWAY_INVALID',
      `TRUSTED_PAYMENT_GATEWAY_INVALID:declared=${declaredGatewayEntityId ?? ''}:` +
        `routeGateway=${routeGateway ?? ''}:routeTarget=${routeTarget ?? ''}:target=${targetEntityId}`,
    );
  }
  return routeGateway;
};
