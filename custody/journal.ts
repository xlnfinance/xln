import { deserializeTaggedJson } from '../core/protocol/serialization';
import type { DaemonFrameLog, DaemonFrameReceiptResponse } from './daemon-client';
import { XLN_ASSETS } from './bridge/markets';
import type { CustodyStore } from './store';

const ENTITY_ID_PATTERN = /^0x[0-9a-f]{64}$/;
const HASHLOCK_PATTERN = /^0x[0-9a-f]{64}$/;
const WITHDRAWAL_DESCRIPTION_PREFIX = 'custody-withdrawal:';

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
  const id = description.slice(WITHDRAWAL_DESCRIPTION_PREFIX.length, firstSpace < 0 ? description.length : firstSpace);
  if (!/^wd_[a-z0-9_]{8,64}$/i.test(id)) {
    throw new Error('CUSTODY_WITHDRAWAL_INITIATION_ID_INVALID');
  }
  return id;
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
 * Returns the withdrawal's command number, or null when the event is not ours.
 */
export const bindCustodyWithdrawalInitiation = (
  store: CustodyStore,
  custodyEntityId: string,
  log: DaemonFrameLog,
): number | null => {
  if (log.message !== 'HtlcInitiated') return null;
  const data = logData(log);
  const entityId = requiredString(data['entityId'] ?? data['fromEntity'], 'ENTITY').toLowerCase();
  if (entityId !== custodyEntityId.toLowerCase()) return null;

  // The Entity may also pay for other reasons; only our own reference makes it a withdrawal.
  const description = text(data['description']);
  const withdrawalId = parseWithdrawalId(description);
  if (!withdrawalId) return null;

  const withdrawal = store.getWithdrawalById(withdrawalId);
  if (!withdrawal) throw new Error(`CUSTODY_WITHDRAWAL_INITIATION_UNKNOWN:${withdrawalId}`);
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
  return withdrawal.commandSequence;
};

const depositUser = (store: CustodyStore, description: string, tokenId: number): string | null => {
  const userId = /(?:^|[ |])uid:([\w-]+)/.exec(description)?.[1];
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
  if (text(data['entityId']).toLowerCase() !== custodyEntityId) return;
  if (log.message === 'HtlcReceived') return creditDeposit(store, height, log);
  const hashlock = text(data['hashlock']).toLowerCase();
  if (!hashlock) return;
  const at = { hashlock, frameHeight: height, updatedAt: log.timestamp || Date.now() };
  if (log.message === 'HtlcFinalized') store.finalizeWithdrawalByHashlock(at);
  if (log.message === 'HtlcFailed') {
    store.failWithdrawalByHashlock({ ...at, error: text(data['reason']) || 'payment failed' });
  }
};

const CURSOR = 'journal_cursor';
const STARTED = 'journal_started_command';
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
    if (page.fromHeight !== journalHeight(store) + 1) throw new Error('CUSTODY_JOURNAL_CURSOR_CHANGED');
    // A daemon behind our cursor was restored from an older copy or is the wrong one.
    if (page.toHeight < page.fromHeight - 1) {
      throw new Error(`CUSTODY_JOURNAL_REGRESSED:${page.fromHeight - 1}->${page.toHeight}`);
    }
    const logs = page.receipts.flatMap(({ height, logs }) => logs.map(log => ({ height, log })));
    let started = store.getStateNumber(STARTED, 0);
    // Bind every initiation before any outcome: a fast route may start and
    // finish inside one page, before the submit call has returned.
    for (const { log } of logs) {
      started = Math.max(started, bindCustodyWithdrawalInitiation(store, custodyEntityId, log) ?? 0);
    }
    for (const { height, log } of logs) applyOutcome(store, custodyEntityId, height, log);
    store.refundSkippedWithdrawals(started);
    store.setStateNumber(STARTED, started);
    store.setStateNumber(CURSOR, page.toHeight);
  });
  apply.immediate();
};
