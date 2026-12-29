import type { AccountFrame, AccountTx } from '../../../../types/account';
import type { EntityCandidateEffect, EntityState } from '../../../types';
import type { EntityRuntimeContext } from '../../../runtime-context';
import { HEAVY_LOGS } from '../../../../support/debug-flags';
import { programPaymentTermination } from '../../../../books/pay/lifecycle';
import { createStructuredLogger } from '../../../../support/logger';
import { hashHtlcSecret } from '../../../../protocol/htlc/utils';
import type { AccountTxTarget } from './orderbook/queue';
import { applyCommittedLendingFollowup } from '../../../../books/lend/committed';
import { applyCommittedCreditRequestFollowup } from './credit-request';
import { collateralRequestedEvents, committedOutcomeEvents, receivedFrameEvents } from '../../processing/committed-outcomes';
import type { BookIntentSlotWriter } from '../../../books/book-intents';
import { hasInboundPayment, isForwardingPayment } from '../../../../books/pay/views';
import { htlcFinalizedEvent, htlcReceivedEvent } from './committed-htlc-followups';

const accountFollowupLog = createStructuredLogger('account.followup');

const applyCommittedHtlcResolveFollowup = (
  newState: EntityState,
  counterpartyId: string,
  accountTx: Extract<AccountTx, { type: 'htlc_resolve' }>,
  env: EntityRuntimeContext | undefined,
  candidateEffects: EntityCandidateEffect[],
  bookIntentSlot: BookIntentSlotWriter,
): void => {
  if (accountTx.data.outcome !== 'secret') return;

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
  const resolvesOutbound = route.outboundEntity?.toLowerCase() === normalizedCounterparty;
  if (!resolvesInbound && !resolvesOutbound) return;
  if (resolvesInbound) {
    bookIntentSlot.secretAcks?.confirm(counterpartyId, hashlock);
    candidateEffects.push(htlcReceivedEvent(env, newState, route, counterpartyId, hashlock, accountTx.data.lockId));
  }
  if (resolvesOutbound) {
    // Keep the route until the other leg commits or its dispute ends.
    if (!route.originated && hasInboundPayment(route)) {
      if (route.inboundSettled) {
        programPaymentTermination(newState, hashlock, bookIntentSlot);
      } else {
        const writable = bookIntentSlot.getPaybookEntryForWrite(newState, hashlock);
        if (!writable) throw new Error(`PAYBOOK_ENTRY_WRITE_MISSING:${hashlock}`);
        writable.outboundSettled = true;
      }
      return;
    }
    // Both self-cycle legs share the canonical hashlock. Only the committed
    // outbound leg authorizes origin finalization; inbound commits emit receive.
    if (route.hashlock === accountTx.data.lockId) {
      candidateEffects.push(htlcFinalizedEvent(env, newState, route, hashlock, accountTx.data.secret));
    }
  }
  if (route.originated && route.inboundEntity) {
    const writableRoute = bookIntentSlot.getPaybookEntryForWrite(newState, hashlock);
    if (!writableRoute) throw new Error(`PAYBOOK_ENTRY_WRITE_MISSING:${hashlock}`);
    if (resolvesInbound) writableRoute.inboundSettled = true;
    if (resolvesOutbound) writableRoute.outboundSettled = true;
    if (!writableRoute.inboundSettled || !writableRoute.outboundSettled) return;
  }
  if (resolvesInbound && isForwardingPayment(route) && !route.originated) {
    const outboundAccount = newState.accounts.get(route.outboundEntity);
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
  bookIntentSlot: BookIntentSlotWriter,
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
