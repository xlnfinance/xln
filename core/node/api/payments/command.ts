import type { PaymentDeliveryMode } from '../../../types/finance/payment';
import type { RuntimeInput } from '../../../runtime/types';

type PaymentRouteQuoteHop = {
  from: string;
  to: string;
  fee: bigint;
  feePPM: number;
};

export type PaymentRouteQuote = {
  path: string[];
  hops: PaymentRouteQuoteHop[];
  totalFee: bigint;
  senderAmount: bigint;
  recipientAmount: bigint;
};

export type PaymentRouteCommandTarget = Pick<
  PaymentRouteQuote,
  'path' | 'totalFee' | 'senderAmount' | 'recipientAmount'
>;

/** What a wallet uses when the person named no way of delivery: the receiver can prove the payment at once. */
export const paymentMode = (value: string | null): PaymentDeliveryMode =>
  value === 'direct' || value === 'async' || value === 'trusted' ? value : 'instant';

export const buildPaymentRuntimeInput = (input: Readonly<{
  entityId: string;
  signerId: string;
  targetEntityId: string;
  tokenId: number;
  deliveryMode: PaymentDeliveryMode;
  description: string;
  route: PaymentRouteCommandTarget;
}>): RuntimeInput => {
  const description = input.description.trim();
  if (!['direct', 'trusted', 'instant', 'async'].includes(input.deliveryMode)) throw new Error('Invalid payment delivery mode');
  if (input.route.recipientAmount <= 0n || input.route.senderAmount < input.route.recipientAmount) throw new Error('Invalid payment amount');
  if (input.route.path.length < 2 || input.route.path[0]?.toLowerCase() !== input.entityId.toLowerCase() ||
    input.route.path.at(-1)?.toLowerCase() !== input.targetEntityId.toLowerCase()) throw new Error('Payment route endpoints mismatch');
  const isDirect = input.deliveryMode === 'direct';
  const isTrusted = input.deliveryMode === 'trusted';
  const usesDirectPayment = isDirect || isTrusted;
  const conditionalDeliveryMode = input.deliveryMode === 'instant' ? 'instant' as const : 'async' as const;
  const trustedGatewayEntityId = input.route.path.length === 3
    ? input.route.path[1]?.toLowerCase()
    : undefined;
  if (isTrusted && !trustedGatewayEntityId) {
    throw new Error('Trusted delivery requires exactly one gateway');
  }
  if (isDirect && input.route.path.length !== 2) {
    throw new Error('Direct delivery requires a bilateral route');
  }
  const routeTargetEntityId = input.targetEntityId.toLowerCase();
  return {
    runtimeTxs: [],
    entityInputs: [{
      entityId: input.entityId.toLowerCase(),
      signerId: input.signerId,
      entityTxs: usesDirectPayment
        ? [{
            type: 'directPayment',
            data: {
              targetEntityId: routeTargetEntityId,
              tokenId: input.tokenId,
              amount: input.route.recipientAmount,
              ...(isTrusted ? { senderAmount: input.route.senderAmount } : {}),
              route: input.route.path.map(id => id.toLowerCase()),
              deliveryMode: isTrusted ? 'trusted' : 'direct',
              ...(isTrusted && trustedGatewayEntityId ? { trustedGatewayEntityId } : {}),
              ...(description ? { description } : {}),
            },
          }]
        : [{
            type: 'htlcPayment',
            data: {
              targetEntityId: routeTargetEntityId,
              tokenId: input.tokenId,
              amount: input.route.recipientAmount,
              maxSenderDebit: input.route.senderAmount,
              route: input.route.path.map(id => id.toLowerCase()),
              deliveryMode: conditionalDeliveryMode,
              ...(description ? { description } : {}),
            },
          }],
    }],
    jInputs: [],
  };
};
