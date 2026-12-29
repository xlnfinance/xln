import { hashHtlcSecret } from '../../../../protocol/htlc/utils';
import { refuse } from '../../processing/failures';
import { wakeLocalProposer } from '../../processing/results';
import { addMessage } from '../../../frame-events';
import { findAccountKey } from '../../account-key';
import { createAccountSlots } from '../../../../account/input/mempool';
import {
  armPaymentSecretAckTimeout,
  paymentSecretConflict,
  paymentTimeoutHoldReason,
  persistVerifiedPaymentSecret,
} from '../../../../books/pay/lifecycle';
import { hasInboundPayment } from '../../../../books/pay/views';
import { htlcSecret } from '../account/committed-htlc-followups';
import type { AccountTxTarget } from '../account/orderbook/queue';
import type { EntityTxHandler } from '../../apply';

const HEX_32_RE = /^0x[0-9a-fA-F]{64}$/;

export const handleResolveHtlcLockEntityTx: EntityTxHandler<'resolveHtlcLock'> = (newState, { data }, _env, { bookIntentSlot }) => {
  const { counterpartyEntityId, lockId } = data;
  if (typeof counterpartyEntityId !== 'string' || !counterpartyEntityId.trim()) {
    throw refuse('HTLC_RESOLVE_ACCOUNT_MISSING', counterpartyEntityId);
  }
  if (typeof lockId !== 'string' || !HEX_32_RE.test(lockId)) throw refuse('HTLC_RESOLVE_LOCK_ID_INVALID', lockId);
  if (typeof data.secret !== 'string') throw refuse('HTLC_RESOLVE_SECRET_INVALID');
  const secret = data.secret.toLowerCase();
  const id = lockId.toLowerCase();
  const peer = findAccountKey(newState, counterpartyEntityId);
  if (!peer) throw refuse('HTLC_RESOLVE_ACCOUNT_MISSING', counterpartyEntityId);
  let expectedHashlock: string;
  try {
    expectedHashlock = hashHtlcSecret(secret);
  } catch {
    throw refuse('HTLC_RESOLVE_SECRET_INVALID');
  }
  const account = newState.accounts.get(peer);
  const lock = account?.state.locks.get(id);
  if (!account || !lock) throw refuse('HTLC_RESOLVE_LOCK_MISSING', peer, id);
  if (lock.hashlock !== expectedHashlock) throw refuse('HTLC_RESOLVE_HASHLOCK_MISMATCH', id);

  const sent = lock.senderIsLeft === (account.state.leftEntity.toLowerCase() === newState.entityId.toLowerCase());
  const existing = bookIntentSlot.getPaybookEntry(newState, lock.hashlock);
  const hadSecret = Boolean(existing?.secret);
  const conflict = existing && paymentSecretConflict(existing, peer, lock, secret, sent);
  if (conflict) throw refuse('PAYBOOK_RESOLVE_CONFLICT', conflict);
  const entry = persistVerifiedPaymentSecret(newState, peer, lock, secret, bookIntentSlot);
  const accountTxs: AccountTxTarget[] = [];
  if (hasInboundPayment(entry) && !entry.inboundSettled) {
    const propagate = sent && !entry.originated && !hadSecret && entry.inboundEntity.toLowerCase() !== peer.toLowerCase();
    if (propagate) accountTxs.push(htlcSecret(entry.inboundEntity, entry.hashlock, secret));
    if ((!sent || propagate) && !entry.secretAckPending) armPaymentSecretAckTimeout(newState, entry);
  }
  accountTxs.push(htlcSecret(peer, id, secret));
  addMessage(newState, `🔓 HTLC resolve queued for ${peer}`);
  return { newState, outputs: wakeLocalProposer(newState), accountTxs };
};

export const handleProcessHtlcTimeoutsEntityTx: EntityTxHandler<'processHtlcTimeouts'> = (newState, { data }, env, { bookIntentSlot }) => {
  const expired = data.expiredLocks ?? [];
  if (!Array.isArray(expired)) throw refuse('HTLC_TIMEOUT_ITEM_INVALID', 'not_array');
  const accountTxs: AccountTxTarget[] = [];
  const takeSlot = createAccountSlots(newState.accounts, env.accountAuthorityEntityStage, []);
  for (const item of expired) {
    if (!item || typeof item.accountId !== 'string' || !item.accountId.trim()
      || typeof item.lockId !== 'string' || !HEX_32_RE.test(item.lockId)) {
      throw refuse('HTLC_TIMEOUT_ITEM_INVALID');
    }
    const accountId = findAccountKey(newState, item.accountId) ?? item.accountId.trim().toLowerCase();
    const lockId = item.lockId.toLowerCase();
    if (paymentTimeoutHoldReason(newState, accountId, lockId, bookIntentSlot) || !takeSlot(accountId)) continue;
    accountTxs.push({ accountId, tx: { type: 'htlc_resolve', data: { lockId, outcome: 'error', reason: 'timeout' } } });
  }
  return { newState, outputs: [], accountTxs };
};
