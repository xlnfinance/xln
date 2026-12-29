import { openAccount } from './open-account';
import { expect, flowStep, test, type Page, type WebSocket } from './test';
import { formatUnits, parseUnits } from 'ethers';
import { mkdir, writeFile } from 'node:fs/promises';
import { deriveSwapFillPolicyFee } from '../../core/account/swap/swap-net-authorization';
import { safeStringify } from '../../core/protocol/serialization';
import type { RuntimeAdapterViewFrame } from '../../core/node/api/runtime-adapter/types';
import { expectDollarScale } from './balance-scale';
import { BOOT_TIMEOUT, enterStack, LOCAL_PASSWORD, readWalletCheckpoint, readWalletIdentity } from './stack';

import { readAccount, readOrders, readTicket, ticketAtBestLevel, type DebugWindow } from './swap-evidence';
import { choose } from './wallet-ui';

const directory = process.env['XLN_SWAP_E2E_DIR'] ?? '/tmp/xln-swap-e2e';

// This fixture has one hub, no collateral and no debt to repay. A new
// incoming payment can consume the remaining USD budget only once.
async function expectSharedCredit(page: Page, hub: string) {
  const budget = await page.evaluate(async hubId => {
    const debug = (window as DebugWindow).__xln;
    const adapter = debug?.adapter();
    const entityId = debug?.store.getState().activeEntityId;
    if (!adapter || !entityId) throw new Error('Missing wallet');
    const frame = await adapter.read<RuntimeAdapterViewFrame>('view-frame', { entityId, accountId: hubId });
    const policy = frame.activeEntity?.accounts.items.find(item =>
      item.creditorPolicy?.counterpartyId === hubId)?.creditorPolicy;
    if (!policy || policy.entityId !== entityId || policy.usdCreditLimitMinor !== 50_000_000_000n)
      throw new Error('Expected a shared fifty-thousand dollar hub policy');
    // Dollars that can be received are shown down to the cent.
    return policy.reduceOnly ? 0 : Number((policy.usdRemainingMinor ?? 0n) / 10_000n) / 100;
  }, hub);
  const amount = page.getByTestId('home-receive-capacity');
  const open = page.getByTestId('home-balance-open');
  const details = page.getByTestId('home-own-funds');
  await expect(details).toBeHidden();
  await open.click();
  await expect(details).toBeVisible();
  await expect(page.getByTestId('home-available')).toBeVisible();
  await expect(amount).toBeVisible();
  await page.evaluate(() => window.scrollTo({ top: 0, behavior: 'instant' }));
  const text = (await amount.innerText()).replaceAll(',', '');
  expect(text).toMatch(/^\$\d+\.\d{2}$/);
  expect(text).toBe(new Intl.NumberFormat('en-US', {
    style: 'currency', currency: 'USD', useGrouping: false,
  }).format(budget));
  await open.click();
  await expect(details).toBeHidden();
}

