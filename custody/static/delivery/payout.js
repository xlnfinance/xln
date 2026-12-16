import { api, byId, decimal, group, lockDialog, money, notify, show, symbolBalance, text } from '../shared.js';

const supported = ['BTC', 'SOL'];
const active = new Set(['reserved', 'sent']);
const statuses = {
  quoted: 'Review quote',
  reserved: 'Reserved for withdrawal',
  sent: 'Sent · awaiting confirmation',
  finalized: 'Confirmed on chain',
  failed: 'Withdrawal failed',
  expired: 'Quote expired',
};
const format = (value, unit = 'USDC') => group(value) + ' ' + unit;
const warn = message => text('payout-error', message);
const issues = {
  INVALID_NETWORK_REFERENCE: 'Enter a single receiving address.',
  INVALID_DESTINATION: 'Check the destination address for the selected network.',
  NATIVE_NETWORK_CHANGED: 'The network changed. Check the address and request a new quote.',
  MARKET_OFFLINE: 'This market is offline. Try again when it reopens.',
  NETWORK_UNAVAILABLE: 'The network is unavailable. Try again shortly.',
  NATIVE_NETWORK_DISABLED: 'Withdrawals are offline for this network.',
  INSUFFICIENT_BOOK_DEPTH: 'There are too few sell orders to fill this purchase. Try a smaller amount.',
  PRICE_CHANGED_REVIEW_AGAIN: 'The market price changed. Edit to review a fresh quote.',
  QUOTE_EXPIRED: 'This quote expired. Edit to review a fresh quote.',
  'Insufficient custody balance': 'Your available USDC cannot cover the maximum reserve. Reduce the amount or deposit USDC.',
};
const explain = error => Object.hasOwn(issues, error.message) ? issues[error.message] : error.message;

function explanation({ symbol, status }) {
  switch (status) {
    case 'quoted':
      return 'Check the full address and network. Confirming buys ' + symbol + ' and requests a withdrawal. If withdrawal fails, the purchased coins stay in custody.';
    case 'reserved':
      return 'Your purchase filled. The coins are reserved while the operator processes the withdrawal. You can close this window and check back here.';
    case 'sent':
      return 'Waiting for the network to confirm this transaction. You can close this window and check back here.';
    case 'failed':
      return 'The withdrawal failed. Your purchased ' + symbol + ' stays in custody. Check your balance in Funds before sending again.';
    case 'expired':
      return 'Edit the request to review a fresh price.';
    case 'finalized':
      return 'The network confirmed the transfer to the address above.';
  }
}

