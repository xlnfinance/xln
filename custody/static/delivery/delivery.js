import {
  api,
  byId,
  decimal,
  explain,
  group,
  list,
  lockDialog,
  money,
  notify,
  refused,
  short,
  show,
  symbolBalance,
  text,
} from '../shared.js';

const pending = new Set(['submitting', 'sent', 'bank_pending']);
const statuses = {
  quoted: 'Quote ready',
  submitting: 'Submitting delivery',
  sent: 'Sent · awaiting settlement',
  bank_pending: 'Waiting for test operator',
  finalized: 'Delivered to your wallet',
  failed: 'Delivery failed',
  expired: 'Quote expired',
  review: 'Held for reconciliation',
};
const format = (value, asset) => group(value) + ' ' + asset;
const deliveryOwner = me =>
  me?.delivery?.entityId ? 'xln.delivery.' + me.runtimeId + '.' + me.delivery.entityId : null;

export function withdrawalSource(choices, sources, me, selection) {
  if (selection && selection.owner === deliveryOwner(me) && sources.includes(selection.symbol)) return selection.symbol;
  // Prefer a funded direct route to converting another asset.
  const held = choices.filter(
    row => sources.includes(row.symbol) && money(symbolBalance(me, row.symbol), row.decimals) > 0n,
  );
  const first = held.find(row => row.rail === 'xln') ?? held[0];
  return first?.symbol ?? (sources.includes('BTC') ? 'BTC' : (sources[0] ?? ''));
}

function explanation(record) {
  const bank = record.source === 'USD';
  switch (record.status) {
    case 'bank_pending':
      return 'Give this request ID to the local test operator. No funds move until the operator approves this sandbox credit.';
    case 'sent':
      return 'The payment is on its way to your wallet. You can close this window and check back here.';
    case 'submitting':
      return 'Your request is being processed. You can close this window and check back here.';
    case 'finalized':
      return 'The transfer is complete. Check your wallet.';
    case 'failed':
      return 'Delivery to your wallet failed. After a successful conversion, the proceeds remain in your custody balance.';
    case 'review':
      return 'Your reserve is held in custody until reconciliation. Do not submit this request again. Reopen this panel to check for an update.';
    case 'expired':
      return 'Review a new quote to continue.';
    default:
      if (record.asset === record.source)
        return 'Transfer to the wallet address you approved at login. Route fees are included.';
      return bank
        ? 'Local bank sandbox only. A separate test operator must approve this request. No real money is involved.'
        : 'This converts your custody balance and sends the proceeds to your wallet. If delivery fails after conversion, the proceeds stay in custody.';
  }
}

