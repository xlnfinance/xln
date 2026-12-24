import { expect, flowStep, test } from './test';
import type { RuntimeAdapterViewFrame } from '../../core/node/api/public/runtime-module';
import type { RuntimeAdapter } from '../../core/node/api/runtime-adapter/types';
import { safeStringify } from '../../core/protocol/serialization';
import { Depository__factory } from '../../jurisdictions/typechain-types/factories/Depository.sol/Depository__factory';
import { privateChain } from './dispute-chain';
import { fundThroughAssets, openMove, readRoutes } from './move-wallet';
import { enterStack } from './stack';
import { openSection, signBatch } from './wallet-ui';

test(
  'reserve funding waits for a real block beyond the old server and browser deadlines',
  { tag: '@functional' },
  async ({ page, baseURL }, testInfo) => {
    test.setTimeout(90_000);
    const provider = privateChain(baseURL);
    const wallet = await enterStack(page);
    const address = await page.evaluate(async entityId => {
      const adapter = (window as Window & { __xln?: { adapter: () => RuntimeAdapter | null } }).__xln?.adapter();
      if (!adapter) throw new Error('RESERVE_FUNDING_RUNTIME_MISSING');
      const frame = await adapter.read<RuntimeAdapterViewFrame>('view-frame', { entityId });
      return frame.activeEntity?.core.config.jurisdiction?.depositoryAddress;
    }, wallet.entityId);
    if (!address) throw new Error('RESERVE_FUNDING_DEPOSITORY_MISSING');
    const contract = Depository__factory.connect(address, provider);
    let requests = 0;
    page.on('request', request => {
      if (new URL(request.url()).pathname === '/api/faucet/reserve' && request.method() === 'POST') requests++;
    });
    try {
      await flowStep('Open the faucet on the Assets screen.');
      await openSection(page, 'assets');
      await page.getByTestId('faucet-amount').fill('1');
      expect(await contract._reserves(wallet.entityId, 1)).toBe(0n);
      await provider.send('evm_setAutomine', [false]);
      await provider.send('evm_setIntervalMining', [0]);
      const response = page.waitForResponse(
        res => new URL(res.url()).pathname === '/api/faucet/reserve' && res.request().method() === 'POST',
        { timeout: 45_000 },
      );
      const submitted = page.waitForRequest(
        req => new URL(req.url()).pathname === '/api/faucet/reserve' && req.method() === 'POST',
      );
      await flowStep('Ask for 1 USDC while the chain makes no blocks for 22 seconds.');
      await page.getByTestId('faucet-reserve').click();
      await submitted;
      // No fabricated receipt or clock advance: the actual transaction cannot
      // be mined for 22 wall seconds (old API wait 10s, old browser wait 20s).
      await new Promise(resolve => setTimeout(resolve, 22_000));
      expect(await contract._reserves(wallet.entityId, 1)).toBe(0n);
      await provider.send('evm_setIntervalMining', [1]);
      const result = await response;
      const receipt: unknown = await result.json();
      expect(result.ok(), safeStringify(receipt)).toBe(true);
      expect(receipt).toMatchObject({ success: true, amount: '1', tokenId: 1 });
      await expect(page.getByTestId('faucet-reserve')).toBeEnabled({ timeout: 10_000 });
      expect(await contract._reserves(wallet.entityId, 1)).toBe(1_000_000n);
      expect(requests).toBe(1);
      await testInfo.attach('delayed-reserve-receipt', {
        body: safeStringify(receipt),
        contentType: 'application/json',
      });
    } finally {
      await provider.send('evm_setIntervalMining', [1]);
      provider.destroy();
    }
  },
);

