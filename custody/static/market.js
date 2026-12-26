import { decimal, fixedDecimal, group, money, pretty, scale, stepPlaces, symbolBalance } from './shared.js';

const BPS = 10_000n;
const min = (a, b) => (a < b ? a : b);

export function pairFor(config, id) {
  const pair = config.markets.find(row => row.id === id);
  const base = config.assets.find(row => row.symbol === pair.base);
  const quote = config.assets.find(row => row.symbol === pair.quote);
  return {
    id,
    base,
    quote,
    // Both sides of a trade are already in custody, so an offline network does not stop the market.
    enabled: pair.enabled,
    phase: pair.phase,
    opens: pair.upcoming,
    minNotional: pair.minNotional,
    tick: money(pair.tick, quote.decimals),
    lot: money(pair.lot, base.decimals),
    feeBps: BigInt(config.feeBps),
    unit: scale(base.decimals),
  };
}

function levels(rows, pair, ascending) {
  let cumulative = 0n;
  const parsed = rows.map(row => ({
    price: money(row.price, pair.quote.decimals),
    amount: money(row.amount, pair.base.decimals),
  }));
  return parsed
    .sort((a, b) => (a.price === b.price ? 0 : a.price < b.price === ascending ? -1 : 1))
    .map(row => {
      cumulative += row.amount;
      return { ...row, cumulative };
    });
}

/** Why the server would refuse this order in the current launch phase, or an empty string. */
export function phaseNote(pair, form) {
  if (pair.phase === 'transfer') {
    const at = pair.opens && new Date(pair.opens.starts).toLocaleString();
    return 'Deposits are open. Trading ' + (at ? 'changes at ' + at + '.' : 'has not started yet.');
  }
  if (pair.phase === 'cancel' || pair.phase === 'delisted') {
    return 'This market is closed. You can still cancel orders and withdraw.';
  }
  if (pair.phase === 'post' && !form.postOnly) return 'Before the opening only post-only limit orders are accepted.';
  if (pair.phase === 'limit' && form.quick) return 'Only limit orders are accepted right now.';
  return '';
}

export function readBook(data, pair) {
  return { bids: levels(data.bids, pair, false), asks: levels(data.asks, pair, true), trades: data.trades };
}

export const px = (price, pair) => group(fixedDecimal(price, pair.quote.decimals, stepPlaces(pair.tick, pair.quote.decimals)));
export const qty = (amount, pair) => group(fixedDecimal(amount, pair.base.decimals, stepPlaces(pair.lot, pair.base.decimals)));
export const rates = pair => decimal(pair.feeBps, 2) + '% taker · 0% maker';

// Slippage is measured from the touch. Rounding toward that price ensures
// even the last executable tick stays inside the selected tolerance.
export function limitFor(pair, book, form) {
  const buy = form.side === 'buy';
  if (!form.quick) {
    if (!form.price) throw new Error('Enter a limit price.');
    const price = money(form.price, pair.quote.decimals);
    if (!price || price % pair.tick) throw new Error('Use a positive price in steps of ' + px(pair.tick, pair) + '.');
    return price;
  }
  const top = (buy ? book.asks : book.bids)[0]?.price;
  if (!top) throw new Error('No matching liquidity. Try a limit order.');
  const tolerance = BigInt(form.slippage);
  const ticks = buy
    ? (top * (BPS + tolerance)) / (BPS * pair.tick)
    : (top * (BPS - tolerance) + BPS * pair.tick - 1n) / (BPS * pair.tick);
  return ticks * pair.tick;
}

export function maxSize(pair, book, form, me, share) {
  const buy = form.side === 'buy';
  const price = limitFor(pair, book, form);
  const asset = buy ? pair.quote : pair.base;
  const funds = money(symbolBalance(me, asset.symbol), asset.decimals);
  let size = buy ? (funds * pair.unit) / price : funds;
  if (form.quick) {
    let depth = 0n;
    for (const level of buy ? book.asks : book.bids) {
      if (buy ? level.price > price : level.price < price) break;
      depth += level.amount;
    }
    size = min(size, depth);
  }
  return decimal(((size * BigInt(share)) / 100n / pair.lot) * pair.lot, pair.base.decimals);
}

function walk(pair, levels, buy, size, limit) {
  let remaining = size;
  let quote = 0n;
  const fills = [];
  for (const level of levels) {
    if (!remaining || (buy ? level.price > limit : level.price < limit)) break;
    const amount = min(remaining, level.amount);
    if ((amount * level.price) % pair.unit) throw new Error('This book level cannot settle exactly.');
    const cost = (amount * level.price) / pair.unit;
    fills.push({ price: level.price, amount, cost });
    remaining -= amount;
    quote += cost;
  }
  return { remaining, quote, fills };
}

