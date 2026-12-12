import { parseDisplayAmountMinor } from './withdrawal-preflight.js';

export const byId = id => document.getElementById(id);
export const each = (selector, fn) => document.querySelectorAll(selector).forEach(fn);
export const text = (id, value) => {
  byId(id).textContent = value;
};
export const show = (id, visible) => {
  byId(id).hidden = !visible;
};
export const esc = value =>
  String(value ?? '').replace(
    /[&<>"']/g,
    character =>
      ({
        '&': '&amp;',
        '<': '&lt;',
        '>': '&gt;',
        '"': '&quot;',
        "'": '&#39;',
      })[character],
  );
export const short = value =>
  String(value).length > 18 ? String(value).slice(0, 8) + '…' + String(value).slice(-6) : String(value);
export const clock = value =>
  new Date(value).toLocaleTimeString([], {
    hour: '2-digit',
    minute: '2-digit',
    second: '2-digit',
    hour12: false,
  });
export const pressed = (id, state) => byId(id).setAttribute('aria-pressed', String(state));
export const money = (value, decimals) => parseDisplayAmountMinor(value, decimals);
export const scale = decimals => 10n ** BigInt(decimals);

export function decimal(amount, decimals) {
  const digits = amount.toString().padStart(decimals + 1, '0');
  if (!decimals) return digits;
  const fraction = digits.slice(-decimals).replace(/0+$/, '');
  return digits.slice(0, -decimals) + (fraction ? '.' + fraction : '');
}

export function group(value) {
  const [whole, fraction] = String(value).split('.');
  return whole.replace(/\B(?=(\d{3})+(?!\d))/g, ',') + (fraction ? '.' + fraction : '');
}

export const pretty = (amount, asset) => group(decimal(amount, asset.decimals)) + ' ' + asset.symbol;
export const symbolBalance = (me, symbol) => me?.portfolio?.find(row => row.symbol === symbol)?.available ?? '0';

export function list(entries) {
  return (
    '<dl class="breakdown">' +
    entries.map(([key, value]) => '<div><dt>' + esc(key) + '</dt><dd>' + esc(value) + '</dd></div>').join('') +
    '</dl>'
  );
}

export function mark(symbol) {
  const label =
    { BTC: '₿', BCH: '₿', LTC: 'Ł', DOGE: 'Ð', XRP: '✕', SOL: '≡', USDC: '$', WETH: '♦', ADA: '✺', XLM: '◍' }[symbol] ||
    symbol.slice(0, 1);
  return '<span class="coin" aria-hidden="true" data-symbol="' + esc(symbol) + '">' + esc(label) + '</span>';
}

export function validLink(raw) {
  if (!raw) throw new Error('Wallet link unavailable');
  const url = new URL(raw, location.origin);
  if (
    url.protocol === 'https:' ||
    (url.protocol === 'http:' && ['localhost', '127.0.0.1', '[::1]'].includes(url.hostname))
  ) {
    return url.href;
  }
  throw new Error('Wallet link unavailable');
}

export function lockDialog(dialog, locked) {
  dialog.querySelector('[data-close]').disabled = locked;
  dialog.oncancel = locked ? event => event.preventDefault() : null;
}

let toastTimer;
export function notify(message) {
  clearTimeout(toastTimer);
  text('toast', message);
  show('toast', true);
  toastTimer = setTimeout(() => show('toast', false), 5000);
}

export async function api(path, body) {
  const options =
    body === undefined
      ? {}
      : {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify(body),
        };
  const response = await fetch('/api/' + path, {
    credentials: 'same-origin',
    cache: 'no-store',
    signal: AbortSignal.timeout(15000),
    ...options,
  });
  const payload = await response.json();
  if (!response.ok || payload?.ok === false) {
    const error = new Error(payload?.error || 'Request failed (' + response.status + ')');
    error.status = response.status;
    throw error;
  }
  return payload;
}

export function note(id, message, failed = false) {
  byId(id).classList.toggle('error', failed);
  text(id, message);
}

export const empty = message => '<div class="empty">' + esc(message) + '</div>';
