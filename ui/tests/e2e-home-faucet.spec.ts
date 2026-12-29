import { fileURLToPath } from 'node:url';
import { expect, flowStep, test } from './test';
import { enterStack, readWalletCheckpoint, reopenStack } from './stack';

test(
  'one Home click receives 100 USDC without leaving Home; funds survive reload',
  { tag: '@functional' },
  async ({ page }) => {
    test.setTimeout(60_000);
    const wallet = await enterStack(page);
    await flowStep('Wait until the new wallet is idle.');
    // Wait for onboarding, initial jurisdiction history, and empty mempools before capturing idle baseline.
    await expect(page.getByTestId('home-faucet')).toBeEnabled({ timeout: 20_000 });
    await expect
      .poll(
        () =>
          page.evaluate(() => {
            const env = (window as Window & {
              __xln?: { env(): import('../../core/node/api/public/runtime-module').RuntimeReplica };
            }).__xln?.env();
            if (!env || env.state.eReplicas.size === 0) return false;
            if ((env.runtimeMempool?.entityInputs.length ?? 0) !== 0) return false;
            if ((env.runtimeMempool?.runtimeTxs.length ?? 0) !== 0) return false;
            return [...env.state.eReplicas.values()].every(
              r =>
                Boolean(r.jHistory) &&
                r.mempool.length === 0 &&
                [...r.state.accounts.values()].every(a => !a.pendingFrame && a.mempool.length === 0),
            );
          }),
        { timeout: 20_000, intervals: [100, 250, 500] },
      )
      .toBe(true);
    const baseline = await page.evaluate(() => {
      const env = (window as Window & { __xln: {
        env(): import('../../core/node/api/public/runtime-module').RuntimeReplica;
      } }).__xln.env();
      return { height: env.state.height, histories: [...env.state.eReplicas.values()].map(replica => {
        if (!replica.jHistory) throw new Error(`Idle baseline has no J history: ${replica.entityId}`);
        return { entityId: replica.entityId, jurisdictionRef: replica.jHistory.jurisdictionRef,
          scannedThroughHeight: replica.jHistory.scannedThroughHeight, tipBlockHash: replica.jHistory.tipBlockHash };
      }) };
    });
    const idleBefore = await readWalletCheckpoint(page, baseline.height);
    // Intentional bounded idle-quiescence window: verify zero spurious frames
    // and that any committed observeJRange frames strictly advance J history.
    await page.waitForTimeout(3_000);
    const idleAfter = await readWalletCheckpoint(page);
    const idleFrames = idleAfter.frame.height - baseline.height;
    console.log(`IDLE: ${idleFrames} Runtime frames / 3 seconds`);
    const idleJournal = await page.evaluate(async ({ from, to }) => {
      const debug = (window as Window & { __xln: {
        env(): import('../../core/node/api/public/runtime-module').RuntimeReplica;
        xln(): Promise<import('../../core/node/api/public/runtime-module').XLNModule>;
      } }).__xln;
      const xln = await debug.xln();
      const frames = [];
      for (let height = from + 1; height <= to; height++) {
        const frame = await xln.readPersistedFrameJournal(debug.env(), height);
        if (!frame) throw new Error(`Idle WAL frame missing: ${height}`);
        if (frame.runtimeInput.entityInputs.length !== 0) throw new Error(`Idle Entity input at R${height}`);
        const observations = frame.runtimeInput.runtimeTxs.map(tx => {
          if (tx.type !== 'observeJRange') throw new Error(`Unexpected idle RuntimeTx: ${tx.type}`);
          return tx.data;
        });
        frames.push({ height, timestamp: frame.timestamp, observations });
      }
      return frames;
    }, { from: baseline.height, to: idleAfter.frame.height });
    await test.info().attach('idle-runtime-journal', { body: JSON.stringify({ baseline, frames: idleJournal }), contentType: 'application/json' });
    // Watchers persist every authenticated advance, including multiple polls
    // per chain. The invariant is nonredundant evidence, not a wall-clock cap.
    const tips = new Map(baseline.histories.map(history => [`${history.entityId}:${history.jurisdictionRef}`, history]));
    for (const frame of idleJournal) {
      expect(frame.observations.length).toBeGreaterThan(0);
      for (const observation of frame.observations) {
        const key = `${observation.entityId}:${observation.jurisdictionRef}`;
        const previous = tips.get(key);
        if (!previous) throw new Error(`Idle observation has no baseline: ${key}`);
        expect(observation.blocks).toEqual([]);
        expect(observation.scannedThroughHeight).toBeGreaterThan(previous.scannedThroughHeight);
        expect(observation.tipBlockHash).not.toBe(previous.tipBlockHash);
        tips.set(key, observation);
      }
    }
    expect(idleAfter.accounts).toEqual(idleBefore.accounts);
    await flowStep('Get 100 test USDC with one click.');
    await page.getByTestId('home-faucet').click();
    await expect(page.getByTestId('test-money-status')).toContainText('100 USDC received', { timeout: 30_000 });
    await expect(page).toHaveURL(/\/$/);
    await expect(page.getByTestId('token-net-USDC')).toContainText('100');
    await expect(page.getByText('liveness', { exact: true })).toHaveCount(0);
    await expect(page.getByText('proposeAccountsNow', { exact: true })).toHaveCount(0);
    const funded = await readWalletCheckpoint(page);
    await page.screenshot({ path: 'tests/test-results/home-funded.png', fullPage: true });
    await flowStep('Reload the page.');
    await page.reload();
    await reopenStack(page, wallet);
    await flowStep('Check that the money is still there.');
    await expect(page.getByTestId('token-net-USDC')).toContainText('100');
    const restored = await readWalletCheckpoint(page);
    expect(restored.accounts.map(a => a.balances)).toEqual(funded.accounts.map(a => a.balances));
    await flowStep('See this wallet live on the network table.');
    await page.getByTestId('nav-more').or(page.getByTestId('nav-graph3d')).locator('visible=true').first().click();
    if (!new URL(page.url()).pathname.endsWith('/graph3d')) await page.locator('a[href$="/graph3d"]:visible').first().click();
    await expect(page.getByTestId('network-caption')).toBeVisible({ timeout: 20_000 });
    await page.getByTestId('network-library').click();
    await page.getByTestId('recording-live').click();
    await page.getByRole('button', { name: 'Figures', exact: true, pressed: false }).click();
    await expect(page.getByTestId('network-inspector')).toContainText('100 USDC', { timeout: 20_000 });
    await expect(page.locator('[data-testid=network-canvas] canvas')).toHaveAttribute('data-still', 'true', { timeout: 20_000 });
    await expect(page.getByRole('alert')).toHaveCount(0);
    await page.screenshot({ path: 'tests/test-results/network-live.png' });
    await flowStep('Open a file from the live view, then switch to a public recording.');
    await page.getByTestId('network-library').click();
    const fromDisk = fileURLToPath(new URL('../../frontend/static/recordings/ahb.xln', import.meta.url));
    await page.getByTestId('network-view').locator('input[type=file]').setInputFiles(fromDisk);
    await expect(page.getByTestId('network-library')).toHaveText('Alice pays Bob through a hub');
    await expect(page).not.toHaveURL(/live=1/);
    await page.goBack();
    await expect(page).toHaveURL(/live=1/);
    await page.getByRole('button', { name: 'Figures', exact: true, pressed: false }).click();
    await expect(page.getByTestId('network-inspector')).toContainText('100 USDC', { timeout: 20_000 });
    await page.goForward();
    await expect(page.getByTestId('network-library')).toHaveText('Alice pays Bob through a hub');
    await page.getByTestId('network-library').click();
    await page.getByTestId('recording-bank-default').click();
    await expect(page).toHaveURL(/recording=bank-default/);
    await expect(page.locator('[data-testid=network-canvas] canvas')).toHaveAttribute('data-still', 'true', { timeout: 20_000 });
    await expect(page.getByRole('alert')).toHaveCount(0);
    await page.getByRole('button', { name: 'Back' }).click();
    await expect(page.getByTestId('token-net-USDC')).toContainText('100');
    await page.setViewportSize({ width: 390, height: 844 });
    await page.screenshot({ path: 'tests/test-results/home-mobile.png', fullPage: true });
  },
);

