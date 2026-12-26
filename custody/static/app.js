import { NO_REPLY, api, byId, each, esc, explain, mark, notify, short, show, text, validLink } from './shared.js';
import { pairFor, readBook } from './market.js';
import { renderBook, renderNoBook, renderPair } from './depth.js';
import { createTicket } from './ticket.js';
import { createFunds } from './funds.js';
import { createHistory } from './activity.js';
import { createDelivery } from './delivery/delivery.js';
import { createPayout } from './delivery/payout.js';

const emptyBook = { asks: [], bids: [], trades: [] };
const state = { config: null, pair: null, book: emptyBook, me: null, ready: false };
const funds = createFunds(state, refresh, askWallet);
const ticket = createTicket(state, refresh, login, funds.select);
const activity = createHistory(state, refresh, funds.select);
const delivery = createDelivery(state, refresh, funds.select);
const payout = createPayout(state, refresh, funds.select, askWallet);
const loginDialog = byId('login');
const marketDialog = byId('markets');
const search = byId('market-search');
let quoteFilter = '';
let lastBook;
let nextMarketCheck = 0;
let generation = 0;
let loginAttempt = 0;
let timer;

function renderAccount(me) {
  const previous = state.me?.runtimeId;
  const changed = previous !== me?.runtimeId;
  state.me = me;
  show('profile', Boolean(me));
  show('login-button', !me);
  show('logout-button', Boolean(me));
  text('profile', me ? short(me.runtimeId) : '');
  if (changed) {
    // The wallet's return link may have finished this login in another tab.
    if (me) loginDialog.close();
    activity.select('balances');
    if (previous) ticket.reset();
    else ticket.render();
  } else {
    activity.render();
    ticket.render();
  }
  funds.render();
  delivery.render();
  payout.render();
}

function updateMarkets(config) {
  const previous = state.config;
  if (JSON.stringify(config) === JSON.stringify(previous)) return;
  if (config.mode !== previous.mode || !config.markets.some(row => row.id === state.pair.id)) {
    location.reload();
    return;
  }
  state.config = config;
  state.pair = pairFor(config, state.pair.id);
  lastBook = undefined;
  funds.updateNetworks(previous);
  if (marketDialog.open) listMarkets();
}

async function refresh() {
  const current = ++generation;
  const checkMarkets = state.config.mode === 'custody' && Date.now() >= nextMarketCheck;
  clearTimeout(timer);
  const [book, user, networks] = await Promise.allSettled([
    api('book?market=' + encodeURIComponent(state.pair.id)),
    api('session'),
    checkMarkets ? api('markets') : null,
  ]);
  if (current !== generation) return;
  try {
    const failures = [];
    if (checkMarkets) {
      if (networks.status === 'fulfilled') {
        nextMarketCheck = Date.now() + 15000;
        updateMarkets(networks.value);
      } else {
        failures.push('Settlement · ' + networks.reason.message);
        updateMarkets({
          ...state.config,
          assets: state.config.assets.map(asset => (asset.rail === 'native' ? { ...asset, enabled: false } : asset)),
        });
      }
    }
    const { pair } = state;
    if (book.status === 'rejected') failures.push('Book · ' + book.reason.message);
    if (user.status === 'rejected') failures.push('Session · ' + user.reason.message);
    state.ready = pair.enabled && failures.length === 0;
    const data = book.status === 'fulfilled' ? book.value : null;
    const key = JSON.stringify(data);
    if (lastBook !== key) {
      state.book = data ? readBook(data, pair) : emptyBook;
      if (data) renderBook(state.book, pair, state.config.mode === 'simulation');
      else renderNoBook('Book offline');
      lastBook = key;
    }
    const replaced = user.status === 'fulfilled' ? user.value?.replaced === true : !byId('signed-out').hidden;
    show('signed-out', replaced);
    renderAccount(user.status === 'rejected' ? state.me : replaced ? null : user.value);
    show('load-error', failures.length > 0);
    const silent = [book, user, networks].some(({ reason }) => reason?.message === NO_REPLY);
    text('load-error', silent ? NO_REPLY + ' This page keeps trying.' : failures.join(' · '));
  } catch (error) {
    state.ready = false;
    ticket.render();
    show('load-error', true);
    text('load-error', error.message);
  } finally {
    timer = setTimeout(refresh, document.hidden ? 10000 : 1800);
  }
}

function chooseMarket(id) {
  marketDialog.close();
  state.pair = pairFor(state.config, id);
  state.ready = false;
  state.book = emptyBook;
  lastBook = undefined;
  renderPair(state.pair);
  renderNoBook('Loading');
  ticket.reset();
  const url = new URL(location.href);
  url.searchParams.set('market', id);
  history.replaceState(null, '', url);
  return refresh();
}

