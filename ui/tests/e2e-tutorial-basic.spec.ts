import { expect, flowStep, test } from './test';
import { Depository__factory } from '../../jurisdictions/typechain-types/factories/Depository.sol/Depository__factory';
import { chainMoney, passDisputeDeadline, privateChain } from './dispute-chain';
import { readState } from './dispute-wallet';
import { enterStack, fundFromHub, reopenStack } from './stack';
import { bubbleFits, followTutorial, forgetAndRestore, startTutorial } from './tour-person';

const SIZES = [{ name: 'computer', width: 1440, height: 900 }, { name: 'phone', width: 390, height: 844 }];
const USDC = 1_000_000n;

for (const { name, ...viewport } of SIZES)
  test(`the basic tutorial leads a new person to the end on a ${name}`, { tag: '@functional' }, async ({ page, baseURL, browser }) => {
    test.setTimeout(240_000);
    // The isolated runner reads this declaration to start the market maker for this test.
    const requirements = { requireMarketMaker: true };
    await expect.poll(async () => (await (await page.request.get('/api/health')).json()).marketMaker, { timeout: 30_000 })
      .toMatchObject({ enabled: requirements.requireMarketMaker, ok: true });
    const provider = privateChain(baseURL);
    await page.setViewportSize(viewport);
    await page.clock.install();
    const errors: string[] = [];
    page.on('pageerror', error => errors.push(error.message));
    const wallet = await enterStack(page, undefined, { manualCollateral: true });
    const hubId = (await page.getByTestId('account-row').first().getAttribute('data-counterparty-id'))!;
    const own = async (): Promise<bigint> => BigInt((await readState(page, hubId)).ownValue);

    const payer = await browser.newContext();
    try {
      const other = await payer.newPage();
      await enterStack(other);
      await fundFromHub(other);

      await startTutorial(page, 'basic');
      await followTutorial(page, 'read');
      expect(await own()).toBe(100n * USDC);

      await followTutorial(page, 'receipt');
      const afterPay = await own();
      expect(afterPay).toBeLessThanOrEqual(95n * USDC);
      expect(afterPay).toBeGreaterThan(94n * USDC);

      await followTutorial(page, 'receive');
      await flowStep('Reload in the middle of a step: the tutorial comes back at the same step.');
      await page.reload();
      await reopenStack(page, wallet);
      await expect(page.getByTestId('tour')).toHaveAttribute('data-step', 'receive');
      await followTutorial(page, 'swap', {
        'receive-copy-link': async () => {
          await flowStep('The other person opens the link and pays.');
          const link = await page.getByTestId('receive-copy-link').getAttribute('data-href');
          await other.evaluate(href => { location.hash = new URL(href).hash; }, link!);
          await expect(other.getByTestId('pay-submit')).toBeEnabled({ timeout: 20_000 });
          await other.getByTestId('pay-submit').click();
        },
      });
      expect(await own()).toBe(afterPay + 5n * USDC);

      const beforeSwap = await own();
      await followTutorial(page, 'cross');
      expect(await own()).toBeLessThan(beforeSwap);
      expect(await own()).toBeGreaterThanOrEqual(beforeSwap - 20n * USDC);

      await followTutorial(page, 'secure');
      await followTutorial(page, 'dispute');
      const secured = await readState(page, hubId);
      expect(BigInt(secured.collateral)).toBeGreaterThan(0n);

      await followTutorial(page, 'start');
      expect((await readState(page, hubId)).dispute, 'the simulation starts nothing').toBeNull();
      const claim = await own();
      const contract = Depository__factory.connect(secured.depository, provider);
      const reserveBefore = BigInt((await chainMoney(contract, wallet.entityId, hubId)).reserve);

      await followTutorial(page, 'wait');
      const running = await readState(page, hubId);
      expect(running.dispute?.observedOnChain).toBe(true);
      await followTutorial(page, 'reserve', { wait: async () => { await passDisputeDeadline(page, provider, running.dispute!.disputeTimeout); } });

      await flowStep('The contract has paid: the Reserve and the debt of the hub make the whole claim.');
      const paid = await readState(page, hubId);
      expect(BigInt(paid.reserve) - reserveBefore + BigInt(paid.incomingDebt)).toBe(claim);
      expect(BigInt(paid.reserve) - reserveBefore).toBeGreaterThanOrEqual(BigInt(secured.collateral));
      expect((await chainMoney(contract, wallet.entityId, hubId)).reserve).toBe(paid.reserve);

      // The clock of this browser is days ahead now, and a watchtower refuses a copy from the future. So the last chapter has a scenario of its own.
      await followTutorial(page, 'details');
      await page.getByTestId('tour-later').click();
      await expect(page.getByTestId('tour')).toHaveCount(0);
      expect(errors).toEqual([]);
    } finally {
      await payer.close();
      provider.destroy();
    }
  });