test('a withdrawal is reviewed, added to the J-batch, signed there and keeps its transaction in Activity', { tag: '@functional' }, async ({ page, baseURL }) => {
  test.setTimeout(90_000);
  const provider = privateChain(baseURL);
  try {
    await enterStack(page);
    await fundThroughAssets(page, 'reserve', expect);
    const recipient = '0x00000000000000000000000000000000000a11ce';
    await flowStep('Try to send to an entity ID that nobody has seen: a review comes first.');
    const stranger = `0x${'4e'.repeat(32)}`;
    await openMove(page, 'reserve', 'reserve');
    await page.getByTestId('move-amount').fill('10');
    await page.getByTestId('move-recipient-summary').click();
    await page.getByTestId('move-recipient-entity').fill(stranger);
    await page.getByTestId('move-draft').click();
    const transfer = page.getByTestId('withdraw-review');
    await expect(transfer).toContainText(stranger);
    await expect(transfer.getByTestId('unknown-entity')).toBeVisible();
    await expect(transfer).toContainText('This cannot be undone.');
    expect((await readRoutes(page)).reserve).toBe('100000000');
    expect((await readRoutes(page)).batch).toEqual({ draftOperations: 0, sent: false });
    await page.keyboard.press('Escape');
    await expect(transfer).toBeHidden();
    await openMove(page, 'reserve', 'external');
    await page.getByTestId('move-amount').fill('10');
    await page.getByTestId('move-external-recipient').fill(recipient);
    await page.getByTestId('move-draft').click();
    const review = page.getByTestId('withdraw-review');
    await expect(review).toContainText('10.00 USDC');
    await expect(review).toContainText(recipient);
    await expect(review).toContainText('This cannot be undone.');
    expect((await readRoutes(page, recipient)).foreign).toBe('0');
    await flowStep('Add it to the J-batch: nothing leaves before the signature there.');
    await page.getByTestId('withdraw-confirm').click();
    await expect(page.getByTestId('pending-batch')).toContainText(recipient);
    await expect(page.getByTestId('gas-total')).toContainText('ETH');
    expect((await readRoutes(page, recipient)).foreign).toBe('0');
    await signBatch(page);
    await expect.poll(async () => (await readRoutes(page, recipient)).foreign, { timeout: 20_000 }).toBe('10000000');
    await expect(page.getByTestId('batch-confirmed')).toBeVisible({ timeout: 20_000 });
    await flowStep('Find the withdrawal and its transaction in Activity.');
    await page.getByTestId('nav-activity').locator('visible=true').first().click();
    const row = page.getByTestId('activity-row').filter({ hasText: 'Withdrew' });
    await expect(row).toHaveCount(1);
    await row.click();
    const shown = page.locator('.kv').filter({ hasText: 'Transaction' }).locator('[title^="0x"]');
    await expect(shown).toBeVisible({ timeout: 20_000 });
    const mined = await provider.getTransactionReceipt((await shown.getAttribute('title'))!.slice(0, 66));
    expect(mined?.status).toBe(1);
  } finally { provider.destroy(); }
});

test('a transfer to another address shows its transaction before the chain confirms it', { tag: '@functional' }, async ({ page, baseURL }) => {
  test.setTimeout(90_000);
  const provider = privateChain(baseURL);
  try {
    await enterStack(page);
    await fundThroughAssets(page, 'erc20', expect);
    const recipient = '0x00000000000000000000000000000000000b0b5e';
    await openMove(page, 'external', 'external');
    await page.getByTestId('move-amount').fill('10');
    await page.getByTestId('move-external-recipient').fill(recipient);
    await page.getByTestId('move-now').click();
    await provider.send('evm_setAutomine', [false]);
    await provider.send('evm_setIntervalMining', [0]);
    await flowStep('Send 10 USDC while the chain makes no blocks.');
    await page.getByTestId('withdraw-confirm').click();
    const receipt = page.getByTestId('withdraw-receipt');
    const shown = receipt.locator('.kv').filter({ hasText: 'Transaction' }).locator('[title^="0x"]');
    await expect(shown).toBeVisible({ timeout: 20_000 });
    await expect(receipt).toContainText('Do not send it again');
    const txHash = (await shown.getAttribute('title'))!.slice(0, 66);
    expect(await provider.getTransactionReceipt(txHash)).toBeNull();
    await flowStep('Let the chain confirm it.');
    await provider.send('evm_setIntervalMining', [1]);
    await expect(receipt).toContainText('Sent from your address · done', { timeout: 20_000 });
    expect((await provider.getTransactionReceipt(txHash))?.status).toBe(1);
    expect((await readRoutes(page, recipient)).foreign).toBe('10000000');
    await flowStep('Find the transfer in Activity.');
    await page.getByTestId('withdraw-done').click();
    await page.getByTestId('nav-activity').locator('visible=true').first().click();
    await expect(page.getByTestId('activity-row').filter({ hasText: 'Sent from your address' })).toHaveCount(1);
  } finally {
    await provider.send('evm_setIntervalMining', [1]);
    provider.destroy();
  }
});