export function createDelivery(state, refresh, fund) {
  const trigger = byId('receive-xln');
  const dialog = byId('receive-dialog');
  const form = byId('receive-form');
  const source = byId('receive-source');
  const asset = byId('receive-asset');
  const amount = byId('receive-amount');
  const quote = byId('receive-quote');
  const confirm = byId('receive-confirm');
  const status = byId('receive-status');
  const warn = message => text('receive-error', message);
  let owner;
  let selection;
  let optionsKey;
  let record;
  let tracking;
  let timer;
  let expiry;
  let submissionError;
  let busy = false;
  let generation = 0;

  function track(id) {
    tracking = id;
    const retained = id || (record?.status === 'review' && record.id);
    trigger.dataset.pending = String(Boolean(retained));
    try {
      if (retained) sessionStorage.setItem(owner, retained);
      else sessionStorage.removeItem(owner);
    } catch {
      /* In-memory tracking still works in a private tab. */
    }
  }

  function setBusy(value) {
    busy = value;
    lockDialog(dialog, value);
    for (const input of form.elements) input.disabled = value;
    quote.disabled = confirm.disabled = value;
    byId('receive-edit').disabled = value;
  }

  function syncForm() {
    if (busy || record || tracking) return;
    const choices = state.config.assets.filter(row => row.enabled);
    const sources = choices
      .filter(row => row.rail === 'native')
      .concat(choices.filter(row => row.rail === 'xln'))
      .map(row => row.symbol);
    if (state.me.delivery.bankDemo) sources.push('USD');
    const key = JSON.stringify([sources, choices.map(row => row.symbol), source.value]);
    if (optionsKey !== key) {
      const previous = source.value;
      source.replaceChildren(
        ...sources.map(value => new Option(value === 'USD' ? 'USD · Local bank sandbox' : value + ' · Custody', value)),
      );
      source.value = withdrawalSource(choices, sources, state.me, selection);
      if (selection && selection.symbol !== source.value) selection = null;
      if (previous && previous !== source.value) amount.value = '';
      const from = choices.find(row => row.symbol === source.value);
      const quoteSymbol = source.value === 'USD' ? 'USDC' : from?.rail === 'xln' ? from.symbol : null;
      const destinations = choices.filter(row => row.rail === 'xln' && (!quoteSymbol || row.symbol === quoteSymbol));
      const wanted = asset.value || 'USDC';
      asset.replaceChildren(...destinations.map(row => new Option(row.symbol + ' · wallet', row.symbol)));
      if (destinations.some(row => row.symbol === wanted)) asset.value = wanted;
      optionsKey = JSON.stringify([sources, choices.map(row => row.symbol), source.value]);
    }
    const bank = source.value === 'USD';
    const available = symbolBalance(state.me, source.value);
    const enabled = Boolean(source.value && asset.value);
    text('receive-target', short(state.me.delivery.entityId));
    text('receive-unit', source.value);
    text('receive-balance', format(available, source.value));
    show('receive-funding', !bank && Boolean(source.value));
    byId('receive-info').dataset.bank = String(bank);
    const market = state.config.markets.find(row => row.base === source.value && row.quote === asset.value);
    amount.placeholder = market?.lot || '0.00';
    amount.disabled = !enabled;
    show('receive-max', !bank && Number(available) > 0);
    text('receive-deposit', 'Deposit ' + source.value);
    text(
      'receive-info',
      !enabled
        ? 'No delivery routes are available right now.'
        : bank
          ? 'Local bank sandbox · 1 test USD = 1 USDC before fees. A test operator must approve the request. No real funds.'
          : source.value === asset.value
            ? 'The network route fee comes out of this amount. Select Max to send your available balance.'
            : 'Pay from your custody balance. ' +
              (market ? 'Order step ' + format(market.lot, source.value) + '. ' : '') +
              'Review the rate and fees before confirming.',
    );
    quote.disabled = !enabled;
    if (!enabled) return text('receive-validation', '');
    const decimals = bank ? 2 : choices.find(row => row.symbol === source.value).decimals;
    const balance = bank ? null : money(available, decimals);
    let issue = '';
    try {
      const units = amount.value.trim() ? money(amount.value.trim(), decimals) : 0n;
      if (balance !== null && (balance === 0n || units > balance))
        issue = 'Insufficient custody balance. Deposit ' + source.value + ' to continue.';
      else if (amount.value && !units) issue = 'Enter a positive amount.';
      else if (market && units % money(market.lot, decimals))
        issue = 'Use multiples of ' + format(market.lot, source.value) + '.';
    } catch (error) {
      issue = error.message;
    }
    text('receive-validation', issue);
    quote.disabled = Boolean(issue);
  }

  function edit() {
    clearTimeout(timer);
    clearInterval(expiry);
    record = submissionError = null;
    track(null);
    warn('');
    show('receive-form', true);
    show('receive-review', false);
    text('receive-title', 'Withdraw to your wallet');
    syncForm();
  }

  function tick() {
    const seconds = Math.ceil((record.expiresAt - Date.now()) / 1000);
    if (seconds <= 0) {
      clearInterval(expiry);
      status.dataset.status = 'expired';
      text('receive-status', statuses.expired);
      text('receive-message', 'Review a new quote to continue.');
      show('receive-confirm', false);
    } else text('receive-status', 'Quote valid for ' + seconds + 's');
  }

  function display(next) {
    if (!next?.id || !Object.hasOwn(statuses, next.status) || (tracking && tracking !== next.id)) {
      throw new Error('Could not match this delivery.');
    }
    const previous = record?.status;
    record = next;
    clearInterval(expiry);
    track(pending.has(record.status) ? record.id : null);
    const quoted = record.status === 'quoted';
    const editable = quoted || record.status === 'expired';
    const bank = record.source === 'USD';
    const direct = record.source === record.asset;
    const unit = record.asset;
    // The next check of a refused request only says that nothing was sent. The reason must stay on the screen.
    warn(editable && submissionError ? submissionError : '');
    show('receive-form', false);
    show('receive-review', true);
    text('receive-title', quoted ? 'Review delivery' : 'Delivery to your wallet');
    text('receive-caption', record.status === 'finalized' ? 'Received in your wallet' : 'Amount after fees');
    text('receive-net', format(record.net, unit));
    status.dataset.status = record.status;
    text('receive-status', statuses[record.status]);
    text('receive-entity', record.entityId);
    text('receive-id', record.id);
    text('receive-id-label', bank ? 'Local bank sandbox · request ID' : 'Delivery reference');
    show('receive-reference', !quoted);
    const rows = [
      [bank ? 'Test amount' : 'From custody', format(record.amount, record.source)],
      ...(direct
        ? []
        : [
            [bank ? 'Rate' : 'Minimum price', '1 ' + record.source + ' = ' + format(bank ? '1' : record.price, unit)],
            ['Before fees', format(record.gross, unit)],
            ['Trading fee', format(record.tradeFee, unit)],
          ]),
      ['Route fee', format(record.routeFee, unit)],
    ];
    const decimals = state.config.assets.find(row => row.symbol === unit)?.decimals;
    if (decimals != null) {
      const atoms = value => money(value, decimals);
      const change = atoms(record.gross) - atoms(record.tradeFee) - atoms(record.routeFee) - atoms(record.net);
      if (change > 0n) rows.push(['Remainder in custody', format(decimal(change, decimals), unit)]);
    }
    byId('receive-details').innerHTML = list(rows);
    text('receive-message', explanation(record));
    show('receive-confirm', quoted);
    show('receive-edit', editable);
    show('receive-done', !editable);
    text('receive-done', tracking ? 'Close' : 'Done');
    text('receive-confirm', bank ? 'Request test credit' : direct ? 'Send to wallet' : 'Convert and send');
    if (quoted) {
      tick();
      expiry = setInterval(tick, 1000);
    }
    if (previous !== record.status) {
      dialog.scrollTop = 0;
      if (!dialog.open) notify(statuses[record.status]);
      if (!quoted) refresh();
    }
  }

  // Persist only the submitted id. A reload always consults the server before offering another action.
  async function follow(submit = false) {
    if (!tracking) return;
    const current = generation;
    const id = tracking;
    clearTimeout(timer);
    try {
      const result = submit ? await api('delivery', { id }) : await api('delivery?id=' + encodeURIComponent(id));
      if (current !== generation) return;
      display(result);
    } catch (error) {
      if (current !== generation) return;
      if (!submit && error.status === 404) {
        edit();
        warn(explain(error));
      } else {
        if (submit && refused(error)) submissionError = explain(error);
        warn(explain(error) + ' Checking delivery status…');
      }
    } finally {
      if (current === generation) {
        if (submit) setBusy(false);
        if (tracking) timer = setTimeout(follow, document.hidden ? 4500 : 1400);
      }
    }
  }

  form.onsubmit = async event => {
    event.preventDefault();
    if (busy || quote.disabled || !owner) return;
    const current = generation;
    const input = { source: source.value, asset: asset.value, amount: amount.value.trim() };
    setBusy(true);
    warn('');
    try {
      const result = await api('delivery/quote', input);
      if (current === generation) display(result);
    } catch (error) {
      if (current === generation) warn(explain(error));
    } finally {
      if (current === generation) setBusy(false);
    }
  };

  confirm.onclick = () => {
    if (busy || tracking || record?.status !== 'quoted' || !owner) return;
    if (Date.now() >= record.expiresAt) return tick();
    clearInterval(expiry);
    submissionError = null;
    warn('');
    setBusy(true);
    track(record.id);
    show('receive-edit', false);
    show('receive-confirm', false);
    text('receive-status', 'Checking delivery…');
    follow(true);
  };

  byId('receive-edit').onclick = edit;
  byId('receive-max').onclick = () => {
    const available = symbolBalance(state.me, source.value);
    const market = state.config.markets.find(row => row.base === source.value && row.quote === asset.value);
    const decimals = state.config.assets.find(row => row.symbol === source.value).decimals;
    const step = market ? money(market.lot, decimals) : 1n;
    amount.value = decimal((money(available, decimals) / step) * step, decimals);
    warn('');
    syncForm();
  };
  byId('receive-deposit').onclick = () => {
    dialog.close();
    fund(source.value, 'deposit');
  };
  source.onchange = () => {
    selection = { owner, symbol: source.value };
    amount.value = '';
    warn('');
    syncForm();
  };
  asset.onchange = amount.oninput = () => {
    warn('');
    syncForm();
  };
  trigger.onclick = () => {
    // A deposit may have landed between login and opening the form.
    if (!selection && !amount.value) optionsKey = null;
    if (!tracking && !record) edit();
    if (!tracking && record?.status === 'review') {
      track(record.id);
      follow();
    }
    dialog.showModal();
  };
  dialog.onclose = () => {
    if (owner && !tracking && !busy && record?.status !== 'review') edit();
  };

  function render() {
    const key = state.config.mode === 'custody' ? deliveryOwner(state.me) : null;
    show('receive-xln', Boolean(key));
    if (owner !== key) {
      owner = key;
      generation++;
      clearTimeout(timer);
      clearInterval(expiry);
      dialog.close();
      setBusy(false);
      record = tracking = optionsKey = selection = submissionError = null;
      source.replaceChildren();
      asset.replaceChildren();
      amount.value = '';
      if (!owner) return;
      try {
        tracking = sessionStorage.getItem(owner);
      } catch {
        /* No persisted request. */
      }
      if (tracking) {
        trigger.dataset.pending = 'true';
        show('receive-form', false);
        show('receive-review', false);
        text('receive-title', 'Checking the delivery…');
        warn('');
        dialog.showModal();
        follow();
      } else edit();
    }
    if (owner && dialog.open) syncForm();
  }
  return { render };
}