// Each isolated Playwright target has its own chain and wallet.
async function swapAndLock(page: Page, screenshot: string) {
  const started = Date.now();
  const pageErrors: string[] = [];
  const authErrors: string[] = [];
  const marketHandshakeErrors: string[] = [];
  const marketSockets: WebSocket[] = [];
  page.on('websocket', socket => {
    if (new URL(socket.url()).searchParams.get('protocol') === 'market') marketSockets.push(socket);
  });
  page.on('pageerror', error => pageErrors.push(error.message));
  page.on('console', message => {
    if (message.type() !== 'error' && message.type() !== 'warning') return;
    console.log(`BROWSER_${message.type()}: ${message.text().slice(0, 500)}`);
    if (/protocol=market/.test(message.text()) && /closed before the connection is established/i.test(message.text()))
      marketHandshakeErrors.push(message.text());
    if (/MAC.*(?:INVALID|FAIL|MISMATCH)|(?:INVALID|FAIL|MISMATCH).*MAC|WS_MESSAGE_AUTH/i.test(message.text()))
      authErrors.push(message.text());
  });
  const wallet = await enterStack(page);
  console.log('SWAP_HOME_MS', Date.now() - started);
  const fundingResponse = page.waitForResponse(
    response => new URL(response.url()).pathname === '/api/faucet/offchain' && response.request().method() === 'POST',
  );
  await Promise.all([
    page.getByTestId('home-faucet').click(),
    fundingResponse.then(async funding => expect(funding.ok(), await funding.text()).toBe(true)),
  ]);
  await expect(page.getByTestId('test-money-status')).toHaveText('100 USDC received');
  await openAccount(page.getByTestId('account-row').first());
  const hubId = new URL(page.url()).pathname.split('/accounts/')[1];
  if (!hubId || !/^0x[0-9a-f]{64}$/.test(hubId)) throw new Error('Expected the fresh wallet hub Account');
  await expect.poll(async () => (await readAccount(page, hubId)).usdc, { timeout: 15_000 }).toBe('100000000');
  const before = await readAccount(page, hubId);
  expect(before.weth).toBe('0');
  // The selected test hub opens WETH alongside USDC ($50k at the opening reference).
  expect(before.wethCredit).toBe(parseUnits('20', 18).toString());
  expect(before.wethCapacity).toBe(before.wethCredit);
  await flowStep('Open Swap and wait for the live order book.');
  await page.getByTestId('back').click();
  await page.getByTestId('home-swap').click();
  const book = page.getByTestId('orderbook').locator('visible=true').first();
  await expect(book).toHaveAttribute('data-status', 'live', { timeout: 15_000 });
  const hubFee = page.getByTestId('swap-hub-fee');
  await flowStep('Take the best price from the book.');
  await ticketAtBestLevel(page, 'ask');
  const feeBps = Number(await hubFee.getAttribute('data-fee-bps'));
  await expect(hubFee).toContainText(`${feeBps / 100}%`);
  const ticket = { ...await readTicket(page, 'ask'), feeBps };
  const quote = await page.evaluate(async amounts => {
    const debug = (window as DebugWindow).__xln;
    if (!debug) throw new Error('Wallet diagnostics unavailable');
    const xln = await debug.xln();
    const prepared = xln.prepareSwapOrder(1, 2, BigInt(amounts.give), BigInt(amounts.want));
    const authorization = xln.deriveSwapNetAuthorization(prepared.effectiveWant, amounts.feeBps);
    return {
      give: prepared.effectiveGive.toString(),
      want: prepared.effectiveWant.toString(),
      maxFee: authorization.maxFee.toString(),
      minNet: authorization.minNetReceive.toString(),
    };
  }, ticket);
  expect(BigInt(quote.give)).toBeGreaterThan(0n);
  expect(BigInt(quote.give)).toBeLessThanOrEqual(BigInt(before.usdc));
  expect(BigInt(quote.want)).toBeGreaterThan(0n);
  const wethLabel = (raw: string) => formatUnits(BigInt(raw), 18).replace(/\.0$/, '') + ' WETH';
  await expect(page.getByTestId('swap-max-fee')).toHaveText(wethLabel(quote.maxFee));
  await expect(page.getByTestId('swap-min-net-receive')).toHaveText(wethLabel(quote.minNet));
  const submit = page.getByTestId('swap-submit');
  await expect(page.getByText(/To receive this, you let .* owe you up to/)).toHaveCount(0);
  await expect(submit).toBeEnabled();
  const preparedAccount = await readAccount(page, hubId);
  // Preview, invalid edits and execution must preserve the existing line.
  expect(BigInt(quote.want)).toBeLessThanOrEqual(BigInt(before.wethCapacity));
  expect(preparedAccount.wethCredit).toBe(before.wethCredit);
  expect(preparedAccount.wethCapacity).toBe(before.wethCapacity);
  expect(preparedAccount.usdc).toBe(before.usdc);
  expect(preparedAccount.weth).toBe(before.weth);
  expect(preparedAccount.offers).toBe(0);
  await expect
    .poll(
      async () => {
        const account = await readAccount(page, hubId);
        return { pending: account.pending, mempool: account.mempool };
      },
      { timeout: 15_000 },
    )
    .toEqual({ pending: false, mempool: 0 });
  const giveInput = page.getByTestId('swap-give');
  const validGive = await giveInput.inputValue();
  const limit = page.getByTestId('swap-limit-price');
  const bestPrice = await limit.inputValue();
  await flowStep('Edit the price and the amount: mistakes are refused.');
  const want = page.getByTestId('swap-want');
  for (const price of ['0', '0.00', '0.00001']) {
    await want.fill('0.0125');
    await limit.fill(price);
    await expect(limit).toHaveAttribute('aria-invalid', 'true');
    await expect(submit).toBeDisabled();
    await expect(page.getByTestId('swap-disabled-reason')).toContainText('Enter a positive price');
    await expect(hubFee).toHaveCount(0);
    await expect(want).toHaveValue('');
    await expect(want).toHaveAttribute('placeholder', '0.00');
    await limit.clear();
    await expect(want).toHaveValue('0.0125');
    await expect(limit).toHaveAttribute('placeholder', '8000');
    await expect(submit).toBeDisabled();
    await expect(page.getByTestId('swap-disabled-reason')).toContainText('Price must stay within 30%');
    await want.clear();
    await expect(limit).toHaveAttribute('placeholder', 'Best price in the book');
    await expect(submit).toBeEnabled();
  }
  await want.fill('0.0125');
  await limit.fill('2500.5');
  await limit.clear();
  await expect(want).toHaveValue('0.0125');
  await limit.fill('0.0001');
  await expect(limit).toHaveAttribute('aria-invalid', 'false');
  await limit.fill('2500.5');
  await giveInput.fill('10');
  await expect(submit).toBeDisabled();
  await expect(page.getByTestId('swap-disabled-reason')).toContainText('The smallest order at this price is 10.002 USDC.');
  await expect(giveInput).toHaveValue('10');
  await giveInput.fill('10.002');
  await expect(submit).toBeEnabled();
  await limit.fill(bestPrice);
  const overCapacity = formatUnits(BigInt(preparedAccount.usdcSpendable) + 1_000_000n, 6);
  for (const [invalidGive, reason] of [['0', 'Enter how much USDC'], ['invalid', 'Enter a valid amount'], [overCapacity, 'You can send up to']] as const) {
    await giveInput.fill(invalidGive);
    await expect(submit).toBeDisabled();
    await expect(page.getByTestId('swap-disabled-reason')).toContainText(reason);
    const rejected = await readAccount(page, hubId);
    expect(rejected.usdc).toBe(preparedAccount.usdc);
    expect(rejected.weth).toBe(preparedAccount.weth);
    expect(rejected.wethCredit).toBe(preparedAccount.wethCredit);
    expect(rejected.offers).toBe(0);
    expect(rejected.pending).toBe(false);
    expect(rejected.mempool).toBe(0);
  }
  await flowStep('Enter a valid amount.');
  await giveInput.fill(validGive);
  await expect(submit).toBeEnabled();
  await submit.dblclick();
  await expect(page.getByText(/^Order filled: [\d.,]+ USDC → [\d.,]+ WETH\./)).toBeVisible({ timeout: 15_000 });
  await flowStep('Open the receipt of the swap.');
  await page.getByTestId('swap-receipt-open').click();
  const swapReceipt = page.getByTestId('swap-receipt');
  await expect(swapReceipt.getByTestId('receipt-kicker')).toHaveText('Swapped');
  await expect(swapReceipt.getByTestId('receipt-amount')).toHaveText(/^[\d.,]+ WETH$/);
  await expect(swapReceipt).toContainText(/USDC for 1 WETH/);
  await expect(page.getByText(/^Order placed/)).toHaveCount(0);
  await swapReceipt.getByTestId('receipt-done').click();
  await expect(swapReceipt).toHaveCount(0);
  await expect
    .poll(async () => BigInt((await readAccount(page, hubId)).weth), { timeout: 15_000 })
    .toBeGreaterThan(0n);
  await expect
    .poll(
      async () => {
        const account = await readAccount(page, hubId);
        return { pending: account.pending, mempool: account.mempool, offers: account.offers };
      },
      { timeout: 15_000 },
    )
    .toEqual({ pending: false, mempool: 0, offers: 0 });
  const after = await readAccount(page, hubId);
  expect(after.height).toBeGreaterThan(preparedAccount.height);
  expect(after.root).not.toBe(preparedAccount.root);
  const debit = BigInt(before.usdc) - BigInt(after.usdc);
  const received = BigInt(after.weth) - BigInt(before.weth);
  expect(debit).toBeGreaterThan(0n);
  expect(debit).toBeLessThanOrEqual(BigInt(quote.give));
  expect(received).toBeGreaterThanOrEqual(BigInt(quote.minNet));
  expect(after.wethCredit).toBe(before.wethCredit);
  expect(after.holds.every(hold => hold.outgoing === '0' && hold.incoming === '0')).toBe(true);
  console.log(
    `SWAP_COMMITTED accountHeight=${after.height} usdcDebit=${debit} wethReceived=${received} permanentWethCredit=${after.wethCredit} root=${after.root}`,
  );
  await flowStep('Find the swap in the history.');
  await page.getByTestId('nav-activity').first().click();
  await choose(page.getByTestId('activity-kind'), 'orders');
  const history = page.getByTestId('swap-history-order');
  await expect(history).toHaveCount(1);
  await history.locator('summary').click();
  await expect(history).not.toContainText('Not recorded');
  await expect(history).not.toContainText('Remainder cancelled');
  await expect(history.locator('[data-field="gave"]')).toHaveAttribute('data-amount', debit.toString());
  const gross = BigInt((await history.locator('[data-field="received"]').getAttribute('data-amount')) ?? '-1');
  const fee = BigInt((await history.locator('[data-field="fee"]').getAttribute('data-amount')) ?? '0');
  expect(gross - fee).toBe(received);
  const orders = await readOrders(page, hubId);
  expect(orders.nextCursor).toBeNull();
  expect(orders.items).toHaveLength(1);
  const order = orders.items[0]!;
  expect(order.closed).toBe(true);
  expect(order.cancelRequested).toBe(false);
  expect(order.resolves).toHaveLength(1);
  const fill = order.resolves[0]!;
  expect(fill.giveAmount).toBe(debit);
  expect(fill.wantAmount).toBe(gross);
  expect(fill.feeAmount).toBe(fee);
  expect(fee).toBe(
    deriveSwapFillPolicyFee(
      { giveAmount: order.originalGiveAmount, wantAmount: order.originalWantAmount },
      debit,
      gross,
      ticket.feeBps,
      fill.cancelRemainder,
    ),
  );
  console.log('SWAP_HISTORY_MS', Date.now() - started, 'fee', String(fee));
  await flowStep('Read the exact balances on Home.');
  await page.getByTestId('nav-home').first().click();
  expect(marketSockets.length).toBeGreaterThan(0);
  await expect.poll(() => marketSockets.every(socket => socket.isClosed())).toBe(true);
  await expect(page.getByTestId('home-balance-asset')).toHaveAttribute('data-value', '0');
  await choose(page.getByTestId('home-balance-asset'), '1');
  const headlineUnits = async (decimals: number) => parseUnits(
    (await page.getByTestId('home-total').innerText()).replaceAll(',', '').replace('−', '-'), decimals,
  ).toString();
  await expect.poll(() => headlineUnits(6)).toBe(after.usdc);
  await choose(page.getByTestId('home-balance-asset'), '2');
  await expect.poll(() => headlineUnits(18)).toBe(after.weth);
  await expect(page.getByTestId('home-send-capacity')).toContainText('WETH');
  await mkdir(directory, { recursive: true });
  await page.screenshot({ path: `${directory}/${screenshot}.png`, fullPage: true, animations: 'disabled' });
  await flowStep('Reload: the wallet stays signed in by default.');
  await page.reload();
  await expect(page.getByTestId('nav-home').locator('visible=true').first()).toBeVisible({ timeout: 60_000 });
  expect(pageErrors).toEqual([]);
  expect(authErrors).toEqual([]);
  expect(marketHandshakeErrors).toEqual([]);
  const evidence = {
    runtimeId: wallet.runtimeId,
    entityId: wallet.entityId,
    hubId,
    ticket,
    quote,
    before,
    after,
    debit,
    gross,
    fee,
    received,
    orders,
    elapsedMs: Date.now() - started,
  };
  console.log('SWAP_RELOADED_TO_LOCKED_WALLET_MS', evidence.elapsedMs);
  return { wallet, evidence };
}

