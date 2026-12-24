import { expect, flowStep, test, type Page } from './test';
import { boardHead, fundRegistration, openOwnership, registeredId } from './company-wallet';
import { privateChain } from './dispute-chain';
import { enterStack } from './stack';
import { readWalletIdentity } from './wallet-ui';

const DAY_SECONDS = 86_400;
const FULL_STATE = 'This device has the full state';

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

      await flowStep('Make the future director an observer.');
      const observers = page.getByTestId('observers');
      await observers.getByTestId('observer-address').fill(partner);
      await observers.getByTestId('observer-add').click();
      const status = observers.getByTestId('observer-status');
      await expect(status).toHaveText('Not confirmed yet', { timeout: 30_000 });
      await shot(page, '01-observer');

      await flowStep('Connect the device of the observer.');
      await observers.getByTestId('board-device-connect').click();
      const invitation = await observers.getByTestId('board-device-invite').inputValue({ timeout: 15_000 });
      await shot(page, '02-invitation');
      await openOwnership(partnerPage);
      const formation = partnerPage.getByTestId('entity-formation');
      await formation.locator(':scope > summary').click();
      const join = formation.getByTestId('board-join');
      await join.locator(':scope > summary').click();
      await join.getByTestId('board-invite').fill(invitation);
      const review = join.getByTestId('board-device-review');
      await expect(review).toContainText('Required voting weight · 1', { timeout: 15_000 });
      await expect(review.getByTestId('board-device-observer')).toContainText('You join as an observer.');
      await review.getByTestId('board-device-join').click();

      await flowStep('The device receives the full state of the company.');
      const expectSameState = (timeout: number) => expect(async () => {
        expect(await boardHead(partnerPage, company)).toEqual(await boardHead(page, company));
      }).toPass({ timeout });
      await expect(review.getByTestId('board-device-status')).toHaveText(`Invitation accepted · ${FULL_STATE}`, { timeout: 60_000 });
      await expectSameState(30_000);
      await review.getByTestId('board-device-open').click();
      const partnerRoom = partnerPage.getByTestId('boardroom-panel');
      // The wallet hides its content until the balances of the company are read.
      await expect(partnerRoom).toBeVisible({ timeout: 30_000 });
      const partnerSeat = partnerRoom.getByTestId('boardroom-seat-role');
      await expect(partnerSeat).toHaveText('Observer · no vote', { timeout: 20_000 });
      await expect(partnerRoom.getByTestId('boardroom-propose-resolution')).toHaveCount(0);
      await shot(partnerPage, '03-observer-device');
      await expect(status).toHaveText('Has the full state', { timeout: 60_000 });
      await shot(page, '04-confirmed');

      await flowStep('Propose a board with a second director.');
      await room.getByTestId('boardroom-toggle-rotation').click();
      await room.getByRole('button', { name: '+ Add seat' }).click();
      await room.getByLabel('Director 2 address').selectOption(partner);
      await shot(page, '05-new-board');
      await expect(room.getByText('The board cannot take this change back.')).toBeVisible();
      await room.getByTestId('boardroom-rotate-board').click();
      const pending = page.getByTestId('pending-board');
      await expect(pending.getByTestId('pending-board-seat')).toHaveCount(2, { timeout: 30_000 });
      await expect(pending.getByTestId('pending-board-threshold')).toHaveText('1 of 2');
      const complete = pending.getByTestId('pending-board-complete');
      await expect(complete).toBeDisabled();
      await expect(complete).toHaveText('Waiting for the date above');
      await expect(room.getByTestId('boardroom-seat-role')).toContainText('1 / 1 votes (quorum 1)');
      await shot(page, '06-waiting');

      await flowStep('Wait one day.');
      const latest = await chain.getBlock('latest');
      if (!latest) throw new Error('BOARD_REPLACEMENT_BLOCK_MISSING');
      await chain.send('evm_setNextBlockTimestamp', [latest.timestamp + DAY_SECONDS]);
      await chain.send('evm_mine', []);
      await expect(complete).toBeEnabled({ timeout: 30_000 });
      await shot(page, '07-ready');

      await flowStep('Complete the replacement.');
      await complete.click();
      // Both devices have the full state, so the new board needs nothing from anybody.
      await expect(room.getByTestId('boardroom-seat-role')).toContainText('1 / 2 votes (quorum 1)', { timeout: 60_000 });
      await expect(partnerSeat).toContainText('1 / 2 votes (quorum 1)', { timeout: 60_000 });
      await expect(pending).toHaveCount(0);
      await expect(page.getByTestId('earlier-board')).toHaveCount(1);
      expect((await readWalletIdentity(page)).signerId.toLowerCase()).toBe(founder);
      await shot(page, '08-elected');

      await flowStep('The new board issues the shares of the company.');
      await page.getByTestId('release-shares').click();
      await expect(page.getByTestId('shares-control')).toHaveText('100,000,000,000', { timeout: 30_000 });
      await shot(page, '09-shares');

      await flowStep('A decision of the second director reaches the founder.');
      const before = (await boardHead(page, company))?.height ?? 0;
      await partnerRoom.getByTestId('boardroom-resolution-input').fill('Open a second office');
      await partnerRoom.getByTestId('boardroom-propose-resolution').click();
      await expect.poll(async () => (await boardHead(page, company))?.height ?? 0, { timeout: 30_000 }).toBeGreaterThan(before);
      await expectSameState(30_000);
      await shot(partnerPage, '10-decided-together');

      await flowStep('Take the new director off the list of observers.');
      await expect(status).toHaveText('Director now');
      await observers.getByTestId('observer-remove').click();
      await expect(observers.getByTestId('observer')).toHaveCount(0, { timeout: 30_000 });
      await expectSameState(30_000);
      await expect(partnerSeat).toContainText('1 / 2 votes (quorum 1)');
    } finally {
      chain.destroy();
      await other.close();
    }
  },
);
