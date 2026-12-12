import { Database } from 'bun:sqlite';
import { bridgeConfig } from './bridge/bridge-config';
import { FEE_ACCOUNT, TAKER_BPS, notional, reservation, type OrderRow, type TradeRow } from './exchange/exchange-model';
import { ASSETS, atoms, getAsset, getMarket, units } from './bridge/markets';

function check(condition: unknown, code: string): asserts condition {
  if (!condition) throw new Error(code);
}
function amount(raw: string) {
  check(typeof raw === 'string' && /^(0|[1-9]\d*)$/.test(raw), 'INVALID_NONNEGATIVE_MINOR_AMOUNT');
  return BigInt(raw);
}
function delta(raw: string) {
  return raw.startsWith('-') ? -amount(raw.slice(1)) : amount(raw);
}

function totals() {
  return { available: 0n, held: 0n, pendingWithdrawals: 0n, feesIncluded: 0n, unresolvedIncluded: 0n };
}
type Totals = ReturnType<typeof totals>;
type Leg = {
  owner: string;
  token_id: number;
  order_id: string;
  trade_id: string | null;
  market: string;
  reason: string;
  available_delta: string;
  held_delta: string;
};

function auditOrders(db: Database, bucket: (id: number) => Totals) {
  const held = new Map<string, bigint>();
  const key = (owner: string, token: number) => JSON.stringify([owner, token]);
  const legs = db.query<Leg, []>('SELECT * FROM exchange_ledger ORDER BY seq');
  for (const leg of legs.iterate()) {
    const id = key(leg.owner, leg.token_id);
    const change = delta(leg.held_delta);
    const available = delta(leg.available_delta);
    const next = (held.get(id) ?? 0n) + change;
    check(next >= 0n, 'NEGATIVE_HOLD');
    held.set(id, next);
    if (leg.trade_id === null) {
      const valid =
        leg.reason === 'reserve' ? change > 0n : ['cancelled', 'expired'].includes(leg.reason) && change < 0n;
      check(valid && change + available === 0n && leg.owner !== FEE_ACCOUNT, 'INVALID_RESERVATION');
    }
  }
  let open = 0;
  for (const row of db.query<OrderRow, []>("SELECT * FROM exchange_orders WHERE status='open'").iterate()) {
    const market = getMarket(row.market);
    const rest = amount(row.remaining),
      price = amount(row.price);
    check(
      rest > 0n && rest <= amount(row.amount) && rest % market.lot === 0n && price > 0n && price % market.tick === 0n,
      'INVALID_REMAINDER',
    );
    const lock = reservation(market, row.side, rest, price);
    const id = key(row.owner, lock.asset.tokenId);
    held.set(id, (held.get(id) ?? 0n) - lock.atoms);
    bucket(lock.asset.tokenId).held += lock.atoms;
    open++;
  }
  for (const value of held.values()) check(value === 0n, 'OPEN_ORDERS_HOLD_MISMATCH');
  return open;
}

