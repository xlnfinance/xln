import { expect, flowStep, test, type Page } from './test';
import { fundRegistration, openOwnership, registeredId } from './company-wallet';
import { enterStack } from './stack';

/** One billion shares are 1% of a class. The company sells half a million for 50 USDC. */
const SHARES = '500000';
const PRICE = '0.0001';
const PAID = '50';

/** The page holds the book twice, for a wide screen and for a phone. */
const book = (page: Page) => page.getByTestId('orderbook').locator('visible=true').first();

const goHome = (page: Page) => page.getByTestId('nav-home').locator('visible=true').first().click();

const shot = async (page: Page, name: string) => {
  const directory = process.env['XLN_SHARES_DIR'];
  if (directory) await page.screenshot({ path: `${directory}/${name}.png`, fullPage: true, animations: 'disabled' });
};

/** Open the Move screen for one token, from one place of the wallet to another. */
async function openMove(page: Page, symbol: string, from: 'reserve' | 'account', to: 'reserve' | 'account') {
  await goHome(page);
  await page.getByTestId('home-move').click();
  const token = page.locator('.picker').first();
  await token.locator('button.pill').click();
  await token.getByRole('option').filter({ hasText: symbol }).click();
  await page.getByTestId(`move-from-${from}`).click();
  await page.getByTestId(`move-to-${to}`).click();
}

/** Choose both sides of a swap by symbol, as a person does. */
async function chooseMarket(page: Page, pay: string, receive: string) {
  const pickers = page.getByTestId('swap-screen').locator('.picker');
  for (const [side, symbol] of [[0, pay], [1, receive]] as const) {
    const picker = pickers.nth(side);
    if ((await picker.locator('button.pill').innerText()).includes(symbol)) continue;
    await picker.locator('button.pill').click();
    await picker.getByRole('option').filter({ hasText: symbol }).first().click();
  }
}

/** Register a company and bring its shares into its own reserve. */
async function companyWithShares(page: Page): Promise<{ entityId: string; share: string }> {
  await enterStack(page);
  await fundRegistration(page);
  await flowStep('Register the company.');
  await openOwnership(page);
  await page.getByTestId('entity-formation').locator(':scope > summary').click();
  await page.getByTestId('formation-name').fill(`Aurora ${crypto.randomUUID().slice(0, 8)}`);
  await page.getByTestId('formation-submit').click();
  const entityId = await registeredId(page);
  await shot(page, '01-registered');
  await page.getByTestId('formation-result').getByRole('button', { name: 'Open governance' }).click();
  await flowStep('Issue the shares into the reserve of the company.');
  await page.getByTestId('release-shares').click();
  await expect(page.getByTestId('shares-control')).toHaveText('100,000,000,000', { timeout: 20_000 });
  await shot(page, '02-released');
  return { entityId, share: `CONTROL-${BigInt(entityId)}` };
}

test(
  'a company sells its control shares on the exchange, and the buyer reads what can be done with them',
  { tag: '@functional' },
  async ({ page, browser, baseURL }) => {
    test.setTimeout(200_000);
    if (!baseURL) throw new Error('COMPANY_SHARES_URL_MISSING');
    const { share } = await companyWithShares(page);

    await flowStep('Open an Account of the company with a hub.');
    await goHome(page);
    await page.getByTestId('test-money-choose-hub').click();
    await shot(page, '03-open-account');
    await page.getByRole('button', { name: /^H1 hub/ }).click();
    await page.getByTestId('open-account-submit').click();
    await expect(page.getByTestId('account-row').first()).toBeVisible({ timeout: 20_000 });
    await shot(page, '04-company-home');

    await flowStep('Lock shares in that Account.');
    await openMove(page, share, 'reserve', 'account');
    await page.getByTestId('move-amount').fill(SHARES);
    await shot(page, '05-move');
    await page.getByTestId('move-add-token').click();
    await expect(page.getByTestId('move-now')).toBeEnabled({ timeout: 20_000 });
    await page.getByTestId('move-now').click();
    await shot(page, '06-moved');

    await flowStep('Offer the shares for USDC.');
    await goHome(page);
    await page.getByTestId('home-swap').click();
    await chooseMarket(page, share, 'USDC');
    await expect(page.getByTestId('swap-screen')).toContainText('Up to 500,000', { timeout: 30_000 });
    await page.getByTestId('swap-give').fill(SHARES);
    await page.getByTestId('swap-limit-price').fill(PRICE);
    await shot(page, '07-sell');
    await page.getByTestId('swap-submit').click();
    await expect(book(page)).toContainText('500,000', { timeout: 20_000 });
    await shot(page, '08-order-rests');

    await flowStep('Another person opens a wallet and gets 100 USDC.');
    const context = await browser.newContext({ baseURL });
    const buyer = await context.newPage();
    try {
      await enterStack(buyer);
      await buyer.getByTestId('home-faucet').click();
      await expect(buyer.getByTestId('test-money-status')).toHaveText('100 USDC received');
      await flowStep('The buyer finds the share and takes the offer.');
      await buyer.getByTestId('home-swap').click();
      await expect(buyer.getByTestId('swap-give')).toBeVisible();
      await shot(buyer, '09-buyer-swap');
      await chooseMarket(buyer, 'USDC', share);
      const offer = book(buyer).getByText(PRICE, { exact: true }).first();
      await expect(offer).toBeVisible({ timeout: 20_000 });
      await buyer.getByTestId('swap-give').fill(PAID);
      await offer.click();
      await shot(buyer, '10-buy');
      await buyer.getByTestId('swap-submit').click();
      await flowStep('Both wallets show the trade.');
      await goHome(buyer);
      await expect(buyer.getByTestId(`token-net-${share}`)).toContainText('499,', { timeout: 20_000 });
      await shot(buyer, '11-buyer-owns');
      await goHome(page);
      await expect(page.getByTestId('token-net-USDC')).toHaveText('50.00', { timeout: 20_000 });
      await expect(page.getByTestId('home-gas')).toContainText('ETH');
      await shot(page, '12-company-paid');

      await flowStep('Bought shares are a debt of the hub without collateral, and the wallet says what can be done with them.');
      await openMove(buyer, share, 'account', 'reserve');
      await buyer.getByTestId('move-amount').fill('400000');
      await expect(buyer.getByTestId('move-credit-note')).toContainText('its operator has to deposit them first');
      await expect(buyer.getByTestId('move-now')).toBeDisabled();
    } finally {
      await context.close();
    }
  },
);