test(
  'same-network swap confirms exact amounts and fee once before reload',
  { tag: '@functional' },
  async ({ page }) => {
    test.setTimeout(60_000);
    await swapAndLock(page, 'exact-weth-balance');
  },
);

test(
  'unlock after swap reload preserves exact balances and one terminal history record',
  { tag: '@functional' },
  async ({ page: original, browser, baseURL }) => {
    test.setTimeout(90_000);
    await flowStep('Swap once and lock the wallet.');
    const { wallet, evidence } = await swapAndLock(original, 'weth-before-recovery');
    const storageState = await original.context().storageState({ indexedDB: true });
    await original.close();
    const context = await browser.newContext({ baseURL, storageState });
    const page = await context.newPage();
    const errors: string[] = [];
    page.on('pageerror', error => errors.push(error.message));
    page.on('console', message => {
      if (/MAC.*(?:INVALID|FAIL|MISMATCH)|(?:INVALID|FAIL|MISMATCH).*MAC|WS_MESSAGE_AUTH/i.test(message.text()))
        errors.push(message.text());
    });
    const started = Date.now();
    try {
      await flowStep('Open the wallet again in a new window (non-extractable device key requires password).');
      await page.goto('/');
      await page.getByLabel('Password', { exact: true }).fill(LOCAL_PASSWORD);
      await page.getByRole('button', { name: 'Unlock', exact: true }).click();
      await page.getByTestId('nav-home').locator('visible=true').first().click({ timeout: BOOT_TIMEOUT });
      await expect(page.getByTestId('home-total')).toBeVisible({ timeout: BOOT_TIMEOUT });
      const reopenedIdentity = await readWalletIdentity(page);
      expect(reopenedIdentity.runtimeId).toBe(wallet.runtimeId);
      expect(reopenedIdentity.entityId).toBe(wallet.entityId);
      expect(reopenedIdentity.vaultId).toBe(wallet.vaultId);
      await expect(page.getByTestId('home-swap')).toBeEnabled();
      expect((await readWalletCheckpoint(page)).accounts, 'Unlock must not open another credit line').toHaveLength(1);
      const restored = await readAccount(page, evidence.hubId);
      expect(restored).toEqual(evidence.after);
      await expect(page.getByTestId('token-net-USDC')).toHaveText(formatUnits(BigInt(evidence.after.usdc), 6));
      await expect(page.getByTestId('token-net-WETH')).toHaveText(formatUnits(BigInt(evidence.after.weth), 18));
      await flowStep('Check the balances and the credit.');
      await expectDollarScale(page);
      await expectSharedCredit(page, evidence.hubId);
      await page.screenshot({ path: '/tmp/xln-home-mixed-desktop.png', fullPage: true });
      await page.setViewportSize({ width: 390, height: 844 });
      await expectDollarScale(page);
      await expectSharedCredit(page, evidence.hubId);
      expect(await page.evaluate(() => document.documentElement.scrollWidth <= window.innerWidth)).toBe(true);
      await page.screenshot({ path: '/tmp/xln-home-mixed-mobile.png', fullPage: true });
      await page.setViewportSize({ width: 1280, height: 860 });
      const recoveredOrders = await readOrders(page, evidence.hubId);
      expect(recoveredOrders).toEqual(evidence.orders);
      await flowStep('Check that the history has the swap once.');
      await page.getByTestId('nav-activity').first().click();
      await choose(page.getByTestId('activity-kind'), 'orders');
      const history = page.getByTestId('swap-history-order');
      await expect(history).toHaveCount(1);
      await expect(history.locator('summary')).toContainText('Closed');
      await history.locator('summary').click();
      await expect(history.locator('[data-field="gave"]')).toHaveAttribute('data-amount', String(evidence.debit));
      await expect(history.locator('[data-field="received"]')).toHaveAttribute('data-amount', String(evidence.gross));
      await expect(history.locator('[data-field="fee"]')).toHaveAttribute('data-amount', String(evidence.fee));
      expect(errors).toEqual([]);
      await writeFile(
        '/tmp/xln-swap-reload-proof.json',
        safeStringify({ ...evidence, restored, recoveredOrders, recoveryElapsedMs: Date.now() - started }),
      );
      await page.screenshot({ path: '/tmp/xln-swap-reload-receipt.png', fullPage: true });
      console.log('SWAP_RECOVERY_PROVEN_MS', Date.now() - started);
    } finally {
      await context.close();
    }
  },
);

