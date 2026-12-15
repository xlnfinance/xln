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

/** These refuse one attempt before the service looks the request up. An earlier attempt may still have worked. */
const NO_ANSWER = [401, 403, 429];

/**
 * A request whose reply was lost is kept for an hour, across a reload. Confirming the same thing again then
 * repeats that very request, so the service returns the first result instead of paying or trading twice.
 * Each intent, which names its account, has its own entry: another payment in between must not erase it.
 */
export function repeatable(path, intent, body) {
  const key = 'xln-unanswered:' + path + ':' + intent;
  const [first, at] = JSON.parse(localStorage.getItem(key) ?? '[]');
  const request = first && Date.now() - at < 3_600_000 ? first : body;
  return async () => {
    localStorage.setItem(key, JSON.stringify([request, Date.now()]));
    try {
      const reply = await api(path, request);
      localStorage.removeItem(key);
      return reply;
    } catch (error) {
      // A refusal is an answer. A timeout or a failing proxy says nothing about what the service did.
      if (error.status < 500 && !NO_ANSWER.includes(error.status)) localStorage.removeItem(key);
      throw error;
    }
  };
}

export function note(id, message, failed = false) {
  byId(id).classList.toggle('error', failed);
  text(id, message);
}

const MESSAGES = {
  BELOW_MINIMUM_WITHDRAWAL: 'The amount is below the minimum withdrawal.',
  DAILY_WITHDRAWAL_LIMIT: 'This exceeds the limit for 24 hours. Reduce the amount or try later.',
  DEPOSITS_PAUSED: 'Deposits of this asset are paused.',
  FEE_CHANGED_REVIEW_AGAIN: 'The network fee changed. Close this window and review the withdrawal again.',
  FEE_INCREASED_REVIEW_AGAIN: 'The route fee increased. Close this window and review the withdrawal again.',
  INVALID_DESTINATION: 'This address cannot receive this withdrawal.',
  JOURNAL_STOPPED: 'Only cancelling orders works until an operator has checked the service.',
  MARKET_CANCEL_ONLY: 'This market is closing. Orders can only be cancelled.',
  MARKET_LIMIT_ONLY: 'Only limit orders are accepted right now.',
  MARKET_NOT_OPEN: 'Trading in this market has not started.',
  MARKET_POST_ONLY: 'Only post-only orders are accepted before the opening.',
  NATIVE_NETWORK_DISABLED: 'This network is unavailable right now. Your balance is safe.',
  ORDER_BELOW_MINIMUM: 'The order value is below the minimum.',
  PRICE_OUTSIDE_BAND: 'This price is too far from the market. Check it for a typing mistake.',
  TOO_MANY_OPEN_ORDERS: 'Too many open orders. Cancel some first.',
  TOO_MANY_REQUESTS: 'Too many requests. Wait a few seconds.',
  TRANSFER_IN_REVIEW: 'Funds are held for reconciliation. Check Activity before making another withdrawal.',
  WITHDRAWAL_ADDRESS_NOT_APPROVED: 'Allow this address in your XLN wallet first.',
  WITHDRAWALS_PAUSED: 'Withdrawals of this asset are paused.',
};
export const explain = error => (Object.hasOwn(MESSAGES, error.message) ? MESSAGES[error.message] : error.message);

export const empty = message => '<div class="empty">' + esc(message) + '</div>';
