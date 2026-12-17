import { api, byId, clock, each, empty, esc, group, mark, notify, short } from './shared.js';

const timestamp = value =>
  esc(new Date(value).toLocaleDateString([], { day: 'numeric', month: 'short' }) + ' · ' + clock(value));
const side = value => '<span class="side ' + (value === 'buy' ? 'bid' : 'ask') + '">' + esc(value) + '</span>';
const status = value => '<span class="status" data-status="' + esc(value) + '">' + esc(value) + '</span>';
const ref = value => '<span class="ref" title="' + esc(value) + '">' + esc(short(value || '—')) + '</span>';
const money = value => esc(group(value));

function table(heads, rows, fallback) {
  if (rows.length === 0) return empty(fallback);
  const titles = heads.map(head => '<th scope="col">' + esc(head) + '</th>').join('');
  return '<table><thead><tr>' + titles + '</tr></thead><tbody>' + rows.join('') + '</tbody></table>';
}

function balances(state) {
  const { me, config } = state;
  const rows = config.assets.map(asset => {
    const held = me.portfolio?.find(row => row.symbol === asset.symbol);
    const token = me.tokens?.find(row => row.symbol === asset.symbol);
    const available = held?.available ?? '0';
    const displayed = token?.amountDisplay ?? group(available);
    const online = asset.enabled || config.mode === 'simulation';
    const symbol = esc(asset.symbol);
    const link = (open, action, title) =>
      open
        ? `<button class="link" data-fund="${action}" aria-label="${title} ${symbol}">${title}</button>`
        : `<small>${title} paused</small> `;
    const action = online
      ? link(asset.deposits, 'deposit', 'Deposit') + link(asset.withdrawals, 'withdraw', 'Withdraw')
      : '<small>Network offline</small>';
    return (
      '<tr class="token-card" data-asset="' +
      symbol +
      '">' +
      '<td><span class="asset-name">' +
      mark(asset.symbol) +
      '<strong class="token-name">' +
      symbol +
      '</strong>' +
      '<small>' +
      esc(asset.network) +
      '</small></span></td>' +
      '<td class="token-balance" data-available="' +
      esc(available) +
      '">' +
      esc(displayed) +
      '</td>' +
      '<td>' +
      money(held?.held ?? '0') +
      '</td><td>' +
      action +
      '</td></tr>'
    );
  });
  return table(['Asset', 'Available', 'In orders', 'Funding'], rows, 'No listed assets.');
}

function orders(me, open, cancelling) {
  const rows = me.orders
    .filter(order => !open || order.status === 'open')
    .map(order => {
      const action =
        order.status === 'open'
          ? '<button class="link" data-cancel="' +
            esc(order.id) +
            (cancelling.has(order.id) ? '" disabled>Sending…' : '">Cancel') +
            '</button>'
          : '';
      return (
        '<tr data-order="' +
        esc(order.id) +
        '"><td>' +
        esc(order.market) +
        '</td><td>' +
        side(order.side) +
        '</td><td>' +
        money(order.price) +
        '</td><td>' +
        money(order.amount) +
        '</td><td>' +
        money(order.remaining) +
        '</td><td>' +
        esc(order.timeInForce || '—') +
        (order.postOnly ? ' · Post only' : '') +
        '</td><td>' +
        timestamp(order.createdAt) +
        '</td><td>' +
        status(order.status) +
        '</td><td>' +
        action +
        '</td></tr>'
      );
    });
  return table(
    ['Market', 'Side', 'Limit', 'Amount', 'Remaining', 'Policy', 'Placed', 'Status', ''],
    rows,
    open ? 'No open orders.' : 'No orders yet.',
  );
}