/** The contract lets a company hand out its own control shares only while none of them is in other hands. */
test(
  'whoever holds most of the control shares of a company can replace its board',
  { tag: '@functional' },
  async ({ page, browser, baseURL }) => {
    test.setTimeout(200_000);
    if (!baseURL) throw new Error('COMPANY_SHARES_URL_MISSING');
    const { entityId, share } = await companyWithShares(page);
    const context = await browser.newContext({ baseURL });
    const holder = await context.newPage();
    try {
      await flowStep('Another person opens a wallet.');
      await enterStack(holder);
      await fundRegistration(holder);
      await goHome(holder);
      const holderId = (await holder.getByTestId('home-entity-id').textContent())?.trim() ?? '';
      expect(holderId).toMatch(/^0x[0-9a-f]{64}$/i);

      await flowStep('The company gives them to a person. They go straight to the reserve of that person, where they vote.');
      await openMove(page, share, 'reserve', 'reserve');
      await page.getByTestId('move-amount').fill(SHARES);
      await page.getByTestId('move-recipient-summary').click();
      await page.getByTestId('move-recipient-entity').fill(holderId);
      await page.getByTestId('move-now').click();
      await expect(page.getByTestId('withdraw-review')).toContainText('500,000');
      await shot(page, '13-to-the-holder');
      await page.getByTestId('withdraw-confirm').click();
      await expect(page.getByTestId('home-total')).toBeVisible({ timeout: 20_000 });

      await flowStep('Without a seat on the board the holder finds the company and proposes a new board.');
      await openOwnership(holder);
      const company = holder.locator(`[data-testid="takeover-target"][data-entity-id="${entityId}"]`);
      await expect(company).toBeVisible({ timeout: 45_000 });
      await company.click();
      const check = holder.getByRole('button', { name: 'Read its state again' });
      // The contract counts the shares that were there one second ago, so that nobody votes with borrowed ones.
      await expect(async () => {
        await check.click();
        await expect(holder.getByTestId('takeover-seat-role')).toHaveText('More than half of CONTROL', { timeout: 3_000 });
      }).toPass({ timeout: 45_000 });
      await expect(holder.getByTestId('takeover-unprepared')).toBeVisible();
      await expect(holder.getByTestId('takeover-no-pending')).toBeVisible();
      await holder.getByTestId('takeover-propose').click();
      await expect(async () => {
        await check.click();
        await expect(holder.getByTestId('takeover-no-pending')).toHaveCount(0, { timeout: 3_000 });
      }).toPass({ timeout: 45_000 });
      await shot(holder, '14-board-proposed');

      await flowStep('The company reads why it cannot give away more of them.');
      await openMove(page, share, 'reserve', 'reserve');
      await page.getByTestId('move-amount').fill(SHARES);
      await page.getByTestId('move-recipient-summary').click();
      await page.getByTestId('move-recipient-entity').fill(holderId);
      await expect(page.getByTestId('move-control-stays')).toContainText('only to its reserve or to its treasury');
      await expect(page.getByTestId('move-now')).toBeDisabled();
      await expect(page.getByTestId('move-draft')).toBeDisabled();
      await shot(page, '15-shares-stay');
    } finally {
      await context.close();
    }
  },
);
