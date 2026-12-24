import { deserializeTaggedJson } from '../core/protocol/serialization';
import { RuntimeAdapterError } from '../core/node/api/runtime-adapter/errors';
import { createStructuredLogger } from '../core/support/logger';
import type { DaemonFrameLog, DaemonFrameReceiptResponse } from './daemon-client';
import { XLN_ASSETS } from './bridge/markets';
import { customerOf } from './identity/customer-tag';
import type { CustodyStore } from './store';

const ENTITY_ID_PATTERN = /^0x[0-9a-f]{64}$/;
const HASHLOCK_PATTERN = /^0x[0-9a-f]{64}$/;
const WITHDRAWAL_DESCRIPTION_PREFIX = 'custody-withdrawal:';
const journalLog = createStructuredLogger('custody.journal');

const logData = (log: DaemonFrameLog): Record<string, unknown> =>
  log.data && typeof log.data === 'object' && !Array.isArray(log.data) ? log.data : {};

const text = (value: unknown): string => (typeof value === 'string' ? value : '');

const requiredString = (value: unknown, label: string): string => {
  const parsed = String(value ?? '').trim();
  if (!parsed) throw new Error(`CUSTODY_WITHDRAWAL_INITIATION_${label}_MISSING`);
  return parsed;
};

const parseWithdrawalId = (description: string): string | null => {
  if (!description.startsWith(WITHDRAWAL_DESCRIPTION_PREFIX)) return null;
  const firstSpace = description.indexOf(' ', WITHDRAWAL_DESCRIPTION_PREFIX.length);
  return description.slice(WITHDRAWAL_DESCRIPTION_PREFIX.length, firstSpace < 0 ? description.length : firstSpace);
};

const parseRoute = (value: unknown): string[] => {
  if (!Array.isArray(value) || value.length < 2) {
    throw new Error('CUSTODY_WITHDRAWAL_INITIATION_ROUTE_INVALID');
  }
  const route = value.map(entry => String(entry).trim().toLowerCase());
  if (route.some(entityId => !ENTITY_ID_PATTERN.test(entityId))) {
    throw new Error('CUSTODY_WITHDRAWAL_INITIATION_ROUTE_INVALID');
  }
  return route;
};

/**
 * Binds a durable locally-emitted HtlcInitiated event to its reserved custody
 * withdrawal. The journal must do this before terminal events are consumed:
 * the payment can finalize before the HTTP submit call receives its response.
 */
export const bindCustodyWithdrawalInitiation = (
  store: CustodyStore,
  custodyEntityId: string,
  log: DaemonFrameLog,
): void => {
  if (log.message !== 'HtlcInitiated') return;
  const data = logData(log);
  const entityId = requiredString(data['entityId'] ?? data['fromEntity'], 'ENTITY').toLowerCase();
  if (entityId !== custodyEntityId.toLowerCase()) return;

  // The Entity may also pay for other reasons; only a reservation in this ledger makes it a withdrawal.
  const description = text(data['description']);
  const withdrawalId = parseWithdrawalId(description);
  if (withdrawalId === null) return;

  const withdrawal = store.getWithdrawalById(withdrawalId);
  if (!withdrawal) {
    // Whoever may pay from this Entity can write any reference. Other users' events on the page must not wait for
    // it, yet money left without a ledger row, so the operator has to learn about it.
    const { tokenId, amount, hashlock, toEntity } = data;
    journalLog.error('withdrawal.unknown_payment', { description, tokenId, amount, hashlock, toEntity });
    return;
  }
  const targetEntityId = requiredString(data['toEntity'], 'TARGET').toLowerCase();
  const tokenId = Number(data['tokenId']);
  const amountMinor = BigInt(requiredString(data['amount'], 'AMOUNT'));
  const hashlock = requiredString(data['hashlock'], 'HASHLOCK').toLowerCase();
  const route = parseRoute(data['route']);
  const storedRoute = deserializeTaggedJson(withdrawal.routeJson ?? 'null');

  if (
    description !== withdrawal.description ||
    targetEntityId !== withdrawal.targetEntityId.toLowerCase() ||
    tokenId !== withdrawal.tokenId ||
    amountMinor !== withdrawal.requestedAmountMinor ||
    !HASHLOCK_PATTERN.test(hashlock) ||
    !Array.isArray(storedRoute) ||
    storedRoute.length !== route.length ||
    storedRoute.some((entry, index) => String(entry).toLowerCase() !== route[index])
  ) {
    throw new Error(`CUSTODY_WITHDRAWAL_INITIATION_MISMATCH:${withdrawalId}`);
  }

  store.markWithdrawalSent({
    id: withdrawalId,
    hashlock,
    routeJson: withdrawal.routeJson!,
    updatedAt: log.timestamp || Date.now(),
  });
  store.settleWithdrawalDebit(withdrawalId, BigInt(requiredString(data['senderAmount'], 'DEBIT')));
};