for (const { name, ...viewport } of SIZES) test(`the last chapter forgets a wallet with an open Account and brings its whole balance back on a ${name}`, { tag: '@functional' }, async ({ page }) => {
  test.setTimeout(120_000);
  await page.setViewportSize(viewport);
  const wallet = await enterStack(page);
  await fundFromHub(page);
  await startTutorial(page, 'basic');
  await flowStep('Go straight to the chapter from the list of steps.');
  await page.getByTestId('tour-steps').click();
  await page.locator('[role="option"][data-value="details"]').click();
  await forgetAndRestore(page, wallet);
  await flowStep('The wallet still pays after the restore.');
  await page.getByTestId('tour-close').click();
  await page.getByTestId('nav-home').locator('visible=true').first().click();
  await page.getByTestId('home-pay').click();
  await page.getByTestId('pay-to').fill('H2');
  await page.getByTestId('pay-amount').fill('1');
  await expect(page.getByTestId('pay-submit')).toBeEnabled({ timeout: 20_000 });
});

test('every step fits on small phones with all its buttons, and closing keeps the place', { tag: '@functional' }, async ({ page }) => {
  test.setTimeout(150_000);
  await page.setViewportSize({ width: 390, height: 844 });
  await enterStack(page);
  await startTutorial(page, 'basic');
  // A list that the step did not ask for covers the whole phone, so the tutorial first shows how to close it.
  const tour = page.getByTestId('tour');
  const asked = (await tour.getAttribute('data-target')) ?? '';
  await page.getByTestId('entity-switcher-trigger').click();
  await expect(tour).toHaveAttribute('data-target', 'picker-close');
  await expect.poll(() => bubbleFits(page)).toBe('');
  await page.getByTestId('picker-close').locator('visible=true').click();
  await expect(tour).toHaveAttribute('data-target', asked);
  const steps = page.getByTestId('tour-steps');
  for (const tutorial of ['basic', 'advanced']) {
    if (tutorial === 'advanced') {
      await steps.click();
      await page.getByTestId('tour-other').click();
      await page.getByTestId('tour-start-advanced').click();
    }
    await steps.click();
    const ids = await page.getByTestId('tour-steps-option').evaluateAll(rows => rows.map(row => row.getAttribute('data-value')!));
    await page.keyboard.press('Escape');
    expect(ids.length).toBeGreaterThan(15);
    for (const size of [{ width: 390, height: 844 }, { width: 360, height: 640 }]) {
      await flowStep(`Look at every step of the ${tutorial} tutorial at ${size.width}x${size.height}.`);
      await page.setViewportSize(size);
      for (const id of ids) {
        await steps.click();
        await page.locator(`[data-testid="tour-steps-option"][data-value="${id}"]`).click();
        await expect.poll(() => bubbleFits(page), { message: `${id} at ${size.width}x${size.height}` }).toBe('');
        await page.getByTestId('tour-more').click();
        await expect.poll(() => bubbleFits(page), { message: `${id} with More at ${size.width}x${size.height}` }).toBe('');
      }
    }
  }
  await flowStep('Close at a step: the wallet says that the place is kept, and the menu opens the same step.');
  const at = await page.getByTestId('tour').getAttribute('data-step');
  await page.getByTestId('tour-later').click();
  await expect(page.getByTestId('tour-kept')).toBeVisible();
  await page.getByTestId('nav-more').locator('visible=true').click();
  await page.locator('[data-testid="wallet-tutorial"]:visible').click();
  await expect(page.getByTestId('tour')).toHaveAttribute('data-step', at!);
});