function fills(me) {
  const rows = me.fills.map(
    fill =>
      '<tr data-fill="' +
      esc(fill.id) +
      '"><td>' +
      esc(fill.market) +
      '</td><td>' +
      side(fill.side) +
      '</td><td>' +
      money(fill.price) +
      '</td><td>' +
      money(fill.amount) +
      '</td><td>' +
      money(fill.fee) +
      ' ' +
      esc(fill.feeAsset) +
      '</td><td>' +
      esc(fill.liquidity || '—') +
      '</td><td>' +
      timestamp(fill.createdAt) +
      '</td></tr>',
  );
  return table(['Market', 'Side', 'Price', 'Amount', 'Fee', 'Liquidity', 'Time'], rows, 'No fills yet.');
}

function transfers(me) {
  const items = [...(me.transfers || [])];
  const known = new Set(items.map(item => item.id));
  for (const item of me.activity ?? []) {
    if (known.has(item.id)) continue;
    const asset = me.tokens?.find(token => token.tokenId === item.tokenId);
    items.push({
      ...item,
      symbol: asset?.symbol,
      direction:
        item.kind === 'deposit' && item.rail !== 'account' ? 'Deposit · ' + item.rail.toUpperCase() : item.kind,
      amount: item.requestedAmountDisplay || item.amountDisplay,
      txId: item.hashlock || item.id,
      address: item.counterpartyEntityId,
    });
  }
  const rows = items
    .sort((a, b) => b.createdAt - a.createdAt)
    .map(
      item =>
        '<tr class="activity-row" data-transfer="' +
        esc(item.id) +
        '"><td>' +
        esc(item.direction) +
        '</td><td>' +
        esc(item.symbol) +
        '</td><td>' +
        esc(item.amount) +
        '</td><td>' +
        esc(item.feeDisplay || item.fee || '—') +
        '</td><td>' +
        ref(item.address) +
        '</td><td>' +
        ref(item.txId || item.id) +
        '</td><td>' +
        timestamp(item.createdAt) +
        '</td><td>' +
        status(item.status) +
        (item.status === 'held'
          ? '<div class="error">Not credited. The deposit is below the minimum, or deposits are paused.</div>'
          : '') +
        (item.error ? '<div class="error">' + esc(item.error) + '</div>' : '') +
        '</td></tr>',
    );
  return table(
    ['Type', 'Asset', 'Amount', 'Fee', 'Address', 'Reference', 'Time', 'Status'],
    rows,
    'No deposits or withdrawals yet.',
  );
}

export function createHistory(state, refresh, fund) {
  const node = byId('history');
  const cancelling = new Set();
  let tab = 'balances';
  let rendered;
  function render() {
    const { me } = state;
    const pages = {
      balances: () => balances(state),
      open: () => orders(me, true, cancelling),
      orders: () => orders(me, false, cancelling),
      fills: () => fills(me),
      transfers: () => transfers(me),
    };
    const next = me ? pages[tab]() : empty('Log in with your XLN wallet to view account activity.');
    if (next === rendered) return;
    rendered = next;
    node.innerHTML = next;
    const headings = [...node.querySelectorAll('th')].map(cell => cell.textContent);
    for (const row of node.querySelectorAll('tbody tr')) {
      for (const cell of row.cells) cell.dataset.label = headings[cell.cellIndex] || '';
    }
  }
  function select(name) {
    tab = name;
    each('[data-tab]', item => item.setAttribute('aria-pressed', String(tab === item.dataset.tab)));
    node.scrollLeft = node.scrollTop = 0;
    render();
  }
  each('[data-tab]', item => {
    item.onclick = () => select(item.dataset.tab);
  });
  node.onclick = async event => {
    const button = event.target.closest('button');
    if (!button || !state.me) return;
    if (button.dataset.fund) return fund(button.closest('[data-asset]').dataset.asset, button.dataset.fund);
    const id = button.dataset.cancel;
    if (!id || cancelling.has(id)) return;
    cancelling.add(id);
    render();
    try {
      const { order } = await api('cancel', { id });
      notify(order.market + ' order · ' + order.status);
    } catch (error) {
      notify(error.message);
    } finally {
      await refresh();
      cancelling.delete(id);
      render();
    }
  };
  return { select, render };
}