const depositUser = (store: CustodyStore, description: string, tokenId: number): string | null => {
  const userId = customerOf(description);
  return userId && store.userExists(userId) && XLN_ASSETS.some(asset => asset.tokenId === tokenId) ? userId : null;
};

const creditDeposit = (store: CustodyStore, height: number, log: DaemonFrameLog): void => {
  const data = logData(log);
  const description = text(data['description']);
  const tokenId = Number(data['tokenId'] || 0);
  const amountMinor = BigInt(text(data['amount']) || '0');
  const hashlock = text(data['hashlock']).toLowerCase();
  const fromEntityId = (text(data['inboundEntity']) || text(data['fromEntity'])).toLowerCase();
  const startedAtMs = Number(data['startedAtMs'] || 0);
  if (
    !Number.isSafeInteger(height) ||
    height <= 0 ||
    !Number.isSafeInteger(log.id) ||
    log.id < 0 ||
    !Number.isSafeInteger(log.timestamp) ||
    log.timestamp <= 0 ||
    tokenId <= 0 ||
    amountMinor <= 0n ||
    !hashlock ||
    !text(data['lockId']) ||
    !fromEntityId
  ) {
    throw new Error(`CUSTODY_DEPOSIT_EVENT_INVALID:height=${height}:log=${log.id}`);
  }
  // The payee of our own payment knows its hash and may send any amount back under it. The Entity then reports our
  // description and our amount, so this proves no deposit.
  if (store.getWithdrawalByHashlock(hashlock)?.description === description) {
    journalLog.error('deposit.own_payment_hash', { description, hashlock, fromEntityId, height });
    return;
  }
  store.creditDeposit({
    // Frame height + log id is the exact committed event identity. Hashlocks
    // may be intentionally reused by distinct valid payments.
    eventKey: `deposit:${height}:${log.id}`,
    userId: depositUser(store, description, tokenId),
    tokenId,
    amountMinor,
    description,
    fromEntityId,
    hashlock,
    frameHeight: height,
    createdAt: log.timestamp,
    startedAtMs: Number.isFinite(startedAtMs) && startedAtMs > 0 ? startedAtMs : null,
  });
};

const applyOutcome = (store: CustodyStore, custodyEntityId: string, height: number, log: DaemonFrameLog): void => {
  const data = logData(log);
  if (text(data['entityId']).toLowerCase() !== custodyEntityId.toLowerCase()) return;
  if (log.message === 'HtlcReceived') return creditDeposit(store, height, log);
  const hashlock = text(data['hashlock']).toLowerCase();
  if (!hashlock) return;
  const at = { hashlock, frameHeight: height, updatedAt: log.timestamp || Date.now() };
  if (log.message === 'HtlcFinalized') store.finalizeWithdrawalByHashlock(at);
  if (log.message === 'HtlcFailed') {
    store.failWithdrawalByHashlock({ ...at, error: text(data['reason']) || 'payment failed' });
  }
};

const MAX_PAGE_FRAMES = 250;

/**
 * Whether this ledger may take on new financial work. A daemon restored from a backup cannot show the frames before
 * its restore point, so receipts and payment results may be missing here. The cursor never jumps over them: new
 * work stops, with the reason for the operator, until a page that continues this ledger has been applied.
 */
