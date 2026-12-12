import { afterEach, expect, test } from 'bun:test';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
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
  store.creditDeposit({
    eventKey: 'deposit-' + id,
    userId: id,
    tokenId: 1,
    amountMinor: 100n,
    description: 'seed',
    fromEntityId: target,
    hashlock: '0x' + (id === 'a' ? '1' : '2').repeat(64),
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

test('an unresolved rejection retains both its reserve and its command number', () => {
  const store = open(':memory:');
  const first = reserve(store, 'a');
  const next = reserve(store, 'b');
  store.setWithdrawalCommandSequence(first.id, first.commandId, 3);
  store.failWithdrawalById({ id: first.id, restoreBalance: false, updatedAt: 3, error: 'review' });
  for (const stale of [2, 3]) {
    expect(() => store.setWithdrawalCommandSequence(next.id, next.commandId, stale)).toThrow('SEQUENCE_CONFLICT');
  }
  expect(store.getWithdrawalById(next.id)?.commandSequence).toBeNull();
  expect(store.getBalanceAmount(first.userId, 1)).toBe(30n);
  expect(store.setWithdrawalCommandSequence(next.id, next.commandId, 4).commandSequence).toBe(4);
});
