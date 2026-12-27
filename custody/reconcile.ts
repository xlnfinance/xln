import { existsSync } from 'node:fs';
import { dirname, join } from 'node:path';
import type { DeliveryQuote } from './bridge/delivery';
import type { PayoutQuote } from './bridge/payouts';
import { SIMULATION_ACCOUNT, simulationInventory } from './exchange/exchange-maker-plan';
import { requestId } from './bridge/rails';
import { Database } from 'bun:sqlite';
import { bridgeConfig } from './bridge/bridge-config';
import { FEE_ACCOUNT, TAKER_BPS, notional, reservation, type OrderRow, type TradeRow } from './exchange/exchange-model';
import {
  ACTIVE_JURISDICTION_KEY,
  ASSETS,
  atoms,
  atomsOrZero,
  createCustodyCatalog,
  CUSTODY_TOKENS,
  getAsset,
  getMarket,
  MARKETS,
  units,
  XLN_ASSETS,
  type CustodyCatalog,
} from './bridge/markets';
import { CUSTODY_ENTITY_PIN_KEY, PUBLIC_PIN } from './identity/pin';
import { loadJurisdictionRegistry, resolveCustodyTokens } from './tokens';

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
  return {
    deposits: 0n,
    simulationInventory: 0n,
    finalizedWithdrawals: 0n,
    available: 0n,
    held: 0n,
    pendingWithdrawals: 0n,
    feesIncluded: 0n,
    unresolvedIncluded: 0n,
    // Received, but in no user's balance yet. These two are outside the total.
    unassignedDeposits: 0n,
    heldDeposits: 0n,
  };
}
type Totals = ReturnType<typeof totals>;
type Post = (owner: string, token: number, change: bigint) => void;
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

