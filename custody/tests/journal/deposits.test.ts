import { afterEach, beforeEach, expect, test } from 'bun:test';
import { RuntimeAdapterError } from '../../../core/node/api/runtime-adapter/errors';
import { applyJournalPage, JournalGate, journalHeight } from '../../journal';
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
  expect(store.incoming(user, 0)).toEqual([]);
  expect(audit()).toMatchObject({ heldDeposits: '5', deposits: '0', total: '0' });
  bridge.listing.change('USDC', { deposits: true }, because);
  page();
  page();
  expect(balance()).toBe(5_000_000n);
  expect(store.getRecentActivity(user, 10)[0]).toMatchObject({ credited: true });
  expect(store.incoming(user, 0)).toMatchObject([{ rail: 'account', creditSeq: 1 }]);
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

test('a receipt whose tag is not the one locked at the end of its note waits for the operator on this rail too', () => {
  // The signed on-chain rail refuses the same notes (attribution.test.ts). To pick one of two names is to guess an owner.
  const doubtful = [
    `uid:${user} | uid:${other}`,
    `Lunch uid:${user}`,
    `Lunch | uid:${user} thanks`,
    `Lunch | uid:${user}.b`,
    ` | uid:${user}`,
  ];
  page(...doubtful.map(note => receive(note)));
  const waiting = operate(bridge.rails, ['unmatched']) as { id: string; reason: string }[];
  expect(waiting.map(row => row.reason)).toEqual(doubtful.map(() => 'DEPOSIT_OWNER_MISSING'));
  expect([balance(), balance(other)]).toEqual([0n, 0n]);
  expect(audit()).toMatchObject({ unassignedDeposits: '25', deposits: '0' });
  for (const row of waiting) operate(bridge.rails, ['assign', row.id, user]);
  page();
  expect(balance()).toBe(25_000_000n);
  expect(audit()).toMatchObject({ unassignedDeposits: '0', deposits: '25', total: '25' });
  // Every note that a wallet writes for an invoice still finds its customer without a person.
  page(receive(`Coffee · INV-7 | uid:${user}`), receive('uid:' + user));
  expect(balance()).toBe(35_000_000n);
});

test('receipts too large for one message are read in smaller pages instead of stopping the service for good', () => {
  const gate = new JournalGate();
  // Anyone may send many small payments while this service is down. Here at most 40 frames fit into one message.
  const tooLarge = new RuntimeAdapterError('E_INTERNAL', 'runtime adapter response too large', true);
  const read = () => (gate.frames > 40 ? gate.failed(tooLarge) : gate.passed());
  const asked: number[] = [];
  for (let tries = 0; tries < 7; tries++) {
    asked.push(gate.frames);
    read();
  }
  expect(asked).toEqual([250, 125, 62, 31, 62, 31, 62]);
  for (let tries = 0; tries < 9; tries++) gate.failed(tooLarge);
  expect(gate.frames).toBe(1);
});

test('the Entity id is compared without regard to letter case', () => {
  const log = receive('uid:' + user);
  const receipts = [{ height: 1, timestamp: 9, logs: [log] }];
  applyJournalPage(store, '0x' + 'B'.repeat(64), { fromHeight: 1, toHeight: 1, returned: 1, receipts });
  expect(balance()).toBe(5_000_000n);
});

test('a receipt under the hash of our own withdrawal is no deposit, because its amount is our payment', () => {
  page(receive('uid:' + user));
  allow(store, user, 'XLN', payer);
  const description = 'custody-withdrawal:wd_mine_00001';
  const sent = store.reserveWithdrawal({
    id: 'wd_mine_00001',
    userId: user,
    tokenId: 1,
    amountMinor: 4_000_000n,
    requestedAmountMinor: 4_000_000n,
    feeMinor: 0n,
    targetEntityId: payer,
    description,
    routeJson: JSON.stringify([custody, payer]),
    commandId: 'custody:wd_mine_00001',
    createdAt: Date.now(),
  });
  store.setWithdrawalCommandSequence(sent.id, sent.commandId, 1);
  store.markWithdrawalSent({ id: sent.id, hashlock: '0xaa', routeJson: sent.routeJson!, updatedAt: 1 });
  // The payee knows the hash and sent one unit back under it. The Entity reports our own description and amount.
  page(receive(description, '4000000'), receive('uid:' + user, '1'));
  expect(operate(bridge.rails, ['unmatched'])).toEqual([]);
  expect(balance()).toBe(1_000_001n);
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
