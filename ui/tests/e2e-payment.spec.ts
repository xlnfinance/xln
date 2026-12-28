/**
 * E2E payment coverage for the wallet UI, the counterpart of the SvelteKit
 * tests/e2e-payment.spec.ts.
 *
 * Flow:
 * 1. Enter a fresh wallet on the live stack and receive money from its hub.
 * 2. Read the rendered USDC position, open Pay, pick the merchant, pay 25 USDC.
 * 3. The receipt sheet appears only from the committed HtlcFinalized frame log.
 * 4. The rendered position drops by exactly the payment; Activity lists it.
 * 5. Reload: the persisted runtime restores the same rendered position.
 *
 * Actions use real UI controls; recovery also reads committed evidence through the wallet adapter.
 */
import { readFile } from 'node:fs/promises';
import { expect, flowStep, test, type Page } from './test';
import type { RuntimeAdapterViewFrame } from '../../core/node/api/public/runtime-module';
import type { RuntimeAdapter, RuntimeAdapterFrameReceiptResponse } from '../../core/node/api/runtime-adapter/types';
import type { RuntimeAdapterFrameSummary } from '../../core/node/api/runtime-adapter/resolve';
import { safeStringify } from '../../core/protocol/serialization';
import { HDNodeWallet } from 'ethers';
import { hubProcess } from './hub-outage';
import { enterStack, importStackPhraseUi, readWalletCheckpoint, reopenStack } from './stack';
import { choose, completeWalletSetup, openSection, pressTestWallet } from './wallet-ui';
import { readCommittedPayment, readUsdcAccount } from './payment-evidence';

const PAYMENT_AMOUNT = '25';
/** The payments of this file go to H2. From a wallet on H1 the route has a hub in the middle, and its capacity is part of what is checked. */
const ON_H1 = { hub: 'H1' } as const;
const CONSENSUS_TIMEOUT = 15_000;

const parseMoney = (text: string): number => Number(text.replace(/[^0-9.\-−]/g, '').replace('−', '-'));

async function openCommittedReceipt(page: Page): Promise<void> {
  const receiptOpen = page.getByTestId('receipt-open');
  const paymentErrorToast = page
    .locator('.toast-danger[role="alert"]')
    .filter({ hasText: /Payment failed|PAYMENT_TERMINAL_/i })
    .first();
  await expect(receiptOpen.or(paymentErrorToast).first()).toBeVisible({ timeout: 30_000 });
  if (await paymentErrorToast.isVisible()) {
    throw new Error(`Payment terminal error toast: ${(await paymentErrorToast.innerText()).trim()}`);
  }
  await receiptOpen.click();
}

async function readUsdcNet(page: Page): Promise<number> {
  return parseMoney((await page.getByTestId('token-net-USDC').textContent()) ?? '');
}

async function readPaymentStarts(page: Page, entityId: string, fromHeight = 1) {
  return page.evaluate(async ({ owner, from }) => {
    const adapter = (window as Window & { __xln?: { adapter: () => RuntimeAdapter | null } }).__xln?.adapter();
    if (!adapter) throw new Error('Payment receipts unavailable');
    const head = await adapter.read<RuntimeAdapterViewFrame>('view-frame', { entityId: owner });
    if (head.height - from >= 500) throw new Error('Payment fixture exceeds receipt range');
    const receipts = await adapter.read<RuntimeAdapterFrameReceiptResponse>('frame-receipts', {
      entityId: owner, fromHeight: from, toHeight: head.height, limit: 500, eventNames: ['HtlcInitiated'],
    });
    if (receipts.toHeight !== head.height) throw new Error('Payment initiation receipt range is incomplete');
    // Raw WAL receipts preserve duplicates that the user-facing Activity projection folds.
    return receipts.receipts.flatMap(receipt => receipt.logs).map(log => ({
      amount: String(log.data?.['amount']), hash: String(log.data?.['hashlock']),
    }));
  }, { owner: entityId, from: fromHeight });
}

