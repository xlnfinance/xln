import { allow, fundLedger } from './fund-ledger';
import { seedSimulation } from '../exchange/exchange-maker-plan';
import { afterEach, beforeEach, expect, test } from 'bun:test';
import { mkdtempSync, rmSync, existsSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { CustodyStore } from '../store';
import { Exchange, FEE_ACCOUNT } from '../exchange/exchange';
import { Listing } from '../bridge/listing';
import { getAsset, atoms } from '../bridge/markets';
import { Rails } from '../bridge/rails';
import { reconcileFile } from '../reconcile';

let store: CustodyStore, dir: string, path: string;
const usd = getAsset('USDC');
const btc = getAsset('BTC');

function withdraw(id: string) {
  allow(store, 'buyer', 'XLN', 'destination');
  store.reserveWithdrawal({
    id,
    userId: 'buyer',
    tokenId: usd.tokenId,
    amountMinor: 11_000_000n,
    requestedAmountMinor: 10_000_000n,
    feeMinor: 1_000_000n,
    targetEntityId: 'destination',
    description: 'test',
    routeJson: '{}',
    commandId: id,
    createdAt: Date.now(),
  });
}

beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), 'xln-reconcile-'));
  path = join(dir, 'db.sqlite');
  store = new CustodyStore(path);
  new Rails(store, { mode: 'custody', dbPath: path, enabled: ['BTC'] });
  const exchange = new Exchange(store.db, new Listing(store.db, true));
  fundLedger(store, 'maker', btc.tokenId, atoms('1', btc));
  fundLedger(store, 'buyer', usd.tokenId, atoms('100', usd));
  const order = {
    market: 'BTC-USDC',
    amount: '0.8',
    price: '100',
    timeInForce: 'GTC' as const,
    clientOrderId: 'id',
    postOnly: true,
  };
  exchange.place('maker', { ...order, side: 'sell' }, Date.now() + 60000);
  exchange.place('buyer', { ...order, side: 'buy', price: '101', amount: '0.5', postOnly: false });
  exchange.place('buyer', { ...order, side: 'buy', price: '90', amount: '0.1', clientOrderId: 'bid' });
});
afterEach(() => {
  store.close();
  rmSync(dir, { recursive: true, force: true });
});

test('read-only WAL snapshot accounts for both pending rails, fee balance and partially consumed maker inventory', () => {
  withdraw('pending');
  store.db.transaction(() => {
    store.moveAvailable('maker', btc.tokenId, -atoms('0.1', btc));
    store.db.exec(`INSERT INTO bridge_transfers VALUES
      ('native','maker','BTC','withdrawal','0.1','0','sent','dest','','tx',1,0,''),
      ('incoming','maker','BTC','deposit','0.9','0','confirming','dest','','tx2',1,0,'')`);
  })();
  const version = () => store.db.query('PRAGMA data_version').get();
  const before = version();
  const report = reconcileFile(path);
  expect(report).toMatchObject({
    ok: true,
    mode: 'custody',
    openOrders: 2,
    trades: 1,
    assets: {
      BTC: { available: '0.6', held: '0.3', pendingWithdrawals: '0.1', feesIncluded: '0.0005', total: '1' },
      USDC: { available: '80', held: '9', pendingWithdrawals: '11', total: '100' },
    },
  });
  expect(version()).toEqual(before);
  expect(() => reconcileFile(path + '.absent')).toThrow();
  expect(existsSync(path + '.absent')).toBe(false);
});

test('prepared failed withdrawal remains a liability and blocks the gate', () => {
  withdraw('stuck');
  store.setWithdrawalCommandSequence('stuck', 'stuck', 3);
  store.failWithdrawalById({ id: 'stuck', restoreBalance: false, error: 'unresolved', updatedAt: Date.now() });
  expect(reconcileFile(path)).toMatchObject({
    ok: false,
    unresolved: 1,
    assets: { USDC: { pendingWithdrawals: '11', unresolvedIncluded: '11', total: '100' } },
  });
});

test('a refunded debit is not double counted and missing fee detail is explicit', () => {
  withdraw('refund');
  store.failWithdrawalById({ id: 'refund', restoreBalance: true, error: 'rejected', updatedAt: Date.now() });
  withdraw('old');
  store.db.exec("UPDATE withdrawals SET requested_amount_minor='0',fee_minor='0' WHERE id='old'");
  expect(reconcileFile(path)).toMatchObject({
    ok: true,
    withdrawalsWithoutFeeBreakdown: 1,
    assets: { USDC: { pendingWithdrawals: '11', total: '100' } },
  });
});

