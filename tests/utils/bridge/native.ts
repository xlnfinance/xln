import { createServer, type IncomingMessage } from 'node:http';
import { once } from 'node:events';
import { spawn } from 'node:child_process';
import { createInterface } from 'node:readline';
import { join } from 'node:path';
import { createHash } from 'node:crypto';
import type { Deposit } from '../../../custody/bridge/rails';
import { expect, test, type Page } from '../../global-setup.mts';
import { closeRuntimeContext } from '../runtime/e2e-runtime-shutdown.mts';
import { openPayWorkspace } from '../runtime/e2e-pay-ui';
import { completeWalletSetup } from '../../../ui/tests/wallet-ui';
import { returnToBridge } from './wallet';

const hash = (value: string) => createHash('sha256').update(value).digest('hex');
// Both isolated markets have a five-USDC fill and a one-USDC maker remainder.
export const nativeTrade =
  process.env['BRIDGE_E2E_SOLANA'] === '1'
    ? ({ symbol: 'SOL', amount: '0.05', price: '100' } as const)
    : ({ symbol: 'BTC', amount: '0.0001', price: '50000' } as const);
const { symbol, amount, price } = nativeTrade;
const market = symbol + '-USDC';
const solana = symbol === 'SOL';

type Rail =
  | { addresses: Map<string, string>; events: Deposit[] }
  | { pool: string; step: (command: 'deposit' | 'finalize', owner: string) => Promise<string> };
const rails = new Map<string, Rail>();
export type Payee = {
  destination: string;
  receipt: () => Promise<{
    txId: string;
    destination: string;
    amount: string;
    confirmations: number;
    submissions: number;
  }>;
};
const fixtureDestination = 'btc-e2e-external';

