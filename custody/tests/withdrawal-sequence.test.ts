import { allow } from './fund-ledger';
import { afterEach, expect, test } from 'bun:test';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { RuntimeAdapterError } from '../../core/node/api/runtime-adapter/errors';
import { applyJournalPage, askAboutUnanswered, assertLedgerFitsDaemon, JournalGate, journalHeight } from '../journal';
import { Bridge } from '../bridge/bridge-api';
import type { DaemonFrameLog } from '../daemon-client';
import { reconcile } from '../reconcile';
import { CustodyStore } from '../store';

const stores = new Set<CustodyStore>();
const roots: string[] = [];
afterEach(() => {
  for (const store of stores) store.close();
  stores.clear();
  for (const root of roots.splice(0)) rmSync(root, { recursive: true, force: true });
});

function open(path: string) {
  const store = new CustodyStore(path);
  stores.add(store);
  return store;
}

function reserve(store: CustodyStore, id: string) {
  const target = '0x' + 'a'.repeat(64);
  store.createSession('owner-' + id, id);
  allow(store, id, 'XLN', target);
  store.creditDeposit({
    eventKey: 'deposit-' + id,
    userId: id,
    tokenId: 1,
    amountMinor: 100n,
    description: 'seed',
    fromEntityId: target,
    hashlock: '0x' + (id === 'a' || id === 'wd_first_0001' ? '1' : '2').repeat(64),
    frameHeight: 1,
    createdAt: 1,
  });
  return store.reserveWithdrawal({
    id,
    userId: id,
    tokenId: 1,
    amountMinor: 70n,
    requestedAmountMinor: 65n,
    feeMinor: 5n,
    targetEntityId: target,
    description: 'custody-withdrawal:' + id,
    routeJson: JSON.stringify(['0x' + 'b'.repeat(64), target]),
    commandId: 'custody:' + id,
    createdAt: 2,
  });
}

test('recovery retries the prepared withdrawal before another user, even with tied timestamps', () => {
  const root = mkdtempSync(join(tmpdir(), 'xln-withdrawal-lane-'));
  roots.push(root);
  const path = join(root, 'custody.sqlite');
  const writer = open(path);
  const first = reserve(writer, 'b');
  const next = reserve(writer, 'a');
  const other = open(path);
  // Another process passed its initial preflight before the first prepare.
  expect(other.getWithdrawalForSubmission(next.id)?.commandSequence).toBeNull();
  const prepared = writer.setWithdrawalCommandSequence(first.id, first.commandId, 7);
  for (const sequence of [7, 8]) {
    expect(() => other.setWithdrawalCommandSequence(next.id, next.commandId, sequence)).toThrow('PREPARED_PENDING');
  }
  writer.close();
  other.close();
  stores.clear();

  const store = open(path);
  expect(store.listSubmittingWithdrawals().map(w => w.id)).toEqual([first.id, next.id]);
  expect(() => store.getWithdrawalForSubmission(next.id)).toThrow('PREPARED_PENDING');
  expect(store.getWithdrawalById(next.id)?.commandSequence).toBeNull();
  expect(store.getWithdrawalForSubmission(first.id)).toEqual(prepared);
  expect(store.setWithdrawalCommandSequence(first.id, first.commandId, 7)).toEqual(prepared);
  expect(() => store.setWithdrawalCommandSequence(first.id, next.commandId, 7)).toThrow('COMMAND_ID_CONFLICT');
  expect(() => store.setWithdrawalCommandSequence(first.id, first.commandId, 8)).toThrow('SEQUENCE_CONFLICT');
  store.markWithdrawalSent({
    id: first.id,
    hashlock: '0x' + 'c'.repeat(64),
    routeJson: first.routeJson!,
    updatedAt: 3,
  });
  expect(store.getWithdrawalForSubmission(first.id)).toBeNull();
  expect(() => store.setWithdrawalCommandSequence(next.id, next.commandId, 7)).toThrow('SEQUENCE_CONFLICT');
  expect(store.setWithdrawalCommandSequence(next.id, next.commandId, 8).commandSequence).toBe(8);
  for (const user of [first.userId, next.userId]) expect(store.getBalanceAmount(user, 1)).toBe(30n);
});

