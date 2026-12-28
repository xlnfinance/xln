import { fileURLToPath } from 'node:url';
import { expect, flowStep, test as base, type Page } from './test';
import { deriveRuntimeRecoveryLookupKey } from '../../core/node/storage/recovery/bundle/crypto';
import { startWatchtower, stopWatchtower } from '../../tests/utils/tour/watchtower-daemon';
import { enterStack, fundFromHub, readWalletCheckpoint } from './stack';

/** Only the isolated runner leases a port. A configured or shared tower belongs to the stand. */
const test = base.extend<{ towerUrl: string }>({
  towerUrl: async ({}, use) => {
    const configured = process.env['UI_E2E_TOWER_URL'];
    if (configured || !process.env['E2E_WATCHTOWER_PORT']) {
      await use(configured || 'http://127.0.0.1:9100');
      return;
    }

    const child = await startWatchtower(fileURLToPath(new URL('../../', import.meta.url)));
    try {
      await use(child.baseUrl);
    } finally {
      await stopWatchtower(child);
    }
  },
});

/** The tower's own answer, asked from outside the browser: it must hold a bundle under our blind lookup key. */
async function towerHolds(towerUrl: string, lookupKey: string): Promise<{ available: boolean; height: number; storedBytes: number }> {
  const response = await fetch(`${towerUrl}/api/recovery/discover`, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ lookupKey }),
  });
  const payload = (await response.json()) as {
    ok?: boolean;
    available?: boolean;
    latestReceipt?: { height?: number; storedBytes?: number };
  };
  if (!response.ok || payload.ok !== true) throw new Error(`TOWER_DISCOVER_FAILED:${response.status}`);
  return {
    available: payload.available === true,
    height: Number(payload.latestReceipt?.height ?? 0),
    storedBytes: Number(payload.latestReceipt?.storedBytes ?? 0),
  };
}

/** Its two buttons stand in one row of their own size and keep off the sentence beside or above them. */
async function expectBackupNoticeInOrder(page: Page): Promise<void> {
  const notice = page.getByTestId('backup-notice');
  const boxOf = async (part: ReturnType<Page['locator']>) => {
    const box = await part.boundingBox();
    if (!box) throw new Error('BACKUP_NOTICE_PART_NOT_SHOWN');
    return box;
  };
  const buttons = notice.locator('button.btn');
  await expect(buttons).toHaveCount(2);
  const [frame, words, first, second] = await Promise.all(
    [notice, notice.locator('strong').locator('..'), buttons.first(), buttons.last()].map(boxOf),
  );
  expect([second!.y, second!.height], 'the buttons share one row').toEqual([first!.y, first!.height]);
  expect(second!.x, 'the buttons do not touch').toBeGreaterThanOrEqual(first!.x + first!.width + 8);
  expect(second!.x + second!.width, 'the buttons stay inside the notice').toBeLessThanOrEqual(frame!.x + frame!.width);
  const beside = first!.x - (words!.x + words!.width);
  const below = first!.y - (words!.y + words!.height);
  expect(Math.max(beside, below), 'the sentence keeps its distance from the buttons').toBeGreaterThanOrEqual(12);
}

const NOT_BACKED_UP = 'Not backed up: your balance is on this device only';

