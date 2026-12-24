import { flowStep } from '../../utils/flow/recorder.mts';
import { expect, test, type Page } from '../../global-setup.mts';
import { ensureE2EBaseline } from '../../utils/e2e-baseline';
import { connectBookAccounts } from '../../utils/browser/swap-book-switch';
import { executeBookFill } from '../../utils/browser/swap-book-fill';
import { openHubWallet, reopenHubWallet } from '../../utils/bridge/three-hub-wallet';
import { readAccount, readOrders, expectDeliveryDrained } from '../../../ui/tests/swap-evidence';
import { safeStringify } from '../../../core/protocol/serialization';

async function fundSelectedAccount(page: Page, id: string) {
  await page.getByTestId('nav-manage').locator('visible=true').first().click();
  await page.getByTestId('manage-assets').click();
  await page.getByTestId('faucet-hub').selectOption(id);
  await page.getByTestId('faucet-amount').fill('25');
  await expect(page.getByTestId('faucet-offchain')).toBeEnabled();
  await page.getByTestId('faucet-offchain').click();
  await expect(page.getByTestId('faucet-status')).toContainText('Payment requested.');
  await page.getByTestId('nav-home').locator('visible=true').first().click();
  await expect.poll(async () => (await readAccount(page, id)).usdc, { timeout: 30_000 }).toBe('25000000');
}

async function snapshot(page: Page, id: string) {
  const { usdc, weth, holds, offers, pending, mempool } = await readAccount(page, id);
  expect({ offers, pending, mempool }).toEqual({ offers: 0, pending: false, mempool: 0 });
  for (const hold of holds) expect(hold).toMatchObject({ incoming: '0', outgoing: '0' });
  const { items } = await readOrders(page, id);
  return { usdc, weth, items };
}

test(
  'one wallet fills the H1 H2 and H3 books independently and restores all executions',
  { tag: '@functional' },
  async ({ page }, info) => {
    test.setTimeout(300_000);
    await ensureE2EBaseline(page, { requireHubMesh: true, requireMarketMaker: true, minHubCount: 3 });
    const identity = await openHubWallet(page, 'three-book-trader', { manualCollateral: true });
    await flowStep('Open Accounts with three hubs.');
    const hubs = await connectBookAccounts(page);
    expect(new Set(hubs.map(h => h.id)).size).toBe(3);
    await flowStep('Get test money in each.');
    for (const hub of hubs.slice(1)) await fundSelectedAccount(page, hub.id);
    await expectDeliveryDrained(page, expect);
    const before = await Promise.all(hubs.map(h => snapshot(page, h.id)));
    expect(before.map(row => row.usdc)).toEqual(['100000000', '25000000', '25000000']);
    for (const row of before) expect(row).toMatchObject({ weth: '0', items: [] });
    const expected = [...before];
    for (const [index, hub] of hubs.entries()) {
      const fill = await executeBookFill(page, info, identity.entityId, hub.id, 'ask', hub.name);
      expect(fill.debit).toBeGreaterThan(0n);
      expect(fill.received).toBeGreaterThan(0n);
      expect(fill.orders.items).toHaveLength(1);
      expected[index] = {
        usdc: String(BigInt(before[index]!.usdc) - fill.debit),
        weth: String(fill.received),
        items: fill.orders.items,
      };
      expect(
        await Promise.all(hubs.map(h => snapshot(page, h.id))),
        hub.name + ' changes only its own account',
      ).toEqual(expected);
      await page.getByTestId('nav-home').locator('visible=true').first().click();
    }
    await reopenHubWallet(page, identity, 3);
    await expectDeliveryDrained(page, expect);
    const restored = await Promise.all(hubs.map(h => snapshot(page, h.id)));
    expect(restored).toEqual(expected);
    await info.attach('three-book-signed-fills', {
      body: safeStringify({ hubs, before, restored }),
      contentType: 'application/json',
    });
  },
);
