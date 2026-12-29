import { hashHtlcSecret } from '../../../../protocol/htlc/utils';
import { rejectFailure } from '../../../../protocol/errors/failure-taxonomy';
import type { EntityInput, EntityState } from '../../../types';
import type { EntityTx } from '../../../../types/entity-tx';
import { prepareEntityTxState } from '../../../state-clone';
import { addMessage } from '../../../frame-events';
import { findAccountKey } from '../../account-key';
import type { AccountTxTarget } from '../account';
import {
  armPaymentSecretAckTimeout,
  paymentTimeoutHoldReason,
  persistVerifiedPaymentSecret,
} from '../../../../books/pay/lifecycle';
import { hasInboundPayment } from '../../../../books/pay/views';
import type { BookIntentSlotWriter } from '../../../books/book-intents';

type EntityTxOf<T extends EntityTx['type']> = Extract<EntityTx, { type: T }>;

type HtlcEntityTxResult = {
  newState: EntityState;
  outputs: EntityInput[];
  accountTxs: AccountTxTarget[];
};

const HEX_32_RE = /^0x[0-9a-fA-F]{64}$/;

const wakeLocalProposer = (state: EntityState, outputs: EntityInput[]): void => {
  const firstValidator = state.config.validators[0];
  if (firstValidator) outputs.push({ entityId: state.entityId, signerId: firstValidator, entityTxs: [] });
};

export const handleResolveHtlcLockEntityTx = (
  entityState: EntityState,
  entityTx: EntityTxOf<'resolveHtlcLock'>,
  mutableFrameState = false,
  bookIntentSlot?: BookIntentSlotWriter,
): HtlcEntityTxResult => {
  if (!bookIntentSlot) throw new Error('HTLC_RESOLVE_BOOK_INTENT_SLOT_REQUIRED');
  const { counterpartyEntityId, lockId } = entityTx.data;
  if (typeof counterpartyEntityId !== 'string' || counterpartyEntityId.trim().length === 0) {
    throw rejectFailure('HTLC_RESOLVE_ACCOUNT_MISSING', `HTLC_RESOLVE_ACCOUNT_MISSING:${String(counterpartyEntityId)}`);
  }
  if (typeof lockId !== 'string' || !HEX_32_RE.test(lockId)) {
    throw rejectFailure('HTLC_RESOLVE_LOCK_ID_INVALID', `HTLC_RESOLVE_LOCK_ID_INVALID:${String(lockId)}`);
  }
  if (typeof entityTx.data.secret !== 'string') {
    throw rejectFailure('HTLC_RESOLVE_SECRET_INVALID', 'HTLC_RESOLVE_SECRET_INVALID');
  }
  const secret = entityTx.data.secret.toLowerCase();
  const normalizedLockId = lockId.toLowerCase();
  const normalizedCounterparty = findAccountKey(entityState, counterpartyEntityId);
  if (!normalizedCounterparty) {
    throw rejectFailure('HTLC_RESOLVE_ACCOUNT_MISSING', `HTLC_RESOLVE_ACCOUNT_MISSING:${counterpartyEntityId}`);
  }
  let expectedHashlock: string;
  try {
    expectedHashlock = hashHtlcSecret(secret);
  } catch {
    throw rejectFailure('HTLC_RESOLVE_SECRET_INVALID', 'HTLC_RESOLVE_SECRET_INVALID');
  }
  const account = entityState.accounts.get(normalizedCounterparty);
  const lock = account?.state.locks?.get(normalizedLockId);
  if (!account || !lock) {
    throw rejectFailure('HTLC_RESOLVE_LOCK_MISSING', `HTLC_RESOLVE_LOCK_MISSING:${normalizedCounterparty}:${normalizedLockId}`);
  }
  if (lock.hashlock !== expectedHashlock) {
    throw rejectFailure('HTLC_RESOLVE_HASHLOCK_MISMATCH', `HTLC_RESOLVE_HASHLOCK_MISMATCH:${normalizedLockId}`);
  }

  const newState = prepareEntityTxState(entityState, mutableFrameState);
  const outputs: EntityInput[] = [];
  const accountTxs: AccountTxTarget[] = [];
  const localSentLock = lock.senderIsLeft === (account.state.leftEntity.toLowerCase() === entityState.entityId.toLowerCase());
  const existing = bookIntentSlot.getPaybookEntry(newState, lock.hashlock);
  const hadSecret = Boolean(existing?.secret);
  const hadAckPending = Boolean(existing?.secretAckPending);
  let entry: ReturnType<typeof persistVerifiedPaymentSecret>;
  try {
    entry = persistVerifiedPaymentSecret(newState, normalizedCounterparty, lock, secret, bookIntentSlot);
  } catch (error) {
    throw rejectFailure('PAYBOOK_RESOLVE_CONFLICT', error instanceof Error ? error.message : String(error));
  }
  if (!hadSecret && entry.pendingFee) {
    bookIntentSlot.addPaybookFees(newState, entry.pendingFee);
    delete entry.pendingFee;
  }
  if (!localSentLock) {
    if (!hadAckPending && !entry.inboundSettled) {
      armPaymentSecretAckTimeout(newState, entry);
    }
  } else if (
    hasInboundPayment(entry)
    && !entry.originated
    && !entry.inboundSettled
    && !hadSecret
    && entry.inboundEntity.toLowerCase() !== normalizedCounterparty.toLowerCase()
  ) {
    accountTxs.push({
      accountId: entry.inboundEntity,
      tx: {
        type: 'htlc_resolve',
        data: {
          lockId: entry.hashlock,
          outcome: 'secret',
          secret,
        },
      },
    });
    if (!hadAckPending) {
      armPaymentSecretAckTimeout(newState, entry);
    }
  }
  accountTxs.push({
    accountId: normalizedCounterparty,
    tx: {
      type: 'htlc_resolve',
      data: {
        lockId: normalizedLockId,
        outcome: 'secret',
        secret,
      },
    },
  });
  addMessage(newState, `🔓 HTLC resolve queued for ${normalizedCounterparty}`);
  wakeLocalProposer(entityState, outputs);
  return { newState, outputs, accountTxs };
};