test('a live link waits for a wallet without loading an example', { tag: '@functional' }, async ({ page }) => {
  const recordings: string[] = [];
  page.on('request', request => {
    const path = new URL(request.url()).pathname;
    if (path.startsWith('/recordings/') && path.endsWith('.xln')) recordings.push(path);
  });
  await page.goto('./graph3d?live=1');
  await expect(page.getByTestId('network-view').getByRole('status')).toHaveText('Waiting for your wallet to connect…');
  await expect(page.getByTestId('network-library')).toHaveText('My wallet, live');
  await page.getByTestId('network-library').click();
  await expect(page.getByTestId('recording-ahb')).toBeVisible();
  expect(recordings).toEqual([]);
});

test('the recordings menu recovers after losing the network on a phone', { tag: '@functional' }, async ({ page, context }) => {
  await page.setViewportSize({ width: 390, height: 844 });
  await page.goto('./graph3d');
  await expect(page.getByTestId('network-caption')).toBeVisible({ timeout: 20_000 });
  await page.getByTestId('network-library').click();
  await page.getByTestId('drawn-bank-run').click();
  const back = page.getByTestId('graph3d-back');
  await expect(back).toBeVisible();

  await flowStep('Return to the recordings while offline.');
  await context.setOffline(true);
  try {
    await back.click();
    await expect(page.getByText('This recording could not be opened.')).toBeVisible();
    await page.getByTestId('network-library').click();
    await expect(page.getByRole('listbox')).toContainText('The public recordings are not available here.');
  } finally {
    await context.setOffline(false);
  }

  await flowStep('Reload the list and choose another recording over the file error.');
  const retry = page.getByRole('button', { name: 'Retry list' });
  await expect(retry).toBeVisible();
  await retry.click();
  await expect(page.getByRole('listbox').getByRole('alert')).toHaveCount(0);
  await page.getByTestId('recording-bank-default').click();
  await expect(page.getByTestId('network-library')).toHaveText('A bank fails');
  await expect(page.getByRole('alert')).toHaveCount(0);
});