function auditOrders(db: Database, catalog: CustodyCatalog, bucket: (id: number) => Totals, post: Post) {
  const held = new Map<string, bigint>();
  const key = (owner: string, token: number) => JSON.stringify([owner, token]);
  const legs = db.query<Leg, []>('SELECT * FROM exchange_ledger ORDER BY seq');
  for (const leg of legs.iterate()) {
    const id = key(leg.owner, leg.token_id);
    const change = delta(leg.held_delta);
    const available = delta(leg.available_delta);
    post(leg.owner, leg.token_id, available);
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
    const market = catalog.getMarket(row.market);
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
function auditTrades(db: Database, catalog: CustodyCatalog) {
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
    const market = catalog.getMarket(t.market);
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

function auditFlows(db: Database, catalog: CustodyCatalog, bucket: (id: number) => Totals, post: Post, fees: Map<number, bigint>) {
  // Only credited XLN receipts and finalized native deposits are spendable funds.
  type Deposit = { user_id: string | null; token_id: number; amount_minor: string; credited: number };
  let unsupportedDeposits = 0;
  for (const row of db.query<Deposit, []>('SELECT user_id,token_id,amount_minor,credited FROM deposits').iterate()) {
    const value = amount(row.amount_minor);
    check(value > 0n && (row.user_id !== null || row.credited === 0), 'INVALID_XLN_DEPOSIT');
    if (row.credited) {
      bucket(row.token_id).deposits += value;
      post(row.user_id!, row.token_id, value);
    } else if (!catalog.assets.some(asset => asset.tokenId === row.token_id))
      unsupportedDeposits++; // A token the exchange does not list. Anyone can send one.
    else bucket(row.token_id)[row.user_id === null ? 'unassignedDeposits' : 'heldDeposits'] += value;
  }
  type Xln = {
    user_id: string;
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
    if (row.status === 'failed') {
      if (row.hashlock || row.command_sequence === null) continue; // Refunded.
      unresolved++;
      account.unresolvedIncluded += total; // Prepared but not proven settled.
    }
    post(row.user_id, row.token_id, -total);
    if (row.status === 'finalized') account.finalizedWithdrawals += total;
    else account.pendingWithdrawals += total;
  }
  type Native = { owner: string; direction: string; status: string; symbol: string; amount: string; fee: string };
  for (const row of db
    .query<Native, []>('SELECT owner,direction,status,symbol,amount,fee FROM bridge_transfers')
    .iterate()) {
    const asset = catalog.getAsset(row.symbol);
    const value = atoms(row.amount, asset),
      fee = atomsOrZero(row.fee, asset);
    if (row.direction === 'deposit') {
      check(['confirming', 'held', 'finalized'].includes(row.status) && !fee, 'INVALID_DEPOSIT_STATUS');
      if (row.status === 'finalized') {
        bucket(asset.tokenId).deposits += value;
        post(row.owner, asset.tokenId, value);
      } else if (row.status === 'held') bucket(asset.tokenId).heldDeposits += value;
      continue;
    }
    check(
      row.direction === 'withdrawal' && ['reserved', 'sent', 'finalized', 'failed'].includes(row.status),
      'INVALID_WITHDRAWAL_STATUS',
    );
    if (row.status === 'failed') continue;
    post(row.owner, asset.tokenId, -value - fee);
    if (row.status !== 'finalized') {
      bucket(asset.tokenId).pendingWithdrawals += value + fee;
      continue;
    }
    // The exchange earns the network fee only when the payment is final.
    bucket(asset.tokenId).finalizedWithdrawals += value;
    post(FEE_ACCOUNT, asset.tokenId, fee);
    fees.set(asset.tokenId, (fees.get(asset.tokenId) ?? 0n) + fee);
  }
  // A repeated notice of a payment that already has an owner is not another payment.
  for (const { symbol, amount: value } of db
    .query<{ symbol: string; amount: string }, []>(
      `SELECT symbol, json_extract(event,'$.amount') AS amount FROM bridge_unmatched
        WHERE reason IN ('DEPOSIT_ROUTE_MISSING','DEPOSIT_BEFORE_ROUTE') AND json_extract(event,'$.finalized') = 1
          AND id NOT IN (SELECT id FROM bridge_transfers)`,
    )
    .iterate())
    bucket(catalog.getAsset(symbol).tokenId).unassignedDeposits += atoms(value, catalog.getAsset(symbol));
  return { withdrawalsWithoutFeeBreakdown, unresolved, unsupportedDeposits };
}

function auditDeliveries(db: Database, catalog: CustodyCatalog, post: Post) {
  if (!db.query("SELECT 1 FROM sqlite_master WHERE type='table' AND name='deliveries'").get()) return 0;
  type Delivery = {
    id: string;
    owner: string;
    quote: string;
    path: string;
    expires: number;
    bank_pending: number;
    reference: string | null;
    provider: string | null;
    order_id: string | null;
  };
  type Payout = {
    user_id: string;
    target_entity_id: string;
    route_json: string;
    token_id: number;
    requested_amount_minor: string;
    fee_minor: string;
    amount_minor: string;
    command_id: string;
    hashlock: string | null;
  };
  const payout = db.query<Payout, [string]>('SELECT * FROM withdrawals WHERE id=?');
  const orders = db.query<OrderRow, [string, string]>('SELECT * FROM exchange_orders WHERE owner=? AND client_id=?');
  const fills = db.query<TradeRow, [string, string]>('SELECT * FROM exchange_trades WHERE taker=? AND taker_id=?');
  const provider = db.query('SELECT 1 FROM wallet_owners WHERE user_id=?');
  check(
    !db
      .query(
        `SELECT 1 FROM withdrawals w LEFT JOIN deliveries d ON d.id=substr(w.id,4)
    WHERE w.id GLOB 'wd_dv_*' AND d.id IS NULL LIMIT 1`,
      )
      .get(),
    'ORPHAN_DELIVERY_PAYOUT',
  );
  let count = 0;
  for (const d of db.query<Delivery, []>('SELECT * FROM deliveries').iterate()) {
    const q = JSON.parse(d.quote) as DeliveryQuote;
    const bank = q.source === 'USD';
    check(
      q.id === d.id && q.expiresAt === d.expires && (d.bank_pending === 0 || (bank && d.bank_pending === 1)),
      'INVALID_DELIVERY_QUOTE',
    );
    check((d.provider === null) === (d.reference === null), 'INCOMPLETE_DELIVERY_BANK_SETTLEMENT');
    const payoutRow = payout.get('wd_' + d.id);
    if (d.order_id === null && d.reference === null && !payoutRow) continue;
    const token = catalog.getAsset(q.asset);
    const gross = atoms(q.gross, token),
      net = atoms(q.net, token);
    const fee = q.routeFee === '0' ? 0n : atoms(q.routeFee, token);
    const trade = q.tradeFee === '0' ? 0n : atoms(q.tradeFee, token);
    const w = payoutRow;
    // The quote promises the highest route fee. A started payment keeps only what the route really took.
    const paid = w ? amount(w.fee_minor) : 0n;
    const path: unknown = JSON.parse(d.path);
    check(
      w &&
        w.user_id === d.owner &&
        w.token_id === token.tokenId &&
        w.command_id === 'custody:wd_' + d.id &&
        w.target_entity_id === q.entityId &&
        w.route_json === d.path &&
        Array.isArray(path) &&
        path.length >= 2 &&
        path.at(-1) === w.target_entity_id &&
        amount(w.requested_amount_minor) === net &&
        (w.hashlock ? paid <= fee : paid === fee) &&
        amount(w.amount_minor) === net + paid &&
        net + fee + trade <= gross,
      'DELIVERY_PAYOUT_MISMATCH',
    );
    const order = orders.get(d.owner, d.id);
    if (q.source === q.asset) {
      check(
        token.network === 'XLN' &&
          !order &&
          d.order_id === null &&
          !d.provider &&
          !d.reference &&
          trade === 0n &&
          q.price === '1' &&
          atoms(q.amount, token) === gross,
        'DELIVERY_DIRECT_MISMATCH',
      );
    } else if (bank) {
      // The journal records the provider and unique settlement reference, not a separate bank ledger.
      check(
        d.bank_pending === 1 &&
          d.order_id === null &&
          !order &&
          d.provider &&
          d.provider !== d.owner &&
          provider.get(d.provider) &&
          d.reference &&
          /^test_[a-zA-Z0-9_-]{8,80}$/.test(d.reference) &&
          token.symbol === 'USDC' &&
          q.price === '1' &&
          trade === 0n &&
          atoms(q.amount, token) === gross,
        'DELIVERY_BANK_MISMATCH',
      );
      post(d.provider, token.tokenId, -gross);
      post(d.owner, token.tokenId, gross);
    } else {
      const market = catalog.getMarket(q.source + '-' + token.symbol);
      const size = atoms(q.amount, market.base);
      check(
        d.reference === null &&
          order &&
          order.id === d.order_id &&
          order.market === market.id &&
          order.side === 'sell' &&
          order.tif === 'FOK' &&
          order.status === 'filled' &&
          order.post_only === 0 &&
          amount(order.remaining) === 0n &&
          amount(order.amount) === size &&
          amount(order.price) === atoms(q.price, token) &&
          trade === (gross * BigInt(TAKER_BPS)) / 10_000n,
        'DELIVERY_ORDER_MISMATCH',
      );
      let sold = 0n,
        proceeds = 0n;
      for (const t of fills.iterate(d.owner, order.id)) {
        sold += amount(t.amount);
        proceeds += notional(market, amount(t.amount), amount(t.price)) - amount(t.fee);
      }
      check(sold === size && proceeds >= gross - trade, 'DELIVERY_PROCEEDS_MISMATCH');
    }
    count++;
  }
  return count;
}

function auditPayouts(db: Database, catalog: CustodyCatalog) {
  if (!db.query("SELECT 1 FROM sqlite_master WHERE type='table' AND name='payouts'").get()) return 0;
  type Payout = {
    id: string;
    owner: string;
    quote: string;
    expires: number;
    order_id: string;
    transfer_id: string;
    spent: string;
  };
  const orders = db.query<OrderRow, [string]>('SELECT * FROM exchange_orders WHERE id=?');
  const fills = db.query<TradeRow, [string, string]>('SELECT * FROM exchange_trades WHERE taker=? AND taker_id=?');
  const transfer = db.query(`SELECT 1 FROM bridge_transfers
    WHERE id=? AND owner=? AND symbol=? AND address=? AND amount=? AND fee=? AND memo='' AND direction='withdrawal'
    AND (status='failed' OR (status='reserved') = (txId=''))`); // A failed payment may have been broadcast before.
  const confirmed = db.query<Payout, []>(
    'SELECT * FROM payouts WHERE order_id IS NOT NULL OR transfer_id IS NOT NULL OR spent IS NOT NULL',
  );
  let count = 0;
  for (const p of confirmed.iterate()) {
    const q = JSON.parse(p.quote) as PayoutQuote;
    check(q.id === p.id && q.expiresAt === p.expires && ['BTC', 'SOL'].includes(q.symbol), 'INVALID_PAYOUT_QUOTE');
    const market = catalog.getMarket(q.symbol + '-USDC');
    const { base, quote } = market;
    const size = atoms(q.amount, base);
    const order = orders.get(p.order_id);
    // Each quote owns one order and one withdrawal. Check both derived
    // references, in addition to the UNIQUE constraints on the stored IDs.
    check(
      order &&
        order.owner === p.owner &&
        order.client_id === p.id &&
        order.market === market.id &&
        order.side === 'buy' &&
        order.tif === 'FOK' &&
        order.status === 'filled' &&
        order.post_only === 0 &&
        amount(order.remaining) === 0n &&
        amount(order.amount) === size &&
        amount(order.price) === atoms(q.price, quote),
      'PAYOUT_ORDER_MISMATCH',
    );
    let bought = 0n,
      spent = 0n,
      fee = 0n;
    for (const t of fills.iterate(p.owner, order.id)) {
      bought += amount(t.amount);
      spent += notional(market, amount(t.amount), amount(t.price));
      fee += amount(t.fee);
    }
    const cost = atoms(q.cost, quote);
    const maxCost = notional(market, size, amount(order.price));
    check(
      bought === size &&
        fee === (size * BigInt(TAKER_BPS)) / 10_000n &&
        q.fee === units(fee, base) &&
        atoms(q.net, base) + atomsOrZero(q.networkFee, base) === bought - fee &&
        p.spent === units(spent, quote) &&
        spent <= cost &&
        cost <= maxCost &&
        q.maxCost === units(maxCost, quote),
      'PAYOUT_FILL_MISMATCH',
    );
    check(
      p.transfer_id === 'tr_' + requestId(p.owner, p.id) &&
        transfer.get(p.transfer_id, p.owner, q.symbol, q.address, q.net, q.networkFee),
      'PAYOUT_TRANSFER_MISMATCH',
    );
    count++;
  }
  return count;
}

const DEFAULT_CATALOG: CustodyCatalog = {
  custodyTokens: CUSTODY_TOKENS,
  xlnAssets: XLN_ASSETS,
  assets: ASSETS,
  markets: MARKETS,
  getAsset,
  getMarket,
};

function resolveReconcileCatalog(db: Database, mode: 'simulation' | 'custody', registryPathOverride?: string): CustodyCatalog {
  if (mode === 'simulation') {
    return createCustodyCatalog(resolveCustodyTokens(undefined, undefined));
  }
  const pin = db
    .query<{ value: string }, [string]>('SELECT value FROM service_state WHERE key=?')
    .get(CUSTODY_ENTITY_PIN_KEY)?.value;
  if (pin === undefined) return DEFAULT_CATALOG;
  check(PUBLIC_PIN.test(pin), 'INVALID_CUSTODY_ENTITY_PIN');
  const pinnedJurisdiction = pin.split(':')[0]!;
  if (ACTIVE_JURISDICTION_KEY && ACTIVE_JURISDICTION_KEY !== pinnedJurisdiction) {
    throw new Error(`RECONCILE_JURISDICTION_MISMATCH:env=${ACTIVE_JURISDICTION_KEY}:ledger=${pinnedJurisdiction}`);
  }
  return createCustodyCatalog(resolveCustodyTokens(pinnedJurisdiction, loadJurisdictionRegistry(registryPathOverride)));
}

export type ReconcileOptions = Readonly<{
  quickCheck?: boolean;
}>;

export function reconcile(db: Database, registryPathOverride?: string, options?: ReconcileOptions) {
  return db
    .transaction(() => {
      if (options?.quickCheck ?? true) {
        const result = db.query<{ quick_check: string }, []>('PRAGMA quick_check').all();
        check(result.length === 1 && result[0]?.quick_check === 'ok', 'SQLITE_INTEGRITY_FAILED');
      }
      const mode = db
        .query<{ value: string }, []>("SELECT value FROM service_state WHERE key='bridge_mode'")
        .get()?.value;
      check(mode === 'simulation' || mode === 'custody', 'UNKNOWN_BRIDGE_MODE');
      const catalog = resolveReconcileCatalog(db, mode, registryPathOverride);
      const seenMarkets = new Set<string>();
      for (const row of db.query<{ market: string; grid: string }, []>('SELECT market, grid FROM exchange_markets').iterate()) {
        const market = catalog.markets.find(entry => entry.id === row.market);
        check(market, `UNKNOWN_MARKET:${row.market}`);
        const expectedGrid = [
          market.base.tokenId,
          market.base.network,
          market.base.decimals,
          market.quote.tokenId,
          market.quote.network,
          market.quote.decimals,
          market.tick,
          market.lot,
        ].join('|');
        check(row.grid === expectedGrid, `EXCHANGE_MARKET_GRID_MISMATCH:${row.market}`);
        seenMarkets.add(row.market);
      }
      check(seenMarkets.size === catalog.markets.length, 'EXCHANGE_MARKET_MISSING');
      const balances = new Map(catalog.assets.map(asset => [asset.tokenId, totals()]));
      const bucket = (id: number) => {
        const entry = balances.get(id);
        check(entry, 'UNKNOWN_TOKEN_ID');
        return entry;
      };
      // Net journal movement less the actual balance must be zero for each
      // owner and token, even if two accounts' discrepancies cancel out.
      const difference = new Map<string, bigint>();
      const post: Post = (owner, token, change) => {
        const key = JSON.stringify([owner, token]);
        difference.set(key, (difference.get(key) ?? 0n) + change);
      };
      if (db.query("SELECT 1 FROM service_state WHERE key='simulation_mm_seed' AND value='1'").get()) {
        check(mode === 'simulation', 'SIMULATION_INVENTORY_IN_CUSTODY');
        for (const asset of catalog.assets) {
          const inventory = simulationInventory(asset);
          bucket(asset.tokenId).simulationInventory = inventory;
          post(SIMULATION_ACCOUNT, asset.tokenId, inventory);
        }
      }
      type Balance = { user_id: string; token_id: number; amount_minor: string };
      for (const row of db.query<Balance, []>('SELECT * FROM balances').iterate()) {
        const entry = bucket(row.token_id);
        const value = amount(row.amount_minor);
        entry.available += value;
        post(row.user_id, row.token_id, -value);
        if (row.user_id === FEE_ACCOUNT) entry.feesIncluded += value;
      }
      const openOrders = auditOrders(db, catalog, bucket, post);
      const { count: trades, fees } = auditTrades(db, catalog);
      const pending = auditFlows(db, catalog, bucket, post, fees);
      const deliveries = auditDeliveries(db, catalog, post);
      const payouts = auditPayouts(db, catalog);
      const assets = Object.fromEntries(
        catalog.assets.map(asset => {
          const item = bucket(asset.tokenId);
          check(item.feesIncluded === (fees.get(asset.tokenId) ?? 0n), 'FEE_BALANCE_MISMATCH');
          const total = item.available + item.held + item.pendingWithdrawals;
          check(
            item.deposits + item.simulationInventory - item.finalizedWithdrawals === total,
            'ASSET_CONSERVATION_MISMATCH:' + asset.symbol,
          );
          return [
            asset.symbol,
            Object.fromEntries(Object.entries({ ...item, total }).map(([name, n]) => [name, units(n, asset)])),
          ];
        }),
      );
      for (const [key, value] of difference) check(value === 0n, 'ACCOUNT_BALANCE_MISMATCH:' + key);
      return {
        ok: !pending.unresolved,
        mode,
        deliveries,
        payouts,
        openOrders,
        trades,
        assets,
        ...pending,
        scope:
          'Internal liabilities only. Includes market maker inventory and fees once. External reserves unverified.',
        assumptions:
          'Unassigned and held deposits do not credit a user. XLN pending uses the full debit including route fees. Failed withdrawals with hashlock or no prepared sequence are treated as refunded. Unresolved prepared failures remain pending.',
      };
    })
    .deferred();
}

export function reconcileFile(path: string) {
  // Open readwrite with query_only instead of readonly: SQLite cannot open a WAL-mode DB with readonly
  // once its -shm file is gone (the state left by every clean stop).
  const db = new Database(path, { readwrite: true, strict: true });
  try {
    db.exec('PRAGMA query_only = ON; PRAGMA busy_timeout = 5000;');
    const siblingRegistry = join(dirname(path), 'jurisdictions.json');
    const registryOverride = !process.env['XLN_JURISDICTIONS_PATH']?.trim() && existsSync(siblingRegistry)
      ? siblingRegistry
      : undefined;
    return reconcile(db, registryOverride);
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