async function startLocalNode(tempRoot: string) {
  const script = solana ? 'validator.ts' : 'regtest.ts';
  const child = spawn('bun', ['custody/node-gateway/' + script, '--browser'], { stdio: ['pipe', 'pipe', 'inherit'] });
  const lines = createInterface({ input: child.stdout })[Symbol.asyncIterator]();
  const closed = new Promise<number | null>(resolve => child.once('close', resolve));
  let failure: Error | undefined;
  child.on('error', e => {
    failure = e;
  });
  child.stdin.on('error', e => {
    failure = e;
  });
  async function report(stage: 'ready' | 'finalized' | 'receipt' | 5 | 6) {
    const read = async () => {
      for (;;) {
        const line = await lines.next();
        if (line.done) throw failure ?? new Error('REGTEST_TERMINATED_BEFORE_STAGE_' + stage);
        if (!line.value.startsWith('XLN_REGTEST ')) continue;
        const payload = JSON.parse(line.value.slice('XLN_REGTEST '.length));
        expect(payload.stage).toBe(stage);
        return payload;
      }
    };
    let timer: ReturnType<typeof setTimeout> | undefined;
    try {
      return await Promise.race([
        read(),
        new Promise<never>((_, reject) => {
          timer = setTimeout(
            () => reject(new Error('REGTEST_TIMEOUT_' + stage)),
            stage === 'ready' || solana ? 90_000 : 30_000,
          );
        }),
      ]);
    } finally {
      clearTimeout(timer);
    }
  }
  async function close() {
    rails.delete(tempRoot);
    if (!child.stdin.destroyed) child.stdin.end('stop\n');
    const timer = setTimeout(() => child.kill('SIGTERM'), 25_000);
    try {
      const code = await closed;
      if (code !== 0) throw failure ?? new Error('REGTEST_EXIT_' + code);
    } finally {
      clearTimeout(timer);
    }
  }
  try {
    const { socket, pool, destination } = await report('ready');
    expect(destination).toBeTruthy();
    expect(destination).not.toBe(pool);
    expect(pool).toMatch(solana ? /^[1-9A-HJ-NP-Za-km-z]{32,44}$/ : /^bcrt1[a-z0-9]+$/);
    expect(socket).toMatch(/^\//);
    rails.set(tempRoot, {
      pool,
      async step(command, owner) {
        child.stdin.write(command + '\n');
        const result = await report(solana ? 'finalized' : command === 'deposit' ? 5 : 6);
        expect(result.owner).toBe(owner);
        expect(result.txId).toMatch(solana ? /^[1-9A-HJ-NP-Za-km-z]{64,88}$/ : /^[0-9a-f]{64}$/);
        return String(result.txId);
      },
    });
    return {
      socket: String(socket),
      close,
      payee: {
        destination,
        receipt: async () => {
          child.stdin.write('receipt\n');
          return report('receipt');
        },
      } as Payee,
    };
  } catch (error) {
    await close().catch(() => {});
    throw error;
  }
}

async function body(req: IncomingMessage): Promise<Record<string, unknown>> {
  let text = '';
  req.setEncoding('utf8');
  for await (const chunk of req) text += chunk;
  return JSON.parse(text);
}

/** Each explicit node runs alone. Neither can fall back to simulated deposits. */
export async function startTestRail(tempRoot: string) {
  const bitcoin = process.env['BRIDGE_E2E_REGTEST'] === '1';
  if (bitcoin && solana) throw new Error('BRIDGE_CHOOSE_ONE_LOCAL_NODE');
  if (bitcoin || solana) return startLocalNode(tempRoot);
  const socket = join(tempRoot, 'btc.sock');
  const fixture: Rail = { addresses: new Map(), events: [] };
  const sends = new Map<string, string>();
  const server = createServer(async (req, res) => {
    const reply = (status: number, data: unknown) => {
      res.writeHead(status, { 'content-type': 'application/json' });
      res.end(JSON.stringify(data));
    };
    try {
      if (req.method !== 'POST') return reply(405, {});
      const input = await body(req);
      if (req.url === '/v1/deposits') {
        const cursor = input['cursor'];
        if (
          typeof cursor !== 'number' ||
          !Number.isSafeInteger(cursor) ||
          cursor < 0 ||
          cursor > fixture.events.length ||
          input['limit'] !== 100
        )
          return reply(400, {});
        return reply(200, {
          networks: { BTC: 'bitcoin-e2e' },
          offline: [],
          cursor: fixture.events.length,
          events: fixture.events.slice(cursor),
        });
      }
      if (req.url === '/v1/destination')
        return reply(200, {
          valid: input['address'] === fixtureDestination,
          address: input['address'],
          network: 'bitcoin-e2e',
        });
      if (input['symbol'] !== 'BTC' || typeof input['owner'] !== 'string') return reply(400, {});
      if (req.url === '/v1/address') {
        const address = 'btc-e2e-' + hash(input['owner']);
        fixture.addresses.set(input['owner'], address);
        return reply(200, { address, memo: '', confirmations: 2 });
      }
      if (req.url === '/v1/withdrawal' && input['direction'] === 'withdrawal' && typeof input['id'] === 'string') {
        const id = input['id'];
        const txId = hash(JSON.stringify([id, input['owner'], input['amount'], input['address'], input['memo']]));
        const prior = sends.get(id);
        if (prior && prior !== txId) return reply(409, {});
        sends.set(id, txId);
        return reply(200, { id, txId, status: prior ? 'finalized' : 'sent' });
      }
      return reply(404, {});
    } catch {
      return reply(400, {});
    }
  });
  server.listen(socket);
  await once(server, 'listening');
  rails.set(tempRoot, fixture);
  return {
    socket,
    payee: {
      destination: fixtureDestination,
      receipt: async () => {
        expect(sends.size).toBe(1);
        return {
          txId: [...sends.values()][0]!,
          destination: fixtureDestination,
          amount: '0.0000899',
          confirmations: 2,
          submissions: 1,
        };
      },
    } as Payee,
    close: async () => {
      rails.delete(tempRoot);
      const closed = once(server, 'close');
      server.close();
      server.closeAllConnections();
      await closed;
    },
  };
}

async function dashboard(page: Page, base: string) {
  const response = await page.request.get(base + '/api/me');
  expect(response.ok()).toBe(true);
  return response.json();
}

async function receiveNative(page: Page, base: string, rail: Rail) {
  await page.bringToFront();
  await page.goto(base + '/?market=' + market);
  await expect(page.locator('#logout-button')).toBeVisible();
  const owner = (await dashboard(page, base)).session.userId;
  const [response] = await Promise.all([
    page.waitForResponse(r => new URL(r.url()).pathname === '/api/address' && r.request().method() === 'POST'),
    page.locator('#deposit-asset').selectOption(symbol),
  ]);
  expect(response.ok()).toBe(true);
  const address = 'pool' in rail ? rail.pool : rail.addresses.get(owner);
  if (!address) throw new Error('MISSING_DEPOSIT_ROUTE:' + symbol);
  expect(await response.json()).toMatchObject({
    address,
    memo: '',
    confirmations: 'pool' in rail ? (solana ? 1 : 6) : 2,
  });
  await expect(page.locator('#deposit-details')).toContainText(address);
  const txId = 'pool' in rail ? await rail.step('deposit', owner) : hash(address);
  const event = { symbol, address, memo: '', owner, txId, index: 0, amount };
  const observed = async () => {
    const state = await dashboard(page, base);
    return {
      balance: state.portfolio.find((row: { symbol: string }) => row.symbol === symbol).available,
      states: state.transfers
        .filter((t: { txId: string }) => t.txId === event.txId)
        .map((t: { status: string }) => t.status),
    };
  };
  if ('pool' in rail) {
    if (!solana) {
      // Only outputs with six confirmations appear in the gateway journal.
      expect(await observed()).toEqual({ balance: '0', states: [] });
      expect(await rail.step('finalize', owner)).toBe(txId);
    }
  } else {
    rail.events.push({ ...event, confirmations: 1, finalized: false });
    await expect.poll(observed, { timeout: 20_000 }).toEqual({ balance: '0', states: ['confirming'] });
    const final = { ...event, confirmations: 2, finalized: true };
    rail.events.push(final, final); // A repeated notification is still one credited output.
  }
  await expect.poll(observed, { timeout: 20_000 }).toEqual({ balance: event.amount, states: ['finalized'] });
  if ('pool' in rail) {
    const received = (await dashboard(page, base)).transfers.filter((t: { txId: string }) => t.txId === txId);
    expect(received).toEqual([
      expect.objectContaining({
        symbol,
        direction: 'deposit',
        address,
        amount: event.amount,
        status: 'finalized',
      }),
    ]);
    await test.info().attach(solana ? 'solana-validator-finality' : 'bitcoin-regtest-confirmations', {
      body: JSON.stringify(
        solana
          ? { network: 'solana-local-validator', commitment: 'finalized', amount, received }
          : {
              network: 'bitcoin-regtest',
              fiveConfirmations: '0',
              sixConfirmations: event.amount,
              received,
            },
      ),
      contentType: 'application/json',
    });
  }
  return owner;
}

async function loginMaker(maker: Page, base: string) {
  await maker.goto(base + '/?market=' + market);
  await maker.locator('#login-button').click();
  const [app] = await Promise.all([maker.context().waitForEvent('page'), maker.locator('#wallet-link').click()]);
  await app.getByTestId('gate-learn').click({ timeout: 20_000 });
  await completeWalletSetup(app);
  await expect(app.getByTestId('xln-login-origin')).toHaveText(new URL(base).origin, { timeout: 90_000 });
  await app.getByTestId('xln-login-approve').click();
  await returnToBridge(app);
  await maker.bringToFront();
  await expect(maker.locator('#logout-button')).toBeVisible({ timeout: 15_000 });
}

export async function fundUsdc(wallet: Page, maker: Page, base: string, deposit: '6' | '5') {
  const account = await dashboard(maker, base);
  const makerId: string = account.session.userId;
  const minor = deposit + '000000';
  await maker.locator('#deposit-asset').selectOption('1');
  await maker.locator('#deposit-amount').fill(deposit);
  const invoice = (await maker.locator('.deposit-invoice-string').innerText()).trim();
  const [entity, query] = invoice.split('?');
  const params = new URLSearchParams(query);
  expect(entity).toBe(account.custody.entityId);
  expect(params.get('u')).toBe(makerId);
  expect(params.get('amount')).toBe(deposit);
  expect(params.get('token')).toBe('1');
  const description = params.get('desc') + ' | uid:' + makerId;
  await wallet.bringToFront();
  await openPayWorkspace(wallet);
  await wallet.getByTestId('pay-to').fill(invoice);
  await expect(wallet.getByTestId('pay-to')).toHaveValue(account.custody.entityId);
  await expect(wallet.getByTestId('pay-note')).toHaveValue(description);
  await expect(wallet.getByTestId('pay-quote')).toHaveAttribute('data-recipient-amount', minor, {
    timeout: 30_000,
  });
  const debit = await wallet.getByTestId('pay-quote').getAttribute('data-sender-amount');
  await wallet.getByTestId('pay-submit').click();
  await expect
    .poll(async () => (await dashboard(maker, base)).activity, { timeout: 60_000 })
    .toEqual(
      expect.arrayContaining([
        expect.objectContaining({
          kind: 'deposit',
          status: 'finalized',
          description,
          tokenId: 1,
          amountMinor: minor,
        }),
      ]),
    );
  await maker.bringToFront();
  await expect(maker.locator('[data-asset="USDC"] .token-balance')).toHaveAttribute('data-available', deposit, {
    timeout: 15_000,
  });
  return { makerId, debit: BigInt(debit!) };
}

export async function withNativeMarket(
  walletPage: Page,
  custodyPage: Page,
  custodyBaseUrl: string,
  tempRoot: string,
  trade: (maker: Page, makerId: string) => Promise<void>,
): Promise<void> {
  const fixture = rails.get(tempRoot);
  if (!fixture) throw new Error('NATIVE_FIXTURE_NOT_RUNNING');
  const owner = await receiveNative(custodyPage, custodyBaseUrl, fixture);
  const context = await custodyPage.context().browser()!.newContext({ ignoreHTTPSErrors: true });
  try {
    const maker = await context.newPage();
    await loginMaker(maker, custodyBaseUrl);
    const { makerId } = await fundUsdc(walletPage, maker, custodyBaseUrl, '6');
    expect(makerId).not.toBe(owner);
    await maker.locator('#buy').click();
    await maker.locator('#limit-mode').click();
    await maker.locator('#price').fill(price);
    await maker.locator('#post-only').check();
    await maker.locator('#quantity').fill(amount);
    await maker.locator('#review-order').click();
    await maker.locator('#confirm-order').click();
    await expect(maker.locator('#order-dialog')).toBeHidden();
    const snapshot = await dashboard(maker, custodyBaseUrl);
    expect(snapshot.orders).toContainEqual(
      expect.objectContaining({
        side: 'buy',
        market,
        price,
        remaining: amount,
        postOnly: true,
        status: 'open',
      }),
    );
    expect(snapshot.portfolio).toContainEqual(expect.objectContaining({ symbol: 'USDC', available: '1', held: '5' }));
    await custodyPage.bringToFront();
    await expect(custodyPage.locator('#bids')).toContainText(solana ? price : '50,000', { timeout: 15_000 });
    await trade(maker, makerId);
  } finally {
    await closeRuntimeContext(context);
  }
}
