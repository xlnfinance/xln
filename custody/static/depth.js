import { byId, decimal, empty, esc, fixedDecimal, group, money, stepPlaces, text, clock, mark, each } from './shared.js';
import { px, qty } from './market.js';

const total = rows => rows.at(-1)?.cumulative || 0n;
const max = (a, b) => (a > b ? a : b);
const ratio = (value, extent, width) => (extent ? (value * width) / extent : 0n);
const priceAt = (level, pair) => (level ? px(level.price, pair) : '—');

export function renderPair(pair) {
  text('pair', pair.base.symbol + ' / ' + pair.quote.symbol);
  document.title = pair.base.symbol + '/' + pair.quote.symbol + ' · Bridge';
  byId('pair-icon').innerHTML = mark(pair.base.symbol);
  each('[data-base]', node => {
    node.textContent = pair.base.symbol;
  });
  each('[data-quote]', node => {
    node.textContent = pair.quote.symbol;
  });
  text('tick-label', 'Tick ' + px(pair.tick, pair));
  text('lot-label', 'Order step ' + qty(pair.lot, pair) + ' ' + pair.base.symbol);
}

function plot(rows, side, x, y) {
  if (!rows.length) return '';
  const first = x(rows[0].price);
  const path = 'M' + first + ' 188 ' + rows.map(row => 'H' + x(row.price) + ' V' + y(row.cumulative)).join(' ');
  const points = rows
    .map(row => '<circle cx="' + x(row.price) + '" cy="' + y(row.cumulative) + '" r="2.4" fill="currentColor"/>')
    .join('');
  return (
    '<g class="' +
    side +
    '"><defs><linearGradient id="' +
    side +
    '-fill" x2="0" y2="1">' +
    '<stop stop-color="currentColor" stop-opacity=".26"/><stop offset="1" stop-color="currentColor" stop-opacity=".035"/></linearGradient></defs>' +
    '<path fill="url(#' +
    side +
    '-fill)" d="' +
    path +
    ' V188Z"/>' +
    '<path d="' +
    path +
    '" stroke="currentColor" stroke-width="2" fill="none" vector-effect="non-scaling-stroke"/>' +
    points +
    '</g>'
  );
}

function renderDepth({ bids, asks }, pair) {
  const chart = byId('chart');
  if (!asks.length && !bids.length) {
    chart.innerHTML = empty('Depth will appear when the first limit orders arrive.');
    return;
  }
  const low = bids.at(-1)?.price ?? asks[0].price;
  const high = asks.at(-1)?.price ?? bids[0].price;
  const peak = max(total(bids), total(asks));
  const x = p => (low === high ? 240n : 4n + ratio(p - low, high - low, 472n));
  const y = amount => 188n - ratio(amount, peak, 177n);
  const heading = 'Cumulative size · ' + esc(pair.base.symbol);
  chart.innerHTML =
    '<div class="depth-cap">' +
    heading +
    '<span>' +
    qty(peak, pair) +
    '</span></div>' +
    '<svg role="img" aria-label="' +
    heading +
    '" viewBox="0 0 480 192" preserveAspectRatio="none">' +
    '<path d="M0 11H480 M0 55H480 M0 100H480 M0 144H480 M0 188H480 M120 11V188 M240 11V188 M360 11V188" stroke="#e4e4e7" stroke-dasharray="3 4"/>' +
    plot(bids, 'bid', x, y) +
    plot(asks, 'ask', x, y) +
    '</svg>' +
    '<div class="depth-cap"><span>' +
    px(low, pair) +
    '</span><span>' +
    esc(pair.quote.symbol) +
    '</span><span>' +
    px(high, pair) +
    '</span></div>';
}

function renderLevels(rows, side, pair, extent) {
  const asks = side === 'asks';
  const node = byId(side);
  const list = rows.slice(0, 10);
  if (asks) list.reverse();
  node.innerHTML =
    list
      .map(row => {
        const width = ratio(row.cumulative, extent, 100n);
        const price = decimal(row.price, pair.quote.decimals);
        return (
          '<button type="button" class="columns level" data-price="' +
          price +
          '" title="Use ' +
          price +
          ' as limit">' +
          '<svg aria-hidden="true"><rect width="' +
          width +
          '%" height="100%"/></svg>' +
          '<span class="' +
          (asks ? 'ask' : 'bid') +
          '">' +
          px(row.price, pair) +
          '</span><span>' +
          qty(row.amount, pair) +
          '</span><span>' +
          qty(row.cumulative, pair) +
          '</span></button>'
        );
      })
      .join('') || empty('No ' + side);
}

function renderRatio(bids, asks, pair) {
  const bidSize = total(bids);
  const askSize = total(asks);
  const sum = bidSize + askSize;
  byId('ratio-bar').parentElement.hidden = !sum;
  byId('ratio-bar').style.width = ratio(bidSize, sum, 100n) + '%';
  text('bid-volume', qty(bidSize, pair) + ' bid');
  text('ask-volume', qty(askSize, pair) + ' ask');
}

/** The panes without an answered book: they say why, never that there are no orders. */
export function renderNoBook(words) {
  text('liquidity', words);
  byId('liquidity').classList.remove('live');
  for (const id of ['best-bid', 'best-ask', 'spread', 'mid', 'last']) text(id, '—');
  for (const id of ['chart', 'asks', 'bids', 'trades']) byId(id).innerHTML = empty(words);
  byId('ratio-bar').parentElement.hidden = true;
  text('bid-volume', '');
  text('ask-volume', '');
}

export function renderBook(book, pair, simulation = false) {
  const { bids, asks, trades } = book;
  const both = bids.length && asks.length;
  const spread = both ? asks[0].price - bids[0].price : 0n;
  const mid = both ? (asks[0].price + bids[0].price) * 5n : 0n;
  const status = simulation ? 'Test book' : 'Live book';
  const state = both ? status : bids.length || asks.length ? 'One-sided' : 'No liquidity';
  text('liquidity', pair.enabled ? state : 'Native settlement offline');
  byId('liquidity').classList.toggle('live', Boolean(pair.enabled && both));
  text('best-bid', priceAt(bids[0], pair));
  text('best-ask', priceAt(asks[0], pair));
  text('spread', both ? px(spread, pair) : '—');
  const tickDecimals = stepPlaces(pair.tick, pair.quote.decimals);
  const midRounded = both ? (asks[0].price + bids[0].price + 1n) / 2n : 0n;
  text('mid', both ? group(fixedDecimal(midRounded, pair.quote.decimals, tickDecimals)) : '—');
  text('last', trades.length ? px(money(trades[0].price, pair.quote.decimals), pair) : '—');
  const extent = max(total(bids.slice(0, 10)), total(asks.slice(0, 10)));
  renderLevels(asks, 'asks', pair, extent);
  renderLevels(bids, 'bids', pair, extent);
  renderRatio(bids, asks, pair);
  renderDepth(book, pair);
  byId('trades').innerHTML =
    trades
      .slice(0, 10)
      .map(
        t =>
          '<div class="columns print"><span class="' +
          (t.side === 'buy' ? 'bid' : 'ask') +
          '">' +
          esc(px(money(t.price, pair.quote.decimals), pair)) +
          '</span><span>' +
          esc(qty(money(t.amount, pair.base.decimals), pair)) +
          '</span><span>' +
          esc(clock(t.createdAt)) +
          '</span></div>',
      )
      .join('') || empty('No trades in this market yet.');
}
