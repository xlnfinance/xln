import { afterEach, beforeEach, describe, expect, setSystemTime, test } from 'bun:test';
import { parseXlnInvoice } from '../../frontend/src/lib/utils/xlnInvoice';
import { Bridge } from '../bridge/bridge-api';
import { Shop } from '../bridge/shop';
import { CustodyStore } from '../store';

const now = Date.UTC(2026, 11, 12, 6);
const walletUrl = 'https://localhost:5183/ui/';
const entity = '0x' + 'b'.repeat(64);
const jurisdiction = 'test-jurisdiction';
const cart = { productId: 'latte', quantity: 2, clientId: 'fixture-cart-001' };
let store: CustodyStore;
let merchant: string;
let shop: Shop;

beforeEach(() => {
  setSystemTime(now);
  store = new CustodyStore(':memory:');
  merchant = store.openWalletSession('0x' + 'e'.repeat(40), 'merchant-fixture').userId;
  shop = new Shop(store, { walletUrl, entity, jurisdiction, network: 'Ethereum Sepolia', merchant });
});
afterEach(() => {
  store.close();
  setSystemTime();
});

function receipt(invoiceId: string, index = 1) {
  return {
    eventKey: 'deposit:101:' + index,
    userId: merchant,
    tokenId: 1,
    amountMinor: 4_000_000n,
    description: 'Daybreak Coffee · 2 × Oat latte · ' + invoiceId + ' | uid:' + merchant,
    fromEntityId: '0x' + 'c'.repeat(64),
    hashlock: '0x' + 'a'.repeat(64),
    frameHeight: 101,
    createdAt: now + 5000,
    startedAtMs: now + 2000,
  };
}

