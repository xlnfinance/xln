import { expect, flowStep, test, type Page } from './test';
import { fundRegistration, openOwnership, registeredId } from './company-wallet';
import { privateChain } from './dispute-chain';
import { enterStack } from './stack';
import { readWalletIdentity } from './wallet-ui';

const DAY_SECONDS = 86_400;

const shot = async (page: Page, name: string) => {
  const directory = process.env['XLN_SHARES_DIR'];
  if (directory) await page.screenshot({ path: `${directory}/${name}.png`, fullPage: true, animations: 'disabled' });
};

test(
  'a founder adds a second director by replacing the board, and the new board decides',
  { tag: '@functional' },
  async ({ page, browser, baseURL }) => {
    test.setTimeout(120_000);
    if (!baseURL) throw new Error('BOARD_REPLACEMENT_URL_MISSING');
    const chain = privateChain(baseURL);
    const other = await browser.newContext({ baseURL });
    try {
      await enterStack(page);
      const founder = (await readWalletIdentity(page)).signerId.toLowerCase();
      const partnerPage = await other.newPage();
      await enterStack(partnerPage);
      const partner = (await readWalletIdentity(partnerPage)).signerId.toLowerCase();
      await fundRegistration(page);

      await flowStep('Register a company with one director.');
      await openOwnership(page);
      await page.getByTestId('entity-formation').locator(':scope > summary').click();
      await page.getByTestId('formation-name').fill(`Borealis ${crypto.randomUUID().slice(0, 8)}`);
      await page.getByTestId('formation-submit').click();
      await registeredId(page);
      await page.getByTestId('formation-result').getByRole('button', { name: 'Open governance' }).click();
      const room = page.getByTestId('boardroom-panel');
      await expect(room.getByTestId('boardroom-seat-role')).toContainText('1 / 1 votes (quorum 1)', { timeout: 20_000 });

      await flowStep('Propose a board with a second director.');
      await room.getByTestId('boardroom-toggle-rotation').click();
      await room.getByRole('button', { name: '+ Add seat' }).click();
      await room.getByLabel('Director 2 address').fill(partner);
      await shot(page, '01-new-board');
      await room.getByTestId('boardroom-rotate-board').click();
      const pending = page.getByTestId('pending-board');
      await expect(pending.getByTestId('pending-board-seat')).toHaveCount(2, { timeout: 30_000 });
      await expect(pending.getByTestId('pending-board-threshold')).toHaveText('1 of 2');
      const complete = pending.getByTestId('pending-board-complete');
      await expect(complete).toBeDisabled();
      await expect(complete).toHaveText('Waiting for the date above');
      await expect(room.getByTestId('boardroom-seat-role')).toContainText('1 / 1 votes (quorum 1)');
      await shot(page, '02-waiting');

      await flowStep('Wait one day.');
      const latest = await chain.getBlock('latest');
      if (!latest) throw new Error('BOARD_REPLACEMENT_BLOCK_MISSING');
      await chain.send('evm_setNextBlockTimestamp', [latest.timestamp + DAY_SECONDS]);
      await chain.send('evm_mine', []);
      await expect(complete).toBeEnabled({ timeout: 30_000 });
      await shot(page, '03-ready');

      await flowStep('Complete the replacement.');
      await complete.click();
      await expect(room.getByTestId('boardroom-seat-role')).toContainText('1 / 2 votes (quorum 1)', { timeout: 30_000 });
      await expect(pending).toHaveCount(0);
      await expect(page.getByTestId('earlier-board')).toHaveCount(1);
      expect((await readWalletIdentity(page)).signerId.toLowerCase()).toBe(founder);
      await shot(page, '04-new-board');

      await flowStep('The new board issues the shares of the company.');
      await page.getByTestId('release-shares').click();
      await expect(page.getByTestId('shares-control')).toHaveText('100,000,000,000', { timeout: 30_000 });
      await shot(page, '05-decided');
    } finally {
      chain.destroy();
      await other.close();
    }
  },
);
