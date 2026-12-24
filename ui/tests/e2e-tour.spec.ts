import { expect, flowStep, test, type Page } from './test';
import { enterStack } from './stack';
import { fundFromHubUi } from './fund-from-hub';
import { choose, openSection, toggleTutorial } from './wallet-ui';

async function expectGuideInViewport(page: Page) {
  const card = page.getByTestId('tour').locator('.tour-card');
  await card.evaluate(async node => {
    await Promise.all(node.getAnimations().map(animation => animation.finished));
  });
  await expect(card).toBeInViewport({ ratio: 1 });
}

test('an incoming WETH payment does not complete the swap exercise', { tag: '@functional' }, async ({ page }) => {
  // Isolated stack. requireMarketMaker: true for a live WETH book.
  test.setTimeout(60_000);
  await enterStack(page);
  await flowStep('Start the trading lesson.');
  await toggleTutorial(page);
  await choose(page.getByTestId('tour-chapter'), 'trade');
  await expect(page.getByTestId('tour')).toHaveAttribute('data-step', 'trade');
  await fundFromHubUi(page, expect, '0.001', 'WETH');
  await flowStep('The payment arrives and the lesson keeps waiting for a trade.');
  await expect(page.getByTestId('token-net-WETH')).toHaveText('0.001', { timeout: 20_000 });
  // Observe several actual animation frames after the financial credit committed.
  for (let tick = 0; tick < 3; tick++) {
    await page.evaluate(() => new Promise<void>(resolve => requestAnimationFrame(() => resolve())));
    await expect(page.getByTestId('tour')).toHaveAttribute('data-step', 'trade');
  }
});

const next = (page: Page, step: string) => expect(page.getByTestId('tour')).toHaveAttribute('data-step', step, { timeout: 20_000 });
const points = (page: Page, target: string) => expect(page.getByTestId('tour')).toHaveAttribute('data-target', target, { timeout: 15_000 });
/** Follows the guide: it must point at this control before the person presses it. */
async function follow(page: Page, target: string): Promise<void> {
  await points(page, target);
  await page.getByTestId(target).locator('visible=true').first().click();
}
async function fillGuided(page: Page, target: string, value: string): Promise<void> {
  await points(page, target);
  await page.getByTestId(target).locator('visible=true').first().fill(value);
}

test('a fresh wallet finishes all six first steps on a phone', { tag: '@functional' }, async ({ page, context }) => {
  test.setTimeout(120_000);
  await page.setViewportSize({ width: 375, height: 812 });
  await context.grantPermissions(['clipboard-read', 'clipboard-write']);
  // The isolated runner reads this declaration to start the market maker for this test.
  const requirements = { requireMarketMaker: true };
  await expect.poll(async () => (await (await page.request.get('/api/health')).json()).marketMaker, { timeout: 20_000 })
    .toMatchObject({ enabled: requirements.requireMarketMaker, ok: true });
  await enterStack(page);
  const hub = await page.getByTestId('account-row').first().locator('.vv-name > span').first().evaluate(name => name.firstChild!.textContent!);
  await flowStep('Start the guide.');
  await toggleTutorial(page);
  const card = page.getByTestId('tour').locator('.tour-card');
  const height = (await card.boundingBox())!.height;
  const sameHeight = async () => expect((await card.boundingBox())!.height).toBe(height);

  await flowStep('Step 1: get test money.');
  await follow(page, 'home-faucet');
  await next(page, 'pay');
  await flowStep('Step 2: pay the hub 25 USDC.');
  await sameHeight();
  await expect(page.getByTestId('tour-hint')).toContainText(hub);
  await follow(page, 'home-pay');
  await fillGuided(page, 'pay-to', hub);
  await fillGuided(page, 'pay-amount', '25');
  await sameHeight();
  await follow(page, 'pay-submit');

  // A sent payment returns Home by itself.
  await next(page, 'request');
  await flowStep('Step 3: request 5 USDC with a link.');
  await follow(page, 'home-receive');
  await fillGuided(page, 'receive-amount', '5');
  await follow(page, 'receive-copy-link');

  // The menu at the bottom stays on every screen of a phone, so the guide points at it and not at the way back.
  await next(page, 'trade');
  await flowStep('Step 4: swap 20 USDC.');
  await follow(page, 'nav-home');
  await follow(page, 'home-swap');
  await fillGuided(page, 'swap-give', '20');
  await expect(page.getByTestId('swap-submit')).toBeEnabled({ timeout: 15_000 });
  await follow(page, 'swap-submit');

  await next(page, 'history');
  await sameHeight();
  await flowStep('Step 5: find the payment in Activity.');
  await follow(page, 'nav-activity');
  await points(page, 'activity-row');
  await page.getByTestId('activity-row').filter({ hasText: '25' }).first().getByRole('button').first().click();

  await next(page, 'evidence');
  await flowStep('Step 6: save the backup file and check it.');
  await page.getByRole('button', { name: 'Close', exact: true }).click();
  await follow(page, 'nav-sovereignty');
  await points(page, 'evidence-export');
  const [file] = await Promise.all([page.waitForEvent('download'), page.getByTestId('evidence-export').click()]);
  expect(file.suggestedFilename()).not.toBe('');
  await points(page, 'backup-check-file');
  await page.getByTestId('backup-check-file').setInputFiles(await file.path());
  await next(page, 'finish');
  await flowStep('Close the finished guide.');
  await sameHeight();
  await expect(page.getByTestId('tour-hint')).toContainText('You completed all 6 steps');
  await page.getByTestId('tour-collapse').click();
  expect((await card.boundingBox())!.height).toBeLessThan(60);
  await page.getByTestId('tour-collapse').click();
  await page.getByTestId('tour-next').click();
  await expect(page.getByTestId('tour')).toHaveCount(0);
});

