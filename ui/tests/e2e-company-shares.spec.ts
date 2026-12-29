import { expect, flowStep, test, type Page } from './test';
import { signBatch } from './wallet-ui';
import { fundRegistration, openOwnership, registeredId } from './company-wallet';
import { privateChain } from './dispute-chain';
import { enterStack } from './stack';
import { choose } from './wallet-ui';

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
  await choose(page.getByTestId('move-token'), new RegExp(`^${symbol}`));
  await page.getByTestId(`move-from-${from}`).click();
  await page.getByTestId(`move-to-${to}`).click();
}

/** Choose both sides of a swap by symbol, as a person does. */
async function chooseMarket(page: Page, pay: string, receive: string) {
  await choose(page.getByTestId('swap-give-token'), new RegExp(`^${pay}`));
  await choose(page.getByTestId('swap-want-token'), new RegExp(`^${receive}`));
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
    await choose(page.getByTestId('open-account-choice'), /^H1\b/);
    await page.getByTestId('open-account-submit').click();
    await expect(page.getByTestId('account-row').first()).toBeVisible({ timeout: 20_000 });
    await shot(page, '04-company-home');

    await flowStep('Lock shares in that Account.');
    await openMove(page, share, 'reserve', 'account');
    await page.getByTestId('move-amount').fill(SHARES);
    await shot(page, '05-move');
    await page.getByTestId('move-add-token').click();
    await expect(page.getByTestId('move-draft')).toBeEnabled({ timeout: 20_000 });
    await page.getByTestId('move-draft').click();
    await signBatch(page);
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
      await expect(buyer.getByTestId('move-draft')).toBeDisabled();
    } finally {
      await context.close();
    }
  },
);