test.describe('wallet UI payment', () => {
  test('the VPN demo returns an inert sample and keeps the draft intact', { tag: '@functional' }, async ({ page }) => {
    await flowStep('Open the test wallet and the Pay screen.');
    await page.goto('/');
    await pressTestWallet(page);
    await completeWalletSetup(page);
    await page.getByTestId('home-pay').click({ timeout: 30_000 });
    await page.getByTestId('pay-amount').fill('7');
    await page.getByTestId('pay-to').click();
    await flowStep('Try the VPN demo and download its sample.');
    await page.getByTestId('pay-service-vpn').click();
    await expect(page.getByTestId('demo-vpn-download')).toHaveCount(0);
    await page.getByTestId('demo-vpn-confirm').click();
    const preview = page.getByTestId('demo-vpn-config');
    await expect(preview).toContainText('Enabled = false');
    await page.screenshot({ path: 'tests/test-results/ui-pay-vpn.png', animations: 'disabled' });
    const [file] = await Promise.all([page.waitForEvent('download'), page.getByTestId('demo-vpn-download').click()]);
    expect(file.suggestedFilename()).toBe('xln-vpn-demo.txt');
    expect(await readFile(await file.path(), 'utf8')).toBe(await preview.textContent());
    await flowStep('Return to the unfinished payment.');
    await page.getByTestId('sheet-close').click();
    await expect(page.getByTestId('pay-amount')).toHaveValue('7');
    await expect(page.getByTestId('pay-submit')).toBeDisabled();
    await expect(page.getByTestId('payment-receipt')).toHaveCount(0);
  });

  test('invalid amounts and recipients cannot admit a payment or retain a revoked quote', { tag: '@functional' }, async ({ page }) => {
    test.setTimeout(90_000);
    const wallet = await enterStack(page, undefined, ON_H1);
    const faucet = page.getByTestId('home-faucet');
    await flowStep('Get 100 test USDC.');
    await expect(faucet).toBeEnabled({ timeout: CONSENSUS_TIMEOUT });
    await faucet.click();
    await expect(page.getByTestId('test-money-status')).toHaveText('100 USDC received', { timeout: 20_000 });
    const before = await readUsdcAccount(page, wallet.entityId);
    await flowStep('Enter wrong amounts: Pay stays disabled and says why.');
    await page.getByTestId('home-pay').click();
    await page.getByTestId('pay-to').fill('H2');
    const submit = page.getByTestId('pay-submit');
    const format = 'Enter a positive amount and use a dot for decimals, such as 1.5';
    for (const [amount, reason] of [
      ['', null], ['0', 'Amount must be greater than zero'], ['1.0000001', 'Amount supports at most 6 decimal places'],
      ['1,5', format], ['-1', format], ['invalid', format], ['101', null],
    ] as const) {
      await page.getByTestId('pay-amount').fill(amount);
      await expect(submit, `invalid or unfunded payment ${amount}`).toBeDisabled();
      await expect(page.getByTestId('pay-amount-error')).toHaveText(reason ? [reason] : []);
    }
    await flowStep('Enter an unknown recipient: Pay stays disabled.');
    await page.getByTestId('pay-amount').fill(PAYMENT_AMOUNT);
    await page.getByTestId('pay-to').fill('unknown-recipient');
    await expect(page.getByTestId('pay-handle-unresolved')).toHaveText('No wallet found for “unknown-recipient”. Ask for their payment link or ID.');
    await expect(submit).toBeDisabled();
    expect(await readUsdcAccount(page, wallet.entityId)).toEqual(before);
    await expect(page.getByTestId('payment-receipt')).toHaveCount(0);
    await flowStep('Enter a valid recipient, then clear it.');
    await page.getByTestId('pay-to').fill('H2');
    await expect(submit).toBeEnabled({ timeout: CONSENSUS_TIMEOUT });
    // Clearing a valid recipient must revoke its previously usable quote.
    await page.getByTestId('pay-to').fill('unknown-recipient');
    await expect(submit).toBeDisabled();
    await expect(page.getByTestId('pay-quote')).toHaveCount(0);
    expect(await readUsdcAccount(page, wallet.entityId)).toEqual(before);
    await page.getByTestId('pay-to').fill('H2');
    await expect(submit).toBeEnabled({ timeout: CONSENSUS_TIMEOUT });
    await flowStep('Pay the whole balance: the amount leaves room for the fee of the hub.');
    await page.getByRole('button', { name: /^Up to/ }).click();
    await expect(submit).toBeEnabled({ timeout: CONSENSUS_TIMEOUT });
    const whole = page.getByTestId('pay-quote');
    await expect(whole).toHaveAttribute('data-fee-amount', /^[1-9]/);
    expect(BigInt(await whole.getAttribute('data-sender-amount') ?? '0')).toBeLessThanOrEqual(BigInt(before.owned));
    await flowStep('Choose Async: the screen says that the wallet has to stay open.');
    await expect(page.getByTestId('pay-async-note')).toHaveCount(0);
    await page.getByRole('radio', { name: /Async/ }).check();
    await expect(page.getByTestId('pay-async-note')).toContainText('keep it open until the payment is complete');
    expect(await readUsdcAccount(page, wallet.entityId)).toEqual(before);
    expect(await readPaymentStarts(page, wallet.entityId)).toHaveLength(0);
  });

  test(
    'pays the merchant through the hub and shows the committed receipt',
    { tag: '@functional' },
    async ({ page }) => {
      test.setTimeout(180_000);
      const startedAt = Date.now();
      const pageErrors: string[] = [];
      page.on('pageerror', error => pageErrors.push(error.message));
      page.on('console', message => {
        if (message.type() === 'error') process.stdout.write(`[browser] ${message.text()}\n`);
      });
      page.on('response', response => {
        if (response.status() >= 400) process.stdout.write(`[http ${response.status()}] ${response.url()}\n`);
      });

      const wallet = await enterStack(page, undefined, ON_H1);
      console.log('PAYMENT_HOME_MS', Date.now() - startedAt);
      const faucet = page.getByTestId('home-faucet');
      await flowStep('Get 100 test USDC.');
      await expect(faucet).toBeEnabled({ timeout: CONSENSUS_TIMEOUT });
      await faucet.click();
      await expect(page.getByTestId('test-money-status')).toHaveText('100 USDC received', { timeout: 20_000 });
      console.log('PAYMENT_FUNDED_MS', Date.now() - startedAt);
      await expect.poll(async () => {
        const account = await readUsdcAccount(page, wallet.entityId);
        return { owned: account.owned, pending: account.pending, mempool: account.mempool };
      }, { timeout: CONSENSUS_TIMEOUT }).toEqual({ owned: '100000000', pending: false, mempool: 0 });
      await expect.poll(() => readUsdcNet(page), { timeout: CONSENSUS_TIMEOUT }).toBe(100);
      await page.screenshot({ path: 'tests/test-results/ui-home.png', fullPage: true });

      await flowStep('Choose the recipient and the amount.');
      await page.getByTestId('home-pay').click();
      await page.getByTestId('pay-to').fill('H2');
      const submit = page.getByTestId('pay-submit');
      await page.getByTestId('pay-amount').fill(PAYMENT_AMOUNT);
      await expect(submit).toBeEnabled({ timeout: CONSENSUS_TIMEOUT });
      await expect(page.getByTestId('pay-source-relay')).toHaveAttribute('aria-pressed', 'true');
      const best = page.getByTestId('pay-route-0');
      await expect(best).toBeVisible();
      await expect(best).toHaveAttribute('aria-pressed', 'true');
      await expect(best.getByTestId('pay-hub-capacity').first()).toContainText('USDC');
      await expect(page.getByTestId('pay-sample-time')).toContainText('before holds');
      await flowStep('Compare the route choices.');
      await expect(page.getByRole('radio', { name: /Instant/ })).toBeChecked();
      await best.click();
      await page.getByRole('button', { name: 'Use automatic' }).click();
      await page.getByTestId('pay-source-local').click();
      await expect(page.getByTestId('pay-source-local')).toHaveAttribute('aria-pressed', 'true');
      // Local lookup requires an explicit saved ID instead of trusting a text handle.
      await expect(submit).toBeDisabled();
      await page.getByTestId('pay-to').click();
      await page.getByTestId('pay-suggestion-H2').click();
      await expect(submit).toBeEnabled({ timeout: CONSENSUS_TIMEOUT });
      await page.getByTestId('pay-source-relay').click();
      await expect(submit).toBeEnabled({ timeout: CONSENSUS_TIMEOUT });
      await expect(best.getByTestId('pay-hub-capacity').first()).toBeVisible();
      await page.evaluate(() => window.scrollTo({ top: 0, behavior: 'instant' }));
      await page.screenshot({ path: 'tests/test-results/ui-pay.png', fullPage: true });
      const viewport = page.viewportSize();
      if (!viewport) throw new Error('Expected a wallet viewport');
      await page.setViewportSize({ width: 390, height: 844 });
      await expect(best).toBeVisible();
      expect(await page.evaluate(() => document.documentElement.scrollWidth)).toBeLessThanOrEqual(390);
      await page.evaluate(() => window.scrollTo({ top: 0, behavior: 'instant' }));
      await page.screenshot({ path: 'tests/test-results/ui-pay-mobile.png', fullPage: true });
      await page.setViewportSize(viewport);
      const quote = page.getByTestId('pay-quote');
      const senderText = await quote.getAttribute('data-sender-amount');
      const recipientText = await quote.getAttribute('data-recipient-amount');
      const feeText = await quote.getAttribute('data-fee-amount');
      if (!senderText || !recipientText || !feeText) throw new Error('Exact displayed payment quote unavailable');
      const senderAmount = BigInt(senderText);
      expect(BigInt(recipientText)).toBe(25_000_000n);
      expect(senderAmount).toBe(25_000_000n + BigInt(feeText));
      const fraction = String(senderAmount % 1_000_000n).padStart(6, '0').replace(/0+$/, '').padEnd(2, '0');
      const debit = `${senderAmount / 1_000_000n}.${fraction} USDC`;
      await expect(quote.getByText('You pay').locator('..')).toContainText(debit);
      await expect(submit).toHaveText(`Pay ${debit}`);
      const fromHeight = (await readWalletCheckpoint(page)).frame.height;
      await flowStep('Pay with a double click: one payment leaves.');
      expect(await readPaymentStarts(page, wallet.entityId)).toHaveLength(0);
      // A rapid second click must not create a second payment.
      await submit.dblclick();

      await flowStep('Read the receipt.');
      await openCommittedReceipt(page);

      const receipt = page.getByTestId('payment-receipt');
      await expect(receipt).toBeVisible({ timeout: CONSENSUS_TIMEOUT });
      await expect(receipt.getByTestId('receipt-kicker')).toHaveText('Paid');
      console.log('PAYMENT_COMMITTED_MS', Date.now() - startedAt);
      await expect(receipt.getByTestId('receipt-amount')).toContainText(`${PAYMENT_AMOUNT}.00`);
      await expect(receipt.getByTestId('receipt-title')).toContainText('H2');
      const committed = await readCommittedPayment(page, wallet.entityId, fromHeight);
      expect(committed.amount).toBe(recipientText);
      expect(BigInt(committed.senderAmount)).toBe(BigInt(committed.amount) + BigInt(committed.fee));
      // The submitted command authorizes maxSenderDebit; the signed initiation
      // records the exact debit recomputed at admission, which may be smaller.
      expect(BigInt(committed.senderAmount)).toBeLessThanOrEqual(senderAmount);
      const expectedOwned = (100_000_000n - BigInt(committed.senderAmount)).toString();
      await page.screenshot({ path: 'tests/test-results/ui-receipt.png', fullPage: true });
      await flowStep('Check the balance after the payment.');
      await receipt.getByTestId('receipt-done').click();
      await expect(receipt).toHaveCount(0);

      const expectedNet = Number(expectedOwned) / 1_000_000;
      await expect
        .poll(async () => readUsdcNet(page), { timeout: CONSENSUS_TIMEOUT })
        .toBe(expectedNet);
      await expect.poll(async () => {
        const account = await readUsdcAccount(page, wallet.entityId);
        return { owned: account.owned, pending: account.pending, mempool: account.mempool };
      }, { timeout: CONSENSUS_TIMEOUT }).toEqual({ owned: expectedOwned, pending: false, mempool: 0 });
      await expect.poll(async () => (await readPaymentStarts(page, wallet.entityId, fromHeight)).length, {
        timeout: CONSENSUS_TIMEOUT,
      }).toBe(1);
      const checkpoint = await readWalletCheckpoint(page);
      expect(checkpoint.accounts.every(account => !account.pending && account.mempool === 0)).toBe(true);

      await flowStep('Find the payment in Activity.');
      // In-app navigation: a full page load would drop the embedded runtime.
      await page.getByRole('link', { name: 'Activity' }).first().click();
      await expect(page).toHaveURL(/\/activity$/);
      await expect(page.getByTestId('activity-row').filter({ hasText: 'H2' }).first()).toBeVisible({
        timeout: CONSENSUS_TIMEOUT,
      });
      await page.screenshot({ path: 'tests/test-results/ui-activity.png', fullPage: true });

      await test.info().attach('committed-payment-before-reload', {
        body: safeStringify({ senderCeiling: senderText, recipientAmount: recipientText, feeCeiling: feeText, committed, expectedOwned }),
        contentType: 'application/json',
      });
      console.log('PAYMENT_RELOAD_MS', Date.now() - startedAt);
      await flowStep('Reload the page.');
      await page.reload({ waitUntil: 'domcontentloaded' });
      await reopenStack(page, wallet);
      console.log('PAYMENT_RESTORED_MS', Date.now() - startedAt);
      const recovered = await readWalletCheckpoint(page);
      expect(recovered.latestHeight).toBeGreaterThanOrEqual(checkpoint.latestHeight);
      const retainedFrame = await page.evaluate(async height => {
        const adapter = (window as Window & { __xln?: { adapter(): RuntimeAdapter | null } }).__xln?.adapter();
        if (!adapter) throw new Error('Recovery adapter unavailable');
        const frame = await adapter.read<RuntimeAdapterFrameSummary>(`frame/${height}`);
        return { height: frame.height, frameHash: frame.frameHash, postStateHash: frame.postStateHash };
      }, checkpoint.frame.height);
      await flowStep('Check that the money and the history are the same.');
      expect(retainedFrame).toEqual(checkpoint.frame);
      // Current roots and exact balances must survive recovery, as well as the
      // immutable pre-reload Runtime frame; replaying old Accounts proves less.
      expect(recovered.accounts).toEqual(checkpoint.accounts);
      await expect.poll(async () => readUsdcNet(page), { timeout: CONSENSUS_TIMEOUT }).toBe(expectedNet);
      expect((await readUsdcAccount(page, wallet.entityId)).owned).toBe(expectedOwned);
      const payments = await readPaymentStarts(page, wallet.entityId, fromHeight);
      expect(payments).toHaveLength(1);
      expect(payments[0]?.amount).toBe('25000000');
      expect(payments[0]?.hash).toBe(committed.hashlock);
      await test.info().attach('single-payment-exact-debit', {
        body: safeStringify({ senderCeiling: senderText, recipientAmount: recipientText, feeCeiling: feeText, committed, expectedOwned, payments }),
        contentType: 'application/json',
      });
      await expect(page.getByTestId('payment-receipt')).toHaveCount(0);

      expect(pageErrors, 'no uncaught browser errors during the flow').toEqual([]);
    },
  );
});

