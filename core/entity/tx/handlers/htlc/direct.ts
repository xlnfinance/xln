import { hashHtlcSecret } from '../../../../protocol/htlc/utils';
import { queueAccountTx } from '../../processing/results';
import { addMessage } from '../../../frame-events';
import { findAccountKey } from '../../account-key';
import { persistVerifiedPaymentSecret, paymentTimeoutHoldReason } from '../../../../books/pay/lifecycle';
import type { EntityTxHandler } from '../../apply';

const HEX_32_RE = /^0x[0-9a-fA-F]{64}$/;

export const handleResolveHtlcLockEntityTx: EntityTxHandler<'resolveHtlcLock'> = (newState, { data }, _env, { bookIntentSlot }) => {
  const { counterpartyEntityId, lockId } = data;
  const secret = data.secret.toLowerCase();
  const normalizedCounterparty = findAccountKey(newState, counterpartyEntityId);
  if (!normalizedCounterparty) {
    throw new Error(`HTLC_RESOLVE_ACCOUNT_MISSING:${counterpartyEntityId}`);
  }
  if (!HEX_32_RE.test(lockId)) {
    throw new Error(`HTLC_RESOLVE_LOCK_ID_INVALID:${lockId}`);
  }
  let expectedHashlock: string;
  try {
    expectedHashlock = hashHtlcSecret(secret);
  } catch (error) {
    throw new Error('HTLC_RESOLVE_SECRET_INVALID', { cause: error });
  }
  const account = newState.accounts.get(normalizedCounterparty);
  const lock = account?.state.locks?.get(lockId);
  if (!lock) {
    throw new Error(`HTLC_RESOLVE_LOCK_MISSING:${normalizedCounterparty}:${lockId}`);
  }
  if (lock.hashlock !== expectedHashlock) {
    throw new Error(`HTLC_RESOLVE_HASHLOCK_MISMATCH:${lockId}`);
  }
  persistVerifiedPaymentSecret(newState, normalizedCounterparty, lock, secret, bookIntentSlot);
  addMessage(newState, `🔓 HTLC resolve queued for ${normalizedCounterparty}`);
  return queueAccountTx(newState, normalizedCounterparty, {
    type: 'htlc_resolve', data: { lockId, outcome: 'secret', secret },
  });
};

export const handleProcessHtlcTimeoutsEntityTx: EntityTxHandler<'processHtlcTimeouts'> = (newState, { data }, _env, { bookIntentSlot }) => {
  const accountTxs = (data.expiredLocks || [])
    .filter(({ accountId, lockId }) => !paymentTimeoutHoldReason(newState, accountId, lockId, bookIntentSlot))
    .map(({ accountId, lockId }) => ({
      accountId,
      tx: { type: 'htlc_resolve' as const, data: { lockId, outcome: 'error' as const, reason: 'timeout' } },
    }));
  return { newState, outputs: [], accountTxs };
};
