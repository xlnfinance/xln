import { fundLedger } from './fund-ledger';
import { reconcile } from '../reconcile';
import { test, expect, afterEach } from 'bun:test';
import { CustodyStore } from '../store';
import { Bridge } from '../bridge/bridge-api';
import { Delivery, settleDemo } from '../bridge/delivery';

const stores: CustodyStore[] = [];
afterEach(() => {
  for (const s of stores.splice(0)) s.close();
});
function env() {
  const store = new CustodyStore(':memory:');
  stores.push(store);
  const bridge = new Bridge(store, { mode: 'simulation', dbPath: ':memory:', enabled: ['BTC'] }, 'http://localhost/');
  const target = '0x' + 'a'.repeat(64);
  const user = store.openWalletSession('0x' + 'b'.repeat(40), 'u', target);
  const provider = store.openWalletSession('0x' + 'c'.repeat(40), 'p').userId;
  const entity = '0x' + 'd'.repeat(64);
  const delivery = new Delivery(
    store,
    bridge,
    {
      async findRoutes({ amount }) {
        return {
          routes: [
            {
              path: [entity, target],
              hops: [],
              totalFee: '100',
              senderAmount: String(BigInt(amount) + 100n),
              recipientAmount: amount,
              probability: 1,
            },
          ],
        };
      },
    },
    entity,
    true,
  );
  const bid = (id: string, price: string, amount = '0.0001') =>
    bridge.exchange.place(provider, {
      clientOrderId: id,
      amount,
      price,
      market: 'BTC-USDC',
      side: 'buy',
      postOnly: true,
      timeInForce: 'GTC',
    });
  fundLedger(store, provider, 1, 20000000n);
  fundLedger(store, user.userId, 10001, 20000n);
  return { store, bridge, user, provider, delivery, bid };
}
const input = { source: 'BTC', asset: 'USDC', amount: '0.0002' };
test('delivery uses actual sell proceeds exactly once and keeps price improvement', async () => {
  const { store, bridge, user, delivery, bid, provider } = env();
  const first = bid('1', '50000');
  bid('2', '49000');
  const q = await delivery.quote(user, input);
  expect(q).toMatchObject({ gross: '9.9', tradeFee: '0.0099', routeFee: '0.0001', net: '9.89' });
  bridge.exchange.cancel(provider, first.id);
  bid('3', '51000');
  const result = delivery.confirm(user, q.id);
  expect(result.status).toBe('submitting');
  expect(delivery.confirm(user, q.id)).toEqual(result);
  expect(store.getBalanceAmount(user.userId, 1)).toBe(99900n);
  expect(store.getBalanceAmount(user.userId, 10001)).toBe(0n);
  expect(store.listSubmittingWithdrawals()).toHaveLength(1);
  expect(bridge.exchange.account(user.userId).fills).toHaveLength(2);
});
test('worse fill inside limit rolls back trade and reservation even with existing USDC', async () => {
  const { store, user, delivery, bid, provider, bridge } = env();
  fundLedger(store, user.userId, 1, 5000000n);
  const first = bid('1', '50000');
  bid('2', '49000');
  const q = await delivery.quote(user, input);
  bridge.exchange.cancel(provider, first.id);
  bid('3', '49000');
  expect(() => delivery.confirm(user, q.id)).toThrow('PRICE_CHANGED');
  expect(store.getBalanceAmount(user.userId, 1)).toBe(5000000n);
  expect(store.getBalanceAmount(user.userId, 10001)).toBe(20000n);
  expect(store.listSubmittingWithdrawals()).toHaveLength(0);
  expect(bridge.exchange.account(user.userId).fills).toHaveLength(0);
  expect(bridge.exchange.book('BTC-USDC').bids[0]?.amount).toBe('0.0002');
});
test('one external reference can only spend one funded payment', async () => {
  const { store, bridge, user, delivery, provider } = env();
  const usd = { source: 'USD', asset: 'USDC', amount: '0.50' };
  const a = await delivery.quote(user, usd),
    b = await delivery.quote(user, usd);
  const pay = (id: string) => settleDemo(store, id, provider, 'test_payment01', '0.50');
  expect(() => pay(a.id)).toThrow('INVALID_SETTLEMENT');
  expect(delivery.confirm(user, a.id).status).toBe('bank_pending');
  delivery.confirm(user, b.id);
  expect(pay(a.id)).toBe(a.id);
  expect(pay(a.id)).toBe(a.id);
  expect(() => pay(b.id)).toThrow();
  expect(store.getBalanceAmount(provider, 1)).toBe(19500000n);
  expect(store.getBalanceAmount(user.userId, 1)).toBe(0n);
  expect(store.listSubmittingWithdrawals()).toHaveLength(1);
  expect(reconcile(store.db)).toMatchObject({
    deliveries: 1,
    assets: { USDC: { deposits: '20', pendingWithdrawals: '0.5', total: '20' } },
  });
  const w = store.listSubmittingWithdrawals()[0]!;
  store.setWithdrawalCommandSequence(w.id, w.commandId, 1);
  store.failWithdrawalById({ id: w.id, updatedAt: Date.now(), restoreBalance: false, error: 'await settlement' });
  expect(delivery.status(user, a.id).status).toBe('review');
  expect(bridge.rails.waiting()).toEqual({ unassignedReceipts: 0, heldDeposits: 0, withdrawalsInReview: 1 });
  expect(store.getBalanceAmount(user.userId, 1)).toBe(0n);
});

