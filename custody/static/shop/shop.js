const $ = id => document.getElementById(id);
const show = (id, visible) => { $(id).hidden = !visible; };
const text = (id, value) => { $(id).textContent = value; };
const dialog = $('checkout-dialog');
const storageKey = 'daybreak.pending';
const art = new Set(['espresso', 'latte', 'matcha', 'croissant']);
const maximum = 9;
let shop;
let selected;
let quantity = 1;
let draft;
let order;
let busy = false;
let poll;
let countdown;

// USDC strings are converted to integer millionths before multiplying.
function price(value, count = 1) {
  if (!/^\d+(?:\.\d{1,6})?$/.test(value)) throw new Error('Invalid USDC price.');
  const [whole, fraction = ''] = value.split('.');
  const units = BigInt(whole + fraction.padEnd(6, '0')) * BigInt(count);
  const digits = units.toString().padStart(7, '0');
  const cents = digits.slice(-6).replace(/0+$/, '').padEnd(2, '0');
  return digits.slice(0, -6) + '.' + cents + ' ' + shop.asset;
}

async function request(path, body) {
  const options = body ? {
    method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(body),
  } : {};
  const response = await fetch('/api/shop' + path, {
    ...options, cache: 'no-store', signal: AbortSignal.timeout(6000),
  });
  const result = await response.json();
  if (!response.ok || result?.ok === false) {
    const error = new Error(result?.error || 'The coffee bar is unavailable.');
    error.status = response.status;
    throw error;
  }
  return result;
}

function remember() {
  try {
    if (draft?.id && order?.status !== 'paid') sessionStorage.setItem(storageKey, JSON.stringify(draft));
    else sessionStorage.removeItem(storageKey);
  } catch { /* The open tab can still complete checkout without storage. */ }
}

function restore() {
  try {
    const saved = JSON.parse(sessionStorage.getItem(storageKey));
    const item = shop.products.find(product => product.id === saved?.productId);
    if (!item || !saved?.id || !Number.isInteger(saved.quantity) || saved.quantity < 1 || saved.quantity > maximum) return;
    draft = saved;
    selected = item;
    quantity = saved.quantity;
  } catch { /* Start a fresh basket if this tab has no readable order. */ }
}

function renderBasket() {
  const locked = Boolean(draft);
  for (const item of $('menu').children) {
    item.setAttribute('aria-pressed', String(item.dataset.product === selected.id));
    item.disabled = locked;
  }
  text('selected-product', selected.name);
  text('unit-price', price(selected.amount) + ' each');
  text('quantity', quantity);
  text('total', order ? price(order.amount) : price(selected.amount, quantity));
  $('minus').disabled = locked || quantity <= 1;
  $('plus').disabled = locked || quantity >= maximum;
  $('checkout').disabled = !shop.available && !locked;
  if (order?.status === 'paid') {
    text('checkout', 'View receipt');
    text('pay-note', 'Your test payment was received.');
  } else if (order?.status === 'expired') {
    text('checkout', 'Check expired order');
    text('pay-note', 'Already paid? Check this order before starting another.');
  } else if (locked) {
    text('checkout', 'Continue payment');
    text('pay-note', 'You already have an invoice for this order.');
  } else {
    text('checkout', shop.available ? 'Pay with xln' : 'Checkout offline');
    text('pay-note', 'Scan a QR code or open your wallet.');
  }
}

function renderMenu() {
  $('menu').replaceChildren();
  for (const item of shop.products) {
    const button = $('product-template').content.firstElementChild.cloneNode(true);
    button.dataset.product = item.id;
    const image = art.has(item.id) ? item.id : 'mark';
    button.querySelector('img').src = '/shop/' + image + '.svg';
    button.querySelector('.product-name').textContent = item.name;
    button.querySelector('.description').textContent = item.description;
    button.querySelector('.price').textContent = price(item.amount);
    button.onclick = () => {
      selected = item;
      renderBasket();
    };
    $('menu').append(button);
  }
  renderBasket();
}

function setStatus(status, label) {
  $('payment-status').dataset.status = status;
  text('payment-status', label);
}

function tick() {
  const seconds = Math.max(0, Math.ceil((order.expiresAt - Date.now()) / 1000));
  const time = Math.floor(seconds / 60) + ':' + String(seconds % 60).padStart(2, '0');
  text('expires', 'Scan with your wallet · ' + time + ' remaining');
  // Only the server decides whether a payment arrived.
  show('instructions', seconds > 0);
  setStatus('pending', seconds ? 'Awaiting payment' : 'Pending · checking expiry…');
}

function revealInvoice(visible) {
  show('invoice', visible);
  $('show-invoice').setAttribute('aria-expanded', String(visible));
  text('show-invoice', visible ? 'Hide invoice' : 'Show invoice');
}