function listMarkets() {
  const query = search.value
    .trim()
    .toLowerCase()
    .replace(/[\s/-]+/g, '');
  const allRows = state.config.markets.map(row => pairFor(state.config, row.id));
  const rows = allRows.filter(
    ({ base, quote }) =>
      (!quoteFilter || quote.symbol === quoteFilter) &&
      [base.symbol + quote.symbol, quote.symbol, base.name, base.network, quote.name].some(value =>
        String(value)
          .toLowerCase()
          .replace(/[\s/-]+/g, '')
          .includes(query),
      ),
  );
  byId('market-results').innerHTML =
    rows
      .map(
        ({ base, quote, id, enabled }) =>
          '<button class="market-option" data-market="' +
          esc(id) +
          '" aria-current="' +
          (id === state.pair.id) +
          '">' +
          mark(base.symbol) +
          '<strong>' +
          esc(base.symbol + ' / ' + quote.symbol) +
          '</strong>' +
          '<small>' +
          esc(enabled ? base.network : 'Not listed on this exchange') +
          '</small></button>',
      )
      .join('') || '<div class="empty">No matching markets.</div>';
  text(
    'market-count',
    rows.length === allRows.length
      ? `${rows.length} markets · scroll to browse all`
      : `Showing ${rows.length} of ${allRows.length} markets`,
  );
}

byId('market-trigger').onclick = () => {
  search.value = '';
  quoteFilter = '';
  each('[data-quote-filter]', node => node.setAttribute('aria-pressed', String(node.dataset.quoteFilter === '')));
  listMarkets();
  marketDialog.showModal();
  search.focus();
  byId('market-results').scrollTop = 0;
};
byId('market-quotes').onclick = event => {
  const button = event.target.closest('[data-quote-filter]');
  if (!button) return;
  quoteFilter = button.dataset.quoteFilter;
  each('[data-quote-filter]', node => node.setAttribute('aria-pressed', String(node === button)));
  listMarkets();
  byId('market-results').scrollTop = 0;
};
search.oninput = listMarkets;
search.onkeydown = event => {
  if (event.key === 'Enter') byId('market-results').querySelector('button')?.click();
};
byId('market-results').onclick = event => {
  const market = event.target.closest('[data-market]')?.dataset.market;
  if (market) chooseMarket(market);
};

const LOGIN_ERRORS = {
  XLN_LOGIN_BROWSER_REQUIRED: 'This login was started in another browser. Never share its code with anyone.',
  XLN_LOGIN_CODE_INVALID: 'Wrong code. Check the code in your wallet.',
  XLN_LOGIN_EXPIRED: 'Login request expired.',
};

async function finishLogin(id, code) {
  try {
    await api('login/finish', { id, code });
  } catch (error) {
    throw new Error(LOGIN_ERRORS[error.message] ?? error.message);
  }
  loginDialog.close();
  await refresh();
}

function askLoginCode(id) {
  byId('login-content').innerHTML =
    '<form id="login-confirm"><label for="login-code">Enter the code shown in your wallet</label>' +
    '<input id="login-code" inputmode="numeric" autocomplete="one-time-code" maxlength="6" pattern="[0-9]{6}" required>' +
    '<button class="primary">Log in</button></form>' +
    '<p class="error" id="login-error" role="alert"></p><p class="note" id="login-status"></p>';
  byId('login-code').focus();
  byId('login-confirm').onsubmit = async event => {
    event.preventDefault();
    const button = event.currentTarget.querySelector('button');
    button.disabled = true;
    try {
      await finishLogin(id, byId('login-code').value);
    } catch (error) {
      if (!byId('login-error')) return;
      text('login-error', error.message);
      button.disabled = false;
    }
  };
}

/** The wallet returns here with the code in the fragment, which never reaches a server log. */
async function resumeLogin() {
  const match = /^#login=([0-9a-f]{64})\.(\d{6})$/.exec(location.hash);
  if (!match) return;
  history.replaceState(null, '', location.pathname + location.search);
  try {
    await finishLogin(match[1], match[2]);
  } catch (error) {
    byId('login-content').innerHTML = '<p class="error" role="alert">' + esc(error.message) + '</p>';
    loginDialog.showModal();
  }
}

function login() {
  void askWallet();
}