test('Receive restores the original receipt when paid while another Entity is open', { tag: '@functional' }, async ({ page, browser, baseURL }) => {
  const other = await browser.newContext({ baseURL });
  try {
    const payer = await other.newPage();
    const { entityId: owner } = await enterStack(page);
    const { entityId: sender } = await enterStack(payer);
    await payer.getByTestId('home-faucet').click();
    await expect(payer.getByTestId('test-money-status')).toHaveText('100 USDC received', { timeout: 20_000 });
    await flowStep('Request 7 USDC and switch to another Entity of the same wallet.');
    await page.getByTestId('home-receive').click();
    await page.getByTestId('receive-amount').fill('7');
    await page.getByTestId('receive-note').fill('tea');
    const copy = page.getByTestId('receive-copy-link');
    await expect(copy).toBeEnabled();
    const link = (await copy.getAttribute('data-href'))!;
    const switcher = page.getByTestId('entity-switcher-trigger').locator('visible=true').first();
    await switcher.click();
    await page.locator('[data-testid="entity-switcher-entity"][aria-selected="false"]').first().click();
    await page.getByTestId('home-receive').click();
    await page.getByTestId('receive-amount').fill('7');
    await expect(page.getByTestId('receive-note')).toHaveValue('');

    await flowStep('Pay the original link while the second Entity is active.');
    await payer.getByTestId('home-pay').click();
    await payer.getByTestId('pay-to').fill(link);
    await expect(payer.getByTestId('pay-amount')).toHaveValue('7');
    const from = (await readWalletCheckpoint(payer)).frame.height;
    await payer.getByTestId('pay-submit').click();
    await openCommittedReceipt(payer);
    const payment = await readCommittedPayment(payer, sender, from);
    expect(payment.amount).toBe('7000000');
    await expect.poll(async () => (await readUsdcAccount(page, owner)).owned, { timeout: CONSENSUS_TIMEOUT }).toBe('7000000');
    await expect(page.getByTestId('receive-paid')).toHaveCount(0);

    await flowStep('Return to the original request and verify its committed payment ID.');
    await choose(switcher, owner);
    await expect(copy).toHaveAttribute('data-href', link, { timeout: CONSENSUS_TIMEOUT });
    await expect(page.getByTestId('receive-paid')).toHaveText(/Paid 7.00 USDC/, { timeout: CONSENSUS_TIMEOUT });
    await page.getByTestId('receive-receipt').click();
    await expect(page.getByTestId('payment-receipt').getByTitle(payment.hashlock)).toBeVisible();
    await expect(page.getByTestId('receipt-kicker')).toHaveText('Received');
  } finally { await other.close(); }
});

