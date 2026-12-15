import { afterEach, beforeEach, expect, test } from 'bun:test';
import { applyJournalPage, journalHeight } from '../../journal';
import { Bridge } from '../../bridge/bridge-api';
import type { DaemonFrameLog } from '../../daemon-client';
import { operate } from '../../operator';
import { reconcile } from '../../reconcile';
import { CustodyStore } from '../../store';
import { allow } from '../fund-ledger';

const custody = '0x' + 'b'.repeat(64);
const payer = '0x' + 'a'.repeat(64);
const because = { actor: 'operator', note: 'incident' };
let store: CustodyStore, bridge: Bridge, user: string, other: string;
beforeEach(() => {
  store = new CustodyStore(':memory:');
  bridge = new Bridge(store, { mode: 'custody', dbPath: ':memory:', enabled: [] }, 'http://localhost/');
  user = store.openWalletSession('0x' + '51'.repeat(20), 'one').userId;
  other = store.openWalletSession('0x' + '52'.repeat(20), 'two').userId;
});
afterEach(() => store.close());

/** One committed receipt of the custody Entity per log, in its own frame. */
const receive = (description: string, amount = '5000000', tokenId = 1): DaemonFrameLog => ({
  id: 0,
  timestamp: 9,
  level: 'info',
  category: 'system',
  message: 'HtlcReceived',
  data: { entityId: custody, description, tokenId, amount, hashlock: '0xaa', lockId: '0xaa', fromEntity: payer },
});
const page = (...logs: DaemonFrameLog[]) => {
  const fromHeight = journalHeight(store) + 1;
  const receipts = logs.map((log, index) => ({ height: fromHeight + index, timestamp: 9, logs: [log] }));
  const toHeight = fromHeight + logs.length;
  applyJournalPage(store, custody, { fromHeight, toHeight, returned: logs.length, receipts });
};
const balance = (owner = user) => store.getBalanceAmount(owner, 1);
const audit = () => reconcile(store.db).assets['USDC'];

test('a deposit received during a pause is kept and credited once when the pause ends', () => {
  bridge.listing.change('USDC', { deposits: false }, because);
  page(receive('uid:' + user));
  page();
  expect(balance()).toBe(0n);
  expect(store.getRecentActivity(user, 10)[0]).toMatchObject({ kind: 'deposit', credited: false });
  expect(audit()).toMatchObject({ heldDeposits: '5', deposits: '0', total: '0' });
  bridge.listing.change('USDC', { deposits: true }, because);
  page();
  page();
  expect(balance()).toBe(5_000_000n);
  expect(store.getRecentActivity(user, 10)[0]).toMatchObject({ credited: true });
  expect(audit()).toMatchObject({ heldDeposits: '0', deposits: '5', total: '5' });
});

test('a deposit below the minimum waits, compared as a number and not as text', () => {
  bridge.listing.change('USDC', { minDeposit: '10' }, because);
  page(receive('uid:' + user, '9999999'), receive('uid:' + user, '10000000'), receive('uid:' + user, '90000000000'));
  expect(balance()).toBe(90_010_000_000n);
  expect(audit()).toMatchObject({ heldDeposits: '9.999999' });
  bridge.listing.change('USDC', { minDeposit: '9' }, because);
  page();
  expect(balance()).toBe(90_019_999_999n);
});

test('the operator gives a receipt without a user to its owner exactly once', () => {
  page(receive('no reference'), receive('uid:usr_unknown'), receive('uid:' + user, '7', 99));
  const waiting = () => operate(bridge.rails, ['unmatched']) as { id: string; reason: string }[];
  expect(waiting().map(row => row.reason)).toEqual(Array(3).fill('DEPOSIT_OWNER_MISSING'));
  expect(audit()).toMatchObject({ unassignedDeposits: '10', deposits: '0', total: '0' });
  expect(reconcile(store.db)).toMatchObject({ ok: true, unsupportedDeposits: 1 });
  const [first, second, unlisted] = waiting();
  const assign = (id: string, owner: string) => operate(bridge.rails, ['assign', id, owner]);
  expect(() => assign(first!.id, 'nobody')).toThrow('UNKNOWN_OWNER');
  expect(() => assign('deposit:999:0', user)).toThrow('UNKNOWN_DEPOSIT');
  expect(() => assign(unlisted!.id, user)).toThrow('INVALID_XLN_ASSET');
  assign(first!.id, user);
  for (const owner of [user, other]) expect(() => assign(first!.id, owner)).toThrow('UNKNOWN_DEPOSIT');
  expect([balance(), balance(other)]).toEqual([5_000_000n, 0n]);
  expect(waiting().map(row => row.id)).toEqual([second!.id, unlisted!.id]);
  expect(audit()).toMatchObject({ unassignedDeposits: '5', deposits: '5', total: '5' });
  // A pause holds an assigned deposit like any other.
  bridge.listing.change('USDC', { deposits: false }, because);
  assign(second!.id, other);
  expect(balance(other)).toBe(0n);
  bridge.listing.change('USDC', { deposits: true }, because);
  page();
  expect(balance(other)).toBe(5_000_000n);
});

test('a withdrawal pause holds at the reservation and at the first send, and a sent one is followed', () => {
  page(receive('uid:' + user));
  allow(store, user, 'XLN', payer);
  const reserve = (id: string) =>
    store.reserveWithdrawal({
      id,
      userId: user,
      tokenId: 1,
      amountMinor: 1_000_000n,
      requestedAmountMinor: 1_000_000n,
      feeMinor: 0n,
      targetEntityId: payer,
      description: 'custody-withdrawal:' + id,
      routeJson: JSON.stringify([custody, payer]),
      commandId: 'custody:' + id,
      createdAt: Date.now(),
    });
  const sent = reserve('wd_sent_00001');
  store.setWithdrawalCommandSequence(sent.id, sent.commandId, 1);
  const waiting = reserve('wd_wait_00001');
  // The route was quoted and the daemon was asked before the pause. Both writes come after it.
  bridge.listing.change('USDC', { withdrawals: false }, because);
  expect(() => reserve('wd_late_00001')).toThrow('WITHDRAWALS_PAUSED');
  expect(() => store.setWithdrawalCommandSequence(waiting.id, waiting.commandId, 2)).toThrow('WITHDRAWALS_PAUSED');
  expect(balance()).toBe(3_000_000n);
  expect(store.getWithdrawalForSubmission(sent.id)?.commandSequence).toBe(1);
  store.markWithdrawalSent({ id: sent.id, hashlock: '0xcc', routeJson: sent.routeJson!, updatedAt: 1 });
  store.finalizeWithdrawalByHashlock({ hashlock: '0xcc', frameHeight: 5, updatedAt: 1 });
  expect(store.getWithdrawalById(sent.id)?.status).toBe('finalized');
  bridge.listing.change('USDC', { withdrawals: true }, because);
  expect(store.setWithdrawalCommandSequence(waiting.id, waiting.commandId, 2).commandSequence).toBe(2);
});
