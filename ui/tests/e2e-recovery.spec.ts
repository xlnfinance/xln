import { expect, flowStep, test } from './test';
import { walletNetworks } from './hub-outage';
import { enterStack, readWalletCheckpoint, reopenStack } from './stack';

test(
  'same wallet restores its original Runtime and Account heads after reload without funding',
  { tag: '@functional' },
  async ({ page }) => {
    test.setTimeout(60_000);
    const errors: string[] = [];
    page.on('pageerror', error => errors.push(error.message));
    page.on('console', message => {
      if (message.type() === 'error') console.log(`BROWSER_ERROR: ${message.text()}`);
    });
    const wallet = await enterStack(page);
    await expect
      .poll(
        async () => {
          const value = await readWalletCheckpoint(page);
          return (
            value.latestHeight >= 2 &&
            value.accounts.length > 0 &&
            value.accounts.every(account => !account.pending && account.mempool === 0)
          );
        },
        { timeout: 15_000 },
      )
      .toBe(true);
    const before = await readWalletCheckpoint(page);
    const rendered = await page.getByTestId('home-total').innerText();
    console.log(
      `RECOVERY_BEFORE runtime=${before.runtimeId} entity=${before.entityId} height=${before.frame.height} root=${before.frame.postStateHash}`,
    );
    await flowStep('Reload the page.');
    await page.reload({ waitUntil: 'domcontentloaded' });
    await reopenStack(page, wallet);
    await flowStep('Compare every Account with its state before the reload.');
    const restored = await readWalletCheckpoint(page, before.frame.height);
    expect(restored.latestHeight).toBeGreaterThanOrEqual(before.latestHeight);
    expect(restored.frame).toEqual(before.frame);
    expect(restored.accounts).toEqual(before.accounts);
    const current = await readWalletCheckpoint(page);
    expect(
      current.accounts.map(account => ({
        leftEntity: account.leftEntity,
        rightEntity: account.rightEntity,
        balances: account.balances,
      })),
    ).toEqual(
      before.accounts.map(account => ({
        leftEntity: account.leftEntity,
        rightEntity: account.rightEntity,
        balances: account.balances,
      })),
    );
    await expect(page.getByTestId('home-total')).toHaveText(rendered);
    expect(errors).toEqual([]);
    console.log(
      `RECOVERY_RESTORED runtime=${restored.runtimeId} entity=${restored.entityId} originalHeight=${restored.frame.height} currentHeight=${restored.latestHeight}`,
    );
  },
);

test(
  'one dead network waits alone after a reload and opens by itself once its node answers',
  { tag: '@functional' },
  async ({ page }) => {
    test.setTimeout(180_000);
    const wallet = await enterStack(page);
    await expect(page.getByTestId('home-faucet')).toBeEnabled({ timeout: 30_000 });
    const [home, other] = (await walletNetworks(page)) ?? [];
    const rpc = other?.rpcs?.[0];
    if (!home || !other || !rpc) throw new Error('RECOVERY_SECOND_NETWORK_MISSING');
    const { pathname } = new URL(rpc, page.url());
    const isDeadNode = (url: URL) => url.pathname === pathname;
    await flowStep(`Reload the page while the ${other.name} node is down.`);
    await page.route(isDeadNode, route => route.abort());
    await page.reload({ waitUntil: 'domcontentloaded' });
    await reopenStack(page, wallet);
    const silent = page.locator('[data-testid="chain-sync"][data-state="silent"]');
    await expect(silent).toContainText(`The ${other.name} node gives no usable answer`, { timeout: 60_000 });
    await flowStep(`${home.name} works meanwhile: get 100 test USDC.`);
    await expect(page.getByTestId('home-faucet')).toBeEnabled({ timeout: 30_000 });
    await page.getByTestId('home-faucet').click();
    await expect(page.getByTestId('test-money-status')).toHaveText('100 USDC received', { timeout: 30_000 });
    await expect(silent).toHaveCount(1);
    await flowStep(`The ${other.name} node is back: its network opens without a click.`);
    await page.unroute(isDeadNode);
    await expect(page.getByTestId('chain-sync')).toHaveCount(0, { timeout: 60_000 });
  },
);
