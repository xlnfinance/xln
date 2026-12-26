import {
  byId,
  decimal,
  each,
  esc,
  explain,
  group,
  list,
  lockDialog,
  notify,
  pressed,
  pretty,
  repeatable,
  show,
  symbolBalance,
  text,
} from './shared.js';
import { preview, px, qty, maxSize, phaseNote, rates, shortfall } from './market.js';

export function createTicket(state, refresh, login, fund) {
  const quick = byId('quick-mode');
  const limit = byId('limit-mode');
  const quantity = byId('quantity');
  const price = byId('price');
  const review = byId('review-order');
  const dialog = byId('order-dialog');
  const confirm = byId('confirm-order');
  let pending;
  let submitting = false;

  function read() {
    const swap = quick.getAttribute('aria-pressed') === 'true';
    return {
      side: byId('buy').getAttribute('aria-pressed') === 'true' ? 'buy' : 'sell',
      quick: swap,
      amount: quantity.value.trim(),
      price: price.value.trim(),
      postOnly: !swap && byId('post-only').checked,
      slippage: byId('slippage').value,
    };
  }

  function render() {
    if (!state.pair) return;
    const { pair, me } = state;
    const form = read();
    const buy = form.side === 'buy';
    const pay = buy ? pair.quote : pair.base;
    const balance = symbolBalance(me, pay.symbol);
    text('available', me ? group(balance) + ' ' + pay.symbol : '—');
    show('parts', Boolean(me));
    show('price-field', !form.quick);
    show('maker-field', !form.quick);
    show('slippage-field', form.quick);
    text(
      'policy',
      form.quick
        ? 'Fill the entire amount now or cancel. ' + rates(pair) + '.'
        : form.postOnly
          ? 'Rest on the book or cancel. Maker fee 0%.'
          : 'Remainder stays open until cancelled. ' + rates(pair) + '.',
    );
    review.classList.toggle('sell-action', !buy && Boolean(me));
    review.disabled = submitting || (Boolean(me) && !state.ready);
    review.textContent = me ? 'Review ' + form.side + ' · ' + pair.base.symbol : 'Log in with your wallet';
    text('order-error', '');
    let rows = [
      ['Required balance', '—'],
      ['Trading fee', '—'],
      ['Est. receive', '—'],
    ];
    const closed = phaseNote(pair, form);
    if (closed) {
      text('order-error', closed);
      if (me) review.disabled = true;
    } else if (state.ready && form.amount) {
      try {
        const result = preview(pair, state.book, form, me);
        rows = result.rows;
        if (me && !result.enough) {
          text('order-error', shortfall(pair, form.side, balance));
          review.textContent = 'Deposit ' + pay.symbol;
        }
      } catch (error) {
        text('order-error', error.message);
        if (me) review.disabled = true;
      }
    } else if (me && !state.ready)
      text('order-error', pair.enabled ? 'Waiting for a current order book.' : 'Not listed on this exchange.');
    byId('summary').innerHTML = rows
      .map(([key, value]) => '<div><dt>' + esc(key) + '</dt><dd>' + esc(value) + '</dd></div>')
      .join('');
  }

  function mode(swap) {
    pressed('quick-mode', swap);
    pressed('limit-mode', !swap);
    if (!swap && !price.value && state.ready) {
      const top = (read().side === 'buy' ? state.book.bids : state.book.asks)[0];
      if (top) price.value = decimal(top.price, state.pair.quote.decimals);
    }
    render();
  }

  function reviewContent(result) {
    const { order, rows, own, fills, remaining } = result;
    const { pair } = state;
    const orderLabel =
      order.timeInForce === 'FOK' ? 'Fill or kill' : order.postOnly ? 'Post only' : 'Good till cancelled';
    const levels = fills
      .map(
        fill =>
          '<div class="row"><span>' +
          qty(fill.amount, pair) +
          ' × ' +
          px(fill.price, pair) +
          '</span><strong>' +
          esc(pretty(fill.cost, pair.quote)) +
          '</strong></div>',
      )
      .join('');
    const remainder = remaining ? '<p>' + esc(pretty(remaining, pair.base)) + ' may rest on the book.</p>' : '';
    return (
      '<h3>' +
      (order.side === 'buy' ? 'Buy ' : 'Sell ') +
      esc(order.amount + ' ' + pair.base.symbol) +
      '</h3>' +
      '<p>' +
      esc(orderLabel) +
      ' · ' +
      esc(pair.id) +
      '</p>' +
      list(rows) +
      (levels
        ? '<details open><summary>Estimated fills · ' + fills.length + ' levels</summary>' + levels + '</details>'
        : '') +
      remainder +
      (own ? '<p class="error">This may cross your own order. A self-trade will be rejected.</p>' : '') +
      '<p class="note">The book may change before submission. Your limit is fixed. Filled amounts settle in your custody balance.</p>'
    );
  }

  byId('trade-form').onsubmit = event => {
    event.preventDefault();
    if (!state.me) return login();
    if (!state.ready || submitting) return;
    try {
      const result = preview(state.pair, state.book, read(), state.me);
      if (!result.enough) return fund(result.pay.symbol, 'deposit');
      const intent = JSON.stringify([state.me.runtimeId, result.order]);
      pending = repeatable('orders', intent, { ...result.order, clientOrderId: crypto.randomUUID() });
      byId('review-content').innerHTML = reviewContent(result);
      confirm.textContent = state.config.mode === 'simulation' ? 'Confirm test order' : 'Confirm order';
      confirm.classList.toggle('sell-action', result.order.side === 'sell');
      confirm.disabled = false;
      text('review-error', '');
      dialog.showModal();
      dialog.scrollTop = 0;
    } catch (error) {
      text('order-error', error.message);
    }
  };

  confirm.onclick = async () => {
    if (!pending || submitting || !state.me) return;
    if (!state.ready) return text('review-error', 'Market unavailable. Close this review and check the order book.');
    const request = pending;
    const owner = state.me.runtimeId;
    submitting = true;
    confirm.disabled = true;
    lockDialog(dialog, true);
    text('review-error', '');
    try {
      const { order } = await request();
      if (state.me?.runtimeId !== owner) return;
      const label =
        order.status === 'filled'
          ? 'Filled'
          : order.status === 'open'
            ? order.filled === '0'
              ? 'Order open'
              : 'Partially filled'
            : order.status;
      notify(
        label +
          ' · ' +
          order.market +
          ' · ' +
          order.amount +
          (order.status === 'open' ? ' · ' + order.remaining + ' remaining' : ''),
      );
      if (pending === request) {
        dialog.close();
        pending = null;
        quantity.value = '';
      }
    } catch (error) {
      if (pending === request) {
        text('review-error', explain(error));
        confirm.disabled = Boolean(error.status);
        if (!error.status) confirm.textContent = 'Retry same order';
      }
    } finally {
      lockDialog(dialog, false);
      submitting = false;
      await refresh();
      render();
    }
  };

  quick.onclick = () => mode(true);
  limit.onclick = () => mode(false);
  each('#buy,#sell', node => {
    node.onclick = () => {
      pressed('buy', node.id === 'buy');
      pressed('sell', node.id === 'sell');
      render();
    };
  });
  each('[data-share]', node => {
    node.onclick = () => {
      if (!state.ready) return;
      try {
        const value = maxSize(state.pair, state.book, read(), state.me, node.dataset.share);
        quantity.value = value === '0' ? '' : value;
        render();
        if (!quantity.value)
          text(
            'order-error',
            'Your balance is below one order step of ' +
              decimal(state.pair.lot, state.pair.base.decimals) +
              ' ' +
              state.pair.base.symbol +
              '. Add a little more to trade it.',
          );
      } catch (error) {
        text('order-error', error.message);
      }
    };
  });
  byId('trade-form').oninput = render;
  byId('trade-form').onchange = render;
  byId('trade').addEventListener('click', event => {
    const level = event.target.closest('[data-price]');
    if (!level) return;
    price.value = level.dataset.price;
    mode(false);
    quantity.focus();
  });

  return {
    render,
    reset() {
      pending = null;
      dialog.close();
      price.value = '';
      quantity.value = '';
      quantity.placeholder = decimal(state.pair.lot, state.pair.base.decimals);
      byId('post-only').checked = false;
      render();
    },
  };
}
