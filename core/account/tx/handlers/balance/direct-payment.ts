/**
 * Apply one bilateral payment leg. Only a trusted gateway can forward it
 * to the final recipient after this leg commits.
 */
import { UINT256_MAX } from '../../../../protocol/boundary/integer-ranges';
import type { AccountOutput, AccountReplica, AccountTx } from '../../../../types/account';
import type { AccountDraftReplica } from '../../../state/account-state-draft';
import { FINANCIAL } from '../../../../config/constants';
import { isLeftEntity } from '../../../../protocol/identity/entity-id';
import { createStructuredLogger } from '../../../../support/logger';
import { getAccountPerspective } from '../../../state/perspective';
import { payAcrossDelta } from '../../delta-utils';
import type { ApplyAccountTxResult } from '../../apply-types';
import { accountTxApplied, accountTxValidationRejected } from '../../apply-result';

const directPaymentLog = createStructuredLogger('account.payment');

type DirectPaymentTx = Extract<AccountTx, { type: 'direct_payment' }>;

const sameEntity = (left: string | undefined, right: string): boolean =>
  String(left || '').toLowerCase() === right.toLowerCase();

const paymentEnvelopeError = (payment: DirectPaymentTx['data']): string | undefined => {
  const { tokenId, amount, route, deliveryMode, trustedGatewayEntityId } = payment;
  if (amount < FINANCIAL.MIN_PAYMENT_AMOUNT || amount > UINT256_MAX) {
    directPaymentLog.debug('invalid_amount', { tokenId, amount: amount.toString() });
    return `Invalid payment amount: ${amount} (min ${FINANCIAL.MIN_PAYMENT_AMOUNT}, max ${UINT256_MAX})`;
  }
  if (route.length === 0 || route.length > FINANCIAL.MAX_ROUTE_HOPS) {
    directPaymentLog.debug('route_too_long', { hops: route.length, max: FINANCIAL.MAX_ROUTE_HOPS });
    return `Route too long: ${route.length} hops (max ${FINANCIAL.MAX_ROUTE_HOPS})`;
  }
  if (deliveryMode !== 'direct' && deliveryMode !== 'trusted') return 'Payment delivery mode must be direct or trusted';
  if (deliveryMode === 'direct' && trustedGatewayEntityId !== undefined) return 'Direct payment forbids a trusted gateway';
  if (deliveryMode === 'trusted' && !trustedGatewayEntityId) return 'Trusted payment requires one declared gateway';
  return undefined;
};

const paymentRouteError = (payment: DirectPaymentTx['data'], payer: string, payee: string): string | undefined => {
  const { amount, deliveryMode, forwardAmount, route, trustedGatewayEntityId, fromEntityId, toEntityId } = payment;
  // The certified frame proposer is the payer. Wire-level entity ids are only
  // assertions; treating them as authority would let a signer spend its peer's
  // capacity by naming the opposite direction inside the transaction.
  if ((fromEntityId && !sameEntity(fromEntityId, payer)) || (toEntityId && !sameEntity(toEntityId, payee))) {
    return 'FATAL: Payment direction must match the frame proposer';
  }
  const payerLeg = deliveryMode === 'trusted' && !sameEntity(trustedGatewayEntityId, payer);
  // The receiver's part is signed by the payer. The hub keeps the rest as its fee.
  if (payerLeg
    ? forwardAmount === undefined || forwardAmount < FINANCIAL.MIN_PAYMENT_AMOUNT || forwardAmount > amount
    : forwardAmount !== undefined) {
    return 'Only the payer of a trusted payment names what the hub passes on, at most the whole payment';
  }
  if (!payerLeg) {
    if (route.length === 1 && sameEntity(route[0], payee)) return undefined;
    return deliveryMode === 'direct'
      ? 'Direct payment route must contain only the bilateral recipient'
      : 'Trusted gateway final leg must contain only the recipient';
  }
  const finalTarget = route[1];
  return sameEntity(trustedGatewayEntityId, payee)
    && route.length === 2
    && sameEntity(route[0], payee)
    && finalTarget
    && !sameEntity(finalTarget, payee)
    && !sameEntity(finalTarget, payer)
    ? undefined
    : 'Trusted payment must be source → declared gateway → recipient';
};

/** What the gateway passes on to the recipient once this payment to it commits. */
const buildPaymentForward = (
  account: AccountReplica,
  payment: DirectPaymentTx['data'],
  counterparty: string,
): Extract<AccountOutput, { kind: 'directPaymentForward' }> => {
  const { route, tokenId, forwardAmount, description, trustedGatewayEntityId } = payment;
  const [currentEntityInRoute, nextHop] = route;
  const finalTarget = route.at(-1);
  if (!currentEntityInRoute || !nextHop || !finalTarget || !trustedGatewayEntityId || forwardAmount === undefined) {
    throw new Error('TRUSTED_PAYMENT_FORWARD_CONTEXT_MISSING');
  }
  if (
    !sameEntity(currentEntityInRoute, account.proofHeader.fromEntity) ||
    sameEntity(currentEntityInRoute, finalTarget)
  ) {
    throw new Error('TRUSTED_PAYMENT_FORWARD_GATEWAY_MISMATCH');
  }
  if (sameEntity(counterparty, nextHop)) {
    throw new Error('TRUSTED_PAYMENT_FORWARD_LOOP');
  }
  return {
    kind: 'directPaymentForward',
    tokenId,
    amount: forwardAmount,
    route: [...route],
    ...(description ? { description } : {}),
    deliveryMode: 'trusted',
    trustedGatewayEntityId,
  };
};

export function handleDirectPayment(
  account: AccountDraftReplica,
  { data }: DirectPaymentTx,
  byLeft: boolean,
): ApplyAccountTxResult {
  const { tokenId, amount, route, description } = data;
  const { fromEntity, toEntity } = account.proofHeader;
  const weSend = byLeft === isLeftEntity(fromEntity, toEntity);
  const [payer, payee] = weSend ? [fromEntity, toEntity] : [toEntity, fromEntity];
  const invalid = paymentEnvelopeError(data) ?? paymentRouteError(data, payer, payee);
  if (invalid) return accountTxValidationRejected(invalid);

  const { counterparty } = getAccountPerspective(account.state, fromEntity);
  const forward = weSend || route.length === 1 ? undefined : buildPaymentForward(account, data, counterparty);
  const unpaid = payAcrossDelta(account.state, tokenId, byLeft, amount, available =>
    `Insufficient capacity for sender ${payer.slice(-4)}: need ${amount}, available ${available}`);
  if (unpaid) return accountTxValidationRejected(unpaid);

  const note = description ? `(${description})` : '';
  const events = [weSend
    ? `💸 Sent ${amount} token ${tokenId} to Entity ${counterparty.slice(-4)} ${note}`
    : `💰 Received ${amount} token ${tokenId} from Entity ${payer.slice(-4)} ${note}`];
  if (!forward) return accountTxApplied(events);
  events.push(`↪️ Forwarding payment to ${(route.at(-1) ?? '').slice(-4)} via ${route.length - 1} more hops`);
  return accountTxApplied(events, [forward]);
}