// The settlement transaction appends each trade's 4 principal legs and optional
// fee consecutively. Merge ordered cursors to detect even missing or orphan legs
// without converting decimal text to SQLite REAL or retaining all fills in RAM.
function auditTrades(db: Database) {
  const orders = db.query<OrderRow, [string]>('SELECT * FROM exchange_orders WHERE id=?');
  const entries = db.query<Leg, []>('SELECT * FROM exchange_ledger WHERE trade_id IS NOT NULL ORDER BY seq').iterate();
  const fees = new Map<number, bigint>();
  let last = '',
    gross = 0n,
    count = 0;
  for (const t of db.query<TradeRow, []>('SELECT * FROM exchange_trades ORDER BY seq').iterate()) {
    const maker = orders.get(t.maker_id),
      taker = orders.get(t.taker_id);
    check(
      maker &&
        taker &&
        t.maker !== t.taker &&
        maker.owner === t.maker &&
        taker.owner === t.taker &&
        maker.market === t.market &&
        taker.market === t.market &&
        maker.side !== t.side &&
        taker.side === t.side &&
        maker.price === t.price &&
        t.fee_bps === TAKER_BPS,
      'INVALID_EXECUTION',
    );
    const buying = t.side === 'buy';
    const buyer = buying ? taker : maker,
      seller = buying ? maker : taker;
    const market = getMarket(t.market);
    const base = market.base.tokenId,
      quote = market.quote.tokenId;
    const size = amount(t.amount),
      price = amount(t.price);
    check(
      size > 0n &&
        size % market.lot === 0n &&
        price > 0n &&
        price % market.tick === 0n &&
        price <= amount(buyer.price) &&
        price >= amount(seller.price),
      'INVALID_FILL',
    );
    const cost = notional(market, size, price),
      locked = notional(market, size, amount(buyer.price));
    if (last !== t.taker_id) gross = 0n;
    last = t.taker_id;
    const before = (gross * BigInt(TAKER_BPS)) / 10_000n;
    gross += buying ? size : cost;
    const fee = (gross * BigInt(TAKER_BPS)) / 10_000n - before;
    check(amount(t.fee) === fee, 'TRADE_FEE_MISMATCH');
    const net = new Map<number, bigint>();
    const leg = (order: OrderRow, token: number, free: bigint, held: bigint, isFee = false) => {
      const item = entries.next().value;
      check(
        item &&
          item.trade_id === t.id &&
          item.market === t.market &&
          item.order_id === order.id &&
          item.owner === (isFee ? FEE_ACCOUNT : order.owner) &&
          item.token_id === token &&
          item.reason === (isFee ? 'fee' : 'settle') &&
          delta(item.available_delta) === free &&
          delta(item.held_delta) === held,
        'TRADE_LEDGER_MISMATCH',
      );
      net.set(token, (net.get(token) ?? 0n) + delta(item.available_delta) + delta(item.held_delta));
    };
    leg(buyer, quote, locked - cost, -locked);
    leg(buyer, base, size - (buying ? fee : 0n), 0n);
    leg(seller, base, 0n, -size);
    leg(seller, quote, cost - (buying ? 0n : fee), 0n);
    if (fee) {
      const token = buying ? base : quote;
      leg(taker, token, fee, 0n, true);
      fees.set(token, (fees.get(token) ?? 0n) + fee);
    }
    for (const value of net.values()) check(value === 0n, 'NONZERO_TRADE');
    count++;
  }
  check(entries.next().done, 'ORPHAN_TRADE_LEG');
  return { count, fees };
}

function withdrawals(db: Database, bucket: (id: number) => Totals) {
  type Xln = {
    token_id: number;
    amount_minor: string;
    requested_amount_minor: string;
    fee_minor: string;
    status: string;
    hashlock: string | null;
    command_sequence: number | null;
  };
  let withdrawalsWithoutFeeBreakdown = 0,
    unresolved = 0;
  for (const row of db.query<Xln, []>('SELECT * FROM withdrawals').iterate()) {
    const total = amount(row.amount_minor),
      requested = amount(row.requested_amount_minor),
      fee = amount(row.fee_minor);
    const account = bucket(row.token_id);
    check(total > 0n && ['submitting', 'sent', 'failed', 'finalized'].includes(row.status), 'INVALID_XLN_WITHDRAWAL');
    if (!requested && !fee) withdrawalsWithoutFeeBreakdown++;
    else check(requested > 0n && requested + fee === total, 'WITHDRAWAL_FEE_MISMATCH');
    if (row.status === 'submitting' || row.status === 'sent') account.pendingWithdrawals += total;
    // No automatic refund follows a failed prepared submission with no hashlock.
    if (row.status === 'failed' && !row.hashlock && row.command_sequence !== null) {
      unresolved++;
      account.pendingWithdrawals += total;
      account.unresolvedIncluded += total;
    }
  }
  type Native = { direction: string; status: string; symbol: string; amount: string };
  for (const row of db.query<Native, []>('SELECT direction,status,symbol,amount FROM bridge_transfers').iterate()) {
    const asset = getAsset(row.symbol);
    const value = atoms(row.amount, asset);
    if (row.direction === 'deposit') {
      check(['confirming', 'finalized'].includes(row.status), 'INVALID_DEPOSIT_STATUS');
      continue;
    }
    check(
      row.direction === 'withdrawal' && ['reserved', 'sent', 'finalized', 'failed'].includes(row.status),
      'INVALID_WITHDRAWAL_STATUS',
    );
    if (row.status === 'reserved' || row.status === 'sent') bucket(asset.tokenId).pendingWithdrawals += value;
  }
  return { withdrawalsWithoutFeeBreakdown, unresolved };
}

