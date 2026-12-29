import type { AccountFrame, AccountTx } from '../../../../types/account';
import type { EntityCandidateEffect, EntityState, PaybookEntry } from '../../../types';
import type { EntityRuntimeContext } from '../../../runtime-context';
import { HEAVY_LOGS } from '../../../../support/debug-flags';
import { programPaymentTermination } from '../../../../books/pay/lifecycle';
import { buildHtlcFinalizedEventPayload, buildHtlcReceivedEventPayload } from '../../../../protocol/htlc/events';
import { createStructuredLogger } from '../../../../support/logger';
import { hashHtlcSecret } from '../../../../protocol/htlc/utils';
import type { AccountTxTarget } from './orderbook/queue';
import { applyCommittedLendingFollowup } from '../../../../books/lend/committed';
import { applyCommittedCreditRequestFollowup } from './credit-request';
import { collateralRequestedEvents, committedOutcomeEvents, receivedFrameEvents } from '../../processing/committed-outcomes';
import type { BookIntentSlotWriter } from '../../../books/book-intents';
import {
  hasInboundPayment,
  isForwardingPayment,
} from '../../../../books/pay/views';

const accountFollowupLog = createStructuredLogger('account.followup');

const jurisdictionIdFor = (state: EntityState, env?: EntityRuntimeContext): string =>
  String(state.config?.jurisdiction?.name || env?.activeJurisdiction || '').trim();

function emitOriginatedHtlcFinalized(
  env: EntityRuntimeContext | undefined,
  state: EntityState,
  route: PaybookEntry,
  accountTx: Extract<AccountTx, { type: 'htlc_resolve' }>,
  candidateEffects: EntityCandidateEffect[],
): void {
  if (accountTx.data.outcome !== 'secret') return;
  if ((!route.originated && hasInboundPayment(route)) || route.hashlock !== accountTx.data.lockId) return;
  candidateEffects.push({
    kind: 'runtimeEvent',
    eventName: 'HtlcFinalized',
    data: buildHtlcFinalizedEventPayload({
      entityId: state.entityId,
      fromEntity: state.entityId,
      ...(route.outboundEntity ? { toEntity: route.outboundEntity } : {}),
      hashlock: route.hashlock,
      ...('secret' in accountTx.data ? { secret: accountTx.data.secret } : {}),
      lockId: accountTx.data.lockId,
      ...(route.amount !== undefined ? { amount: route.amount } : {}),
      ...(route.tokenId !== undefined ? { tokenId: route.tokenId } : {}),
      ...(route.startedAtMs !== undefined ? { startedAtMs: route.startedAtMs } : {}),
      ...(route.description ? { description: route.description } : {}),
      ...(jurisdictionIdFor(state, env) ? { jurisdictionId: jurisdictionIdFor(state, env) } : {}),
      finalizedAtMs: state.timestamp,
    }),
  });
}