test('a stranger pays from the shared link and the payee screen says Paid', { tag: '@functional' }, async ({ page, browser, baseURL }) => {
  test.setTimeout(180_000);
  const other = await browser.newContext({ baseURL, viewport: { width: 375, height: 812 } });
  try {
    const payee = await other.newPage();
    const payeeWallet = await enterStack(payee);
    const { entityId } = payeeWallet;
    await flowStep('The payee asks for 7 USDC and gets a link and a QR code.');
    await payee.getByTestId('home-receive').click();
    const openQr = await payee.getByRole('img', { name: 'Invoice QR', exact: true }).screenshot();
    await payee.getByTestId('receive-amount').fill('1.0000001');
    await expect(payee.getByTestId('receive-copy-link')).toBeDisabled();
    await expect(payee.getByRole('img', { name: 'Invoice QR', exact: true })).toHaveCount(0);
    await payee.getByTestId('receive-amount').fill('7');
    await expect(payee.getByTestId('receive-payee')).toBeVisible();
    await expect(payee.getByRole('img', { name: 'Invoice QR', exact: true })).toBeInViewport({ ratio: 1 });
    await expect(payee.getByTestId('receive-amount')).toBeInViewport({ ratio: 1 });
    const link = (await payee.getByTestId('receive-copy-link').getAttribute('data-href'))!;
    await flowStep('A stranger opens the link and creates a wallet.');
    // The payer has never met the payee: the link alone, opened before any wallet exists, must be enough.
    // On a slow device Pay mounts before the first view frame names the payer's network. Every alert it
    // ever renders is recorded: a refusal that the next frame withdraws is still a false statement.
    await page.addInitScript(() => {
      const alerts: string[] = [];
      Object.assign(window, { __payAlerts: alerts });
      new MutationObserver(() => {
        for (const node of document.querySelectorAll('[role="alert"]')) alerts.push(node.textContent ?? '');
      }).observe(document, { childList: true, subtree: true, characterData: true });
    });
    const cpu = await page.context().newCDPSession(page);
    const SLOW_PHONE_CPU = 6;
    await cpu.send('Emulation.setCPUThrottlingRate', { rate: SLOW_PHONE_CPU });
    await page.goto(link);
    await importStackPhraseUi(page, HDNodeWallet.createRandom().mnemonic!.phrase);
    // The page runs SLOW_PHONE_CPU times slower here, so the default wait is stretched by the same factor.
    await expect(page.getByTestId('pay-to')).toHaveValue(entityId, { timeout: SLOW_PHONE_CPU * 5_000 });
    await expect(page.getByTestId('pay-amount')).toHaveValue('7');
    await cpu.send('Emulation.setCPUThrottlingRate', { rate: 1 });
    expect(await page.evaluate(() => (window as Window & { __payAlerts?: string[] }).__payAlerts)).toEqual([]);
    await flowStep('The stranger gets 100 test USDC.');
    await page.getByTestId('nav-home').locator('visible=true').first().click();
    await page.getByTestId('home-faucet').click();
    await expect(page.getByTestId('test-money-status')).toHaveText('100 USDC received', { timeout: 20_000 });
    await flowStep('The stranger scans the QR code over an unfinished payment.');
    await page.getByTestId('home-pay').click();
    await page.getByTestId('pay-to').fill('H2');
    await page.getByTestId('pay-amount').fill('32');
    await page.getByTestId('pay-scan').click();
    await page.getByTestId('scan-upload').locator('input[type=file]').setInputFiles({
      name: 'open.png', mimeType: 'image/png', buffer: openQr,
    });
    await expect(page.getByTestId('pay-to')).toHaveValue(entityId);
    await expect(page.getByTestId('pay-amount')).toHaveValue('');
    await expect(page.getByTestId('pay-submit')).toBeDisabled();
    await page.evaluate(hash => { window.location.hash = hash; }, new URL(link).hash);
    await expect(page.getByTestId('pay-submit')).toBeEnabled({ timeout: CONSENSUS_TIMEOUT });
    await flowStep('The stranger pays: the payee sees Paid.');
    await page.getByTestId('pay-submit').click();
    await expect(payee.getByTestId('receive-paid')).toContainText('Paid 7.00 USDC', { timeout: 20_000 });
    await flowStep('The payee opens the receipt.');
    await payee.getByTestId('receive-receipt').click();
    await expect(payee.getByTestId('receipt-kicker')).toHaveText('Received');

    const payer = (await readWalletCheckpoint(page)).entityId;
    const money = async (wallet: Page, owner: string) => {
      const { owned, held, pending, mempool } = await readUsdcAccount(wallet, owner);
      return { owned, held, pending, mempool };
    };
    const pay = async (delivery: RegExp) => {
      await page.getByTestId('home-pay').click();
      await page.getByTestId('pay-to').fill(entityId);
      await page.getByTestId('pay-amount').fill('5');
      await page.getByRole('radio', { name: delivery }).check();
      await expect(page.getByTestId('pay-submit')).toBeEnabled({ timeout: CONSENSUS_TIMEOUT });
      await page.getByTestId('pay-submit').click();
    };
    await flowStep('The payee closes the wallet: an Instant payment is refused and the money is free again.');
    await payee.close();
    await expect.poll(() => money(page, payer), { timeout: CONSENSUS_TIMEOUT })
      .toMatchObject({ held: '0', pending: false, mempool: 0 });
    const before = await money(page, payer);
    await pay(/Instant/);
    const refused = page.locator('.toast-danger[role="alert"]').filter({ hasText: 'Payment failed' });
    await expect(refused).toContainText('The recipient is offline or cannot be reached. The money stays with you.', {
      timeout: CONSENSUS_TIMEOUT,
    });
    await refused.getByRole('button', { name: 'Dismiss notification' }).click();
    await expect(page.getByTestId('activity-row').filter({ hasText: 'Payment failed' })).toContainText('The recipient is offline');
    await expect.poll(() => money(page, payer), { timeout: CONSENSUS_TIMEOUT }).toEqual(before);
    await flowStep('An Async payment waits at the hub until the payee opens the wallet again.');
    await expect(page.getByTestId('payment-notification')).toHaveCount(0, { timeout: 20_000 });
    await pay(/Async/);
    await expect(page.getByTestId('activity-row').filter({ hasText: 'Payment pending' })).toBeVisible({ timeout: CONSENSUS_TIMEOUT });
    await expect.poll(async () => (await money(page, payer)).held, { timeout: CONSENSUS_TIMEOUT }).not.toBe('0');
    const returned = await other.newPage();
    await returned.goto('/');
    await reopenStack(returned, payeeWallet);
    await openCommittedReceipt(page);
    await expect(page.getByTestId('receipt-kicker')).toHaveText('Paid');
    await expect.poll(() => money(returned, entityId), { timeout: CONSENSUS_TIMEOUT })
      .toEqual({ owned: '12000000', held: '0', pending: false, mempool: 0 });
    await expect.poll(async () => (await money(page, payer)).held, { timeout: CONSENSUS_TIMEOUT }).toBe('0');
    await flowStep('The payee sees a Trusted credit for the requested amount after the hub delivers it.');
    await page.getByTestId('receipt-done').click();
    await returned.getByTestId('home-receive').click();
    await returned.getByTestId('receive-amount').fill('5');
    await expect(returned.getByTestId('receive-paid')).toHaveCount(0);
    await pay(/Trusted/);
    await expect(returned.getByTestId('receive-paid')).toContainText('Paid 5.00 USDC', { timeout: CONSENSUS_TIMEOUT });
    await expect.poll(() => money(returned, entityId), { timeout: CONSENSUS_TIMEOUT })
      .toEqual({ owned: '17000000', held: '0', pending: false, mempool: 0 });
    await returned.getByTestId('receive-receipt').click();
    await expect(returned.getByTestId('receipt-kicker')).toHaveText('Received');
  } finally { await other.close(); }
});

