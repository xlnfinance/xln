/**
 * Real 2-browser-context Playwright E2E for a 2-of-2 (Laptop + Phone) shared Entity:
 * - Creates a 2-of-2 board across two independent browser contexts via QR consent.
 * - Connects Phone to the shared Entity so both hold full replicated state.
 * - Opens a Hub Account with a $5,000 credit line (co-signed by both devices).
 * - Funds the Entity with 200 USDC via repeated faucet calls.
 * - Executes a large co-signed Payment (100 USDC) and a live co-signed Swap (USDC -> WETH),
 *   verifying neither executes until Phone approves and both devices converge identically.
 */
import { expect, flowStep, test, type Locator, type Page } from './test';
import { boardHead, fundRegistration, openOwnership, registeredId } from './company-wallet';
import { ticketAtBestLevel } from './swap-evidence';
import { choose, chooseFirstHub, completeWalletSetup, readWalletIdentity } from './wallet-ui';

// Keep disposable vault credentials and QR approvals out of failure artifacts.
test.use({ trace: 'off', video: 'off', screenshot: 'off' });

async function openBrainVault(page: Page) {
  await page.goto('/');
  await expect(page.getByTestId('gate-stack')).toHaveAttribute('data-state', 'online', { timeout: 15_000 });
  const passphrase = crypto.randomUUID() + 'A!';
  await page.getByLabel('Name', { exact: true }).fill('duo' + crypto.randomUUID().slice(0, 8));
  await page.getByLabel('Passphrase', { exact: true }).fill(passphrase);
  await page.getByTestId('create-advanced').locator('summary').click();
  await page.getByLabel('Exact shards', { exact: true }).fill('1');
  await page.getByRole('button', { name: 'Open', exact: true }).click();
  await completeWalletSetup(page);
  await expect(page.getByTestId('home-total')).toBeVisible({ timeout: 30_000 });
  return { ...(await readWalletIdentity(page)), passphrase };
}

async function scanQr(source: Locator, target: Locator) {
  const png = await source.getAttribute('src');
  if (!png?.startsWith('data:image/png;base64,')) throw new Error('BOARD_QR_MISSING');
  const buffer = Buffer.from(png.slice('data:image/png;base64,'.length), 'base64');
  await target.getByRole('button', { name: 'Scan QR', exact: true }).click();
  const upload = target.page().getByTestId('scan-upload');
  await upload.locator('input[type=file]').setInputFiles({ name: 'board.png', mimeType: 'image/png', buffer });
  await expect(upload).toHaveCount(0);
}

async function createFromList(page: Page) {
  await page.getByTestId('entity-switcher-trigger').click();
  await page.getByTestId('entity-switcher-create').click();
  await expect(page.getByTestId('entity-switcher-create')).toBeHidden();
  await expect(page.getByTestId('formation-name')).toBeVisible();
}

const parseMoney = (text: string): number => Number(text.replace(/[^0-9.\-−]/g, '').replace('−', '-'));
const goHome = (page: Page) => page.getByTestId('nav-home').locator('visible=true').first().click();