const custody = '0x' + 'b'.repeat(64);
const started = (id: string, hashlock: string, logId: number): DaemonFrameLog => ({
  id: logId,
  timestamp: logId,
  level: 'info' as const,
  category: 'system' as const,
  message: 'HtlcInitiated',
  data: {
    entityId: custody,
    toEntity: '0x' + 'a'.repeat(64),
    tokenId: 1,
    amount: '65',
    senderAmount: '70',
    description: 'custody-withdrawal:' + id,
    route: [custody, '0x' + 'a'.repeat(64)],
    hashlock,
  },
});
const ended = (message: 'HtlcFinalized' | 'HtlcFailed', hashlock: string, logId: number): DaemonFrameLog => ({
  ...started('', hashlock, logId),
  message,
  data: { entityId: custody, hashlock },
});
const page = (store: CustodyStore, height: number, ...logs: DaemonFrameLog[]) =>
  applyJournalPage(store, custody, {
    fromHeight: journalHeight(store) + 1,
    toHeight: height,
    returned: logs.length,
    receipts: logs.map((log, index) => ({ height: journalHeight(store) + 1 + index, timestamp: 1, logs: [log] })),
  });
const audited = (store: CustodyStore) => {
  new Bridge(store, { mode: 'custody', dbPath: ':memory:', enabled: [] }, 'http://localhost/');
  return reconcile(store.db).ok;
};
const lockA = '0x' + '7'.repeat(64);
const lockB = '0x' + '8'.repeat(64);
const [A, B] = ['wd_first_0001', 'wd_second_0001'];

/** A daemon that holds the payments listed in `queued` at this height, and is asked about nothing else. */
const daemonAt =
  (height: number, ...queued: string[]) =>
  async (description: string) => ({ height, queued: queued.some(id => description.includes(id)) });

test('the last withdrawal of a quiet service is refunded once the daemon proves that its payment cannot start', async () => {
  const store = open(':memory:');
  const only = reserve(store, A);
  store.setWithdrawalCommandSequence(only.id, only.commandId, 3);
  await askAboutUnanswered(store, () => Promise.reject(new Error('a command without an answer is not asked about')));
  store.failWithdrawalById({ id: only.id, restoreBalance: false, updatedAt: 3, error: 'rejected' });
  const balance = () => store.getBalanceAmount(only.userId, 1);
  await askAboutUnanswered(store, daemonAt(7, A));
  page(store, 20);
  // Still queued there, whatever the time or the height: both could pay.
  expect(balance()).toBe(30n);
  await askAboutUnanswered(store, daemonAt(25));
  page(store, 24);
  expect(balance()).toBe(30n);
  page(store, 25);
  page(store, 25);
  expect(balance()).toBe(100n);
  expect(audited(store)).toBe(true);
});

test('a payment that started before the daemon was asked is never refunded', async () => {
  const store = open(':memory:');
  const first = reserve(store, A);
  store.setWithdrawalCommandSequence(first.id, first.commandId, 3);
  store.failWithdrawalById({ id: first.id, restoreBalance: false, updatedAt: 3, error: 'no reply' });
  await askAboutUnanswered(store, daemonAt(10));
  page(store, 10, started(A, lockA, 1));
  expect(store.getBalanceAmount(first.userId, 1)).toBe(30n);
  expect(store.getWithdrawalById(first.id)?.status).toBe('sent');
  page(store, 11, ended('HtlcFailed', lockA, 2));
  expect(store.getBalanceAmount(first.userId, 1)).toBe(100n);
  expect(audited(store)).toBe(true);
});