for (const [name, sql, message] of [
  ['negative available', "UPDATE balances SET amount_minor='-1' WHERE user_id='buyer'", 'NONNEGATIVE'],
  ['wrong reserve owner', "UPDATE exchange_orders SET owner='wrong' WHERE client_id='bid'", 'HOLD_MISMATCH'],
  ['wrong size', "UPDATE exchange_orders SET remaining='20000000' WHERE side='sell'", 'HOLD_MISMATCH'],
  ['fee amount', "UPDATE exchange_trades SET fee='0'", 'TRADE_FEE_MISMATCH'],
  ['fee balance', "UPDATE balances SET amount_minor='0' WHERE user_id='" + FEE_ACCOUNT + "'", 'FEE_BALANCE_MISMATCH'],
  ['missing trade', 'DELETE FROM exchange_trades', 'ORPHAN_TRADE_LEG'],
  [
    'changed settlement',
    "UPDATE exchange_ledger SET available_delta='9' WHERE reason='settle' AND held_delta='0'",
    'TRADE_LEDGER_MISMATCH',
  ],
  ['moved fee', "UPDATE exchange_ledger SET owner='other' WHERE reason='fee'", 'TRADE_LEDGER_MISMATCH'],
] as const)
  test('rejects ' + name, () => {
    store.db.exec(sql);
    expect(() => reconcileFile(path)).toThrow(message);
  });

test('settled XLN debit includes the route fee once while exchange fees stay in custody', () => {
  withdraw('paid');
  store.markWithdrawalSent({ id: 'paid', hashlock: 'payment', routeJson: '{}', updatedAt: Date.now() });
  expect(reconcileFile(path).assets['USDC']).toMatchObject({
    deposits: '100',
    finalizedWithdrawals: '0',
    pendingWithdrawals: '11',
    total: '100',
  });
  const settled = { hashlock: 'payment', frameHeight: 9, updatedAt: Date.now() };
  store.finalizeWithdrawalByHashlock(settled);
  store.finalizeWithdrawalByHashlock(settled);
  expect(reconcileFile(path).assets).toMatchObject({
    USDC: {
      deposits: '100',
      finalizedWithdrawals: '11',
      pendingWithdrawals: '0',
      available: '80',
      held: '9',
      total: '89',
    },
    BTC: { deposits: '1', feesIncluded: '0.0005', total: '1' },
  });
});

test('a one-atom drift fails even for balances above the JS safe integer range', () => {
  fundLedger(store, 'buyer', usd.tokenId, 10n ** 24n);
  expect(reconcileFile(path).ok).toBe(true);
  store.db.transaction(() => store.moveAvailable('buyer', usd.tokenId, 1n)).immediate();
  expect(() => reconcileFile(path)).toThrow('ASSET_CONSERVATION_MISMATCH:USDC');
});

test('a balance moved to a different owner is detected even if the asset total still matches', () => {
  store.db
    .transaction(() => {
      store.moveAvailable('buyer', usd.tokenId, -1n);
      store.moveAvailable('maker', usd.tokenId, 1n);
    })
    .immediate();
  expect(() => reconcileFile(path)).toThrow('ACCOUNT_BALANCE_MISMATCH');
});

test('an unassigned receipt cannot fund a user and an omitted native receipt breaks reconciliation', () => {
  store.creditDeposit({
    eventKey: 'orphan',
    userId: null,
    tokenId: usd.tokenId,
    amountMinor: 1n,
    description: '',
    fromEntityId: 'external',
    hashlock: 'unassigned',
    frameHeight: 1,
    createdAt: Date.now(),
  });
  expect(reconcileFile(path).assets['USDC']).toMatchObject({ deposits: '100', total: '100' });
  store.db.exec("DELETE FROM bridge_transfers WHERE direction='deposit'");
  expect(() => reconcileFile(path)).toThrow('ASSET_CONSERVATION_MISMATCH:BTC');
});

test('the one-time simulation maker grant is accounted separately from customer deposits', () => {
  const temp = join(dir, 'demo.sqlite');
  const demo = new CustodyStore(temp);
  try {
    new Rails(demo, { mode: 'simulation', dbPath: temp, enabled: ['BTC'] });
    new Exchange(demo.db, new Listing(demo.db, true));
    demo.db
      .transaction(() => {
        seedSimulation(demo);
        seedSimulation(demo);
      })
      .immediate();
    expect(reconcileFile(temp).assets['USDC']).toMatchObject({
      deposits: '0',
      simulationInventory: '750000',
      available: '750000',
      total: '750000',
    });
  } finally {
    demo.close();
  }
});
