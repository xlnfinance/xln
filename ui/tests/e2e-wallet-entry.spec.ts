import { readFile } from 'node:fs/promises';
import { expect, test, type Page } from '@playwright/test';
import { HDNodeWallet } from 'ethers';

const PASSPHRASE = 'Disposable wallet entry E2E 2026!';
const NOT_BACKED_UP = 'Not backed up: your balance is on this device only';
const RAW_CODE = /[A-Z]{3,}_[A-Z]{3,}|0x[0-9a-f]{40}|HTTP \d{3}|\{"/;

const open = (page: Page, tab: 'home' | 'settings') =>
  page.getByTestId(`nav-${tab}`).locator('visible=true').first().click();

async function createWallet(page: Page): Promise<void> {
  await expect(page.locator('.gate-primary')).toHaveAccessibleName('Open test wallet');
  await page.getByRole('button', { name: 'Create a wallet with a passphrase' }).click();
  const level = page.getByTestId('create-level');
  await expect(level).toContainText('Security level · Quick');
  await expect(level).toContainText(/about \d/, { timeout: 20_000 });
  const create = page.getByRole('button', { name: 'Create wallet', exact: true });
  await page.getByLabel('Name', { exact: true }).fill('entry wallet');
  await expect(page.getByLabel('Repeat passphrase')).toHaveCount(0);
  await expect(create).toBeDisabled();
  await page.getByLabel('Passphrase', { exact: true }).fill(PASSPHRASE);
  await expect(create).toBeEnabled();
  // Cancelling before the first progress update must also stop the derivation.
  await create.click();
  await page.getByTestId('gate-busy').getByRole('button', { name: 'Cancel' }).click();
  await expect(create).toBeEnabled();
  await expect(page.getByText('Cancelled. You can retry or switch wallets.')).toHaveCount(0);
  await page.getByTestId('create-advanced').locator('summary').click();
  await page.getByLabel('Exact shards', { exact: true }).fill('1');
  await expect(page.getByTestId('create-wallet')).toContainText('Do not put money in this wallet');
  await create.click();
  await expect(page.getByTestId('home-total')).toBeVisible({ timeout: 30_000 });
}

test('a testnet schema change discards the old demo once even with identical contracts', { tag: '@functional' }, async ({ page }) => {
  await page.goto('/?gate=1');
  const online = () => expect(page.getByTestId('gate-stack')).toHaveAttribute('data-state', 'online', { timeout: 15_000 });
  await online();
  const schema = await page.evaluate(() => {
    const saved = localStorage.getItem('xln-testnet-storage-schema');
    localStorage.setItem('xln-testnet-storage-schema', '7');
    localStorage.setItem('xln-ui-design', JSON.stringify({ accent: 'brass' }));
    localStorage.setItem('xln-ui-vaults', JSON.stringify([{ id: 'old', name: 'Old demo', kind: 'test', createdAt: 1 }]));
    localStorage.setItem('xln-ui-active-vault', 'old');
    return saved;
  });
  expect(Number(schema)).toBeGreaterThan(7);
  await page.reload();
  // The cleanup reloads the page. Read storage only once the new document is online.
  await online();
  expect(await page.evaluate(() => localStorage.getItem('xln-testnet-storage-schema'))).toBe(schema);
  await expect(page.locator('html')).toHaveAttribute('data-accent', 'mono');
  await expect(page.getByRole('button', { name: 'Continue' })).toHaveCount(0);
  expect(await page.evaluate(() => localStorage.getItem('xln-ui-vaults'))).toBeNull();
  await page.evaluate(() => localStorage.setItem('xln-ui-density', 'compact'));
  await page.reload();
  await online();
  expect(await page.evaluate(() => localStorage.getItem('xln-ui-density'))).toBe('compact');
});

test('one click starts the new testnet without a confirmation or a second reset', { tag: '@functional' }, async ({ page }) => {
  const dialogs: string[] = [];
  page.on('dialog', async dialog => { dialogs.push(dialog.message()); await dialog.dismiss(); });
  await page.goto('/');
  const online = () => expect(page.getByTestId('gate-stack')).toHaveAttribute('data-state', 'online', { timeout: 15_000 });
  await online();
  await page.getByTestId('gate-learn').click();
  await expect(page.getByTestId('home-total')).toBeVisible({ timeout: 30_000 });
  const vault = await page.evaluate(() => {
    localStorage.setItem('xln-deploy-version', 'v1-6eb6741a11d6');
    localStorage.removeItem('xln-deploy-ephemeral');
    localStorage.setItem('xln-time-state', 'retired');
    localStorage.setItem('xln-ui-design', JSON.stringify({ accent: 'brass' }));
    localStorage.setItem('xln-ui-density', 'compact');
    return localStorage.getItem('xln-ui-active-vault');
  });
  expect(vault).toBeTruthy();
  await page.goto('/?gate=1');
  const reset = page.getByRole('button', { name: 'Reset testnet' });
  await expect(reset).toBeVisible();
  await expect(page.locator('.ledger-cover, .ledger-engraving, .gate-mark, input')).toHaveCount(0);
  await expect(page.locator('body')).not.toContainText(/DELETE XLN DATA|DEPLOY_VERSION/);
  await reset.click();
  await online();
  expect(await page.evaluate(() => localStorage.getItem('xln-time-state'))).toBeNull();
  await expect(page.locator('html')).toHaveAttribute('data-accent', 'mono');
  expect(await page.evaluate(() => localStorage.getItem('xln-ui-active-vault'))).toBeNull();
  await page.goto('/');
  await online();
  await expect(page.getByRole('button', { name: 'Continue' })).toHaveCount(0);
  await page.getByText('Saved wallets', { exact: false }).click();
  await page.locator('.gate-wallet-row').first().click();
  await expect(page.getByTestId('home-total')).toBeVisible({ timeout: 30_000 });
  expect(await page.evaluate(() => localStorage.getItem('xln-ui-active-vault'))).toBe(vault);
  expect(await page.evaluate(() => Object.keys(localStorage).some(key => key.startsWith('xln-first-testnet-open:')))).toBe(false);
  expect(dialogs).toEqual([]);
});

test('a new wallet shows its level, its missing backup and its own passphrase', { tag: '@functional' }, async ({ page }) => {
  test.setTimeout(90_000);
  await page.goto('/');
  await expect(page.getByTestId('gate-stack')).toHaveAttribute('data-state', 'online', { timeout: 15_000 });
  await createWallet(page);
  await expect(page.getByRole('button', { name: NOT_BACKED_UP })).toBeVisible();
  await expect(page.getByTestId('mode-simple')).toHaveAttribute('aria-pressed', 'true');

  await open(page, 'settings');
  await expect(page.getByTestId('vault-level')).toContainText('1 shard');
  await expect(page.getByTestId('profile-publish')).toBeEnabled();
  await page.getByRole('button', { name: 'Reveal recovery phrase', exact: true }).click();
  await page.getByTestId('reveal-secret').fill('not the passphrase');
  await page.getByTestId('reveal-submit').click();
  await expect(page.getByRole('dialog').getByRole('alert')).toContainText('Incorrect passphrase');
  await expect(page.getByTestId('reveal-words')).toHaveCount(0);
  await page.getByTestId('reveal-secret').fill(PASSPHRASE);
  await page.getByTestId('reveal-submit').click();
  await expect(page.getByTestId('reveal-words')).toHaveText(/^(\w+ ){11,23}\w+$/);
  await page.keyboard.press('Escape');
  await page.getByTestId('settings-lock').click();
  await page.getByRole('button', { name: 'Continue', exact: true }).click();
  await expect(page.getByLabel('Passphrase', { exact: true })).toBeVisible();

  // Another wallet starts at its own Home, not on the page the first one left open.
  await page.reload();
  await expect(page).toHaveURL(/\/settings$/);
  await page.getByTestId('gate-learn').click();
  await expect(page.getByTestId('home-total')).toBeVisible({ timeout: 55_000 });
  await expect(page).toHaveURL(/\/$/);

  // Only a saved file or a tower receipt turns the one backup state.
  await page.getByRole('button', { name: NOT_BACKED_UP }).click();
  const download = page.waitForEvent('download');
  await page.getByTestId('evidence-export').click();
  const file = await download;
  const check = page.getByTestId('backup-check-file');
  await expect(page.getByTestId('backup-notice')).toContainText(NOT_BACKED_UP);
  const bytes = await readFile(await file.path());
  bytes[bytes.length - 1] ^= 1;
  await check.setInputFiles({ name: file.suggestedFilename(), mimeType: 'application/json', buffer: bytes });
  await expect(page.getByTestId('backup-notice').getByRole('alert')).toContainText('exact backup file');
  await expect(page.getByTestId('backup-notice')).toContainText(NOT_BACKED_UP);
  await check.setInputFiles(await file.path());
  await expect(page.getByTestId('backup-notice')).toContainText('Backed up just now · File');
  await open(page, 'settings');
  await expect(check).toHaveCount(0);
  await expect(page.getByTestId('settings-lock')).toHaveText('Close demo (no password)');
});

test('restoring from words says what is missing and keeps tower failures beside the address', { tag: '@functional' }, async ({ page }) => {
  await page.goto('/');
  await expect(page.getByTestId('gate-stack')).toHaveAttribute('data-state', 'online', { timeout: 15_000 });
  await page.getByRole('button', { name: /Restore a wallet/ }).click();
  await expect(page.getByTestId('restore-keys-only')).toContainText('These words restore your keys. Restoring balances also requires a backup');
  await page.locator('textarea').fill(HDNodeWallet.createRandom().mnemonic!.phrase);
  await page.getByTestId('restore-from-tower').check();
  await expect(page.getByTestId('restore-keys-only')).toHaveCount(0);
  const restore = page.getByRole('button', { name: 'Restore wallet', exact: true });
  for (const [address, sentence] of [
    ['not an address', 'A tower address starts with https://'],
    // Port 1 is closed: the tower does not answer.
    ['http://127.0.0.1:1', 'did not answer'],
  ] as const) {
    await page.getByTestId('restore-tower-url').fill(address);
    await restore.click();
    await expect(page.getByTestId('tower-error')).toContainText(sentence, { timeout: 15_000 });
    expect(await page.getByTestId('tower-error').innerText()).not.toMatch(RAW_CODE);
  }
  await expect(restore).toBeVisible();
});