test('a rejected command gives its number to the next withdrawal and is refunded by its own answer', async () => {
  const store = open(':memory:');
  const first = reserve(store, A);
  const next = reserve(store, B);
  store.setWithdrawalCommandSequence(first.id, first.commandId, 3);
  store.failWithdrawalById({ id: first.id, restoreBalance: false, updatedAt: 3, error: 'rejected' });
  expect(() => store.setWithdrawalCommandSequence(next.id, next.commandId, 2)).toThrow('SEQUENCE_CONFLICT');
  expect(store.setWithdrawalCommandSequence(next.id, next.commandId, 3).commandSequence).toBe(3);
  page(store, 10, started(B, lockB, 1));
  // Another payment under the same number says nothing about this one.
  expect(store.getBalanceAmount(first.userId, 1)).toBe(30n);
  await askAboutUnanswered(store, daemonAt(10));
  page(store, 10);
  expect(store.getBalanceAmount(first.userId, 1)).toBe(100n);
  expect(store.getBalanceAmount(next.userId, 1)).toBe(30n);
  expect(audited(store)).toBe(true);
  // The refund happens once, and the refunded payment can never start afterwards.
  page(store, 15);
  expect(store.getBalanceAmount(first.userId, 1)).toBe(100n);
  expect(() => page(store, 20, started(A, lockA, 2))).toThrow('TERMINAL_CONFLICT');
  expect(journalHeight(store)).toBe(15);
});

test('a command that started after it was set aside keeps its number, and the one sent in its place is refunded', async () => {
  const store = open(':memory:');
  const first = reserve(store, A);
  const next = reserve(store, B);
  store.setWithdrawalCommandSequence(first.id, first.commandId, 3);
  store.failWithdrawalById({ id: first.id, restoreBalance: false, updatedAt: 3, error: 'no reply' });
  store.setWithdrawalCommandSequence(next.id, next.commandId, 3);
  page(store, 10, started(A, lockA, 1));
  expect(store.getWithdrawalById(first.id)?.status).toBe('sent');
  store.failWithdrawalById({ id: next.id, restoreBalance: false, updatedAt: 4, error: 'number taken' });
  await askAboutUnanswered(store, daemonAt(11));
  page(store, 11);
  expect(store.getBalanceAmount(first.userId, 1)).toBe(30n);
  expect(store.getBalanceAmount(next.userId, 1)).toBe(100n);
  expect(audited(store)).toBe(true);
});

test('a journal page is applied whole or not at all', () => {
  const store = open(':memory:');
  const first = reserve(store, A);
  const next = reserve(store, B);
  store.setWithdrawalCommandSequence(first.id, first.commandId, 1);
  const before = store.getBalanceAmount(first.userId, 1);
  const bad = { ...started(B, lockB, 3), data: { ...started(B, lockB, 3).data!, amount: '66' } };
  expect(() => page(store, 10, started(A, lockA, 1), ended('HtlcFailed', lockA, 2), bad)).toThrow(
    'INITIATION_MISMATCH',
  );
  expect(store.getWithdrawalById(first.id)?.status).toBe('submitting');
  expect(store.getBalanceAmount(first.userId, 1)).toBe(before);
  expect(journalHeight(store)).toBe(0);
  page(store, 10, started(A, lockA, 1), ended('HtlcFailed', lockA, 2));
  expect(store.getBalanceAmount(first.userId, 1)).toBe(100n);
  expect(store.getWithdrawalById(next.id)?.status).toBe('submitting');
});

test('a cheaper route returns the difference, and a foreign payment of the same Entity blocks nothing', () => {
  const store = open(':memory:');
  const first = reserve(store, A);
  store.setWithdrawalCommandSequence(first.id, first.commandId, 1);
  const { description: _, ...foreign } = started('', lockB, 1).data!;
  const cheaper = { ...started(A, lockA, 2), data: { ...started(A, lockA, 2).data!, senderAmount: '67' } };
  // Our own prefix proves nothing either: whoever pays from this Entity writes the reference.
  const forged = ['', 'x', 'wd_never_reserved'].map((id, index) => started(id, lockB, 3 + index));
  page(store, 10, { ...started('', lockB, 1), data: foreign }, ...forged, cheaper);
  expect(store.getBalanceAmount(first.userId, 1)).toBe(33n);
  expect(store.getWithdrawalById(first.id)).toMatchObject({ amountMinor: 67n, feeMinor: 2n, status: 'sent' });
  expect(audited(store)).toBe(true);
  page(store, 11, ended('HtlcFailed', lockA, 3));
  expect(store.getBalanceAmount(first.userId, 1)).toBe(100n);
  expect(audited(store)).toBe(true);
});

