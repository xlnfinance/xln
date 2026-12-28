import { openAccount } from '../open-account';
import { expect, flowStep, test, type Page } from '../test';
import { safeStringify } from '../../../core/protocol/serialization';
import { enterStack } from '../stack';
import { readAccount, readPools, setCreditLimit, readRoutingEvidence, type Parties } from './financial-evidence';
import { setBankPolicy } from './bank-policy';
import { choose, openSection } from '../wallet-ui';

const lending = async (page: Page) => {
  await openSection(page, 'lend');
};
const home = async (page: Page) => {
  await page.getByTestId('nav-home').locator('visible=true').first().click();
};
async function fundedWallet(page: Page): Promise<Parties> {
  const wallet = await enterStack(page);
  await flowStep('Get 100 test USDC.');
  await page.getByTestId('home-faucet').click();
  await expect(page.getByTestId('test-money-status')).toHaveText('100 USDC received');
  await openAccount(page.getByTestId('account-row').first());
  const hubId = new URL(page.url()).pathname.split('/accounts/')[1];
  if (!hubId) throw new Error('LENDING_HUB_MISSING');
  const ids = { ownerId: wallet.entityId, hubId, tokenId: 1 };
  await expect.poll(async () => (await readAccount(page, ids)).balance).toBe('100000000');
  await setCreditLimit(page, ids, '100', '100000000');
  return ids;
}
async function loans(page: Page, ids: Parties) {
  const response = await page.request.get('/api/lending/state', { params: { hubEntityId: ids.hubId, userEntityId: ids.ownerId } });
  expect(response.ok()).toBe(true);
  const value: unknown = await response.json();
  if (!value || typeof value !== 'object' || !('loans' in value) || !Array.isArray(value.loans)) throw new Error('LENDING_RESPONSE_INVALID');
  return value.loans.map((loan: unknown) => {
    if (!loan || typeof loan !== 'object' || !('status' in loan) || typeof loan.status !== 'string'
      || !('repaymentAmount' in loan) || typeof loan.repaymentAmount !== 'string') throw new Error('LENDING_LOAN_INVALID');
    if (!('openedAt' in loan) || typeof loan.openedAt !== 'number' || !('termMs' in loan) || typeof loan.termMs !== 'number') throw new Error('LENDING_CLOCK_INVALID');
    if (!('principalAmount' in loan) || typeof loan.principalAmount !== 'string'
      || !('repaidAmount' in loan) || typeof loan.repaidAmount !== 'string'
      || !('accruedAt' in loan) || typeof loan.accruedAt !== 'number'
      || !('interestRemainder' in loan) || typeof loan.interestRemainder !== 'string') throw new Error('LENDING_ACCRUAL_INVALID');
    return { status: loan.status, repaymentAmount: loan.repaymentAmount, openedAt: loan.openedAt, termMs: loan.termMs,
      principalAmount: loan.principalAmount, repaidAmount: loan.repaidAmount,
      accruedAt: loan.accruedAt, interestRemainder: loan.interestRemainder };
  });
}

