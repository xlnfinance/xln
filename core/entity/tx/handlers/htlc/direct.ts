import { hashHtlcSecret } from '../../../../protocol/htlc/utils';
import type { EntityInput, EntityState } from '../../../types';
import type { EntityTx } from '../../../../types/entity-tx';
import { prepareEntityTxState } from '../../../state-clone';
import { addMessage } from '../../../frame-events';
import { findAccountKey } from '../../account-key';
import type { AccountTxTarget } from '../account';
import { persistVerifiedPaymentSecret, inboundPaymentTimeoutError } from '../../../../books/pay/lifecycle';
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
  const secret = entityTx.data.secret.toLowerCase();
  const normalizedCounterparty = findAccountKey(entityState, counterpartyEntityId);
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
  const account = entityState.accounts.get(normalizedCounterparty);
  const lock = account?.state.locks?.get(lockId);
  if (!lock) {
    throw new Error(`HTLC_RESOLVE_LOCK_MISSING:${normalizedCounterparty}:${lockId}`);
  }
  if (lock.hashlock !== expectedHashlock) {
    throw new Error(`HTLC_RESOLVE_HASHLOCK_MISMATCH:${lockId}`);
  }

  const newState = prepareEntityTxState(entityState, mutableFrameState);
  const outputs: EntityInput[] = [];
  const accountTxs: AccountTxTarget[] = [];
  persistVerifiedPaymentSecret(newState, normalizedCounterparty, lock, secret, bookIntentSlot);
  accountTxs.push({
    accountId: normalizedCounterparty,
    tx: {
      type: 'htlc_resolve',
      data: {
        lockId,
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
  const newState = prepareEntityTxState(entityState, mutableFrameState);
  const outputs: EntityInput[] = [];
  const accountTxs: AccountTxTarget[] = [];

  for (const { accountId, lockId } of entityTx.data.expiredLocks || []) {
    if (inboundPaymentTimeoutError(newState, accountId, lockId, bookIntentSlot)) continue;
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