test('a ledger never follows the journal of another Entity', () => {
  const store = open(':memory:');
  store.bind('custody_entity', 'testnet:' + custody);
  store.bind('custody_entity', 'testnet:' + custody);
  expect(() => store.bind('custody_entity', 'testnet:0x' + 'c'.repeat(64))).toThrow('LEDGER_BOUND_ELSEWHERE');
});

test('a payment cannot be both refunded and paid', () => {
  const store = open(':memory:');
  const first = reserve(store, A);
  store.setWithdrawalCommandSequence(first.id, first.commandId, 1);
  page(store, 10, started(A, lockA, 1), ended('HtlcFailed', lockA, 2));
  expect(() => page(store, 20, ended('HtlcFinalized', lockA, 3))).toThrow('failed->finalized');
  expect(journalHeight(store)).toBe(10);
});

test('a gap in the history stops new work until a page continues the ledger, a lost connection does not', () => {
  const store = open(':memory:');
  const gate = new JournalGate();
  const read = (action: () => void) => {
    try {
      action();
      gate.passed();
    } catch (error) {
      gate.failed(error);
    }
    return gate.stopped;
  };
  const refuse = (error: Error) => () => {
    throw error;
  };
  expect(gate.stopped).toBe('CUSTODY_JOURNAL_NOT_READ_YET');
  expect(read(() => page(store, 500))).toBeNull();
  expect(read(refuse(new RuntimeAdapterError('E_INTERNAL', 'socket closed', true)))).toBeNull();
  // What the daemon answers after its Runtime was recovered at height 600: the frames before it are gone.
  const gap = new RuntimeAdapterError('E_INTERNAL', 'RUNTIME_ACTIVITY_VIEW_UNAVAILABLE:height=501:through=501');
  expect(read(refuse(gap))).toContain('VIEW_UNAVAILABLE');
  // Neither an outage nor a page that skips the gap reopens the service, and the cursor stays.
  expect(read(refuse(new RuntimeAdapterError('E_INTERNAL', 'socket closed', true)))).toContain('VIEW_UNAVAILABLE');
  const skipping = { fromHeight: 600, toHeight: 610, returned: 0, receipts: [] };
  expect(read(() => applyJournalPage(store, custody, skipping))).toBe('CUSTODY_JOURNAL_CURSOR_CHANGED');
  expect(journalHeight(store)).toBe(500);
  expect(read(() => page(store, 501))).toBeNull();
});

test('a daemon restored from an older copy stops the journal instead of rewinding it', () => {
  const store = open(':memory:');
  page(store, 500);
  expect(() => page(store, 0)).toThrow('JOURNAL_REGRESSED');
  expect(journalHeight(store)).toBe(500);
  page(store, 500);
  expect(journalHeight(store)).toBe(500);
});

test('a restored ledger is refused unless it comes from the same moment as its daemon', () => {
  const store = open(':memory:');
  reserve(store, A);
  page(store, 10);
  // The service had not read the last frames yet. It knows the withdrawal and reads them after the restore.
  expect(() => assertLedgerFitsDaemon(store, 12, [started(A, lockA, 1)])).not.toThrow();
  // The daemon has paid a withdrawal that this earlier ledger still shows as free money.
  expect(() => assertLedgerFitsDaemon(store, 12, [started(B, lockB, 1)])).toThrow('CUSTODY_LEDGER_OLDER_THAN_DAEMON:' + B);
  expect(() => assertLedgerFitsDaemon(store, 9, [])).toThrow('CUSTODY_LEDGER_NEWER_THAN_DAEMON:10->9');
});