test(
  'only the issuer is restricted after the first DIVIDEND transfer, and CONTROL stays independent',
  { tag: '@functional' },
  async ({ page, browser, baseURL }) => {
    test.setTimeout(180_000);
    if (!baseURL) throw new Error('COMPANY_SHARES_URL_MISSING');
    const { entityId, share } = await companyWithShares(page);
    const dividend = `DIVIDEND-${BigInt(entityId)}`;
    const context = await browser.newContext({ baseURL });
    const holder = await context.newPage();
    try {
      await enterStack(holder);
      await goHome(holder);
      const holderId = (await holder.getByTestId('home-entity-id').textContent())?.trim() ?? '';
      expect(holderId).toMatch(/^0x[0-9a-f]{64}$/i);
      const prepare = async (wallet: Page, recipient: string) => {
        await openMove(wallet, dividend, 'reserve', 'reserve');
        await wallet.getByTestId('move-amount').fill(SHARES);
        await wallet.getByTestId('move-recipient-summary').click();
        await wallet.getByTestId('move-recipient-entity').fill(recipient);
      };

      await flowStep('Send the first dividend shares to the holder.');
      await prepare(page, holderId);
      await page.getByTestId('move-draft').click();
      await page.getByTestId('withdraw-confirm').click();
      await signBatch(page);
      await expect(holder.getByTestId(`token-net-${dividend}`)).toHaveText('500,000', { timeout: 45_000 });

      await flowStep('The company cannot send more dividend shares, but can still send control shares.');
      await prepare(page, holderId);
      await expect(page.getByTestId('move-dividend-stays')).toContainText('only to its reserve or to its treasury');
      await expect(page.getByTestId('move-draft')).toBeDisabled();
      const title = await page.getByTestId('move-dividend-stays').getByRole('button').getAttribute('title');
      const treasury = title?.split(' ')[0];
      if (!treasury || !/^0x[0-9a-f]{40}$/i.test(treasury)) throw new Error('COMPANY_TREASURY_ADDRESS_MISSING');
      await choose(page.getByTestId('move-token'), new RegExp(`^${share}\\b`));
      await expect(page.getByTestId('move-draft')).toBeEnabled();

      await flowStep('The board cannot reissue DIVIDEND shares returned to the treasury while the holder keeps theirs.');
      await choose(page.getByTestId('move-token'), new RegExp(`^${dividend}\\b`));
      await page.getByTestId('move-to-external').click();
      await page.getByTestId('move-external-recipient').fill(treasury);
      await page.getByTestId('move-amount').fill(SHARES);
      await page.getByTestId('move-draft').click();
      await page.getByTestId('withdraw-confirm').click();
      await signBatch(page);
      await openOwnership(page);
      await expect(page.getByTestId('shares-dividend')).toHaveText('99,999,000,000', { timeout: 45_000 });
      await expect(page.getByTestId('release-shares')).toContainText('more than half the CONTROL shares');
      await expect(page.getByTestId('release-shares')).toBeDisabled();

      await flowStep('The holder can send those dividend shares back.');
      await prepare(holder, entityId);
      await expect(holder.getByTestId('move-draft')).toBeEnabled();
      await expect(holder.getByTestId('move-dividend-stays')).toHaveCount(0);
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
      await page.getByTestId('move-draft').click();
      await expect(page.getByTestId('withdraw-review')).toContainText('500,000');
      await shot(page, '13-to-the-holder');
      await page.getByTestId('withdraw-confirm').click();
      await signBatch(page);
      await goHome(page);
      await expect(page.getByTestId('home-total')).toBeVisible({ timeout: 20_000 });

      await flowStep('Without a seat on the board the holder finds the company and proposes a new board.');
      await openOwnership(holder);
      await expect(holder.getByTestId('takeover-target')).toBeVisible({ timeout: 45_000 });
      await choose(holder.getByTestId('takeover-target'), entityId);
      const direct = holder.getByTestId('takeover-propose');
      const custom = holder.getByTestId('takeover-propose-custom');
      await holder.getByRole('button', { name: 'Propose a board with several people' }).click();
      await expect(direct).toBeDisabled();
      await expect(custom).toBeDisabled();
      const check = holder.getByRole('button', { name: 'Read its state again' });
      // The contract counts the prior second. A quiet Anvil chain does not mine while the holder reads.
      const chain = privateChain(baseURL);
      try {
        const transfer = await chain.getBlock('latest');
        if (!transfer) throw new Error('SHARE_TRANSFER_BLOCK_MISSING');
        await chain.send('evm_increaseTime', [1]);
        await chain.send('evm_mine', []);
        const voting = await chain.getBlock('latest');
        expect(voting?.timestamp).toBeGreaterThan(transfer.timestamp);
      } finally {
        chain.destroy();
      }
      await expect(async () => {
        await check.click();
        await expect(holder.getByTestId('takeover-seat-role')).toHaveText('More than half of CONTROL', { timeout: 3_000 });
      }).toPass({ timeout: 45_000 });
      await expect(holder.getByTestId('takeover-unprepared')).toBeVisible();
      await expect(holder.getByTestId('takeover-no-pending')).toBeVisible();
      await expect(custom).toBeEnabled();
      await holder.getByTestId('takeover').getByRole('button', { name: 'Hide the new board' }).click();
      await expect(direct).toBeEnabled();
      await direct.click();
      await expect(async () => {
        await check.click();
        await expect(holder.getByTestId('takeover').getByTestId('pending-board')).toBeVisible({ timeout: 3_000 });
      }).toPass({ timeout: 45_000 });
      await shot(holder, '14-board-proposed');

      await flowStep('The company reads why it cannot give away more of them.');
      await openMove(page, share, 'reserve', 'reserve');
      await page.getByTestId('move-amount').fill(SHARES);
      await page.getByTestId('move-recipient-summary').click();
      await page.getByTestId('move-recipient-entity').fill(holderId);
      await expect(page.getByTestId('move-control-stays')).toContainText('only to its reserve or to its treasury');
      await expect(page.getByTestId('move-draft')).toBeDisabled();
      await shot(page, '15-shares-stay');
    } finally {
      await context.close();
    }
  },
);
