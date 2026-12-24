import { expect, flowStep, test } from './test';
import { Depository__factory } from '../../jurisdictions/typechain-types/factories/Depository.sol/Depository__factory';
import { chainMoney, passDisputeDeadline, privateChain } from './dispute-chain';
import { readState, WAIT } from './dispute-wallet';
import { enterStack, fundFromHub, reopenStack } from './stack';
import { followTutorial, forgetAndRestore, startTutorial } from './tour-person';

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
      expect(await own()).toBeGreaterThanOrEqual(beforeSwap - 10n * USDC);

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

      await followTutorial(page, 'details');
      await forgetAndRestore(page, wallet);
      expect((await readState(page, hubId)).reserve).toBe(paid.reserve);
      await expect(page.getByTestId('tour')).toContainText('You did it all', WAIT);
      await page.getByTestId('tour-close').click();
      await expect(page.getByTestId('tour')).toHaveCount(0);
      expect(errors).toEqual([]);
    } finally {
      await payer.close();
      provider.destroy();
    }
  });

test('the last chapter forgets a wallet with an open Account and brings its whole balance back', { tag: '@functional' }, async ({ page }) => {
  test.setTimeout(120_000);
  await page.setViewportSize({ width: 390, height: 844 });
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