test('direct max covers its own fee, survives replay and is checked against the payout row', async () => {
  const { store, delivery, user } = env();
  fundLedger(store, user.userId, 1, 1000000n);
  const quote = await delivery.quote(user, { source: 'USDC', asset: 'USDC', amount: '1' });
  expect(quote.net).toBe('0.9999');
  const accepted = delivery.confirm(user, quote.id);
  expect(accepted.orderId).toBeNull();
  expect(delivery.confirm(user, quote.id)).toEqual(accepted);
  expect(store.getBalanceAmount(user.userId, 1)).toBe(0n);
  expect(reconcile(store.db).deliveries).toBe(1);
  store.db.run("UPDATE withdrawals SET target_entity_id='wrong'");
  expect(() => reconcile(store.db)).toThrow('DELIVERY_PAYOUT_MISMATCH');
});

test('a delivery that took a cheaper route than quoted still reconciles', async () => {
  const { store, delivery, user } = env();
  fundLedger(store, user.userId, 1, 1000000n);
  const quote = await delivery.quote(user, { source: 'USDC', asset: 'USDC', amount: '1' });
  delivery.confirm(user, quote.id);
  const [payout] = store.listSubmittingWithdrawals();
  const { id, commandId, routeJson } = payout!;
  store.setWithdrawalCommandSequence(id, commandId, 1);
  const setFee = (fee: number) =>
    store.db.run('UPDATE withdrawals SET fee_minor=?,amount_minor=? WHERE id=?', [
      String(fee),
      String(999_900 + fee),
      id,
    ]);
  // Before the payment starts nothing may have changed the reserved fee.
  setFee(40);
  expect(() => reconcile(store.db)).toThrow('DELIVERY_PAYOUT_MISMATCH');
  setFee(100);
  store.markWithdrawalSent({ id, hashlock: 'lock', routeJson: routeJson!, updatedAt: 1 });
  store.settleWithdrawalDebit(id, 999_940n);
  expect(store.getBalanceAmount(user.userId, 1)).toBe(60n);
  expect(reconcile(store.db)).toMatchObject({ ok: true, deliveries: 1 });
  setFee(101);
  expect(() => reconcile(store.db)).toThrow('DELIVERY_PAYOUT_MISMATCH');
});