test('a wallet left open through a server restart says so, comes back and receives a payment', { tag: '@functional' }, async ({ page, browser, baseURL }) => {
  test.setTimeout(240_000);
  // The pause between two tries grows to 30 seconds.
  const RETURN_TIMEOUT = 45_000;
  let relayDown = false;
  const relayLines: Array<() => Promise<unknown>> = [];
  // The relay lives in the process that supervises the stand, so its restart is a cut of the real connection.
  await page.routeWebSocket(url => url.pathname === '/relay', line => {
    if (relayDown) {
      void line.close();
      return;
    }
    const server = line.connectToServer();
    relayLines.push(() => Promise.all([line.close(), server.close()]));
  });
  const other = await browser.newContext({ baseURL });
  try {
    const payer = await other.newPage();
    const { entityId } = await enterStack(page, undefined, ON_H1);
    await enterStack(payer, undefined, ON_H1);
    await flowStep('The payer gets 100 test USDC.');
    await payer.getByTestId('home-faucet').click();
    await expect(payer.getByTestId('test-money-status')).toHaveText('100 USDC received', { timeout: 20_000 });
    await page.evaluate(() => Object.assign(window, { __openedBeforeRestart: true }));

    await flowStep('The server restarts while the wallet of the payee stays open.');
    const hub = await hubProcess(page, 'H1');
    relayDown = true;
    process.kill(hub.pid, 'SIGKILL');
    await Promise.all(relayLines.map(cut => cut()));
    const notice = page.getByTestId('network-notice');
    await expect(notice).toContainText('The wallet is offline', { timeout: 10_000 });
    await expect(notice).toContainText('trying to connect again by itself. Your money is safe.');
    await expect.poll(
      () => hubProcess(page, 'H1').then(({ pid }) => pid !== hub.pid, () => false),
      { timeout: 90_000 },
    ).toBe(true);
    relayDown = false;
    await expect(notice).toContainText('The wallet is back online', { timeout: RETURN_TIMEOUT });

    await flowStep('The payer pays 7 USDC, and the payee sees it without a reload.');
    await payer.getByTestId('home-pay').click();
    await payer.getByTestId('pay-to').fill(entityId);
    await payer.getByTestId('pay-amount').fill('7');
    await expect(payer.getByTestId('pay-submit')).toBeEnabled({ timeout: RETURN_TIMEOUT });
    await payer.getByTestId('pay-submit').click();
    await expect(page.getByTestId('token-net-USDC')).toContainText('7.00', { timeout: RETURN_TIMEOUT });
    expect(await page.evaluate(() => '__openedBeforeRestart' in window)).toBe(true);
    await expect(notice).toHaveCount(0, { timeout: 15_000 });
  } finally { await other.close(); }
});

