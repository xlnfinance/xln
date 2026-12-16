import {
  api,
  byId,
  decimal,
  esc,
  explain,
  group,
  list,
  lockDialog,
  money,
  note,
  notify,
  repeatable,
  show,
  symbolBalance,
  text,
} from './shared.js';
import { assertWithdrawalWithinDisplayedBalance } from './withdrawal-preflight.js';

const isEntity = id => /^0x[0-9a-f]{64}$/i.test(id);
const optionId = asset => (asset.rail === 'xln' ? String(asset.tokenId) : asset.symbol);
const qr = value =>
  '<img class="deposit-qr-image" width="150" height="150" src="/api/qr?data=' +
  encodeURIComponent(value) +
  '" alt="Deposit QR code">';

function paymentIntent(value) {
  let raw = value.trim();
  if (!raw.startsWith('0x')) {
    try {
      const url = new URL(raw);
      if (!url.hash.startsWith('#pay/')) return null;
      raw = decodeURIComponent(url.hash.slice(5));
    } catch {
      return null;
    }
  }
  const [entity, query] = raw.split('?', 2);
  if (!isEntity(entity)) return null;
  const params = new URLSearchParams(query);
  return {
    entity: entity.toLowerCase(),
    token: params.get('token'),
    amount: params.get('amount'),
    user: params.get('u'),
  };
}

// The pasted intent prefills the form once. Explicit edits remain authoritative.
export function xlnWithdrawal(address, amount, tokenId) {
  const { entity: to, user } = paymentIntent(address) ?? {};
  if (!to) throw new Error('Enter a valid XLN invoice or destination entity id');
  // A shared account finds its customer by this reference, and a withdrawal cannot carry it.
  if (user) throw new Error('This invoice credits a customer of a shared account. Pay it from your XLN wallet.');
  return { targetEntityId: to, amount, tokenId };
}

function invoiceMarkup(me, tokenId, amount, walletUrl) {
  const invoiceId = 'inv_' + crypto.randomUUID().replaceAll('-', '').slice(0, 18);
  const params = new URLSearchParams({
    token: String(tokenId),
    amount,
    u: me.session.userId,
    desc: 'Custody invoice:' + invoiceId,
  });
  if (me.custody.jurisdictionId) params.set('jId', me.custody.jurisdictionId);
  const invoice = me.custody.entityId + '?' + params;
  const href = walletUrl + '#pay/' + encodeURIComponent(invoice);
  return (
    '<div class="invoice">' +
    qr(href) +
    '<div><p class="note">Scan in XLN or open your wallet. Credit follows confirmed payment.</p>' +
    '<div class="deposit-invoice-string">' +
    esc(invoice) +
    '</div></div></div>' +
    '<div class="actions"><button type="button" class="primary" data-open-wallet-href="' +
    esc(href) +
    '">Open XLN wallet</button>' +
    '<button type="button" class="soft" data-copy-invoice="' +
    esc(invoice) +
    '">Copy invoice</button></div>'
  );
}

function addressMarkup(asset, result) {
  if (!result.address) throw new Error('No deposit address returned.');
  const tag = result.memo ? '<p><strong>Include memo · ' + esc(result.memo) + '</strong></p>' : '';
  const address = esc(result.address);
  return (
    '<p>Send only ' +
    esc(asset.symbol + ' on ' + asset.network) +
    '. Required confirmations · ' +
    esc(result.confirmations) +
    '</p>' +
    (asset.minDeposit === '0'
      ? ''
      : '<p>Minimum deposit · ' +
        esc(asset.minDeposit + ' ' + asset.symbol) +
        '. A smaller deposit is not credited.</p>') +
    tag +
    (asset.testNetwork
      ? '<p>This network is simulated and has no real coins. A new address receives one test payment by itself.</p>'
      : '') +
    '<div class="deposit-invoice-string">' +
    address +
    '</div>' +
    '<button type="button" class="soft" data-copy-invoice="' +
    address +
    '">Copy address</button>'
  );
}

/** The exact fee the server will ask for, and what is left for the recipient. */
function networkFee(amount, asset) {
  const gross = money(amount, asset.decimals);
  const fee = money(asset.withdrawalFee, asset.decimals);
  if (gross <= fee || gross < money(asset.minWithdrawal, asset.decimals))
    throw new Error('The minimum withdrawal is ' + asset.minWithdrawal + ' ' + asset.symbol + '.');
  return { fee: decimal(fee, asset.decimals), net: decimal(gross - fee, asset.decimals) };
}