export function reconcile(db: Database) {
  return db
    .transaction(() => {
      const result = db.query<{ quick_check: string }, []>('PRAGMA quick_check').all();
      check(result.length === 1 && result[0]?.quick_check === 'ok', 'SQLITE_INTEGRITY_FAILED');
      const mode = db
        .query<{ value: string }, []>("SELECT value FROM service_state WHERE key='bridge_mode'")
        .get()?.value;
      check(mode === 'simulation' || mode === 'custody', 'UNKNOWN_BRIDGE_MODE');
      const balances = new Map(ASSETS.map(asset => [asset.tokenId, totals()]));
      const bucket = (id: number) => {
        const entry = balances.get(id);
        check(entry, 'UNKNOWN_TOKEN_ID');
        return entry;
      };
      type Balance = { user_id: string; token_id: number; amount_minor: string };
      for (const row of db.query<Balance, []>('SELECT * FROM balances').iterate()) {
        const entry = bucket(row.token_id);
        const value = amount(row.amount_minor);
        entry.available += value;
        if (row.user_id === FEE_ACCOUNT) entry.feesIncluded += value;
      }
      const openOrders = auditOrders(db, bucket);
      const { count: trades, fees } = auditTrades(db);
      const pending = withdrawals(db, bucket);
      const assets = Object.fromEntries(
        ASSETS.map(asset => {
          const item = bucket(asset.tokenId);
          check(item.feesIncluded === (fees.get(asset.tokenId) ?? 0n), 'FEE_BALANCE_MISMATCH');
          const total = item.available + item.held + item.pendingWithdrawals;
          return [
            asset.symbol,
            Object.fromEntries(Object.entries({ ...item, total }).map(([name, n]) => [name, units(n, asset)])),
          ];
        }),
      );
      return {
        ok: !pending.unresolved,
        mode,
        openOrders,
        trades,
        assets,
        ...pending,
        scope:
          'Internal liabilities only. Includes market maker inventory and fees once. External reserves unverified.',
        assumptions:
          'XLN pending uses the full debit including route fees. Failed withdrawals with hashlock or no prepared sequence are treated as refunded. Unresolved prepared failures remain pending.',
      };
    })
    .deferred();
}

export function reconcileFile(path: string) {
  const db = new Database(path, { readonly: true, strict: true });
  try {
    return reconcile(db);
  } finally {
    db.close();
  }
}

if (import.meta.main) {
  try {
    const expected = process.argv[2] ? null : bridgeConfig();
    const report = reconcileFile(expected?.dbPath ?? process.argv[2]!);
    check(!expected || expected.mode === report.mode, 'BRIDGE_DATABASE_MODE_MISMATCH');
    console.log(JSON.stringify(report, null, 2));
    if (!report.ok) process.exitCode = 1;
  } catch (error) {
    console.error(
      JSON.stringify({ ok: false, error: error instanceof Error ? error.message : 'RECONCILIATION_FAILED' }),
    );
    process.exitCode = 1;
  }
}
