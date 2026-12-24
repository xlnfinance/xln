import { expect, flowStep, test, type BrowserContext, type Page } from './test';
import { chooseFile, completeRestore } from './file-restore-ui';
import { HDNodeWallet } from 'ethers';
import { importStackPhraseUi, LOCAL_PASSWORD } from './wallet-ui';

const WAIT = { timeout: 15_000 };
// Every main function below gets its own bound; none may borrow time from another.
const FUNCTION_TIMEOUT = 60_000;
const production = process.env['NODE_ENV'] === 'production';
const home = (page: Page) => page.getByTestId('nav-home').locator('visible=true').first().click();
const assets = async (page: Page) => {
  await page.getByTestId('nav-manage').locator('visible=true').first().click();
  await page.getByTestId('manage-assets').click();
};
const entityIdentity = async (page: Page): Promise<string> => {
  await home(page);
  await page.getByTestId('home-receive').click();
  const identity = page
    .locator('.card')
    .filter({ has: page.getByRole('heading', { name: 'Entity ID', exact: true }) })
    .locator('button.hash');
  await expect(identity).toBeVisible(WAIT);
  const title = await identity.getAttribute('title');
  if (!title || !/^0x[0-9a-f]{64} · tap to copy$/i.test(title)) throw new Error('PUBLIC_WALLET_ENTITY_ID_MISSING');
  return title.split(' ')[0]!;
};

test('wallet entry and shell controls fit narrow screens', { tag: '@functional' }, async ({ page }) => {
  await flowStep('Open the entry page.');
  await page.goto('./');
  await expect(page.getByTestId('gate-stack')).toHaveAttribute('data-state', 'online', WAIT);
  await flowStep('Check that it fits phones and a desktop.');
  const advanced = page.getByTestId('gate-advanced').locator('summary');
  const remote = page.getByRole('button', { name: 'Connect a remote runtime' });
  for (const width of [320, 390, 430, 1280]) {
    await page.setViewportSize({ width, height: 844 });
    await expect(page.getByRole('button', { name: /Restore a wallet/ })).toBeVisible();
    await expect(remote).toBeHidden();
    await advanced.click();
    await expect(remote).toBeVisible();
    const bounds = await page.locator('.gate-sheet').evaluate(element => {
      const { left, right } = element.getBoundingClientRect();
      return { left, right, pageWidth: document.documentElement.scrollWidth };
    });
    expect(bounds.left).toBeGreaterThanOrEqual(0);
    expect(bounds.right).toBeLessThanOrEqual(width);
    expect(bounds.pageWidth).toBeLessThanOrEqual(width);
    await advanced.click();
  }
});