/** Logs in, or lets the wallet allow one withdrawal address. True once the wallet has allowed the address. */
async function askWallet(destination) {
  const attempt = ++loginAttempt;
  const active = () => loginDialog.open && attempt === loginAttempt;
  const content = byId('login-content');
  text('login-title', destination ? 'Allow this address' : 'Log in with your wallet');
  content.textContent = 'Connecting to your wallet…';
  // An address that is already allowed needs no window at all.
  if (!destination && !loginDialog.open) loginDialog.showModal();
  try {
    const request = await api('login/start', destination ? { destination } : {});
    if (request.approved) return true;
    if (destination && attempt === loginAttempt) loginDialog.showModal();
    if (!active()) return false;
    const { id, expiresAt, walletUrl } = request;
    const href = validLink(walletUrl);
    content.innerHTML =
      (destination
        ? '<p>Your wallet must allow every new address once. Compare it there before you approve.</p>'
        : '<p>In your wallet, choose Pay → Scan QR, or open the app below. Check the site before approving.</p>') +
      '<img class="login-qr" width="212" height="212" alt="Scan with your wallet">' +
      '<strong>' +
      esc(destination ? destination.address : location.host) +
      '</strong>' +
      '<a id="wallet-link" class="primary" target="_blank" rel="noopener noreferrer">Open wallet ↗</a>' +
      '<p class="note" id="login-status"></p>';
    byId('wallet-link').href = href;
    content.querySelector('img').src = '/api/qr?data=' + encodeURIComponent(href);
    let approved = false;
    while (active()) {
      const seconds = Math.ceil((expiresAt - Date.now()) / 1000);
      if (seconds <= 0) throw new Error('Login request expired.');
      text('login-status', (approved ? 'Code expires in ' : 'Waiting for approval · ') + seconds + 's');
      await new Promise(resolve => setTimeout(resolve, 1000));
      if (!active()) return false;
      const { status } = await api('login/status', { id });
      if (!active()) return false;
      if (destination && status === 'approved') {
        loginDialog.close();
        return true;
      }
      if (status === 'approved' && !approved) {
        approved = true;
        askLoginCode(id);
      }
      if (status === 'pending' || status === 'approved') continue;
      if (!destination) await refresh();
      if (!active()) return false;
      throw new Error(status === 'denied' ? 'Denied in your wallet.' : 'The request expired.');
    }
  } catch (error) {
    if (destination && !loginDialog.open) throw error;
    if (!active()) return false;
    content.innerHTML =
      '<p class="error">' +
      esc(explain(error)) +
      '</p><button class="primary">' +
      (destination ? 'Close' : 'Try again') +
      '</button>';
    content.querySelector('button').onclick = destination ? () => loginDialog.close() : login;
  }
  return false;
}

each('[data-close]', button => {
  button.onclick = () => button.closest('dialog').close();
});
each('[data-login]', button => {
  button.onclick = login;
});
byId('logout-button').onclick = async event => {
  const button = event.currentTarget;
  button.disabled = true;
  try {
    await api('logout', {});
    renderAccount(null);
    await refresh();
  } catch (error) {
    notify(error.message);
  } finally {
    button.disabled = false;
  }
};

renderNoBook('Loading');

async function boot() {
  try {
    const config = (state.config = await api('markets'));
    nextMarketCheck = Date.now() + 15000;
    const sim = config.mode === 'simulation';
    byId('environment').classList.toggle('simulation', sim);
    const testnet = config.assets.some(asset => asset.testNetwork);
    text('mode', sim ? 'Simulation' : testnet ? 'Testnet' : 'Custody');
    text(
      'mode-note',
      sim
        ? 'Test balances only. No real deposits or withdrawals.'
        : testnet
          ? 'Prices follow the market, orders are placed by a test market maker.'
          : 'Orders settle to your custody balance.',
    );
    show('environment', true);
    show('shop-link', config.shop);
    if (config.swapUrl) {
      byId('swap-link').href = validLink(config.swapUrl);
      show('swap-link', true);
    }
    const requested = new URL(location.href).searchParams.get('market') || 'BTC-USDC';
    const initial = config.markets.find(market => market.id === requested) ?? config.markets[0];
    if (!initial) throw new Error('No markets are configured.');
    byId('market-trigger').disabled = false;
    each('[data-login]', button => {
      button.disabled = false;
    });
    await chooseMarket(initial.id);
    await resumeLogin();
  } catch (error) {
    text('load-error', error.message + ' This page keeps trying.');
    show('load-error', true);
    timer = setTimeout(boot, 5000);
  }
}

document.addEventListener('visibilitychange', () => {
  if (!document.hidden && state.pair) refresh();
});
boot();
