import { expect, flowStep, test } from './test';
import type { RuntimeAdapterViewFrame, XLNModule } from '../../core/node/api/public/runtime-module';
import type { RuntimeAdapter } from '../../core/node/api/runtime-adapter/types';
import { expectDollarScale } from './balance-scale';
import { enterStack } from './stack';
import { readAccount, setCreditLimit } from './lending/financial-evidence';

test('faucet can fund twice on the same page without duplicate payments', { tag: '@functional' }, async ({ page }) => {
  test.setTimeout(50_000);
  const requests: string[] = [];
  const errors: string[] = [];
  page.on('pageerror', error => errors.push(error.message));
  page.on('request', request => {
    if (request.method() === 'POST' && request.url().endsWith('/api/faucet/offchain')) requests.push(request.url());
  });
  const wallet = await enterStack(page);
  const faucet = page.getByTestId('home-faucet');
  for (const count of [1, 2]) {
    await flowStep(`Double click the faucet, round ${count}: 100 USDC arrives once.`);
    await expect(faucet).toBeEnabled();
    // A double click must still submit one payment, including after prior success.
    await faucet.dblclick();
    await expect(page.getByTestId('test-money-status')).toHaveText('100 USDC received');
    await expect
      .poll(() =>
        page.evaluate(async owner => {
          const debug = (
            window as Window & {
              __xln?: { adapter(): RuntimeAdapter | null; xln(): Promise<XLNModule> };
            }
          ).__xln;
          const adapter = debug?.adapter();
          if (!debug || !adapter) throw new Error('Wallet adapter unavailable');
          const view = await adapter.read<RuntimeAdapterViewFrame>('view-frame', { entityId: owner });
          const account = view.activeEntity?.accounts.items[0];
          const delta = account?.state.deltas.get(1);
          if (!account || !delta) throw new Error('Wallet USDC Account unavailable');
          const derived = (await debug.xln()).deriveDelta(delta, account.state.leftEntity === owner);
          return {
            owned: String(derived.outCollateral + derived.outPeerCredit - derived.inOwnCredit),
            credit: String(derived.peerCreditLimit),
            pending: Boolean(account.pendingFrame),
            mempool: account.mempoolCount,
          };
        }, wallet.entityId),
      )
      // The faucet is a plain payment over the default 50,000-USDC line; it never raises the limit.
      .toEqual({ owned: String(count * 100_000_000), credit: '50000000000', pending: false, mempool: 0 });
    expect(requests).toHaveLength(count);
    await flowStep('Read the balance split in Pro mode.');
    await page.getByTestId('mode-pro').click();
    await expect(page.getByTestId('home-balance-breakdown')).toBeVisible();
    await expect(page.getByTestId('home-secured')).toHaveText('Collateral-backed$0.00');
    await expect(page.getByTestId('home-risk')).toHaveText(`At risk$${count * 100}.00`);
    const usdcToggle = page.getByTestId('token-row-USDC').locator('> button.rt');
    if ((await usdcToggle.getAttribute('aria-expanded')) !== 'true') {
      await usdcToggle.click();
    }
    await expect(page.getByTestId('token-row-USDC').locator('.account-funding .dbar')).toBeVisible();
    await expect(page.getByTestId('token-row-USDC').locator('.account-limits')).toContainText(
      `Can send now${count * 100}.00 USDC`,
    );
    await expect(page.getByTestId('token-row-USDC').locator('.account-limits')).toContainText(
      `Can receive now${(50_000 - count * 100).toLocaleString('en-US')}.00 USDC`,
    );
    await expect(faucet).toBeEnabled();
    await expect(faucet).toHaveText('Get 100 test USDC');
    await expect(page).toHaveURL(/\/$/);
    await expectDollarScale(page);
    console.log('REPEAT_FAUCET_COMMITTED', count, count * 100_000_000);
  }
  expect(errors).toEqual([]);
  await page.screenshot({ path: '/tmp/xln-wallet-bars-desktop.png', fullPage: true });
  await page.setViewportSize({ width: 390, height: 844 });
  await expect(page.getByTestId('home-balance-breakdown')).toBeVisible();
  await expect(page.getByTestId('token-row-USDC').locator('.account-funding .dbar')).toBeVisible();
  await expectDollarScale(page);
  expect(await page.evaluate(() => document.documentElement.scrollWidth <= window.innerWidth)).toBe(true);
  await page.screenshot({ path: '/tmp/xln-wallet-bars-mobile.png', fullPage: true });

  await flowStep('Lower the credit limit of the hub to the money already received.');
  // Reproduce an existing wallet with no inbound room. The disclosed grant and
  // payment must commit separately, in order, from a single user action.
  await page.setViewportSize({ width: 1280, height: 900 });
  await page.getByTestId('account-row').first().click();
  await expect(page).toHaveURL(/\/accounts\//);
  const hubId = new URL(page.url()).pathname.split('/accounts/')[1];
  if (!hubId) throw new Error('Missing faucet hub');
  const ids = { ownerId: wallet.entityId, hubId, tokenId: 1 };
  await setCreditLimit(page, ids, '200', '200000000');
  await page.getByTestId('nav-home').locator('visible=true').first().click();
  const grant = page.getByTestId('test-money-raise-limit');
  await expect(grant).toContainText('limit to 300 USDC & receive 100');
  expect(requests).toHaveLength(2);
  await flowStep('Allow 100 USDC more and receive it with one click.');
  await grant.click();
  await expect(page.getByTestId('test-money-status')).toHaveText('100 USDC received');
  await expect.poll(() => readAccount(page, ids)).toMatchObject({ credit: '300000000', balance: '300000000' });
  expect(requests).toHaveLength(3);
  expect(errors).toEqual([]);
});

test(
  'faucet survives 5 consecutive clicks across the $500 auto-rebalance threshold without deadlock',
  { tag: '@functional' },
  async ({ page }) => {
    test.setTimeout(90_000);
    const errors: string[] = [];
    const consensusWarnings: string[] = [];
    const requests: string[] = [];
    page.on('pageerror', error => errors.push(error.message));
    page.on('request', request => {
      if (request.method() === 'POST' && request.url().endsWith('/api/faucet/offchain')) requests.push(request.url());
    });
    page.on('console', msg => {
      const text = msg.text();
      if (
        text.includes('DISPUTE_HANKO_DOES_NOT_SUPERSEDE_LOCAL_PROOF')
        || text.includes('entity_input.batch_tx_evicted')
      ) {
        consensusWarnings.push(text);
      }
    });

    const wallet = await enterStack(page);
    const faucet = page.getByTestId('home-faucet');
    for (const clickCount of [1, 2, 3, 4, 5]) {
      await flowStep(`Ask for 100 USDC, time ${clickCount} of 5.`);
      await expect(faucet).toBeEnabled({ timeout: 45_000 });
      await expect(faucet).toHaveText('Get 100 test USDC');
      await faucet.click();
      await expect(page.getByTestId('test-money-status')).toHaveText('100 USDC received', { timeout: 45_000 });
      console.log('FIVE_CLICK_FAUCET_CONFIRMED', clickCount);
    }

    await flowStep('Check the total after five payments.');
    await expect(faucet).toBeEnabled();
    await expect(faucet).toHaveText('Get 100 test USDC');
    await expect
      .poll(() =>
        page.evaluate(async owner => {
          const debug = (
            window as Window & {
              __xln?: { adapter(): RuntimeAdapter | null; xln(): Promise<XLNModule> };
            }
          ).__xln;
          const adapter = debug?.adapter();
          if (!debug || !adapter) throw new Error('Wallet adapter unavailable');
          const view = await adapter.read<RuntimeAdapterViewFrame>('view-frame', { entityId: owner });
          const account = view.activeEntity?.accounts.items[0];
          const delta = account?.state.deltas.get(1);
          if (!account || !delta) throw new Error('Wallet USDC Account unavailable');
          const derived = (await debug.xln()).deriveDelta(delta, account.state.leftEntity === owner);
          return {
            owned: Number(derived.outCollateral + derived.outPeerCredit - derived.inOwnCredit),
            pending: Boolean(account.pendingFrame),
            mempool: account.mempoolCount,
          };
        }, wallet.entityId),
      )
      .toMatchObject({ pending: false, mempool: 0 });

    const finalOwned = await page.evaluate(async owner => {
      const debug = (
        window as Window & {
          __xln?: { adapter(): RuntimeAdapter | null; xln(): Promise<XLNModule> };
        }
      ).__xln;
      const adapter = debug?.adapter();
      if (!debug || !adapter) throw new Error('Wallet adapter unavailable');
      const view = await adapter.read<RuntimeAdapterViewFrame>('view-frame', { entityId: owner });
      const account = view.activeEntity?.accounts.items[0];
      const delta = account?.state.deltas.get(1);
      if (!account || !delta) throw new Error('Wallet USDC Account unavailable');
      const derived = (await debug.xln()).deriveDelta(delta, account.state.leftEntity === owner);
      return Number(derived.outCollateral + derived.outPeerCredit - derived.inOwnCredit);
    }, wallet.entityId);

    expect(requests).toHaveLength(5);
    expect(finalOwned, 'the opening account never authorized a paid top-up').toBe(500_000_000);
    expect(consensusWarnings).toEqual([]);
    expect(errors).toEqual([]);
  },
);