describe('shop checkout', () => {
  test('the quoted invoice matches the merchant, exact price, asset and selected jurisdiction', () => {
    expect(shop.catalog(true)).toMatchObject({ available: true, network: 'Ethereum Sepolia' });
    expect(shop.catalog(false).available).toBe(false);
    const offline = new Shop(store, { walletUrl, entity, jurisdiction, network: 'Ethereum Sepolia', merchant: '' });
    expect(offline.catalog(true).available).toBe(false);
    expect(() => offline.checkout(cart)).toThrow('SHOP_OFFLINE');
    const order = shop.checkout({ ...cart, amount: '0.01', asset: 'WETH' });
    expect(order).toMatchObject({ asset: 'USDC', amount: '4', status: 'pending', expiresAt: now + 600_000 });
    expect(order.id).toMatch(/^inv_[0-9a-f]{32}$/);
    expect(order.walletUrl).toBe(walletUrl + '#pay/' + encodeURIComponent(order.invoice));
    expect(parseXlnInvoice(order.walletUrl)).toMatchObject({
      targetEntityId: entity,
      tokenId: 1,
      amount: '4',
      recipientUserId: merchant,
      jurisdictionId: jurisdiction,
      description: 'Daybreak Coffee · 2 × Oat latte · ' + order.id,
      noteLocked: true,
    });
  });

  test('one cart request stays bound to one product and quantity across retries', () => {
    const order = shop.checkout(cart);
    expect(shop.checkout(cart)).toEqual(order);
    expect(() => shop.checkout({ ...cart, quantity: 3 })).toThrow('CHECKOUT_CONFLICT');
    expect(() => shop.checkout({ ...cart, productId: 'espresso' })).toThrow('CHECKOUT_CONFLICT');
    for (const quantity of [0, -1, 1.5, 10, '2'])
      expect(() => shop.checkout({ ...cart, quantity })).toThrow('INVALID_CART');
    expect(() => shop.checkout({ ...cart, productId: 'missing' })).toThrow('INVALID_CART');
    expect(() => shop.order('inv_missing')).toThrow('ORDER_NOT_FOUND');
    expect(shop.checkout({ ...cart, productId: 'croissant', quantity: 3, clientId: 'fixture-cart-002' }).amount).toBe(
      '4.5',
    );
  });

  test('the merchant is credited exactly once and only the matching order becomes paid', () => {
    const order = shop.checkout(cart);
    const other = shop.checkout({ ...cart, clientId: 'fixture-cart-002' });
    const event = receipt(order.id);
    expect(store.creditDeposit(event)).toEqual({ inserted: true, credited: true });
    expect(store.creditDeposit(event)).toEqual({ inserted: false, credited: false });
    expect(store.getBalanceAmount(merchant, 1)).toBe(4_000_000n);
    expect(shop.order(order.id)).toEqual({ ...order, status: 'paid' });
    expect(shop.checkout(cart)).toEqual({ ...order, status: 'paid' });
    expect(shop.order(other.id).status).toBe('pending');
    expect(() => store.creditDeposit({ ...event, description: receipt(other.id).description })).toThrow(
      'CUSTODY_DEPOSIT_EVENT_CONFLICT',
    );
    expect(shop.order(other.id).status).toBe('pending');
    expect(store.getBalanceAmount(merchant, 1)).toBe(4_000_000n);
  });

  test('other assets, amounts, references, and beneficiaries do not settle an order', () => {
    const order = shop.checkout(cart);
    const other = store.openWalletSession('0x' + 'd'.repeat(40), 'other-fixture').userId;
    const { description } = receipt(order.id);
    const changes = [
      { tokenId: 3 },
      { amountMinor: 3_999_999n },
      { amountMinor: 4_000_001n },
      { description: description + ' extra' },
      { description: description.replace(merchant, other) },
      { description: description.replace(order.id, 'inv_other') },
      { userId: other },
      { userId: null },
    ];
    for (const [index, change] of changes.entries()) {
      store.creditDeposit({ ...receipt(order.id, index), ...change });
      expect(shop.order(order.id).status).toBe('pending');
    }
  });

  test('a credited payment settles its order whatever the clocks say, also after expiry', () => {
    const first = shop.checkout(cart);
    const second = shop.checkout({ ...cart, clientId: 'fixture-cart-002' });
    const third = shop.checkout({ ...cart, clientId: 'fixture-cart-003' });
    setSystemTime(first.expiresAt - 1);
    expect(shop.order(first.id).status).toBe('pending');
    setSystemTime(first.expiresAt + 5000);
    expect(shop.order(first.id).status).toBe('expired');
    expect(shop.checkout(cart).id).toBe(first.id);
    store.creditDeposit({ ...receipt(first.id, 1), createdAt: Date.now(), startedAtMs: first.expiresAt - 1 });
    store.creditDeposit({ ...receipt(second.id, 2), createdAt: Date.now(), startedAtMs: second.expiresAt + 1 });
    store.creditDeposit({ ...receipt(third.id, 3), createdAt: Date.now(), startedAtMs: null });
    expect(shop.order(first.id).status).toBe('paid');
    expect(shop.order(second.id).status).toBe('paid');
    expect(shop.order(third.id).status).toBe('paid');
    // The daemon's clock may run behind ours: its receipt then seems older than the order.
    const fourth = shop.checkout({ ...cart, clientId: 'fixture-cart-004' });
    store.creditDeposit({ ...receipt(fourth.id, 4), createdAt: now - 1, startedAtMs: now - 2 });
    expect(shop.order(fourth.id).status).toBe('paid');
  });

  test('an order is paid only when its receipt is credited, and a pause issues no new invoice', () => {
    const { listing } = new Bridge(store, { mode: 'custody', dbPath: ':memory:', enabled: [] }, 'http://localhost/');
    const pause = (deposits: boolean) => listing.change('USDC', { deposits }, { actor: 'test', note: 'incident' });
    const order = shop.checkout(cart);
    pause(false);
    expect(() => shop.checkout({ ...cart, clientId: 'fixture-cart-002' })).toThrow('DEPOSITS_PAUSED');
    expect(shop.checkout(cart)).toEqual(order);
    store.creditDeposit(receipt(order.id));
    expect(shop.order(order.id).status).toBe('pending');
    pause(true);
    store.creditWaitingDeposits();
    expect(shop.order(order.id).status).toBe('paid');
    expect(store.getBalanceAmount(merchant, 1)).toBe(4_000_000n);
  });
});