test(
  'two independent browser contexts form a 2-of-2 shared Entity and co-sign a large payment and swap',
  { tag: '@functional' },
  async ({ browser, page, baseURL }) => {
    test.setTimeout(180_000);
    if (!baseURL) throw new Error('TWO_OF_TWO_URL_MISSING');
    const phoneContext = await browser.newContext({ baseURL, viewport: { width: 390, height: 844 } });
    const phone = await phoneContext.newPage();
    const errors: string[] = [];
    for (const device of [page, phone]) device.on('pageerror', err => errors.push(err.message));

    try {
      await flowStep('Create independent Laptop and Phone BrainVault wallets (1-of-1 personal default).');
      const [laptop, mobile] = await Promise.all([openBrainVault(page), openBrainVault(phone)]);
      expect(laptop.runtimeId).not.toBe(mobile.runtimeId);
      const partner = mobile.signerId.toLowerCase();

      await fundRegistration(page);
      const name = `Vault Duo ${crypto.randomUUID().slice(0, 8)}`;

      await flowStep('Form a 2-of-2 shared Entity with QR consent from Phone.');
      await openOwnership(page);
      await page.getByTestId('entity-formation').locator(':scope > summary').click();
      await page.getByTestId('formation-name').fill(name);
      await page.getByTestId('formation-add-signer').click();
      await page.getByTestId('formation-cosigner').fill(partner);
      await expect(page.getByTestId('formation-quorum')).toHaveValue('2');
      await expect(page.getByTestId('formation-submit')).toBeDisabled();

      await page.getByTestId('formation-request').click();
      const requestQr = page.getByAltText('Board request');
      await expect(requestQr).toBeVisible();
      // The co-signer signs exactly this request, so a new press of the entry must not replace it.
      const request = await requestQr.getAttribute('src');
      await createFromList(page);
      await expect(page.getByTestId('formation-name')).toHaveValue(name);
      expect(await requestQr.getAttribute('src')).toBe(request);

      await openOwnership(phone);
      await phone.getByTestId('entity-formation').locator(':scope > summary').click();
      const phoneJoin = phone.getByTestId('board-join');
      await phoneJoin.locator(':scope > summary').click();
      await scanQr(requestQr, phoneJoin);
      await expect(phoneJoin).toContainText(name);
      await expect(phoneJoin).toContainText('Votes needed · 2');
      await phoneJoin.getByTestId('board-consent-sign').click();
      await expect(phoneJoin.getByAltText('Return this signature to the organizer')).toBeVisible();

      const laptopForm = page.getByTestId('entity-formation');
      await scanQr(phoneJoin.getByAltText('Return this signature to the organizer'), laptopForm);
      await laptopForm.getByTestId('formation-verify').click();
      await expect(laptopForm.getByTestId('formation-submit')).toBeEnabled();
      await laptopForm.getByTestId('formation-submit').click();

      const entityId = await registeredId(page);
      await expect(page.getByTestId('formation-pending')).toContainText('Waiting for quorum', { timeout: 15_000 });
      await page.getByTestId('formation-open').click();

      await flowStep('Ask for one more entity: the registered board does not come back as a draft.');
      await createFromList(page);
      await expect(page.getByTestId('formation-name')).toHaveValue('');
      await expect(page.getByTestId('formation-cosigner')).toHaveCount(0);

      await flowStep('Connect Phone device to the 2-of-2 board so both hold full replicated state.');
      await page.getByTestId('board-device-connect').click();
      const inviteQr = page.getByAltText('Device invitation');
      await expect(inviteQr).toBeVisible({ timeout: 15_000 });

      await phone.getByTestId('nav-home').locator('visible=true').first().click();
      await openOwnership(phone);
      const phoneFormation = phone.getByTestId('entity-formation');
      await phoneFormation.locator(':scope > summary').click();
      const deviceJoin = phoneFormation.getByTestId('board-join');
      await deviceJoin.locator(':scope > summary').click();
      await scanQr(inviteQr, deviceJoin);
      const review = deviceJoin.getByTestId('board-device-review');
      await expect(review).toContainText(name, { timeout: 15_000 });
      await expect(review).toContainText('Votes needed · 2');
      await review.getByTestId('board-device-join').click();
      await expect(review.getByTestId('board-device-status')).toHaveText(/^Invitation accepted · This device has the full state$/, { timeout: 60_000 });
      await review.getByTestId('board-device-open').click();

      for (const device of [page, phone]) {
        await expect(device.getByTestId('boardroom-seat-role')).toContainText('1 / 2 votes (quorum 2)', { timeout: 30_000 });
      }
      await expect.poll(async () => JSON.stringify(await boardHead(phone, entityId)), { timeout: 20_000 })
        .toBe(JSON.stringify(await boardHead(page, entityId)));

      await flowStep('Open a Hub Account with a $5,000 credit line: Laptop proposes, Phone approves.');
      await goHome(page);
      await page.getByTestId('home-open-account').click();
      const sheet = page.getByRole('dialog', { name: 'Open account', exact: true });
      await chooseFirstHub(sheet);
      await sheet.getByTestId('open-account-credit').fill('5000');
      await sheet.getByTestId('open-account-submit').click();
      await expect(sheet).toBeHidden({ timeout: 15_000 });

      const proposalRow = phone.getByTestId('boardroom-proposal-row');
      await expect(proposalRow).toHaveCount(1, { timeout: 20_000 });
      await expect(proposalRow.getByTestId('boardroom-draft-text')).toContainText('5,000.00 USDC');
      await expect(page.getByTestId('account-row')).toHaveCount(0);
      await proposalRow.getByTestId('vote-yes').click();
      await goHome(phone);
      await expect(page.getByTestId('account-row')).toHaveCount(1, { timeout: 20_000 });
      await expect(phone.getByTestId('account-row')).toHaveCount(1, { timeout: 20_000 });

      await flowStep('Fund the shared 2-of-2 Entity with 200 test USDC.');
      const faucet = page.getByTestId('home-faucet');
      for (const expectedTotal of ['100.00', '200.00']) {
        await expect(faucet).toBeEnabled({ timeout: 15_000 });
        await faucet.click();
        await expect(page.getByTestId('test-money-status')).toHaveText('100 USDC received', { timeout: 20_000 });
        await expect(page.getByTestId('token-net-USDC')).toHaveText(expectedTotal, { timeout: 20_000 });
      }
      await expect(phone.getByTestId('token-net-USDC')).toHaveText('200.00', { timeout: 20_000 });

      await flowStep('Co-sign a large 100 USDC payment from the 2-of-2 Entity to Phone personal wallet.');
      await page.getByTestId('home-pay').click();
      await page.getByTestId('pay-to').fill(mobile.entityId);
      await page.getByTestId('pay-amount').fill('100');
      await page.getByTestId('pay-submit').click();
      await expect(page.getByTestId('board-notice')).toContainText(
        'Your request waits for the yes of other directors. Nothing has been done yet.',
        { timeout: 20_000 },
      );
      await expect(page.getByTestId('token-net-USDC')).toHaveText('200.00');
      await expect(phone.getByTestId('token-net-USDC')).toHaveText('200.00');
      await phone.getByTestId('board-notice').getByRole('button', { name: 'Read and vote' }).click();
      await expect(proposalRow).toHaveCount(1, { timeout: 20_000 });
      await expect(proposalRow.getByTestId('boardroom-draft-text')).toContainText('Pay 100.00 USDC (#1) to ');
      await proposalRow.getByTestId('vote-yes').click();
      let postPayUsdc = 0;
      for (const device of [page, phone]) {
        await goHome(device);
        await expect.poll(async () => {
          const text = ((await device.getByTestId('token-net-USDC').textContent()) ?? '').trim();
          const value = text ? parseMoney(text) : Number.NaN;
          postPayUsdc = value;
          return value > 99 && value < 100.1;
        }, { timeout: 20_000 }).toBe(true);
      }
      await expect.poll(async () => JSON.stringify(await boardHead(phone, entityId)), { timeout: 20_000 })
        .toBe(JSON.stringify(await boardHead(page, entityId)));

      await flowStep('Co-sign a live USDC -> WETH swap on the 2-of-2 Entity.');
      await goHome(page);
      await page.getByTestId('home-swap').click();
      const book = page.getByTestId('orderbook').locator('visible=true').first();
      await expect(book).toHaveAttribute('data-status', 'live', { timeout: 15_000 });
      await choose(page.getByTestId('swap-give-token'), /^USDC/);
      await choose(page.getByTestId('swap-want-token'), /^WETH/);
      await ticketAtBestLevel(page, 'ask');
      await expect(page.getByTestId('swap-submit')).toBeEnabled();
      await page.getByTestId('swap-submit').click();
      await expect(page.getByTestId('board-notice')).toContainText(
        'Your request waits for the yes of other directors. Nothing has been done yet.',
        { timeout: 20_000 },
      );
      const swapNotice = phone.getByTestId('board-notice').getByRole('button', { name: 'Read and vote' });
      await expect(swapNotice).toBeVisible({ timeout: 20_000 });
      await expect.poll(async () => JSON.stringify(await boardHead(phone, entityId)), { timeout: 20_000 })
        .toBe(JSON.stringify(await boardHead(page, entityId)));
      await expect(phone.getByTestId('token-net-WETH')).toHaveCount(0);
      await expect.poll(async () => {
        const text = ((await phone.getByTestId('token-net-USDC').textContent()) ?? '').trim();
        return text ? parseMoney(text) : Number.NaN;
      }, { timeout: 10_000 }).toBe(postPayUsdc);
      await swapNotice.click();
      await expect(proposalRow).toHaveCount(1, { timeout: 20_000 });
      await expect(proposalRow).toContainText('needed 2 of 2');
      await proposalRow.getByTestId('vote-yes').click();
      await expect(proposalRow).toHaveCount(0, { timeout: 20_000 });

      for (const device of [page, phone]) {
        await goHome(device);
        const breakdown = device.getByTestId('unified-capacity-bar');
        await expect(breakdown).toBeVisible({ timeout: 15_000 });
        if (!(await breakdown.evaluate(el => el.hasAttribute('open')))) {
          await device.getByTestId('home-balance-open').click();
        }
        await expect(device.getByTestId('token-net-WETH')).toBeVisible({ timeout: 30_000 });
        await expect.poll(async () => parseMoney((await device.getByTestId('token-net-WETH').textContent()) ?? ''), { timeout: 30_000 })
          .toBeGreaterThan(0);
        await expect.poll(async () => {
          const text = ((await device.getByTestId('token-net-USDC').textContent()) ?? '').trim();
          return text ? parseMoney(text) : Number.NaN;
        }, { timeout: 20_000 }).toBeLessThan(postPayUsdc);
      }
      await expect.poll(async () => JSON.stringify(await boardHead(phone, entityId)), { timeout: 20_000 })
        .toBe(JSON.stringify(await boardHead(page, entityId)));
      expect(errors).toEqual([]);
    } finally {
      await phoneContext.close();
    }
  },
);