export class JournalGate {
  stopped: string | null = 'CUSTODY_JOURNAL_NOT_READ_YET';
  /** Frames to ask for. Strangers' receipts can make a page too large for one message, and a smaller one fits. */
  frames = MAX_PAGE_FRAMES;
  passed(): void {
    this.stopped = null;
    this.frames = Math.min(MAX_PAGE_FRAMES, this.frames * 2);
  }
  failed(error: unknown): void {
    this.frames = Math.max(1, this.frames >> 1);
    // A lost connection or a busy daemon says nothing about the history. The next read decides.
    if (error instanceof RuntimeAdapterError && error.retryable) return;
    this.stopped = error instanceof Error ? error.message : String(error);
  }
}

/**
 * Asks the daemon about withdrawals whose command number is used up without a sign of their payment. A rejected
 * payment leaves no event. Once the daemon no longer holds it, and the journal has passed that height, it can
 * never start: then, and only then, does the money go back. Time alone proves nothing.
 */
export async function askAboutUnanswered(
  store: CustodyStore,
  ask: (description: string) => Promise<{ height: number; queued: boolean }>,
): Promise<void> {
  for (const { id, description } of store.listUnansweredWithdrawals()) {
    const { height, queued } = await ask(description);
    if (queued) continue;
    store.markWithdrawalAbsent(id, height);
    journalLog.warn('withdrawal.never_started', { id, height });
  }
}

const CURSOR = 'journal_cursor';
export const JOURNAL_EVENTS = ['HtlcInitiated', 'HtlcReceived', 'HtlcFinalized', 'HtlcFailed'];
export const journalHeight = (store: CustodyStore): number => store.getStateNumber(CURSOR, 0);

/**
 * Applies one page of committed daemon frames. Every balance change of the page
 * and the cursor behind it share one transaction, so a crash replays all or nothing.
 */
export const applyJournalPage = (
  store: CustodyStore,
  custodyEntityId: string,
  page: DaemonFrameReceiptResponse,
): void => {
  const apply = store.db.transaction(() => {
    store.bind('deposit_recipient', custodyEntityId.toLowerCase());
    if (page.fromHeight !== journalHeight(store) + 1) throw new Error('CUSTODY_JOURNAL_CURSOR_CHANGED');
    // A daemon behind our cursor was restored from an older copy or is the wrong one.
    if (page.toHeight < page.fromHeight - 1) {
      throw new Error(`CUSTODY_JOURNAL_REGRESSED:${page.fromHeight - 1}->${page.toHeight}`);
    }
    const logs = page.receipts.flatMap(({ height, logs }) => logs.map(log => ({ height, log })));
    // Bind every initiation before any outcome: a fast route may start and
    // finish inside one page, before the submit call has returned.
    for (const { log } of logs) bindCustodyWithdrawalInitiation(store, custodyEntityId, log);
    for (const { height, log } of logs) applyOutcome(store, custodyEntityId, height, log);
    store.refundAbsentWithdrawals(page.toHeight);
    store.creditWaitingDeposits();
    store.setStateNumber(CURSOR, page.toHeight);
  });
  apply.immediate();
};

/**
 * A copied ledger must come from the same moment as the copied store of its daemon. An earlier ledger still shows the
 * money of a later withdrawal as free, so the customer could take it twice. A later ledger waits for payments that
 * this daemon has never made. `logs` are the daemon's events after the ledger's cursor.
 */
export const assertLedgerFitsDaemon = (
  store: CustodyStore,
  daemonHeight: number,
  logs: readonly DaemonFrameLog[],
): void => {
  const cursor = journalHeight(store);
  if (cursor > daemonHeight) throw new Error(`CUSTODY_LEDGER_NEWER_THAN_DAEMON:${cursor}->${daemonHeight}`);
  for (const log of logs) {
    if (log.message !== 'HtlcInitiated') continue;
    const id = parseWithdrawalId(text(logData(log)['description']));
    if (id !== null && !store.getWithdrawalById(id)) throw new Error(`CUSTODY_LEDGER_OLDER_THAN_DAEMON:${id}`);
  }
};