test(
  'starting guidance after receiving money skips the faucet without a second grant',
  { tag: '@functional' },
  async ({ page }) => {
    test.setTimeout(45_000);
    let grants = 0;
    page.on('request', request => {
      if (request.method() === 'POST' && new URL(request.url()).pathname === '/api/faucet/offchain') grants++;
    });
    await enterStack(page);
    await flowStep('Get 100 test USDC.');
    await page.getByTestId('home-faucet').click();
    await expect(page.getByTestId('test-money-status')).toContainText('100 USDC received', { timeout: 20_000 });
    await flowStep('Start the guide: it skips the faucet and points at Pay.');
    await toggleTutorial(page);
    await expect(page.getByTestId('tour')).toHaveAttribute('data-target', 'home-pay');
    await expect(page.getByTestId('tour-next')).toHaveCount(0);
    expect(grants).toBe(1);
    await page.setViewportSize({ width: 390, height: 844 });
    await page.getByTestId('home-pay').scrollIntoViewIfNeeded();
    await expect(page.getByTestId('home-pay')).toBeInViewport();
    await page.screenshot({ path: 'tests/test-results/guide-mobile.png', fullPage: true });
    await flowStep('Leave the path: the guide points the way back.');
    await page.getByTestId('home-receive').click();
    await expect(page.getByTestId('tour')).toHaveAttribute('data-target', 'nav-home');
    const steps = (await page.getByTestId('tour-chapter').boundingBox())!;
    const previous = (await page.getByRole('button', { name: 'Previous step', exact: true }).boundingBox())!;
    expect(steps.x + steps.width).toBeLessThanOrEqual(previous.x);
    await page.getByTestId('nav-home').locator('visible=true').click();
    await expect(page.getByTestId('tour')).toHaveAttribute('data-target', 'home-pay');
    await flowStep('Replay the guide from Settings.');
    await openSection(page, 'settings');
    await page.getByTestId('tour-replay').click();
    await expect(page.getByTestId('tour')).toHaveAttribute('data-target', 'home-pay');
    await expectGuideInViewport(page);
    expect(grants).toBe(1);
  },
);

async function verifySettingsReplay(page: Page, width: number) {
  test.setTimeout(60_000);
  await page.setViewportSize({ width, height: 844 });
  await enterStack(page);
  await flowStep('Replay the guide from Settings.');
  await openSection(page, 'settings');
  await expect(page).toHaveURL(/\/settings$/);
  await page.getByTestId('tour-replay').click();
  await expect(page.getByTestId('home-faucet')).toBeEnabled({ timeout: 40_000 });
  await expect(page).toHaveURL(/\/$/);
  const guide = page.getByTestId('tour');
  await expect(guide).toHaveAttribute('data-target', 'home-faucet');
  await expectGuideInViewport(page);
  await flowStep('Replay it once more: the guide returns to the faucet.');
  // Replaying an already active chapter must also reveal it after Settings navigation.
  await openSection(page, 'settings');
  await page.getByTestId('tour-replay').click();
  await expect(guide).toHaveAttribute('data-target', 'home-faucet');
  await expectGuideInViewport(page);
}

test('Settings Replay reveals the guide and faucet on desktop', { tag: '@functional' }, async ({ page }) => {
  await verifySettingsReplay(page, 1280);
});

test('Settings Replay reveals the guide and faucet on mobile', { tag: '@functional' }, async ({ page }) => {
  await verifySettingsReplay(page, 390);
});