function checkAmount(value, asset) {
  if (!value || money(value, asset.decimals) <= 0n) throw new Error('Enter a positive amount.');
}

const terms = asset =>
  asset &&
  [asset.enabled, asset.deposits, asset.withdrawals, asset.minDeposit, asset.minWithdrawal, asset.withdrawalFee].join();

export function createFunds(state, refresh, askWallet) {
  const depositAsset = byId('deposit-asset');
  const withdrawAsset = byId('withdraw-asset');
  const target = byId('destination');
  const amountInput = byId('withdraw-amount');
  const dialog = byId('withdraw-dialog');
  const details = byId('deposit-details');
  const confirm = byId('confirm-withdraw');
  const sim = () => state.config.mode === 'simulation';
  const selected = field => state.config.assets.find(row => optionId(row) === field.value);
  let request;
  let depositKey = 0;
  let lastDeposit;
  let activeUser;
  let lastWithdrawalAsset;
  const online = asset => sim() || asset.enabled;
  const assetLabel = asset => asset.symbol + ' · ' + asset.network + (online(asset) ? '' : ' (offline)');

  function onDeposit() {
    const asset = selected(depositAsset);
    const me = state.me;
    const mock = sim();
    const amount = byId('deposit-amount').value.trim();
    const enabled = online(asset) && asset.deposits;
    const key = ++depositKey;
    text('deposit-result', '');
    text('deposit-network', mock ? 'Simulation' : asset.network);
    details.replaceChildren();
    show('deposit-input', enabled && (mock || asset.rail === 'xln'));
    show('test-deposit', mock);
    if (!enabled) {
      const why = asset.deposits ? 'This network is offline.' : 'Deposits of this asset are paused.';
      return note('deposit-result', why + ' Do not send funds to an old address.');
    }
    if (mock) return note('deposit-result', 'Only test balances change. No real funds are accepted.');
    if (asset.rail === 'native') {
      note('deposit-result', 'Requesting deposit address…');
      api('address', { symbol: asset.symbol })
        .then(response => {
          if (depositKey !== key) return;
          details.innerHTML = addressMarkup(asset, response);
          text('deposit-result', '');
        })
        .catch(error => {
          if (depositKey === key) note('deposit-result', explain(error), true);
        });
      return;
    }
    try {
      checkAmount(amount, asset);
      details.innerHTML = invoiceMarkup(me, asset.tokenId, amount, state.config.walletUrl);
    } catch (error) {
      note('deposit-result', error.message, true);
    }
  }

  function onWithdraw() {
    const asset = selected(withdrawAsset);
    lastWithdrawalAsset = asset;
    const xln = !sim() && asset.rail === 'xln';
    text('withdraw-network', sim() ? 'Simulation' : asset.network);
    text(
      'target-label',
      xln ? 'XLN payment address or invoice' : sim() ? 'Test destination' : asset.network + ' address',
    );
    // The login shared the wallet's own payment address, so the usual destination needs no pasting.
    const own = state.me?.delivery?.entityId;
    if (sim()) target.value = 'test:alice';
    else if (xln && own && !target.value) target.value = own;
    else if (!xln && target.value === own) target.value = '';
    target.placeholder = xln ? 'Paste an invoice or 0x…' : sim() ? 'test:alice' : 'Paste an address';
    show('memo-field', !sim() && !xln);
    text('withdraw-result', '');
    text('withdraw-hint', withdrawHint(asset, xln));
    text('withdraw-submit', sim() ? 'Simulate withdrawal' : 'Withdraw');
    byId('withdraw-submit').disabled = !online(asset) || !asset.withdrawals;
    refreshAvailable();
  }

  function withdrawHint(asset, xln) {
    if (!asset.withdrawals) return 'Withdrawals of this asset are paused. Your balance is safe.';
    if (!online(asset)) return 'This network is offline. Your balance is safe.';
    if (xln) return 'Keep your own wallet or paste another address. Review the route fee and total before confirming.';
    const terms =
      'Network fee ' + asset.withdrawalFee + ' · minimum ' + asset.minWithdrawal + ' ' + asset.symbol + '. ';
    return (
      terms +
      (sim()
        ? 'Use a test destination such as test:alice. No funds leave the simulator.'
        : asset.testNetwork
          ? 'This network is simulated. Use an address such as ' + asset.testNetwork + '-alice.'
          : 'Check the network and any required memo.')
    );
  }

  function refreshAvailable() {
    const asset = selected(withdrawAsset);
    if (asset) text('withdraw-available', group(symbolBalance(state.me, asset.symbol)) + ' ' + asset.symbol);
  }

  depositAsset.onchange = onDeposit;
  byId('deposit-amount').oninput = onDeposit;
  withdrawAsset.onchange = () => {
    if (selected(withdrawAsset).rail !== 'xln' || lastWithdrawalAsset?.rail !== 'xln') {
      target.value = amountInput.value = byId('memo').value = '';
    }
    onWithdraw();
  };
  target.oninput = () => {
    if (sim() || selected(withdrawAsset)?.rail !== 'xln') return;
    const intent = paymentIntent(target.value);
    if (!intent) return;
    if (intent.token && state.config.assets.some(asset => asset.rail === 'xln' && optionId(asset) === intent.token)) {
      withdrawAsset.value = intent.token;
      onWithdraw();
    }
    if (intent.amount) amountInput.value = intent.amount;
  };

  details.onclick = async event => {
    const button = event.target.closest('button');
    if (button?.dataset.openWalletHref) window.open(button.dataset.openWalletHref, '_blank', 'noopener,noreferrer');
    if (!button?.dataset.copyInvoice) return;
    try {
      await navigator.clipboard.writeText(button.dataset.copyInvoice);
      const label = button.textContent;
      button.textContent = 'Copied';
      setTimeout(() => {
        button.textContent = label;
      }, 1700);
    } catch {
      note('deposit-result', 'Copy the displayed text manually.', true);
    }
  };

  byId('deposit-form').onsubmit = async event => {
    event.preventDefault();
    if (!sim() || !state.me || byId('test-deposit').disabled) return;
    const asset = selected(depositAsset);
    const amount = byId('deposit-amount').value.trim();
    const key = depositKey;
    try {
      checkAmount(amount, asset);
      byId('test-deposit').disabled = true;
      if (lastDeposit?.key !== key) lastDeposit = { key, clientId: crypto.randomUUID() };
      const { transfer } = await api('simulate-deposit', {
        symbol: asset.symbol,
        amount,
        clientId: lastDeposit.clientId,
      });
      lastDeposit = null;
      if (depositKey === key)
        note('deposit-result', 'Test deposit · ' + amount + ' ' + asset.symbol + ' · ' + transfer.status);
      await refresh();
    } catch (error) {
      if (depositKey === key) note('deposit-result', error.message, true);
    } finally {
      byId('test-deposit').disabled = false;
    }
  };

  byId('withdraw-form').onsubmit = async event => {
    event.preventDefault();
    if (!state.me || byId('withdraw-submit').disabled) return;
    const asset = selected(withdrawAsset);
    const amount = amountInput.value.trim();
    const address = target.value.trim();
    const xln = !sim() && asset.rail === 'xln';
    const identity = activeUser;
    const memo = byId('memo').value.trim();
    const fields = [withdrawAsset, target, amountInput, byId('memo'), byId('withdraw-submit')];
    try {
      checkAmount(amount, asset);
      assertWithdrawalWithinDisplayedBalance(amount, {
        decimals: asset.decimals,
        amountMinor: money(symbolBalance(state.me, asset.symbol), asset.decimals).toString(),
      });
      const account = xln ? xlnWithdrawal(address, amount, asset.tokenId) : null;
      const to = account?.targetEntityId || address;
      if (!to) throw new Error('Enter a destination.');
      if (sim() && !/^test:[a-zA-Z0-9_-]+$/.test(to)) throw new Error('Use a test destination such as test:alice.');
      fields.forEach(field => {
        field.disabled = true;
      });
      const native = xln ? null : networkFee(amount, asset);
      const quote = xln ? await api('withdraw/quote', account) : null;
      if (identity !== activeUser) return;
      if (
        quote &&
        (!quote.sufficient ||
          money(quote.total, asset.decimals) > money(symbolBalance(state.me, asset.symbol), asset.decimals))
      ) {
        throw new Error(
          'The route fee comes on top, so this needs ' + quote.total + ' ' + asset.symbol + '. Enter a little less.',
        );
      }
      const network = xln ? 'XLN' : asset.symbol;
      if (!(await askWallet({ network, address: to, memo: xln ? '' : memo })) || identity !== activeUser) return;
      const rows = [
        ['Network', sim() ? 'Test only' : asset.network],
        ['Destination', to],
        ['Amount', amount + ' ' + asset.symbol],
      ];
      if (!xln && memo) rows.push(['Memo', memo]);
      if (native)
        rows.push(
          ['Network fee', native.fee + ' ' + asset.symbol],
          ['Recipient gets', native.net + ' ' + asset.symbol],
        );
      if (quote)
        rows.push(['Route fee', quote.fee + ' ' + asset.symbol], ['Total debit', quote.total + ' ' + asset.symbol]);
      const data = xln
        ? { ...account, maxFee: quote.fee }
        : { symbol: asset.symbol, amount, fee: native.fee, address, ...(memo ? { memo } : {}) };
      // Compared in minor units: 1 and 1.0 are the same payment.
      const units = money(amount, asset.decimals).toString();
      const intent = JSON.stringify([identity, asset.symbol, asset.rail, to, units, memo]);
      request = repeatable(xln ? 'withdraw' : 'native-withdraw', intent, { ...data, clientId: crypto.randomUUID() });
      byId('withdraw-review').innerHTML = list(rows);
      text('withdraw-result', '');
      text('confirm-error', '');
      confirm.disabled = false;
      dialog.showModal();
    } catch (error) {
      note('withdraw-result', explain(error), true);
    } finally {
      fields.forEach(field => {
        field.disabled = false;
      });
    }
  };

  confirm.onclick = async () => {
    if (!request || !activeUser || confirm.disabled) return;
    const current = request;
    confirm.disabled = true;
    lockDialog(dialog, true);
    text('confirm-error', '');
    try {
      const reply = await current();
      if (current !== request) return;
      const message = reply.transfer
        ? 'Withdrawal · ' + reply.transfer.status
        : (reply.pending ? 'Pending confirmation · ' : 'Withdrawal ' + reply.status + ' · ') +
          reply.withdrawalId +
          ' · fee ' +
          reply.feeAmountDisplay;
      note('withdraw-result', message);
      notify(message);
      amountInput.value = target.value = byId('memo').value = '';
      request = null;
      if (sim()) target.value = 'test:alice';
      dialog.close();
    } catch (error) {
      if (current === request) {
        text('confirm-error', explain(error));
        confirm.disabled = Boolean(error.status);
      }
    } finally {
      lockDialog(dialog, false);
      await refresh();
    }
  };

  function render() {
    const me = state.me;
    show('funds-gate', !me);
    show('deposit-panel', Boolean(me));
    show('withdraw-panel', Boolean(me));
    if (activeUser === me?.runtimeId) return refreshAvailable();
    activeUser = me?.runtimeId;
    request = null;
    depositKey++;
    lastDeposit = null;
    dialog.close();
    details.replaceChildren();
    byId('withdraw-form').reset();
    byId('deposit-form').reset();
    if (!me) return;
    const options = state.config.assets
      .map(asset => '<option value="' + esc(optionId(asset)) + '">' + esc(assetLabel(asset)) + '</option>')
      .join('');
    depositAsset.innerHTML = withdrawAsset.innerHTML = options;
    const preferred = state.config.assets.find(asset => asset.symbol === 'USDC');
    if (preferred) depositAsset.value = withdrawAsset.value = optionId(preferred);
    onDeposit();
    onWithdraw();
  }

  return {
    render,
    updateNetworks(previous) {
      if (!state.me) return;
      for (const field of [depositAsset, withdrawAsset]) {
        const before = previous.assets.find(asset => optionId(asset) === field.value);
        for (const option of field.options) {
          const asset = state.config.assets.find(row => optionId(row) === option.value);
          if (asset) option.textContent = assetLabel(asset);
        }
        if (terms(before) === terms(selected(field))) continue;
        if (field === depositAsset) onDeposit();
        else {
          if (!confirm.disabled) dialog.close();
          onWithdraw();
        }
      }
    },
    select(symbol, action) {
      const asset = state.config.assets.find(item => item.symbol === symbol);
      const field = action === 'deposit' ? depositAsset : withdrawAsset;
      field.value = optionId(asset);
      field.onchange();
      byId(action + '-panel').scrollIntoView({ block: 'center' });
      field.focus({ preventScroll: true });
    },
  };
}