function displayOrder(previous) {
  show('checkout-error', false);
  show('retry-payment', false);
  if (previous?.status === order.status && previous.id === order.id) return;
  clearInterval(countdown);
  const description = quantity + ' × ' + selected.name;
  const total = price(order.amount);
  show('payment', order.status !== 'paid');
  show('receipt', order.status === 'paid');
  show('expired-order', order.status === 'expired');
  if (order.status === 'paid') {
    setStatus('paid', 'Paid');
    text('receipt-item', description);
    text('receipt-price', total);
    text('receipt-total', total);
    text('receipt-id', order.id);
    dialog.scrollTop = 0;
    return;
  }
  text('payment-item', description);
  text('payment-amount', total);
  if (order.status === 'expired') {
    setStatus('expired', 'Invoice expired');
    show('instructions', false);
    text('expired-id', order.id);
    return;
  }
  const url = new URL(order.walletUrl, location.href);
  if (!['http:', 'https:'].includes(url.protocol)) throw new Error('Invalid wallet link.');
  $('wallet-link').href = url.href;
  $('qr').src = '/api/qr?data=' + encodeURIComponent(url.href);
  text('invoice', order.invoice);
  text('copy-invoice', 'Copy invoice');
  revealInvoice(false);
  tick();
  countdown = setInterval(tick, 1000);
}

async function syncOrder() {
  if (!draft || busy || order?.status === 'paid') return;
  busy = true;
  clearTimeout(poll);
  if (!order) setStatus('loading', draft.id ? 'Checking payment…' : 'Creating invoice…');
  show('retry-payment', false);
  try {
    const result = draft.id
      ? await request('/orders?id=' + encodeURIComponent(draft.id))
      : await request('/checkout', draft);
    if (!result.id || (draft.id && draft.id !== result.id) || result.asset !== shop.asset ||
        !['pending', 'paid', 'expired'].includes(result.status)) throw new Error('Could not match this order.');
    const previous = order;
    draft.id = result.id;
    order = result;
    displayOrder(previous);
    remember();
    renderBasket();
  } catch (error) {
    const message = error.status ? error.message : 'The coffee bar could not be reached.';
    if (error.status === 404 && draft.id) {
      draft = null;
      order = null;
      clearInterval(countdown);
      remember();
      show('payment', false);
      renderBasket();
    }
    const checking = Boolean(draft?.id);
    show('checkout-error', true);
    text('checkout-error', message + (checking ? ' Checking again…' : ''));
    if (!checking) {
      setStatus('error', 'Invoice unavailable');
      text('retry-payment', 'Try again');
      show('retry-payment', true);
    }
  } finally {
    busy = false;
    if (draft?.id && order?.status !== 'paid') {
      // A payment sent before expiry may commit while the journal is catching up.
      const delay = order?.status === 'expired' ? 8000 : document.hidden ? 4000 : 1300;
      poll = setTimeout(syncOrder, delay);
    } else if (!dialog.open && !draft?.id) clearOrder();
  }
}

function clearOrder() {
  clearTimeout(poll);
  clearInterval(countdown);
  draft = null;
  order = null;
  remember();
  for (const id of ['payment', 'receipt', 'expired-order', 'retry-payment', 'checkout-error']) show(id, false);
  renderBasket();
}

function checkout() {
  draft ??= { productId: selected.id, quantity, clientId: crypto.randomUUID() };
  renderBasket();
  if (!dialog.open) dialog.showModal();
  syncOrder();
}

$('minus').onclick = () => { quantity = Math.max(1, quantity - 1); renderBasket(); };
$('plus').onclick = () => { quantity = Math.min(maximum, quantity + 1); renderBasket(); };
$('checkout').onclick = checkout;
$('retry-payment').onclick = () => {
  show('checkout-error', false);
  checkout();
};
$('discard-order').onclick = () => {
  if (busy || order?.status !== 'expired') return;
  clearOrder();
  dialog.close();
};
$('new-order').onclick = () => {
  quantity = 1;
  clearOrder();
  dialog.close();
};
$('close').onclick = () => dialog.close();
dialog.onclose = () => {
  if (!busy && !draft?.id) clearOrder();
};
$('show-invoice').onclick = () => revealInvoice($('invoice').hidden);
$('copy-invoice').onclick = async () => {
  try {
    await navigator.clipboard.writeText(order.invoice);
    text('copy-invoice', 'Copied');
    setTimeout(() => text('copy-invoice', 'Copy invoice'), 1600);
  } catch {
    revealInvoice(true);
    const range = document.createRange();
    range.selectNodeContents($('invoice'));
    window.getSelection().removeAllRanges();
    window.getSelection().addRange(range);
  }
};
document.addEventListener('visibilitychange', () => {
  if (!document.hidden && draft?.id) syncOrder();
});

async function loadShop() {
  show('loading', true);
  show('unavailable', false);
  try {
    shop = await request('');
    if (!shop.products.length || shop.asset !== 'USDC') throw new Error('The menu is unavailable.');
    document.title = shop.name + ' · xln';
    document.querySelectorAll('[data-cafe]').forEach(node => { node.textContent = shop.name; });
    document.querySelectorAll('[data-network]').forEach(node => {
      node.textContent = shop.network;
      node.hidden = false;
    });
    selected = shop.products[0];
    restore();
    renderMenu();
    show('shop', true);
    if (draft) {
      if (!dialog.open) dialog.showModal();
      syncOrder();
    }
    if (!shop.available) throw new Error('Checkout is offline. Try again when the testnet is available.');
  } catch (error) {
    text('problem', error.message);
    show('unavailable', true);
  } finally { show('loading', false); }
}
$('retry').onclick = loadShop;
loadShop();