/** What to tell a trader whose balance does not cover the order. Only whole order steps can be sold. */
export function shortfall(pair, side, balance) {
  const pay = side === 'buy' ? pair.quote : pair.base;
  const held = money(balance, pay.decimals);
  if (side === 'buy' || !held) return 'Insufficient available ' + pay.symbol + '.';
  const whole = (held / pair.lot) * pair.lot;
  const step = pretty(pair.lot, pay);
  return whole
    ? 'You can sell up to ' + pretty(whole, pay) + ', in steps of ' + step + '.'
    : 'You hold ' +
        pretty(held, pay) +
        ', ' +
        pretty(pair.lot - held, pay) +
        ' short of one order step of ' +
        step +
        '.';
}

export function preview(pair, book, form, me) {
  const buy = form.side === 'buy';
  const { base, quote } = pair;
  if (!form.amount) throw new Error('Enter an amount.');
  const size = money(form.amount, base.decimals);
  if (!size || size % pair.lot) {
    // Less than one step cannot be sold whatever is typed: say that instead of asking for a multiple.
    const balance = symbolBalance(me, base.symbol);
    const held = money(balance, base.decimals);
    throw new Error(
      !buy && held && held < pair.lot
        ? shortfall(pair, 'sell', balance)
        : 'Use multiples of ' + pretty(pair.lot, base) + '.',
    );
  }
  const limit = limitFor(pair, book, form);
  const result = walk(pair, buy ? book.asks : book.bids, buy, size, limit);
  if (form.quick && result.remaining)
    throw new Error('Insufficient depth at this slippage. Reduce the amount or try a limit order.');
  if (form.postOnly && result.fills.length)
    throw new Error('Post only would trade immediately. Adjust your limit price.');
  if ((size * limit) % pair.unit) throw new Error('Order value cannot settle exactly.');
  if (pair.minNotional !== '0' && (size * limit) / pair.unit < money(pair.minNotional, quote.decimals))
    throw new Error('The minimum order value is ' + pair.minNotional + ' ' + quote.symbol + '.');
  const pay = buy ? quote : base;
  const receive = buy ? base : quote;
  const reserved = buy ? (size * limit) / pair.unit : size;
  const gross = buy ? size - result.remaining : result.quote;
  const fee = (gross * pair.feeBps) / BPS;
  const spent = buy ? result.quote : size - result.remaining;
  const held = buy ? (result.remaining * limit) / pair.unit : result.remaining;
  const own = me?.orders?.some(
    order =>
      order.market === pair.id &&
      order.status === 'open' &&
      order.side !== form.side &&
      result.fills.some(level => level.price === money(order.price, quote.decimals)),
  );
  const enough = reserved <= money(symbolBalance(me, pay.symbol), pay.decimals);
  const order = {
    market: pair.id,
    side: form.side,
    amount: decimal(size, base.decimals),
    price: decimal(limit, quote.decimals),
    postOnly: form.postOnly,
    timeInForce: form.quick ? 'FOK' : 'GTC',
  };
  const rows = [
    ['Price limit', pretty(limit, quote)],
    ['Required balance', pretty(reserved, pay)],
  ];
  if (result.fills.length) {
    rows.push(['Est. spend now', pretty(spent, pay)], ['Taker fee', pretty(fee, receive)]);
  }
  if (result.remaining) rows.push(['Est. reserved on book', pretty(held, pay)]);
  if (!result.fills.length) {
    rows.push(
      ['Maker fee', pretty(0n, receive)],
      ['If fully filled at limit', pretty(buy ? size : (size * limit) / pair.unit, receive)],
    );
  } else {
    rows.push(['Est. receive now', pretty(gross - fee, receive)]);
    // The fee comes out of the coin bought, and a sell needs whole steps: say so before the buy.
    const after = money(symbolBalance(me, base.symbol), base.decimals) + gross - fee;
    if (buy && after % pair.lot)
      rows.push([
        'Sellable after this buy',
        pretty((after / pair.lot) * pair.lot, base) +
          ' of ' +
          pretty(after, base) +
          ' · sold in steps of ' +
          pretty(pair.lot, base),
      ]);
  }
  if (result.remaining && result.fills.length === 60)
    rows.push(['Visible depth', '60 levels. More may fill within the limit.']);
  return { order, rows, fills: result.fills, enough, own, pay, remaining: result.remaining };
}
