import { openAccount } from '../open-account';
import { expect, flowStep, test } from '../test';
import { enterStack } from '../stack';
import { choose, openMore, openSection } from '../wallet-ui';
import { readBankOwnerConnection } from './bank-policy';
import { readAccount } from './financial-evidence';
import { submitLoanRequest } from './loan-request';

test(
  'bank officer publishes prices, approves and revokes a real borrower facility',
  { tag: '@functional' },
  async ({ page, browser }) => {
    test.setTimeout(90_000);
    const wallet = await enterStack(page);
    await flowStep('The borrower gets 100 test USDC.');
    await page.getByTestId('home-faucet').click();
    await expect(page.getByTestId('test-money-status')).toHaveText('100 USDC received');
    await openAccount(page.getByTestId('account-row').first());
    const hubId = new URL(page.url()).pathname.split('/accounts/')[1];
    if (!hubId) throw new Error('BANK_UI_HUB_MISSING');
    const ids = { ownerId: wallet.entityId, hubId, tokenId: 1 };
    const readPolicy = async (): Promise<unknown> => {
      const response = await page.request.get('/api/lending/state', {
        params: { hubEntityId: hubId, userEntityId: wallet.entityId, tokenId: '1' },
      });
      expect(response.ok()).toBe(true);
      return response.json();
    };
    const { entry } = await readBankOwnerConnection(page, hubId);
    const context = await browser.newContext();
    const officer = await context.newPage();
    const errors: string[] = [];
    page.on('pageerror', cause => errors.push(cause.message));
    officer.on('pageerror', cause => errors.push(cause.message));
    try {
      await flowStep('The bank officer connects to the Runtime of the hub.');
      await officer.goto(new URL('/', page.url()).href);
      await openMore(officer);
      await officer.getByRole('button', { name: 'Connect a remote runtime', exact: true }).click();
      const endpoint = officer.getByLabel('Runtime endpoint', { exact: true });
      await endpoint.fill(entry.wsUrl);
      await officer.getByLabel('Access key · optional', { exact: true }).fill(entry.token);
      await officer.getByRole('button', { name: 'Connect', exact: true }).click();
      const bank = officer.locator('button.gate-card').filter({ hasText: hubId.slice(0, 18) });
      await expect(bank).toBeVisible();
      await officer.goBack();
      await openMore(officer);
      await officer.getByRole('button', { name: 'Connect a remote runtime', exact: true }).click();
      await expect(endpoint).toBeFocused();
      await endpoint.clear();
      await expect(bank).toHaveCount(0);
      await endpoint.fill(entry.wsUrl);
      await officer.getByLabel('Access key · optional', { exact: true }).fill(entry.token);
      await officer.getByRole('button', { name: 'Connect', exact: true }).click();
      await bank.click();
      await expect(officer.getByTestId('home-total')).toBeVisible();
      await flowStep('The officer opens the bank administration.');
      await openSection(officer, 'lend');
      await officer.getByRole('button', { name: '1 day', exact: true }).click();
      await officer.getByText('Hub administration', { exact: true }).click();
      await choose(officer.getByTestId('bank-borrower'), wallet.entityId);
      await flowStep('The officer publishes the rates.');
      await officer.getByTestId('bank-savings-rate').fill('1');
      await officer.getByTestId('bank-loan-rate').fill('2');
      await officer.getByTestId('bank-late-hours').fill('12');
      await officer.getByTestId('bank-publish-rates').click();
      await expect(officer.getByTestId('bank-committed-rates')).toContainText('savings 1.00% · loans 2.00%');
      await expect(officer.getByTestId('bank-committed-rates')).toContainText(
        'Late interest ends 12 hours after the due date',
      );
      await flowStep('The officer approves the borrower for 2 USDC.');
      await officer.getByTestId('bank-facility-principal').fill('2');
      await officer.getByTestId('bank-approve').click();
      await expect(officer.getByTestId('bank-committed-facility')).toContainText('May borrow up to 2 USDC');
      const facility = { borrowerEntityId: wallet.entityId, tokenId: 1, termId: '1d' };
      await expect.poll(readPolicy).toMatchObject({
        facilities: expect.arrayContaining([expect.objectContaining({ ...facility, maxPrincipal: '2000000' })]),
      });
      await flowStep('The officer withdraws the approval.');
      await officer.getByTestId('bank-revoke').click();
      await expect(officer.getByTestId('bank-committed-facility')).toContainText('No new loans');
      await expect.poll(readPolicy).toMatchObject({
        facilities: expect.arrayContaining([expect.objectContaining({ ...facility, maxPrincipal: '0' })]),
      });
      await flowStep('The borrower opens the loan screen.');
      await openSection(page, 'lend');
      await page.getByRole('button', { name: '1 day', exact: true }).click();
      await expect(page.getByTestId('lend-rate')).toHaveValue('1');
      await expect(page.getByTestId('bank-lending-policy')).toHaveCount(0);
      await expect.poll(async () => (await readAccount(page, ids)).balance).toBe('100000000');
      await flowStep('A loan whose interest is above the own money is explained before the review.');
      await page.getByTestId('lend-side-borrow').click();
      await page.getByRole('button', { name: '1 day', exact: true }).click();
      await page.getByTestId('lend-amount').fill('4000');
      await expect(page.getByTestId('lending-needs-own-money')).toContainText('interest of this loan can reach 120.00 USDC');
      await expect(page.getByTestId('lending-needs-own-money')).toContainText('You need 20.00 USDC more');
      await expect(page.getByTestId('lend-submit')).toBeDisabled();
      await submitLoanRequest(page, '1 day', '2');
      await expect(page.getByTestId('bank-answer')).toHaveAttribute('data-status', 'open');
      await expect(page.getByTestId('lending-request-status')).toHaveCount(0);
      await expect.poll(readPolicy).toMatchObject({
        facilities: expect.arrayContaining([expect.objectContaining({ ...facility, maxPrincipal: '0' })]),
        requests: expect.arrayContaining([expect.objectContaining({ ...facility, amount: '1000000', status: 'open' })]),
        loans: [],
      });
      await expect
        .poll(async () => {
          const account = await readAccount(page, ids);
          return { balance: account.balance, pending: account.pending, mempool: account.mempool };
        })
        .toEqual({ balance: '100000000', pending: false, mempool: 0 });
      await flowStep('The officer sees the request and refuses it with a reason.');
      const asked = officer.locator(`[data-testid="bank-request"][data-borrower="${wallet.entityId.toLowerCase()}"]`);
      const answer = page.getByTestId('bank-answer');
      await officer.getByTestId('nav-home').locator('visible=true').first().click();
      await officer.getByTestId('bank-requests-notice').getByRole('button').click();
      await expect(asked).toContainText('asks for a loan of 1 USDC for 1 day');
      await expect(answer).toHaveAttribute('data-status', 'open');
      await asked.getByTestId('bank-request-refuse').click();
      await officer.getByTestId('bank-refuse-reason').fill('Save with us for a month first.');
      await officer.getByTestId('bank-refuse-send').click();
      await expect(asked).toHaveCount(0);
      await expect(answer).toHaveAttribute('data-status', 'refused');
      await expect(answer).toContainText('Reason: Save with us for a month first.');
      await flowStep('The borrower asks for a credit line and the officer approves it.');
      await page.getByTestId('nav-home').locator('visible=true').first().click();
      await openAccount(page.getByTestId('account-row').first());
      await page.getByTestId('account-manage').click();
      await page.getByTestId('manage-tab-credit').click();
      await page.getByTestId('credit-amount').fill('50');
      await page.getByTestId('credit-request').click();
      await expect(asked).toContainText('asks for a credit line of 50 USDC');
      await asked.getByTestId('bank-request-approve').click();
      await expect(asked.getByTestId('bank-approve-send')).toHaveText('Approve 50 USDC');
      expect((await readAccount(page, ids)).borrowingLimit).toBe('0');
      await asked.getByTestId('bank-approve-send').click();
      await expect(asked).toHaveCount(0);
      await expect.poll(async () => (await readAccount(page, ids)).borrowingLimit).toBe('50000000');
      await expect(page.getByTestId('credit-request')).toHaveCount(0);
      await page.getByTestId('account-manage').click();
      await page.getByTestId('manage-tab-credit').click();
      await expect(answer).toHaveAttribute('data-status', 'approved');
      await officer.getByText('Hub administration', { exact: true }).click();
      await choose(officer.getByTestId('bank-borrower'), wallet.entityId);
      await flowStep('The officer stops all lending, even with wrong text in the form.');
      for (const field of ['bank-valid-hours', 'bank-late-hours', 'bank-savings-rate', 'bank-loan-rate']) {
        await officer.getByTestId(field).fill('invalid');
      }
      await officer.getByTestId('bank-not-lending').click();
      await expect(officer.getByTestId('bank-committed-rates')).toContainText('Not offered now.');
      await expect.poll(readPolicy).toMatchObject({
        terms: expect.arrayContaining([expect.objectContaining({
          tokenId: 1, termId: '1d', savingsInterestBps: 100, loanInterestBps: 200,
          loanLateMs: 43_200_000, expiresAt: 0,
        })]),
      });
      expect(errors).toEqual([]);
    } finally {
      await context.close();
    }
  },
);