test('term loan spends principal, repays partially then fully, and keeps saver money independent', { tag: '@functional' }, async ({ page, browser, baseURL }) => {
  test.setTimeout(75_000);
  const borrowerContext = await browser.newContext({ baseURL });
  const borrower = await borrowerContext.newPage();
  const errors: string[] = [];
  for (const wallet of [page, borrower]) wallet.on('pageerror', error => errors.push(error.message));
  try {
    const lenderIds = await fundedWallet(page);
    const borrowerIds = await fundedWallet(borrower);
    expect(borrowerIds.hubId).toBe(lenderIds.hubId);
    const terms = { termId: '1h', savingsInterestBps: 100, loanInterestBps: 200, loanLateMs: 3_600_000 } as const;
    await setBankPolicy(page, borrowerIds, { ...terms, maxPrincipal: 2_000_000n });
    const before = await readAccount(borrower, borrowerIds);
    await flowStep('The saver lends 5 USDC to the bank for one hour.');
    await openSection(page, 'lend');
    await page.getByRole('button', { name: '1 hour', exact: true }).click();
    await page.getByTestId('lend-amount').fill('5');
    await expect(page.getByTestId('lend-rate')).toHaveValue('1');
    await expect(page.getByTestId('lend-submit')).toBeDisabled();
    await expect(page.getByTestId('lending-risk-consent')).toContainText('100.05 USDC');
    await page.getByTestId('lending-risk-authorize').click();
    await expect.poll(async () => (await readAccount(page, lenderIds)).credit).toBe('100050000');
    await expect(page.getByTestId('lend-submit')).toBeEnabled();
    await page.getByTestId('lend-submit').click();
    await expect.poll(async () => (await readPools(page, lenderIds)).map(pool => pool.principal)).toEqual(['5000000']);
    await home(page);
    await expect(page.getByTestId('home-total')).toContainText('100.00');
    await flowStep('The saver leaves no room for incoming money.');
    // Exhaust the saver's incoming capacity without changing the bank's debt.
    await openAccount(page.getByTestId('account-row').first());
    await page.getByTestId('account-extend-credit').click();
    const credit = page.getByTestId('extend-credit-inspector');
    await credit.locator('input').fill('95');
    await credit.getByTestId('extend-credit-submit').click();
    await expect.poll(async () => (await readAccount(page, lenderIds)).credit).toBe('95000000');
    await home(page);
    await flowStep('The borrower asks for 2 USDC at 2 percent.');
    await openSection(borrower, 'lend');
    await borrower.getByTestId('lend-side-borrow').click();
    await borrower.getByRole('button', { name: '1 hour', exact: true }).click();
    await borrower.getByTestId('lend-amount').fill('2');
    const rate = borrower.getByTestId('lend-rate');
    await expect(rate).toHaveValue('2.5');
    await rate.fill('2');
    await flowStep('The borrower returns to the same loan from another Entity.');
    const switcher = borrower.getByTestId('entity-switcher-trigger').locator('visible=true').first();
    await switcher.click();
    const other = borrower.locator('[data-testid="entity-switcher-entity"][aria-selected="false"]').first();
    const otherId = await other.getAttribute('data-value');
    if (!otherId) throw new Error('SECOND_NETWORK_ENTITY_MISSING');
    await other.click();
    await expect(switcher).toHaveAttribute('data-value', otherId);
    await choose(switcher, borrowerIds.ownerId);
    await expect(borrower.getByTestId('lending-bank-approval')).toBeVisible();
    await expect(rate).toHaveValue('2');
    await expect(borrower.getByTestId('lend-amount')).toHaveValue('2');
    await expect(borrower.getByTestId('lend-submit')).toBeDisabled();
    const receive = borrower.getByTestId('receive-spectrum');
    await flowStep('The borrower agrees to receive it on credit.');
    await receive.getByRole('button', { name: '0% collateral', exact: true }).click();
    await receive.getByRole('checkbox').uncheck();
    await borrower.getByTestId('receive-spectrum-confirm').click();
    await expect.poll(async () => (await readAccount(borrower, borrowerIds)).credit).toBe('102000000');
    await expect(borrower.getByTestId('lend-submit')).toBeEnabled();
    await flowStep('Even when the bank charges zero, the borrower must enter a complete ceiling.');
    await setBankPolicy(page, borrowerIds, { ...terms, loanInterestBps: 0 });
    await expect(borrower.getByTestId('lending-bank-approval')).toContainText('0.00%', { timeout: 15_000 });
    for (const text of ['', '.', '2.', '100.01']) {
      await rate.fill(text);
      await expect(rate).toHaveValue(text);
      await expect(rate).toHaveAttribute('aria-invalid', 'true');
      await expect(borrower.getByTestId('lend-submit')).toBeDisabled();
    }
    for (const text of ['0', '100', '100.00', '2']) {
      await rate.fill(text);
      await expect(rate).toHaveValue(text);
      await expect(borrower.getByTestId('lend-submit')).toBeEnabled();
    }
    await flowStep('A higher bank rate cannot raise the chosen ceiling.');
    await choose(switcher, otherId);
    await setBankPolicy(page, borrowerIds, { ...terms, loanInterestBps: 225 });
    await choose(switcher, borrowerIds.ownerId);
    await expect(borrower.getByTestId('lending-rate-too-low')).toBeVisible();
    await expect(rate).toHaveValue('2');
    await expect(borrower.getByTestId('lend-submit')).toBeDisabled();
    await setBankPolicy(page, borrowerIds, terms);
    await expect(borrower.getByTestId('lend-submit')).toBeEnabled({ timeout: 15_000 });
    await expect(rate).toHaveValue('2');
    await flowStep('The borrower reads the total and takes the loan.');
    await borrower.getByTestId('lend-submit').click();
    await expect(borrower.getByTestId('loan-total')).toContainText('2.04 USDC');
    await expect(borrower.getByTestId('loan-maximum')).toContainText('2.08 USDC');
    await borrower.getByTestId('loan-confirm').click();
    await expect.poll(async () => (await loans(borrower, borrowerIds)).map(loan => loan.status)).toEqual(['active']);
    await expect(borrower.getByTestId('lending-request-status')).toContainText('Loan active');
    await expect(borrower.getByTestId('loan-receipt')).toContainText('Borrowed2 USDC');
    await expect(borrower.getByTestId('loan-total')).toContainText('2.04 USDC');
    await borrower.getByTestId('loan-done').click();
    await expect.poll(async () => (await readAccount(borrower, borrowerIds)).balance).toBe('102000000');
    await expect.poll(async () => (await readPools(page, lenderIds)).map(pool => pool.principal)).toEqual(['5000000']);
    const [fundedPool] = await readPools(page, lenderIds);
    if (!fundedPool) throw new Error('LENDING_POOL_MISSING');
    await flowStep('The saver asks for the money back: the bank waits for room.');
    // A real UI withdrawal stays payable while capacity is absent. The bank's
    // independent borrower loan remains active throughout the withdrawal.
    await lending(page);
    await expect(page.getByTestId('lending-close')).toBeEnabled();
    await page.getByTestId('lending-close').click();
    await expect
      .poll(async () => (await readAccount(page, lenderIds)).closeRequests)
      .toEqual([{ id: `close:${fundedPool.positionId}`, kind: 'close-early' }]);
    await expect.poll(async () => (await readPools(page, lenderIds))[0]?.status).toBe('queued');
    await expect(page.getByTestId('lending-withdrawal-queued')).toBeVisible();
    await flowStep('The saver makes room and the money arrives.');
    await home(page);
    await expect(page.getByTestId('home-total')).toContainText('100.00');
    await openAccount(page.getByTestId('account-row').first());
    await page.getByTestId('account-extend-credit').click();
    await credit.locator('input').fill('103');
    await credit.getByTestId('extend-credit-submit').click();
    await expect.poll(async () => (await readAccount(page, lenderIds)).credit).toBe('103000000');
    // Restored capacity services the original request; no second Close click.
    await expect.poll(async () => (await readPools(page, lenderIds))[0]?.status).toBe('closed');
    await expect.poll(async () => (await readAccount(page, lenderIds)).balance).toBe('100000000');
    await home(page);
    expect((await loans(borrower, borrowerIds)).map(loan => loan.status)).toEqual(['active']);
    const disbursed = await readAccount(borrower, borrowerIds);
    expect(disbursed.borrowingLimit).toBe(before.borrowingLimit);
    await flowStep('The borrower pays the saver with the borrowed money.');
    await home(borrower);
    await expect(borrower.getByTestId('home-total')).toContainText('100.00');
    await expect(borrower.getByTestId('home-loan-debt')).toContainText('You owe $2.00');
    await borrower.getByTestId('home-pay').click();
    await borrower.getByTestId('pay-to').fill(lenderIds.ownerId);
    await borrower.getByTestId('pay-amount').fill('2');
    await expect(borrower.getByTestId('pay-submit')).toBeEnabled();
    const debitText = await borrower.getByTestId('pay-quote').getAttribute('data-sender-amount');
    if (!debitText) throw new Error('LENDING_SPEND_QUOTE_MISSING');
    const debit = BigInt(debitText);
    await borrower.getByTestId('pay-submit').click();
    await borrower.getByTestId('receipt-open').click();
    await expect(borrower.getByTestId('payment-receipt')).toBeVisible();
    await borrower.getByTestId('receipt-done').click();
    await expect.poll(async () => (await readAccount(page, lenderIds)).balance).toBe('102000000');
    await expect(page.getByTestId('payment-notification')).toContainText('Received');
    await flowStep('The borrower repays 1 USDC.');
    await page.getByRole('button', { name: 'Dismiss payment notification' }).click();
    await lending(borrower);
    await borrower.getByTestId('lending-repay-amount').fill('1');
    // The bank misses some answers: the loan and the typed amount stay on the screen.
    await borrower.route('**/api/lending/state**', route => route.abort());
    await expect(borrower.getByTestId('lending-state-error')).toContainText('the last answer of the hub');
    await expect(borrower.getByTestId('lending-repay-amount')).toHaveValue('1');
    await borrower.unroute('**/api/lending/state**');
    await expect(borrower.getByTestId('lending-state-error')).toHaveCount(0);
    await borrower.getByTestId('lending-repay').click();
    await expect.poll(async () => (await loans(borrower, borrowerIds))[0]?.repaidAmount).toBe('1000000');
    await expect.poll(async () => (await readAccount(borrower, borrowerIds)).balance).toBe((101_000_000n - debit).toString());
    const [partial] = await loans(borrower, borrowerIds);
    if (!partial) throw new Error('LENDING_PARTIAL_MISSING');
    const denominator = 10_000n * BigInt(partial.termMs);
    const initialNumerator = 2_000_000n * 200n * BigInt(partial.accruedAt - partial.openedAt);
    const initialInterest = initialNumerator / denominator;
    expect(partial.status).toBe('active');
    expect(partial.principalAmount).toBe((1_000_000n + initialInterest).toString());
    expect(partial.interestRemainder).toBe((initialNumerator % denominator).toString());
    await expect(borrower.getByTestId('lending-repay-amount')).toHaveValue('');
    await flowStep('The borrower repays the rest.');
    await borrower.getByTestId('lending-repay').click();
    await expect.poll(async () => (await loans(borrower, borrowerIds)).map(loan => loan.status)).toEqual(['repaid']);
    const repaid = await readAccount(borrower, borrowerIds);
    const [settled] = await loans(borrower, borrowerIds);
    if (!settled) throw new Error('LENDING_REPAYMENT_MISSING');
    const elapsed = repaid.timestamp - settled.openedAt;
    expect(elapsed).toBeGreaterThan(0);
    expect(elapsed).toBeLessThan(settled.termMs);
    const interest = initialInterest + (BigInt(partial.principalAmount) * 200n * BigInt(settled.accruedAt - partial.accruedAt)
      + BigInt(partial.interestRemainder)) / denominator;
    expect(settled.principalAmount).toBe('0');
    expect(settled.repaymentAmount).toBe((2_000_000n + interest).toString());
    expect(repaid.balance).toBe((100_000_000n - debit - interest).toString());
    expect(repaid.borrowingLimit).toBe(before.borrowingLimit);
    expect(repaid.debt).toBe('0');
    await flowStep('Check that the saver and the borrower are settled.');
    await lending(page);
    await expect(page.getByTestId('lending-close')).toHaveCount(0);
    await expect.poll(async () => (await readPools(page, lenderIds)).map(pool => pool.status)).toEqual(['closed']);
    // The saver cancels before its one-hour maturity. Its principal is returned;
    // the borrower's actual elapsed interest belongs to the bank.
    await expect.poll(async () => (await readAccount(page, lenderIds)).balance).toBe('102000000');
    await home(page);
    await expect(page.getByTestId('home-total')).toContainText('102.00');
    await test.info().attach('lending-money-evidence', { body: safeStringify({ before, disbursed, partial, repaid, debit }), contentType: 'application/json' });
    expect(errors).toEqual([]);
  } catch (error) {
    await test.info().attach('lending-route-failure', {
      body: safeStringify({ lender: await readRoutingEvidence(page), borrower: await readRoutingEvidence(borrower) }),
      contentType: 'application/json',
    });
    throw error;
  } finally { await borrowerContext.close(); }
});
