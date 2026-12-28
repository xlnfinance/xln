import { canProcessAccountTxForDisputeStatus } from '../../../../account/consensus/dispute/policy';
import { committedAvailableOutboundCapacity } from '../../../../books/pay/outbound-capacity';
import { UINT256_MAX } from '../../../../protocol/boundary/integer-ranges';
import { FINANCIAL, LIMITS } from '../../../../config/constants';
import type { EntityState } from '../../../types';
import { createStructuredLogger, logError, shortId } from '../../../../support/logger';
import { addMessage } from '../../../frame-events';
import { directPaymentDebit, requireTrustedPaymentGateway, unwrittenPaymentNote } from '../../../../protocol/payments/delivery';
import { requireCommittedDirectPaymentRoute } from '../../../../protocol/payments/route';
import { isWellFormed } from '../../../../protocol/crypto/keccak-text';
import { rejectFailure } from '../../../../protocol/errors/failure-taxonomy';
import type { EntityTxHandler, EntityTxOf, EntityTxReducerResult } from '../../apply';
import { noteOnly, queueAccountTx } from '../../processing/results';

const directPaymentRejected = (code: string, detail: string): Error =>
  rejectFailure(`DIRECT_PAYMENT_${code}`, `DIRECT_PAYMENT_${code}:${detail}`);

const directPaymentLog = createStructuredLogger('entity.payment');

const validateEntityPayment = (
  state: EntityState,
  tx: EntityTxOf<'directPayment'>,
  route: string[],
  atomicCommand = false,
): EntityTxReducerResult | undefined => {
  const { amount, deliveryMode, description, targetEntityId, trustedGatewayEntityId } = tx.data;
  if (deliveryMode !== 'direct' && deliveryMode !== 'trusted') {
    throw directPaymentRejected('DELIVERY_MODE_INVALID', String(deliveryMode));
  }
  // Match HTLC payment note invariant (W1-35 F5): peer-supplied directPayment
  // descriptions must be well-formed UTF-16, trimmed, and bounded in UTF-8 bytes
  // so malformed surrogates or oversized text cannot poison logs or AI prompts.
  if (description !== undefined && (
    typeof description !== 'string'
    || description !== description.trim()
    || !isWellFormed(description)
    || new TextEncoder().encode(description).byteLength > LIMITS.MAX_ENTITY_HTLC_NOTE_LENGTH
  )) {
    throw directPaymentRejected('DESCRIPTION_INVALID', 'directPayment description must be trimmed well-formed UTF-8 <= 256 bytes');
  }
  if (amount < FINANCIAL.MIN_PAYMENT_AMOUNT || amount > UINT256_MAX) {
    if (atomicCommand) {
      throw directPaymentRejected('AMOUNT_OUT_OF_BOUNDS', amount.toString());
    }
    logError(
      'ENTITY_TX',
      `❌ Payment amount out of bounds: ${amount} (min ${FINANCIAL.MIN_PAYMENT_AMOUNT}, max ${UINT256_MAX})`,
    );
    return noteOnly(state, '❌ Payment failed: amount out of bounds');
  }
  if (deliveryMode === 'trusted') {
    requireTrustedPaymentGateway(route, targetEntityId, trustedGatewayEntityId);
  } else if (trustedGatewayEntityId !== undefined) {
    throw directPaymentRejected('DIRECT_GATEWAY_FORBIDDEN', trustedGatewayEntityId);
  } else if (route.length !== 2) {
    throw directPaymentRejected('ROUTE_MUST_BE_BILATERAL', route.join(','));
  }
  return undefined;
};

export const handleDirectPaymentEntityTx: EntityTxHandler<'directPayment'> = (
  newState,
  entityTx,
  env,
  { candidateEffects, bookIntentSlot, atomicCommand },
) => {
  const { entityId } = newState;
  const { targetEntityId, tokenId, amount, description, deliveryMode, trustedGatewayEntityId } = entityTx.data;
  const route = requireCommittedDirectPaymentRoute({
    sourceEntityId: entityId, targetEntityId, route: entityTx.data.route,
  });
  const refused = validateEntityPayment(newState, entityTx, route, atomicCommand);
  if (refused) return refused;
  const nextHop = route[1];
  if (!nextHop) {
    throw directPaymentRejected('NEXT_HOP_MISSING', `entity=${entityId}:target=${targetEntityId}:route=${route.join(',')}`);
  }
  const account = newState.accounts.get(nextHop);
  if (!account) {
    throw directPaymentRejected(
      'NEXT_HOP_ACCOUNT_MISSING', `entity=${entityId}:nextHop=${nextHop}:target=${targetEntityId}`,
    );
  }
  // Invalid terms reject the command, whatever the state of the Account.
  const debit = directPaymentDebit(entityTx.data);
  const failed = (reason: string): EntityTxReducerResult => {
    candidateEffects.push({
      kind: 'runtimeEvent',
      eventName: 'PaymentFailed',
      data: { entityId, targetEntityId, tokenId, amount, reason },
    });
    return { newState, outputs: [], accountTxs: [] };
  };
  // Refused, it would take the dispute of the same command along.
  if (!canProcessAccountTxForDisputeStatus(account.status)) return failed('account_in_dispute');
  const stage = env.accountAuthorityEntityStage;
  const available = committedAvailableOutboundCapacity(newState, nextHop, tokenId, {
    bookIntentSlot,
    hasStage1SettledOutboundLock: stage
      ? (hashlock, iAmLeft) => stage.hasPreStage1OutboundLock?.(nextHop, hashlock, iAmLeft) ?? false
      : undefined,
  });
  if (available < debit) {
    if (!atomicCommand) return failed('insufficient_capacity');
    throw directPaymentRejected('OUTBOUND_CAPACITY_INSUFFICIENT', `${nextHop}:${tokenId}:${debit}:${available}`);
  }
  bookIntentSlot.reserveFrameOutboundDebit(nextHop, tokenId, debit);
  if (env.quietRuntimeLogs !== true) directPaymentLog.debug('mempool.queued', {
    account: shortId(nextHop),
    target: shortId(targetEntityId),
    tokenId,
    amount: amount.toString(),
    route: route.map(hop => shortId(hop)),
  });
  addMessage(newState, `💸 Sending ${amount} (token ${tokenId}) to ${targetEntityId} via ${route.length - 1} hops`);
  return queueAccountTx(newState, nextHop, {
    type: 'direct_payment',
    data: {
      tokenId,
      amount: debit,
      ...(deliveryMode === 'trusted' ? { forwardAmount: amount } : {}),
      route: route.slice(1),
      description: description || unwrittenPaymentNote(targetEntityId),
      fromEntityId: entityId,
      toEntityId: nextHop,
      deliveryMode,
      ...(trustedGatewayEntityId ? { trustedGatewayEntityId } : {}),
    },
  });
};
