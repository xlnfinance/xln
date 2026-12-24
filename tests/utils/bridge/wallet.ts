import { flowStep } from '../flow/recorder.mts';
import { execFileSync } from 'node:child_process';
import { closeRuntimeContext } from '../runtime/e2e-runtime-shutdown.mts';
import { completeWalletSetup } from '../../../ui/tests/wallet-ui';
import { join } from 'node:path';
import { expect, test, type Page } from '../../global-setup.mts';
import { spawnBunChild, stopManagedChild } from '../../../core/node/orchestrator/bootstrap/custody-bootstrap';

/** Carries the request shown on the bridge to the wallet that is already open, as a scanner does. */
async function openInWallet(wallet: Page, page: Page) {
  const link = page.locator('#wallet-link');
  await expect(link).toHaveAttribute('href', /#xln-login\?/);
  const url = new URL((await link.getAttribute('href'))!);
  expect(url.origin).toBe(new URL(wallet.url()).origin);
  expect(url.pathname).toBe('/ui/');
  await wallet.bringToFront();
  // The same wallet may already own the active Runtime. Apply the link to its
  // current route as a scanner does, without starting a second wallet instance.
  await wallet.evaluate(hash => {
    window.location.hash = hash;
  }, url.hash);
  await expect(wallet.getByTestId('xln-login-origin')).toHaveText(new URL(page.url()).origin, { timeout: 15_000 });
}

/** A new withdrawal address needs one approval in the wallet; the review opens by itself afterwards. */
export async function allowAddress(wallet: Page, page: Page, address: string) {
  await openInWallet(wallet, page);
  await expect(wallet.getByTestId('xln-login-destination')).toHaveText(address);
  await wallet.getByTestId('xln-login-approve').click();
  await expect(wallet.getByTestId('xln-login-complete')).toBeVisible();
  await wallet.getByRole('button', { name: 'Done', exact: true }).click();
  await page.bringToFront();
}

export async function loginWithWallet(wallet: Page, page: Page, decision: 'approve' | 'deny' = 'approve') {
  await flowStep('Scan the sign-in code of the exchange with the wallet.');
  await page.locator('#login-button').click();
  await openInWallet(wallet, page);
  await wallet.getByTestId('xln-login-' + decision).click();
  await expect(wallet.getByTestId('xln-login-complete')).toBeVisible();
  const code = decision === 'approve' ? await wallet.getByTestId('xln-login-code').innerText() : null;
  await wallet.getByRole('button', { name: 'Done', exact: true }).click();
  await page.bringToFront();
  if (code) {
    // Approval alone must not log the browser in. This path is the cross-device one: the user types the code.
    await expect(page.locator('#logout-button')).toBeHidden();
    await page.locator('#login-code').fill(code);
    await page.locator('#login-confirm button').click();
    await expect(page.locator('#logout-button')).toBeVisible({ timeout: 15_000 });
  } else {
    await expect(page.locator('#login .error')).toBeVisible();
    await page.locator('#login [data-close]').click();
    await expect(page.locator('#login-button')).toBeVisible();
  }
}

/** The same-browser path: the wallet's return link finishes the login in a new tab for every bridge tab. */
export async function returnToBridge(wallet: Page) {
  const [bridge] = await Promise.all([
    wallet.context().waitForEvent('page'),
    wallet.getByTestId('xln-login-return').click(),
  ]);
  await expect(bridge.locator('#logout-button')).toBeVisible({ timeout: 15_000 });
  await bridge.close();
}

async function trade(page: Page, amount: string, price?: string) {
  if (price) {
    await page.locator('#limit-mode').click();
    await page.locator('#price').fill(price);
    await page.locator('#post-only').check();
  } else await page.locator('#quick-mode').click();
  await page.locator('#quantity').fill(amount);
  await page.locator('#review-order').click();
  await page.locator('#confirm-order').click();
  await expect(page.locator('#order-dialog')).not.toBeVisible();
}

async function tradeWithNewWallet(buyer: Page) {
  const context = await buyer.context().browser()!.newContext({ ignoreHTTPSErrors: true });
  try {
    await flowStep('The seller signs in with a new wallet.');
    const seller = await context.newPage();
    await seller.goto(buyer.url());
    await seller.locator('#login-button').click();
    const [app] = await Promise.all([context.waitForEvent('page'), seller.locator('#wallet-link').click()]);
    await app.getByTestId('gate-learn').click({ timeout: 20_000 });
    await completeWalletSetup(app);
    await expect(app.getByTestId('xln-login-origin')).toHaveText(new URL(seller.url()).origin, { timeout: 90_000 });
    await app.screenshot({ path: test.info().outputPath('bridge-consent.png') });
    await app.getByTestId('xln-login-approve').click();
    await returnToBridge(app);
    await seller.bringToFront();
    await expect(seller.locator('#logout-button')).toBeVisible({ timeout: 15_000 });
    await expect(seller.locator('[data-asset="BTC"] .token-balance')).toHaveAttribute('data-available', '0');
    await flowStep('The seller deposits 2 SOL and offers one of them.');
    await seller.locator('#deposit-asset').selectOption('SOL');
    await seller.locator('#deposit-amount').fill('2');
    await seller.locator('#test-deposit').click();
    await expect(seller.locator('[data-asset="SOL"] .token-balance')).toHaveAttribute('data-available', '2');
    await seller.locator('#sell').click();
    await trade(seller, '1', '0.06804');
    await flowStep('The buyer deposits 0.25 WETH and takes the offer.');
    await buyer.bringToFront();
    await buyer.locator('#deposit-asset').selectOption('2');
    await buyer.locator('#deposit-amount').fill('0.25');
    await buyer.locator('#test-deposit').click();
    await buyer.locator('[data-tab="balances"]').click();
    await expect(buyer.locator('[data-asset="WETH"] .token-balance')).toHaveAttribute('data-available', '0.25');
    await expect(buyer.locator('#asks')).toContainText('0.06804');
    await buyer.locator('#buy').click();
    await trade(buyer, '1');
    await flowStep('Both see the trade and the new balances.');
    await expect(buyer.locator('[data-asset="SOL"] .token-balance')).toHaveAttribute('data-available', '0.999');
    await expect(buyer.locator('[data-asset="WETH"] .token-balance')).toHaveAttribute('data-available', '0.18196');
    await seller.bringToFront();
    await expect(seller.locator('[data-asset="WETH"] .token-balance')).toHaveAttribute('data-available', '0.06804', {
      timeout: 15_000,
    });
    await seller.locator('[data-tab="fills"]').click();
    await expect(seller.locator('[data-fill]')).toContainText('maker');
    await buyer.bringToFront();
    await buyer.locator('[data-tab="fills"]').click();
    await expect(buyer.locator('[data-fill]')).toHaveCount(3);
    await expect(buyer.locator('#toast')).toBeHidden({ timeout: 8000 });
  } finally {
    await closeRuntimeContext(context);
  }
}

/** Opens a native market the way an operator does, next to the running service. */
export function openMarket(root: string, socket: string, symbol: string) {
  const env = {
    ...process.env,
    CUSTODY_DB_PATH: join(root, 'custody.sqlite'),
    BRIDGE_NATIVE_SOCKET: socket,
    BRIDGE_NATIVE_ASSETS: symbol,
  };
  const set = (...args: string[]) =>
    execFileSync('bun', ['custody/operator.ts', 'set', ...args, '--by', 'e2e', '--note', 'open for the test'], { env });
  // The test moves less bitcoin than the launch minimum allows.
  if (symbol === 'BTC') set('BTC', 'withdrawalFee=0.00001', 'minWithdrawal=0.00005');
  set(symbol + '-USDC', 'phase=full');
}

export async function verifyLedger(path: string, label: string) {
  const report = execFileSync('bun', ['custody/reconcile.ts', path], { encoding: 'utf8' });
  expect(JSON.parse(report)).toMatchObject({ ok: true, mode: label });
  await test.info().attach('bridge-reconciliation-' + label, { body: report, contentType: 'application/json' });
}

export async function runBridgeSimulation(wallet: Page, page: Page, port: number, root: string) {
  const env = {
    BRIDGE_MODE: 'simulation',
    BRIDGE_SIM_DB: join(root, 'simulation.sqlite'),
    CUSTODY_HTTPS: '0',
    CUSTODY_WALLET_URL: new URL(wallet.url()).origin,
    CUSTODY_HOST: '127.0.0.1',
    CUSTODY_PORT: String(port),
  };
  const url = 'http://127.0.0.1:' + port;
  const maker = spawnBunChild('bridge-maker', ['custody/market-maker.ts'], env);
  const bridge = spawnBunChild('bridge', ['custody/server.ts'], env);
  try {
    await expect
      .poll(
        async () => {
          try {
            const response = await page.request.get(url + '/api/book?market=BTC-USDC');
            const { bids, asks } = await response.json();
            return Math.min(bids.length, asks.length);
          } catch {
            return 0;
          }
        },
        { timeout: 30_000 },
      )
      .toBeGreaterThanOrEqual(6);
    await page.goto(url);
    await loginWithWallet(wallet, page, 'deny');
    await loginWithWallet(wallet, page);
    await page.locator('#deposit-asset').selectOption('1');
    await page.locator('#deposit-amount').fill('5000');
    await page.locator('#test-deposit').click();
    await expect(page.locator('[data-asset="USDC"] .token-balance')).toHaveAttribute('data-available', '5000');
    await trade(page, '0.01');
    await page.locator('[data-tab="fills"]').click();
    await expect(page.locator('[data-fill]')).toHaveCount(1);
    await page.locator('[data-tab="balances"]').click();
    const btc = page.locator('[data-asset="BTC"] .token-balance');
    await expect(btc).toHaveAttribute('data-available', '0.00999');
    await page.locator('#sell').click();
    await trade(page, '0.001', '125000');
    await page.locator('[data-tab="open"]').click();
    await page.locator('[data-cancel]').click();
    await expect(page.locator('[data-cancel]')).toHaveCount(0);
    await page.locator('[data-tab="balances"]').click();
    await expect(btc).toHaveAttribute('data-available', '0.00999');
    await page.locator('#sell').click();
    await trade(page, '0.002');
    await page.locator('[data-tab="balances"]').click();
    await expect(btc).toHaveAttribute('data-available', '0.00799');
    await page.locator('#withdraw-asset').selectOption('BTC');
    await page.locator('#withdraw-amount').fill('0.001');
    await page.locator('#destination').fill('test:alice');
    await page.locator('#withdraw-submit').click();
    await allowAddress(wallet, page, 'test:alice');
    await page.locator('#confirm-withdraw').click();
    await expect(btc).toHaveAttribute('data-available', '0.00699');
    await page.locator('#logout-button').click();
    await loginWithWallet(wallet, page);
    await expect(btc).toHaveAttribute('data-available', '0.00699');
    await page.locator('[data-tab="fills"]').click();
    await expect(page.locator('[data-fill]')).toHaveCount(2);
    await page.evaluate(() => window.scrollTo(0, 0));
    await page.locator('#quantity').fill('0.001');
    await page.screenshot({ path: test.info().outputPath('bridge-book.png'), fullPage: true });
    await page.locator('#market-trigger').click();
    await page.locator('#market-search').fill('SOL/WETH');
    await page.locator('[data-market="SOL-WETH"]').click();
    await expect(page).toHaveURL(/market=SOL-WETH/);
    await page.setViewportSize({ width: 390, height: 844 });
    await expect(page.locator('#market-trigger')).toContainText('SOL');
    expect(await page.evaluate(() => document.documentElement.scrollWidth)).toBeLessThanOrEqual(390);
    await tradeWithNewWallet(page);
    await verifyLedger(env.BRIDGE_SIM_DB, 'simulation');
    await page.locator('#quantity').fill('0.5');
    await page.evaluate(() => window.scrollTo(0, 0));
    await page.screenshot({ path: test.info().outputPath('bridge-mobile.png'), fullPage: true });
  } finally {
    // Stop the polling client before its service, including on assertion failure.
    await page.close();
    await stopManagedChild(maker);
    await stopManagedChild(bridge);
  }
}