test('Swap asks before replacing an unavailable hub in a draft', { tag: '@functional' }, async ({ page }) => {
  await enterStack(page);
  const available = await page.getByTestId('account-row').getAttribute('data-counterparty-id');
  if (!available) throw new Error('Expected an open hub Account');
  await page.getByTestId('mode-pro').click();
  await page.getByTestId('home-swap').click();
  await expect(page.getByTestId('swap-screen')).toBeVisible();
  const link = new URL(page.url());
  link.search = `?hub=0x${'ab'.repeat(32)}&give=1&want=2&amount=10`;
  await page.goto(link.href);
  await expect(page.getByTestId('swap-give')).toHaveValue('10', { timeout: BOOT_TIMEOUT });
  const picker = page.getByTestId('swap-hub');
  await expect(picker).toHaveAttribute('data-value', '', { timeout: BOOT_TIMEOUT });
  await expect(page.getByTestId('swap-disabled-reason')).toContainText('Choose another hub');
  await expect(page.getByTestId('swap-submit')).toBeDisabled();
  await choose(picker, available);
  await expect(page.getByTestId('swap-give')).toHaveValue('10');
  await expect(page.getByTestId('swap-disabled-reason')).not.toContainText('Choose another hub');
});

test('Home opens Swap and toggles between cross- and same-Jurisdiction modes', { tag: '@functional' }, async ({ page }) => {
  await enterStack(page);
  await flowStep('Open Swap from Home in Pro mode and switch to cross-Jurisdiction mode.');
  await page.getByTestId('mode-pro').click();
  await page.getByTestId('home-swap').click();
  const screen = page.getByTestId('swap-screen');
  await expect(screen).toHaveAttribute('data-route-mode', 'same');
  await page.getByTestId('swap-cross-mode').click();
  await expect(screen).toHaveAttribute('data-route-mode', 'cross');
  await expect(page.getByTestId('swap-cross-mode')).toHaveAttribute('aria-pressed', 'true');
  await expect(page.getByText('Your other account', { exact: true })).toBeVisible();

  await flowStep('Switch to one Jurisdiction.');
  await page.getByRole('button', { name: 'Same Jurisdiction', exact: true }).click();
  await expect(screen).toHaveAttribute('data-route-mode', 'same');
  await expect(page.getByText('Your other account', { exact: true })).toBeHidden();
});