test(
  'shows signed Account protection and tower receipts, then opens Desk and Pay through the palette',
  { tag: '@functional' },
  async ({ page, towerUrl }, testInfo) => {
    test.setTimeout(90_000);
    const pageErrors: string[] = [];
    page.on('pageerror', error => pageErrors.push(error.message));
    const wallet = await enterStack(page);
    const fundingResponse = page.waitForResponse(
      response => new URL(response.url()).pathname === '/api/faucet/offchain' && response.request().method() === 'POST',
    );
    await Promise.all([
      fundFromHub(page, '100'),
      fundingResponse.then(async response => expect(response.ok(), await response.text()).toBe(true)),
    ]);
    await expect(page.getByTestId('token-net-USDC')).toHaveText('100.00');
    await flowStep('Switch to Pro mode.');
    await page.getByTestId('mode-pro').click();
    await expect(page.getByTestId('home-risk')).toContainText('$100.00');
    await expect
      .poll(
        async () =>
          (await readWalletCheckpoint(page)).accounts.every(account => !account.pending && account.mempool === 0),
        { timeout: 15_000 },
      )
      .toBe(true);
    const before = await readWalletCheckpoint(page);
    expect(before.accounts.length).toBeGreaterThan(0);

    await flowStep('Open the protection screen: nobody watches yet.');
    await page.getByTestId('home-sovereignty').click();
    await expect(page.getByTestId('sovereignty-hero')).toBeVisible();
    await expect(page.getByTestId('sovereignty-risk')).toContainText('$100.00');
    await expect(page.getByTestId('sovereignty-ledger')).toContainText('Accounts that both sides signed');
    // File export, exact restore and unilateral exit are covered by e2e-file-restore.
    await page.screenshot({ path: testInfo.outputPath('sovereignty-funded.png'), fullPage: true });

    // The watchtower the tour promises: nobody is watching until the person names a tower,
    // and "protecting you" is the tower's own answer, not a saved preference.
    const lookupKey = deriveRuntimeRecoveryLookupKey(wallet.runtimeId, wallet.phrase);
    expect(await towerHolds(towerUrl, lookupKey), 'a fresh wallet is not backed up anywhere').toMatchObject({ available: false });
    await expect(page.getByTestId('sovereignty-watchtower')).toHaveAttribute('data-covered', 'no');
    await expect(page.getByTestId('watchtower-state')).toHaveText(NOT_BACKED_UP);
    await expect(page.getByTestId('watchtower-coverage-lastresort')).toContainText(
      'No tower protects an account yet',
    );
    const usual = page.viewportSize();
    if (!usual) throw new Error('VIEWPORT_MISSING');
    for (const size of [{ width: 1440, height: 900 }, { width: 390, height: 844 }]) {
      await page.setViewportSize(size);
      await expectBackupNoticeInOrder(page);
    }
    await page.setViewportSize(usual);
    await flowStep('Add a tower.');
    await page.getByTestId('watchtower-url').fill(towerUrl);
    await page.getByTestId('watchtower-add').click();
    await expect(page.getByTestId('sovereignty-watchtower')).toHaveAttribute('data-covered', 'yes', {
      timeout: 30_000,
    });
    await expect(page.getByTestId('watchtower-row')).toHaveCount(1);
    await expect(page.getByTestId('watchtower-row')).toContainText('keeps your state #');
    await expect(page.getByTestId('watchtower-state')).toHaveText(/^Backed up .+ · Watchtower$/);
    const stored = await towerHolds(towerUrl, lookupKey);
    expect(stored.available, 'the tower now holds this wallet under its blind lookup key').toBe(true);
    expect(stored.height).toBeGreaterThanOrEqual(before.frame.height);
    expect(stored.storedBytes).toBeGreaterThan(0);
    await expect(page.getByTestId('watchtower-coverage-backup')).toContainText(
      `#${stored.height.toLocaleString('en-US')}`,
    );
    await expect(page.getByTestId('watchtower-coverage-accounts')).toContainText(String(before.accounts.length));
    console.log(`WATCHTOWER_BACKUP tower=${towerUrl} height=${stored.height} storedBytes=${stored.storedBytes}`);
    const appointmentResponse = page.waitForResponse(
      response =>
        response.request().method() === 'PUT' &&
        response.url().includes('watchtower-proxy') &&
        response.request().postDataJSON()?.towerMode === 'delayed_last_resort',
    );
    await flowStep('Appoint the tower to answer disputes.');
    await page.getByTestId('protection-appoint').click();
    const accepted = await appointmentResponse;
    expect(accepted.ok()).toBe(true);
    const { receipt } = await accepted.json();
    expect(receipt.towerMode).toBe('delayed_last_resort');
    expect(receipt.appointmentSequence).toBeGreaterThan(0);
    expect(receipt.expiresAt).toBeGreaterThan(Date.now());
    await expect(page.getByTestId('protection-state')).toContainText('Accounts that a tower protects:');
    await page.getByTestId('watchtower-coverage-lastresort').locator('summary').first().click();
    await expect(page.getByTestId('watchtower-coverage-lastresort')).toContainText('Proof hash');
    await testInfo.attach('tower-protection-receipt', {
      body: JSON.stringify(receipt),
      contentType: 'application/json',
    });

    await flowStep('Remove the tower.');
    await page.getByTestId('watchtower-remove').click();
    await expect(page.getByTestId('watchtower-row')).toHaveCount(0);
    await expect(page.getByTestId('watchtower-state')).toHaveText(NOT_BACKED_UP);
    await expect(page.getByTestId('watchtower-mode-local')).toHaveClass(/active/);

    await flowStep('Switch to Desk.');
    await page.getByRole('link', { name: 'Settings' }).first().click();
    await page.getByTestId('settings-appearance-tab').click();
    await page.getByTestId('density-desk').click();
    await page.getByRole('link', { name: 'Home' }).first().click();
    await expect(page.getByTestId('desk')).toBeVisible();
    await expect(page.getByTestId('desk-table').locator('tbody tr')).not.toHaveCount(0);
    await expect(page.getByTestId('desk-net')).toContainText('$100.00');
    await flowStep('Open Pay from the command palette.');
    const opener = page.getByRole('link', { name: 'Home' }).first();
    await opener.focus();
    const shortcut = process.platform === 'darwin' ? 'Meta+k' : 'Control+k';
    await page.keyboard.press(shortcut);
    const palette = page.getByTestId('palette');
    const search = palette.getByRole('combobox');
    await expect(search).toBeFocused();
    const active = palette.getByRole('option', { selected: true });
    const commands = await palette.getByRole('option').allTextContents();
    const settings = commands.findIndex(title => title.startsWith('Settings'));
    expect(commands.at(settings - 1)).toContain('Jurisdictions');
    expect(settings).toBeGreaterThan(0);
    for (const direction of ['ArrowDown', 'ArrowUp']) {
      for (let i = 0; i < settings; i++) await search.press(direction);
      await expect(active).toBeInViewport({ ratio: 1 });
      await expect(active).toContainText(direction === 'ArrowDown' ? 'Settings' : 'Pay');
      await expect(search).toHaveAttribute('aria-activedescendant', (await active.getAttribute('id'))!);
    }
    await search.fill('no-such-command');
    await expect(search).not.toHaveAttribute('aria-activedescendant');
    await search.press('Escape');
    await expect(opener).toBeFocused();
    await page.keyboard.press(shortcut);
    await search.fill('pay');
    await page.keyboard.press('Enter');
    await expect(page).toHaveURL(/\/pay/);
    await flowStep('Return to the usual look.');
    await page.getByRole('link', { name: 'Settings' }).first().click();
    await page.getByTestId('settings-appearance-tab').click();
    await page.getByTestId('density-comfort').click();
    expect(pageErrors).toEqual([]);
  },
);