// These assertions use only the rendered wallet and its HTTP faucet responses.
// Token balances are exact at the UI's displayed two-decimal precision.
// One sovereign wallet session runs the main functions in order; a failed
// function skips the rest, so the first red is the owning boundary.
test.describe('production wallet imports, funds 100, moves reserve, pays 25 and preserves identity on reload', () => {
  test.describe.configure({ mode: 'serial' });

  let context: BrowserContext;
  let page: Page;
  const errors: string[] = [];
  const faucets: string[] = [];
  let phrase: string;
  let entityId = '';
  let hub = '';
  let secondHub = '';
  let fee = 0n;
  let expectedBalance = '';
  let proofTitle: string | null = null;

  const openSecondAccount = async (page: Page) => {
    await home(page);
    await page.locator(`[data-testid="account-row"][data-counterparty-id="${secondHub}"]`).click();
    await expect(page.getByTestId('account-status')).toHaveText('Open', WAIT);
    await expect(
      page
        .getByTestId('account-lane-USDC')
        .locator('.kv')
        .filter({ hasText: 'Your credit line to them' })
        .locator('.v'),
    ).toHaveText('50.00', WAIT);
    await expect(page.locator('.page-sub')).toContainText(/\b[1-9]\d* frames signed/, WAIT);
  };

  test.beforeAll(async ({ browser }) => {
    context = await browser.newContext();
    page = await context.newPage();
    page.on('pageerror', error => errors.push(error.message));
    page.on('request', request => {
      const path = new URL(request.url()).pathname;
      if (request.method() === 'POST' && path.startsWith('/api/faucet/')) faucets.push(path);
    });
  });

  test.afterAll(async () => {
    await context?.close();
  });

  test('imports identity and finds the default hub Account', { tag: '@functional' }, async () => {
    test.setTimeout(FUNCTION_TIMEOUT);
    phrase = HDNodeWallet.createRandom().mnemonic?.phrase ?? '';
    if (!phrase) throw new Error('TEST_WALLET_MNEMONIC_MISSING');
    await flowStep('Import a recovery phrase into the release build.');
    await page.goto('./');
    await importStackPhraseUi(page, phrase);
    expect(await page.evaluate(() => '__xln' in window)).toBe(!production);
    await expect(page.locator('script[src*="/@vite/client"]')).toHaveCount(production ? 0 : 1);
    await flowStep('Find the first hub Account.');
    await expect(page.getByTestId('account-row').first()).toBeVisible(WAIT);
    entityId = await entityIdentity(page);
    await home(page);
    await page.getByTestId('account-row').first().click();
    hub = new URL(page.url()).pathname.split('/accounts/')[1] ?? '';
    if (!hub || !/^0x[0-9a-f]{64}$/.test(hub)) throw new Error('PUBLIC_WALLET_HUB_ID_MISSING');
  });

  test('funds actual gas and reserve 100 from the faucet', { tag: '@functional' }, async () => {
    test.setTimeout(FUNCTION_TIMEOUT);
    await flowStep('Get gas and 100 USDC on the chain from the faucet.');
    await assets(page);
    await expect(page.getByTestId('faucet-account-balance')).toHaveText('0.00 USDC', WAIT);
    await expect(page.getByTestId('faucet-reserve-balance')).toHaveText('0.00 USDC', WAIT);
    for (const [kind, amount] of [
      ['gas', '0.1'],
      ['reserve', '100'],
    ] as const) {
      await page.getByTestId('faucet-amount').fill(amount);
      const response = page.waitForResponse(
        row => new URL(row.url()).pathname === `/api/faucet/${kind}` && row.request().method() === 'POST',
      );
      await page.getByTestId(`faucet-${kind}`).click();
      const result = await response;
      expect(result.ok(), await result.text()).toBe(true);
      await expect(page.getByTestId(`faucet-${kind}`)).toBeEnabled(WAIT);
    }
    await expect(page.getByTestId('faucet-reserve-balance')).toHaveText('100.00 USDC', WAIT);
  });

  test('moves reserve 100 to the bilateral Account', { tag: '@functional' }, async () => {
    test.setTimeout(FUNCTION_TIMEOUT);
    await flowStep('Move 100 USDC from the chain to the hub Account.');
    await home(page);
    await page.getByTestId('home-move').click();
    await page.getByTestId('move-from-reserve').click();
    await page.getByTestId('move-to-account').click();
    await page.getByTestId('move-target-hub').selectOption(hub);
    await page.getByTestId('move-amount').fill('100');
    await expect(page.getByTestId('move-now')).toBeEnabled(WAIT);
    await page.getByTestId('move-now').click();
    await expect(page.getByTestId('home-total')).toBeVisible(WAIT);
    await flowStep('Check both balances.');
    await assets(page);
    await expect(page.getByTestId('faucet-reserve-balance')).toHaveText('0.00 USDC', WAIT);
    await expect(page.getByTestId('faucet-account-balance')).toHaveText('100.00 USDC', WAIT);
  });

  test('pays 25 to H2 with a quoted fee, hashlock receipt and exact balance', { tag: '@functional' }, async () => {
    test.setTimeout(FUNCTION_TIMEOUT);
    await flowStep('Prepare a payment of 25 USDC to hub H2.');
    await home(page);
    await page.getByTestId('home-pay').click();
    await page.getByTestId('pay-to').fill('H2');
    await page.getByTestId('pay-amount').fill('25');
    await expect(page.getByTestId('pay-submit')).toBeEnabled(WAIT);
    const quote = page.getByTestId('pay-quote');
    await expect(quote).toHaveAttribute('data-recipient-amount', '25000000');
    const senderAmount = BigInt((await quote.getAttribute('data-sender-amount'))!);
    fee = BigInt((await quote.getAttribute('data-fee-amount'))!);
    expect(senderAmount).toBe(25_000_000n + fee);
    expect(fee).toBeGreaterThanOrEqual(0n);
    expect(fee).toBeLessThan(1_000_000n);
    const cents = (100_000_000n - senderAmount + 5_000n) / 10_000n;
    expectedBalance = `${cents / 100n}.${String(cents % 100n).padStart(2, '0')} USDC`;
    await flowStep('Send it and read the receipt.');
    await page.getByTestId('pay-submit').click();
    await page.getByTestId('receipt-open').click();
    await expect(page.getByTestId('receipt-kicker')).toHaveText('Paid', WAIT);
    await expect(page.getByTestId('receipt-amount')).toHaveText('25.00 USDC');
    await expect(page.getByTestId('receipt-title')).toContainText('H2');
    const proof = page
      .getByTestId('payment-receipt')
      .locator('.kv')
      .filter({ hasText: 'Payment ID' })
      .locator('button.hash');
    await expect(proof).toHaveAttribute('title', /^0x[0-9a-f]{64} · tap to copy$/i);
    proofTitle = await proof.getAttribute('title');
    await page.getByTestId('receipt-done').click();
    await flowStep('Check the exact balance after the fee.');
    await assets(page);
    await expect(page.getByTestId('faucet-account-balance')).toHaveText(expectedBalance, WAIT);
    await expect(page.getByTestId('faucet-reserve-balance')).toHaveText('0.00 USDC', WAIT);
  });

  test('opens a second hub Account with credit 50 and signed frame history', { tag: '@functional' }, async () => {
    test.setTimeout(FUNCTION_TIMEOUT);
    await flowStep('Open an Account with a second hub and give it 50 USDC of credit.');
    await home(page);
    await page.getByTestId('home-open-account').click();
    const sheet = page.getByRole('dialog', { name: 'Open account', exact: true });
    await sheet
      .locator('.picker-option')
      .filter({ has: page.locator('.chip.hub') })
      .first()
      .click();
    secondHub = await sheet.getByTestId('open-account-target').inputValue();
    expect(secondHub).toMatch(/^0x[0-9a-f]{64}$/);
    expect(secondHub).not.toBe(hub);
    await sheet.getByTestId('open-account-credit').fill('0');
    await expect(sheet.getByTestId('open-account-no-credit')).toContainText('nobody can pay you through this hub');
    await sheet.getByTestId('open-account-credit').fill('50');
    await expect(sheet.getByTestId('open-account-no-credit')).toHaveCount(0);
    await expect(sheet.getByTestId('open-account-submit')).toBeEnabled(WAIT);
    await sheet.getByTestId('open-account-submit').click();
    await expect(sheet).toBeHidden(WAIT);
    await flowStep('Read the signed frames of the new Account.');
    await openSecondAccount(page);
    await page.getByTestId('account-tab-frames').click();
    await expect(page.getByTestId('account-frame-row').first()).toBeVisible(WAIT);
    await expect(page.getByTestId('account-frame-row').first().locator('button.hash').first()).toHaveAttribute(
      'title',
      /^0x[0-9a-f]{64} · tap to copy$/i,
    );
  });

  test('reload and unlock preserve identity, balances and both Accounts', { tag: '@functional' }, async () => {
    test.setTimeout(FUNCTION_TIMEOUT);
    await flowStep('Reload and unlock the wallet.');
    await page.reload({ waitUntil: 'domcontentloaded' });
    await page.getByRole('button', { name: 'Continue', exact: true }).click();
    await page.getByLabel('Password', { exact: true }).fill(LOCAL_PASSWORD);
    await page.getByRole('button', { name: 'Unlock', exact: true }).click();
    await flowStep('Check the identity, the balances and both Accounts.');
    expect(await entityIdentity(page)).toBe(entityId);
    await assets(page);
    await expect(page.getByTestId('faucet-account-balance')).toHaveText(expectedBalance, WAIT);
    await expect(page.getByTestId('faucet-reserve-balance')).toHaveText('0.00 USDC', WAIT);
    await openSecondAccount(page);
    expect(faucets).toEqual(['/api/faucet/gas', '/api/faucet/reserve']);
    expect(errors).toEqual([]);
    await test.info().attach('public-wallet-evidence', {
      body: `entity=${entityId}\nhub=${hub}\npaid=25.00 USDC\nfeeUnits=${fee}\naccount=${expectedBalance}\nreserve=0.00 USDC\nproof=${proofTitle}\nreload=identity-and-balances-preserved`,
      contentType: 'text/plain',
    });
  });

  test('an encrypted file restores both signed Accounts and the post-payment balance on a fresh device', { tag: '@resilience' }, async ({ browser }, info) => {
    test.setTimeout(FUNCTION_TIMEOUT);
    await flowStep('Save an encrypted backup file.');
    await home(page);
    await expect(page.getByTestId('home-backup-save')).toBeVisible();
    await expect(page.getByTestId('home-backup-browser'))
      .toHaveCount(await page.evaluate(() => navigator.storage.persisted()) ? 0 : 1);
    await page.clock.install();
    const [download] = await Promise.all([
      page.waitForEvent('download'),
      page.getByTestId('home-backup-save').click(),
    ]);
    const path = info.outputPath('encrypted-recovery.json');
    await download.saveAs(path);
    // A phone reads the file only after the person agrees, so the page must still hold it later.
    await page.clock.fastForward(10_000);
    expect(await page.evaluate(async url => (await (await fetch(url)).text()).length, download.url())).toBeGreaterThan(0);
    await page.getByTestId('backup-check-file').setInputFiles(path);
    await expect(page.getByTestId('home-backup-state')).toContainText('Backed up');
    await context.close();

    await flowStep('Open the wallet page on a new device.');
    const device = await browser.newContext();
    try {
      const restored = await device.newPage();
      await restored.goto('./');
      await chooseFile(restored, phrase);
      await completeRestore(restored, path);
      await flowStep('Check the balances and both Accounts on the new device.');
      expect(await entityIdentity(restored)).toBe(entityId);
      await assets(restored);
      await expect(restored.getByTestId('faucet-account-balance')).toHaveText(expectedBalance, WAIT);
      await expect(restored.getByTestId('faucet-reserve-balance')).toHaveText('0.00 USDC', WAIT);
      await home(restored);
      await expect(restored.locator(`[data-testid="account-row"][data-counterparty-id="${hub}"]`)).toBeVisible(WAIT);
      await openSecondAccount(restored);
    } finally {
      await device.close();
    }
  });
});