export const handleProcessHtlcTimeoutsEntityTx = (
  entityState: EntityState,
  entityTx: EntityTxOf<'processHtlcTimeouts'>,
  mutableFrameState = false,
  bookIntentSlot?: BookIntentSlotWriter,
): HtlcEntityTxResult => {
  const rawExpired = entityTx.data.expiredLocks ?? [];
  if (!Array.isArray(rawExpired)) {
    throw rejectFailure('HTLC_TIMEOUT_ITEM_INVALID', 'HTLC_TIMEOUT_ITEM_INVALID:not_array');
  }
  const newState = prepareEntityTxState(entityState, mutableFrameState);
  const outputs: EntityInput[] = [];
  const accountTxs: AccountTxTarget[] = [];

  for (const item of rawExpired) {
    if (
      !item
      || typeof item !== 'object'
      || typeof item.accountId !== 'string'
      || item.accountId.trim().length === 0
      || typeof item.lockId !== 'string'
      || !HEX_32_RE.test(item.lockId)
    ) {
      throw rejectFailure('HTLC_TIMEOUT_ITEM_INVALID', 'HTLC_TIMEOUT_ITEM_INVALID');
    }
    const accountId = findAccountKey(newState, item.accountId) ?? item.accountId.trim().toLowerCase();
    const lockId = item.lockId.toLowerCase();
    if (paymentTimeoutHoldReason(newState, accountId, lockId, bookIntentSlot)) continue;
    accountTxs.push({
      accountId,
      tx: {
        type: 'htlc_resolve',
        data: { lockId, outcome: 'error' as const, reason: 'timeout' },
      },
    });
  }

  return { newState, outputs, accountTxs };
};
