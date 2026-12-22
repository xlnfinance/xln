import { expect, test, type Page } from '@playwright/test';
import { buildTowerRequestUrl } from '../../core/node/storage/recovery/discovery/tower-http';
import { waitForOpeningHub } from './cross-account';
import { enterStack, fundFromHub } from './stack';

const USDT = 3;

async function openCrossSwap(page: Page) {
  await page.getByTestId('nav-home').locator('visible=true').first().click();
  await page.getByTestId('home-swap').click();
  await page.getByRole('button', { name: 'Across networks', exact: true }).click();
}

test('a waiting cross-network order is covered only after the user adds a watchtower', { tag: '@functional' }, async ({ page }, info) => {
  test.setTimeout(90_000);
  const tower = process.env['UI_E2E_TOWER_URL'];
  if (!tower) throw new Error('UI_E2E_TOWER_URL_REQUIRED');
  const errors: string[] = [];
  page.on('pageerror', error => errors.push(error.message));
  await enterStack(page);
  await fundFromHub(page);

  await openCrossSwap(page);
  const targetEntityId = await page.locator('.kv').filter({ hasText: 'Your other account' }).locator('select').inputValue();
  await waitForOpeningHub(page, targetEntityId, USDT);
  await page.getByTestId('swap-want').locator('..').getByRole('button').click();
  await page.getByRole('option', { name: /^USDT/ }).click();
  // Ten percent better than the market, so the order waits in the book.
  await page.getByTestId('swap-give').fill('10');
  await page.getByTestId('swap-want').fill('11');
  const hub = (await page.locator('.hop.me').innerText()).trim();
  await page.locator('.kv').filter({ hasText: 'Hub there' }).locator('select').selectOption({ label: hub });
  await page.getByTestId('swap-submit').click();
  const order = page.getByTestId('cross-order-row');
  await expect(order).toHaveCount(1, { timeout: 20_000 });
  const cover = order.getByTestId('cross-order-covered');
  await expect(cover).toHaveCount(0);

  await page.getByTestId('nav-home').locator('visible=true').first().click();
  await page.getByTestId('home-sovereignty').click();
  await page.getByTestId('watchtower-url').fill(tower);
  const offerUrl = buildTowerRequestUrl(tower, '/api/tower/reveal-port', page.url());
  const [answer] = await Promise.all([
    page.waitForResponse(response => response.url() === offerUrl && response.request().method() === 'PUT'),
    page.getByTestId('watchtower-add').click(),
  ]);
  expect(await answer.json()).toEqual({ ok: true, orderKey: expect.stringMatching(/^0x[0-9a-f]{64}$/) });

  await openCrossSwap(page);
  await expect(cover).toHaveText(
    'If you go offline, your watchtower carries the hub’s proof to Tron, so the filled part still pays you there.',
  );
  await order.scrollIntoViewIfNeeded();
  await page.screenshot({ path: info.outputPath('cross-order-covered.png') });
  expect(errors).toEqual([]);
});