export function createPayout(state, refresh, fund, askWallet) {
  const trigger = byId('send-chain');
  const dialog = byId('payout-dialog');
  const form = byId('payout-form');
  const asset = byId('payout-symbol');
  const amount = byId('payout-amount');
  const address = byId('payout-address');
  const quote = byId('payout-quote');
  const confirm = byId('payout-confirm');
  const status = byId('payout-status');
  const balance = () => symbolBalance(state.me, 'USDC');
  const token = symbol => state.config.assets.find(row => row.symbol === symbol);
  const market = symbol => state.config.markets.find(row => row.base === symbol && row.quote === 'USDC');
  const online = symbol => token(symbol)?.enabled && token('USDC')?.enabled && market(symbol)?.enabled;
  let owner, optionsKey, record, tracking, timer, expiry, submissionError;
  let busy = false;
  let generation = 0;

  function setBusy(value) {
    busy = value;
    lockDialog(dialog, value);
    for (const field of form.elements) field.disabled = value;
    byId('payout-edit').disabled = confirm.disabled = value;
  }

  // Only a server-assigned ID is persisted. Reopening or reloading never posts an order.
  function remember(id) {
    trigger.dataset.pending = String(Boolean(id));
    try {
      if (id) sessionStorage.setItem(owner, id);
      else sessionStorage.removeItem(owner);
    } catch {
      // The open tab can still follow a request when storage is unavailable.
    }
  }

  function syncForm() {
    if (!owner || busy || record || tracking) return;
    const choices = supported.filter(symbol => token(symbol)?.rail === 'native');
    const key = JSON.stringify(choices.map(symbol => [symbol, token(symbol).network, online(symbol)]));
    if (key !== optionsKey) {
      const previous = asset.value;
      asset.replaceChildren(...choices.map(symbol => {
        const option = new Option(symbol + ' · ' + token(symbol).network + (online(symbol) ? '' : ' · Offline'), symbol);
        option.disabled = !online(symbol);
        return option;
      }));
      // A network change must never move a draft address to another chain.
      const draft = previous && (amount.value || address.value);
      asset.value = (draft || online(previous)) ? previous : choices.find(online) || choices[0] || '';
      optionsKey = key;
    }
    const symbol = asset.value;
    const enabled = online(symbol);
    const lot = market(symbol)?.lot;
    const funded = money(balance(), token('USDC').decimals) > 0n;
    text('payout-balance', format(balance()));
    text('payout-unit', symbol);
    text('payout-step', enabled ? 'Order step ' + format(lot, symbol) : '');
    amount.placeholder = lot || '0.00';
    address.placeholder = symbol ? token(symbol).network + ' address' : 'Wallet address';
    amount.disabled = address.disabled = !enabled;
    text('payout-hint', !enabled
      ? choices.some(online) ? 'This network is offline. Select another network to continue.' : 'Bitcoin and Solana withdrawals are offline. Check back when a network is available.'
      : 'Buy with your available USDC. The trading fee comes out of the purchase. The operator pays the network fee.');
    let issue = '';
    if (enabled && !funded) issue = 'Deposit USDC from XLN to fund this purchase.';
    else if (enabled && amount.value.trim()) {
      const { decimals } = token(symbol);
      try {
        const quantity = money(amount.value, decimals);
        if (!quantity || quantity % money(lot, decimals)) issue = 'Use a positive multiple of ' + format(lot, symbol) + '.';
        else if (/\s/.test(address.value.trim())) issue = 'Use a single address without spaces.';
      } catch (error) {
        issue = error.message;
      }
    }
    text('payout-validation', issue);
    quote.disabled = !enabled || Boolean(issue) || !address.value.trim() || !amount.value.trim();
  }

  function edit() {
    clearInterval(expiry);
    clearTimeout(timer);
    tracking = record = submissionError = null;
    remember(null);
    warn('');
    text('payout-title', 'Send coins to an address');
    show('payout-review', false);
    show('payout-form', true);
    syncForm();
    dialog.scrollTop = 0;
  }

  function updateQuote() {
    if (record?.status !== 'quoted' || tracking) return;
    const seconds = Math.ceil((record.expiresAt - Date.now()) / 1000);
    if (seconds <= 0) {
      clearInterval(expiry);
      status.removeAttribute('aria-live');
      status.dataset.status = 'expired';
      text('payout-status', statuses.expired);
      text('payout-message', explanation({ status: 'expired' }));
      show('payout-confirm', false);
      return;
    }
    const decimals = token('USDC').decimals;
    const funded = money(balance(), decimals) >= money(record.maxCost, decimals);
    const enabled = online(record.symbol) && token(record.symbol).network === record.network;
    text('payout-status', 'Quote valid for ' + seconds + 's');
    text('payout-message', !enabled ? 'Network unavailable. Edit to request a new price.'
      : !funded ? 'Your balance no longer covers the maximum debit. Edit to deposit USDC.' : explanation(record));
    confirm.disabled = busy || !enabled || !funded || Boolean(submissionError);
  }

  function display(next) {
    if (!next?.id || !Object.hasOwn(statuses, next.status) || !supported.includes(next.symbol) ||
      (tracking && tracking !== next.id)) throw new Error('Unable to match this payout.');
    const previous = record?.status;
    record = next;
    const quoted = record.status === 'quoted';
    const editable = quoted || record.status === 'expired';
    const unit = record.symbol;
    const spent = !editable && record.spent != null;
    tracking = active.has(record.status) ? record.id : null;
    clearInterval(expiry);
    warn(quoted && submissionError ? submissionError : '');
    text('payout-title', editable ? 'Review withdrawal' : 'Chain withdrawal');
    show('payout-form', false);
    show('payout-review', true);
    status.dataset.status = record.status;
    status.setAttribute('aria-live', quoted ? 'off' : 'polite');
    text('payout-status', statuses[record.status]);
    text('payout-caption', record.status === 'failed' ? 'Remaining in custody' :
      record.status === 'finalized' ? 'Sent to recipient' : 'Recipient gets');
    text('payout-net', format(record.net, unit));
    text('payout-network', record.network);
    text('payout-target', record.address);
    text('payout-size', format(record.amount, unit));
    text('payout-price', format(record.price) + ' / ' + unit);
    text('payout-fee', format(record.fee, unit));
    text('payout-network-fee', format(record.networkFee, unit));
    text('payout-cost', format(record.cost));
    text('payout-max-cost', format(record.maxCost));
    show('payout-actual', spent);
    text('payout-spent', spent ? format(record.spent) : '');
    show('payout-reference', !editable);
    text('payout-id', record.id);
    show('payout-tx-label', Boolean(record.txId));
    show('payout-tx', Boolean(record.txId));
    text('payout-tx', record.txId || '');
    text('payout-message', explanation(record));
    show('payout-edit', editable);
    show('payout-confirm', quoted && !submissionError);
    show('payout-done', !editable);
    text('payout-done', tracking ? 'Close' : 'Done');
    if (editable) {
      asset.value = unit;
      amount.value = record.amount;
      address.value = record.address;
    }
    if (quoted) {
      updateQuote();
      expiry = setInterval(updateQuote, 1000);
    }
    if (previous !== record.status) {
      dialog.scrollTop = 0;
      if (!dialog.open) notify(statuses[record.status]);
      if (!editable) refresh();
    }
  }

  async function follow(submit = false) {
    const id = tracking;
    const current = generation;
    if (!id) return;
    clearTimeout(timer);
    try {
      const result = submit ? await api('payout', { id }) : await api('payout?id=' + encodeURIComponent(id));
      if (current === generation) display(result);
    } catch (error) {
      if (current !== generation) return;
      if (!submit && error.status === 404) {
        edit();
        warn('The saved request could not be found. Check transfer history before submitting again.');
      } else {
        if (submit && error.status === 400) submissionError = explain(error);
        warn(explain(error) + ' Checking the original request…');
      }
    } finally {
      if (current === generation) {
        if (submit) setBusy(false);
        if (tracking) timer = setTimeout(follow, document.hidden ? 5000 : 1500);
        else updateQuote();
      }
    }
  }

  form.onsubmit = async event => {
    event.preventDefault();
    if (busy || quote.disabled || !owner || record || tracking) return;
    const current = generation;
    const symbol = asset.value;
    const { decimals } = token(symbol);
    const input = { symbol, amount: decimal(money(amount.value, decimals), decimals), address: address.value.trim() };
    setBusy(true);
    warn('');
    try {
      // The quote lives for seconds, so the wallet allows a new address before it.
      if (!(await askWallet({ network: symbol, address: input.address, memo: '' })) || current !== generation) return;
      const result = await api('payout/quote', input);
      if (current !== generation) return;
      if (result.status !== 'quoted' || result.symbol !== symbol || result.address !== input.address ||
        money(result.amount, decimals) !== money(input.amount, decimals)) throw new Error('The quote does not match the requested purchase.');
      display(result);
    } catch (error) {
      if (current === generation) warn(explain(error));
    } finally {
      if (current === generation) {
        setBusy(false);
        syncForm();
        updateQuote();
      }
    }
  };

  confirm.onclick = () => {
    if (!owner || busy || tracking || record?.status !== 'quoted') return;
    updateQuote();
    if (Date.now() >= record.expiresAt || confirm.disabled) return;
    tracking = record.id;
    remember(tracking);
    clearInterval(expiry);
    setBusy(true);
    show('payout-confirm', false);
    show('payout-edit', false);
    text('payout-status', 'Checking withdrawal…');
    status.setAttribute('aria-live', 'polite');
    status.dataset.status = 'checking';
    follow(true);
  };

  trigger.onclick = byId('payout-return').onclick = () => {
    show('payout-return', false);
    syncForm();
    dialog.showModal();
  };
  byId('payout-edit').onclick = edit;
  byId('payout-deposit').onclick = () => {
    dialog.close();
    fund('USDC', 'deposit');
    show('payout-return', true);
  };
  asset.onchange = () => {
    amount.value = address.value = '';
    warn('');
    syncForm();
  };
  amount.oninput = address.oninput = () => {
    warn('');
    syncForm();
  };
  dialog.onclose = () => {
    if (!owner || tracking || busy || !record) return;
    if (['failed', 'finalized'].includes(record.status)) {
      form.reset();
      optionsKey = null;
      asset.replaceChildren();
    }
    edit();
  };

  function render() {
    const key = state.config.mode === 'custody' && state.me?.runtimeId ? 'xln.payout.' + state.me.runtimeId : null;
    show('send-chain', Boolean(key));
    if (owner !== key) {
      owner = key;
      generation++;
      clearTimeout(timer);
      clearInterval(expiry);
      dialog.close();
      setBusy(false);
      record = tracking = optionsKey = submissionError = null;
      form.reset();
      asset.replaceChildren();
      byId('payout-review').querySelectorAll('code').forEach(node => { node.textContent = ''; });
      show('payout-return', false);
      if (!owner) return;
      syncForm();
      try {
        tracking = sessionStorage.getItem(owner);
      } catch {
        // No prior request in this tab.
      }
      if (tracking) {
        trigger.dataset.pending = 'true';
        show('payout-form', false);
        show('payout-review', false);
        text('payout-title', 'Checking withdrawal…');
        warn('');
        if (!document.querySelector('dialog[open]')) dialog.showModal();
        follow();
      } else edit();
    }
    if (owner && dialog.open) {
      syncForm();
      updateQuote();
    }
  }
  return { render };
}