test('payment receipts and recovery dialogs keep keyboard focus inside and restore it on close', { tag: '@functional' }, async ({ page }) => {
  test.setTimeout(90_000);
  await enterStack(page, undefined, ON_H1);
  await flowStep('Open the recovery phrase dialog with the keyboard.');
  await openSection(page, 'settings');
  const reveal = page.getByRole('button', { name: 'Reveal recovery phrase', exact: true });
  await reveal.focus();
  await page.keyboard.press('Enter');
  const recovery = page.getByRole('dialog', { name: 'Recovery phrase', exact: true });
  const close = recovery.getByRole('button', { name: 'Close', exact: true });
  await expect(close).toBeFocused();
  for (const key of ['Shift+Tab', 'Tab', 'Tab', 'Tab']) {
    await page.keyboard.press(key);
    const focus = await recovery.evaluate(node => ({
      inside: node.contains(document.activeElement),
      browserBoundary: document.activeElement === document.body,
      nativeModal: node.matches(':modal'),
      activeTag: document.activeElement?.tagName,
      documentFocused: document.hasFocus(),
    }));
    console.log('RECOVERY_MODAL_FOCUS', key, focus);
    expect(focus.nativeModal).toBe(true);
    expect(focus.inside || focus.browserBoundary).toBe(true);
  }
  await page.getByTestId('nav-home').first().focus();
  await expect(page.getByTestId('nav-home').first()).not.toBeFocused();
  expect(await recovery.evaluate(node => node.matches(':modal'))).toBe(true);
  await flowStep('Close it with Escape and with a click outside.');
  await page.keyboard.press('Escape');
  await expect(recovery).toHaveCount(0);
  await expect(reveal).toBeFocused();
  await page.keyboard.press('Enter');
  await expect(close).toBeFocused();
  await page.mouse.click(5, 5);
  await expect(recovery).toHaveCount(0);
  await expect(reveal).toBeFocused();

  await flowStep('Get 100 test USDC.');
  await page.getByTestId('nav-home').first().click();
  const dialogFaucet = page.getByTestId('home-faucet');
  await expect(dialogFaucet).toBeEnabled({ timeout: CONSENSUS_TIMEOUT });
  await dialogFaucet.click();
  await expect(page.getByTestId('test-money-status')).toContainText('100 USDC received', { timeout: 20_000 });
  await flowStep('Pay 25 USDC to hub H2.');
  await page.getByTestId('home-pay').click();
  await page.getByTestId('pay-to').fill('H2');
  await page.getByTestId('pay-amount').fill('25');
  await expect(page.getByTestId('pay-submit')).toBeEnabled();
  await page.getByTestId('pay-submit').click();
  await openCommittedReceipt(page);
  const payment = page.getByTestId('payment-receipt');
  await expect(payment.getByTestId('receipt-kicker')).toHaveText('Paid', { timeout: 15_000 });
  expect(await payment.evaluate(node => node.contains(document.activeElement))).toBe(true);
  await flowStep('Close the receipt with Escape.');
  await page.keyboard.press('Escape');
  await expect(payment).toHaveCount(0);
  await flowStep('Open the receipt again from Activity with the keyboard.');
  await page.getByTestId('nav-activity').first().click();
  await expect(page.getByTestId('activity-search')).toBeVisible();
  const movement = page.getByTestId('activity-row').filter({ hasText: 'Sent' }).first().getByRole('button');
  await movement.focus();
  await page.keyboard.press('Enter');
  await expect(page.getByRole('dialog')).toHaveCount(0);
  await page.setViewportSize({ width: 390, height: 844 });
  const receipt = page.getByRole('dialog', { name: 'Receipt', exact: true });
  await expect(receipt.getByRole('button', { name: 'Close', exact: true })).toBeFocused();
  for (let i = 0; i < 6; i++) {
    await page.keyboard.press('Tab');
    expect(await receipt.evaluate(node => node.matches(':modal') &&
      (node.contains(document.activeElement) || document.activeElement === document.body))).toBe(true);
  }
  await page.keyboard.press('Escape');
  await expect(receipt).toHaveCount(0);
  await expect(movement).toBeFocused();
});
