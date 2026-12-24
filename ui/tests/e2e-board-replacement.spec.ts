import { expect, flowStep, test, type Page } from './test';
import { boardHead, fundRegistration, openOwnership, registeredId } from './company-wallet';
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
    test.setTimeout(240_000);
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
      const company = await registeredId(page);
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
      // The second director has no device in the company yet, so the founder waits the whole minute for it.
      const asking = room.getByTestId('boardroom-asking-note');
      await expect(asking).toHaveText('Asking the other directors’ devices for missed decisions. This takes up to a minute.', { timeout: 30_000 });
      await shot(page, '04-asking');
      await expect(room.getByTestId('boardroom-seat-role')).toContainText('1 / 2 votes (quorum 1)', { timeout: 90_000 });
      await expect(asking).toHaveCount(0);
      await expect(pending).toHaveCount(0);
      await expect(page.getByTestId('earlier-board')).toHaveCount(1);
      expect((await readWalletIdentity(page)).signerId.toLowerCase()).toBe(founder);
      await shot(page, '05-new-board');

      await flowStep('The new board issues the shares of the company.');
      await page.getByTestId('release-shares').click();
      await expect(page.getByTestId('shares-control')).toHaveText('100,000,000,000', { timeout: 30_000 });
      await shot(page, '06-decided');

      await flowStep('The founder connects the device of the second director.');
      const connect = room.getByTestId('board-connect');
      await connect.locator(':scope > summary').click();
      await connect.getByTestId('board-device-connect').click();
      const invitation = await connect.getByTestId('board-device-invite').inputValue({ timeout: 15_000 });
      await shot(page, '07-invitation');
      await openOwnership(partnerPage);
      const formation = partnerPage.getByTestId('entity-formation');
      await formation.locator(':scope > summary').click();
      const join = formation.getByTestId('board-join');
      await join.locator(':scope > summary').click();
      await join.getByTestId('board-invite').fill(invitation);
      const review = join.getByTestId('board-device-review');
      await expect(review).toContainText('Required voting weight · 1', { timeout: 15_000 });
      await review.getByTestId('board-device-join').click();

      await flowStep('The second device receives the books of the company.');
      const expectSameBooks = (timeout: number) => expect(async () => {
        expect(await boardHead(partnerPage, company)).toEqual(await boardHead(page, company));
      }).toPass({ timeout });
      await expectSameBooks(60_000);
      expect((await boardHead(partnerPage, company))?.height).toBeGreaterThan(1);
      await review.getByTestId('board-device-open').click();
      const partnerRoom = partnerPage.getByTestId('boardroom-panel');
      // The wallet hides its content until the balances of the company are read.
      await expect(partnerRoom).toBeVisible({ timeout: 30_000 });
      await expect(partnerRoom.getByTestId('boardroom-seat-role')).toContainText('1 / 2 votes (quorum 1)', { timeout: 20_000 });
      await shot(partnerPage, '08-books');

      await flowStep('A decision of the second director reaches the founder.');
      const before = (await boardHead(page, company))?.height ?? 0;
      await partnerRoom.getByTestId('boardroom-resolution-input').fill('Open a second office');
      await partnerRoom.getByTestId('boardroom-propose-resolution').click();
      await expect.poll(async () => (await boardHead(page, company))?.height ?? 0, { timeout: 30_000 }).toBeGreaterThan(before);
      await expectSameBooks(30_000);
      await shot(partnerPage, '09-decided-together');
    } finally {
      chain.destroy();
      await other.close();
    }
  },
);
