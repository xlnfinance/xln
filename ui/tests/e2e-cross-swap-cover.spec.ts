import { expect, test, type Page } from '@playwright/test';
import { buildTowerRequestUrl } from '../../core/node/storage/recovery/discovery/tower-http';
import { waitForOpeningHub } from './cross-account';
import { enterStack, fundFromHub, reopenStack } from './stack';
import { requestTowerRestore, saveTowerRestore } from './tower-restore';

const USDT = 3;

async function openCrossSwap(page: Page) {
  await page.getByTestId('nav-home').locator('visible=true').first().click();
  await page.getByTestId('home-swap').click();
  await page.getByRole('button', { name: 'Across networks', exact: true }).click();
}

test('a waiting cross-network order is covered only after the user adds a watchtower', { tag: '@functional' }, async ({ page, browser }, info) => {
  test.setTimeout(90_000);
  const tower = process.env['UI_E2E_TOWER_URL'];
  if (!tower) throw new Error('UI_E2E_TOWER_URL_REQUIRED');
  const errors: string[] = [];
  page.on('pageerror', error => errors.push(error.message));
  const wallet = await enterStack(page);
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

  await expect(page.getByTestId('sovereignty-watchtower')).toHaveAttribute('data-covered', 'yes', { timeout: 20_000 });
  await openCrossSwap(page);
  await expect(cover).toHaveText(
    'Watchtower accepted the proof relay to Tron. Delivery is not guaranteed.',
  );
  await order.scrollIntoViewIfNeeded();
  await page.screenshot({ path: info.outputPath('cross-order-covered.png') });
  await page.getByTestId('nav-home').locator('visible=true').first().click();
  await page.getByTestId('home-sovereignty').click();
  await page.getByTestId('watchtower-remove').click();
  await openCrossSwap(page);
  await expect(order).toHaveCount(1);
  await expect(cover).toHaveCount(0);
  const id = await order.getAttribute('data-order-id');
  if (!id) throw new Error('Missing open order id');
  const terms = await order.locator('.t.num').innerText();
  await expect(order).toContainText('nothing filled yet');
  await page.close();

  // Removing the tower stops new uploads. The last acknowledged backup still holds the open order.
  const target = await browser.newContext();
  try {
    const restored = await target.newPage();
    restored.on('pageerror', error => errors.push(error.message));
    await restored.goto('/');
    await requestTowerRestore(restored, wallet.phrase, tower);
    await saveTowerRestore(restored);
    const checkOrder = async () => {
      await openCrossSwap(restored);
      const row = restored.getByTestId('cross-order-row');
      await expect(row).toHaveCount(1);
      await expect(row).toHaveAttribute('data-order-id', id);
      await expect(row.locator('.t.num')).toHaveText(terms);
      await expect(row).toContainText('nothing filled yet');
    };
    await checkOrder();
    await restored.reload();
    await reopenStack(restored, wallet);
    await checkOrder();
  } finally {
    await target.close();
  }
  expect(errors).toEqual([]);
});