const applyCommittedHtlcResolveFollowup = (
  newState: EntityState,
  counterpartyId: string,
  accountTx: Extract<AccountTx, { type: 'htlc_resolve' }>,
  env: EntityRuntimeContext | undefined,
  candidateEffects: EntityCandidateEffect[],
  bookIntentSlot: BookIntentSlotWriter | undefined,
): void => {
  if (accountTx.data.outcome !== 'secret') return;
  if (!bookIntentSlot) throw new Error('ACCOUNT_INPUT_BOOK_INTENT_SLOT_REQUIRED');

  // Account already verified hashHtlcSecret(secret) against the lock. Routes
  // are keyed by that hash, so this is one direct lookup, never a route scan.
  const hashlock = hashHtlcSecret(accountTx.data.secret);
  if (hashlock !== accountTx.data.lockId.toLowerCase()) {
    throw new Error(`PAYBOOK_RESOLVE_ID_MISMATCH:${accountTx.data.lockId}:${hashlock}`);
  }
  const route = bookIntentSlot.getPaybookEntry(newState, hashlock);
  if (!route) return;
  const normalizedCounterparty = counterpartyId.toLowerCase();
  const resolvesInbound = route.inboundEntity?.toLowerCase() === normalizedCounterparty;
  const resolvesOriginatedOutbound = route.outboundEntity?.toLowerCase() === normalizedCounterparty
    && (route.originated || !hasInboundPayment(route));
  const resolvesForwardedOutbound = route.outboundEntity?.toLowerCase() === normalizedCounterparty
    && isForwardingPayment(route) && !route.originated;
  if (!resolvesInbound && !resolvesOriginatedOutbound && !resolvesForwardedOutbound) return;
  if (resolvesInbound) {
    bookIntentSlot.secretAcks?.confirm(counterpartyId, hashlock);
    candidateEffects.push({
      kind: 'runtimeEvent',
      eventName: 'HtlcReceived',
      data: buildHtlcReceivedEventPayload({
        entityId: newState.entityId,
        fromEntity: counterpartyId,
        toEntity: newState.entityId,
        hashlock,
        lockId: accountTx.data.lockId,
        ...(route.amount !== undefined ? { amount: route.amount } : {}),
        ...(route.tokenId !== undefined ? { tokenId: route.tokenId } : {}),
        ...(route.startedAtMs !== undefined ? { startedAtMs: route.startedAtMs } : {}),
        ...(route.description ? { description: route.description } : {}),
        ...(jurisdictionIdFor(newState, env) ? { jurisdictionId: jurisdictionIdFor(newState, env) } : {}),
        receivedAtMs: newState.timestamp,
      }),
    });
  }
  // Propagation still needs the inbound lock reference; if inbound already
  // settled (e.g. after on-chain reveal), retiring the outbound leg closes it.
  if (resolvesForwardedOutbound) {
    if (route.inboundSettled) {
      programPaymentTermination(newState, hashlock, bookIntentSlot);
    } else {
      const writableRoute = bookIntentSlot.getPaybookEntryForWrite(newState, hashlock);
      if (writableRoute) writableRoute.outboundSettled = true;
    }
    return;
  }
  // Both self-cycle legs share the canonical hashlock. Only the committed
  // outbound leg authorizes origin finalization; inbound commits emit receive.
  if (resolvesOriginatedOutbound) {
    emitOriginatedHtlcFinalized(env, newState, route, accountTx, candidateEffects);
  }
  if (route.originated && route.inboundEntity) {
    const writableRoute = bookIntentSlot.getPaybookEntryForWrite(newState, hashlock);
    if (!writableRoute) throw new Error(`PAYBOOK_ENTRY_WRITE_MISSING:${hashlock}`);
    if (resolvesInbound) writableRoute.inboundSettled = true;
    if (resolvesOriginatedOutbound) writableRoute.outboundSettled = true;
    if (!writableRoute.inboundSettled || !writableRoute.outboundSettled) return;
  }
  if (resolvesInbound && isForwardingPayment(route) && !route.originated) {
    const outboundAccount = route.outboundEntity ? newState.accounts.get(route.outboundEntity) : undefined;
    const outboundLockOpen = route.outboundSettled !== true && Boolean(
      outboundAccount
      && (
        outboundAccount.state.locks.has(hashlock)
        || Boolean(outboundAccount.activeDispute)
        || outboundAccount.status === 'dispute_preparing'
      ),
    );
    if (outboundLockOpen) {
      const writableRoute = bookIntentSlot.getPaybookEntryForWrite(newState, hashlock);
      if (!writableRoute) throw new Error(`PAYBOOK_ENTRY_WRITE_MISSING:${hashlock}`);
      writableRoute.inboundSettled = true;
      delete writableRoute.secretAckPending;
      delete writableRoute.secretAckStartedAt;
      delete writableRoute.secretAckDeadlineAt;
      return;
    }
  }
  programPaymentTermination(newState, hashlock, bookIntentSlot);
};

export function applyCommittedAccountFrameFollowups(
  newState: EntityState,
  counterpartyId: string,
  committedFrame: AccountFrame,
  proposerIsLeft: boolean,
  accountTxs: AccountTxTarget[],
  env: EntityRuntimeContext | undefined,
  candidateEffects: EntityCandidateEffect[],
  bookIntentSlot?: BookIntentSlotWriter,
): void {
  if (HEAVY_LOGS) {
    accountFollowupLog.debug('frame.commit', {
      height: committedFrame.height,
      txs: committedFrame.accountTxs.length,
    });
  }

  candidateEffects.push(
    ...receivedFrameEvents(newState.entityId, counterpartyId, committedFrame, proposerIsLeft),
    ...collateralRequestedEvents(newState, counterpartyId, committedFrame, proposerIsLeft),
  );
  for (const accountTx of committedFrame.accountTxs) {
    if (HEAVY_LOGS) accountFollowupLog.debug('frame.tx', { type: accountTx.type });
    candidateEffects.push(
      ...committedOutcomeEvents(newState.entityId, counterpartyId, committedFrame, proposerIsLeft, accountTx),
    );
    applyCommittedLendingFollowup(newState, counterpartyId, accountTx, committedFrame, proposerIsLeft, accountTxs);
    applyCommittedCreditRequestFollowup(newState, counterpartyId, accountTx, proposerIsLeft, accountTxs);

    // Account frames are canonical once committed; update Entity-local
    // indexes only after commit, never while the proposal is tentative.
    if (accountTx.type === 'htlc_resolve') {
      applyCommittedHtlcResolveFollowup(newState, counterpartyId, accountTx, env, candidateEffects, bookIntentSlot);
    }
  }
}
