import { readFile } from 'node:fs/promises';
import { expect, flowStep, test, type Page } from './test';
import { completeWalletSetup } from './wallet-ui';
import { HDNodeWallet } from 'ethers';

const PASSPHRASE = 'Disposable wallet entry E2E 2026!';
const NOT_BACKED_UP = 'Not backed up: your balance is on this device only';
const RAW_CODE = /[A-Z]{3,}_[A-Z]{3,}|0x[0-9a-f]{40}|HTTP \d{3}|\{"/;

const open = (page: Page, tab: 'home' | 'settings') =>
  page.getByTestId(`nav-${tab}`).locator('visible=true').first().click();

async function createWallet(page: Page): Promise<void> {
  await expect(page.locator('.gate-primary')).toHaveAccessibleName('Open test wallet');
  await flowStep('Choose a name and a passphrase.');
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
  await flowStep('Start creating the wallet and cancel.');
  // Cancelling before the first progress update must also stop the derivation.
  await create.click();
  await completeWalletSetup(page);
  await page.getByTestId('gate-busy').getByRole('button', { name: 'Cancel' }).click();
  await expect(page.getByTestId('setup-accept')).toBeChecked();
  await expect(page.getByRole('alert')).toHaveCount(0);
  await flowStep('Go back to the name and the passphrase, and create the wallet with one shard.');
  await page.getByRole('button', { name: 'Back', exact: true }).click();
  await expect(create).toBeEnabled();
  await page.getByTestId('create-advanced').locator('summary').click();
  await page.getByLabel('Exact shards', { exact: true }).fill('1');
  await expect(page.getByTestId('create-wallet')).toContainText('Do not put money in this wallet');
  await create.click();
  await completeWalletSetup(page);
  await expect(page.getByTestId('home-total')).toBeVisible({ timeout: 30_000 });
}

test('a testnet schema change discards the old demo once even with identical contracts', { tag: '@functional' }, async ({ page }) => {
  await flowStep('Open the entry page.');
  await page.goto('/?gate=1');
  const online = () => expect(page.getByTestId('gate-stack')).toHaveAttribute('data-state', 'online', { timeout: 15_000 });
  await online();
  await flowStep('Leave data of an older testnet in this browser.');
  const schema = await page.evaluate(() => {
    const saved = localStorage.getItem('xln-testnet-storage-schema');
    localStorage.setItem('xln-testnet-storage-schema', '7');
    localStorage.setItem('xln-ui-design', JSON.stringify({ accent: 'brass' }));
    localStorage.setItem('xln-ui-vaults', JSON.stringify([{ id: 'old', name: 'Old demo', kind: 'test', createdAt: 1 }]));
    localStorage.setItem('xln-ui-active-vault', 'old');
    return saved;
  });
  expect(Number(schema)).toBeGreaterThan(7);
  await flowStep('Reload: the old demo is gone and the wallet starts clean.');
  await page.reload();
  // The cleanup reloads the page. Read storage only once the new document is online.
  await online();
  expect(await page.evaluate(() => localStorage.getItem('xln-testnet-storage-schema'))).toBe(schema);
  await expect(page.locator('html')).toHaveAttribute('data-accent', 'mono');
  await expect(page.getByRole('button', { name: 'Continue' })).toHaveCount(0);
  expect(await page.evaluate(() => localStorage.getItem('xln-ui-vaults'))).toBeNull();
  await flowStep('Change a setting and reload: it stays.');
  await page.evaluate(() => localStorage.setItem('xln-ui-density', 'compact'));
  await page.reload();
  await online();
  expect(await page.evaluate(() => localStorage.getItem('xln-ui-density'))).toBe('compact');
});

test('one click starts the new testnet without a confirmation or a second reset', { tag: '@functional' }, async ({ page }) => {
  const dialogs: string[] = [];
  page.on('dialog', async dialog => { dialogs.push(dialog.message()); await dialog.dismiss(); });
  await flowStep('Open the entry page.');
  await page.goto('/');
  const online = () => expect(page.getByTestId('gate-stack')).toHaveAttribute('data-state', 'online', { timeout: 15_000 });
  await online();
  await flowStep('Open a test wallet without a hub: the hubs of this stand do not forget their Accounts.');
  await page.getByTestId('gate-learn').click();
  await page.getByTestId('setup-name').fill('Kept wallet');
  await page.locator('[data-testid="setup-hub"]:checked').uncheck();
  await completeWalletSetup(page, { keepHubs: true });
  await expect(page.getByTestId('home-total')).toBeVisible({ timeout: 30_000 });
  await flowStep('Leave settings of a retired testnet in this browser.');
  const vault = await page.evaluate(() => {
    localStorage.setItem('xln-deploy-version', 'v1-6eb6741a11d6');
    localStorage.removeItem('xln-deploy-ephemeral');
    localStorage.setItem('xln-time-state', 'retired');
    localStorage.setItem('xln-ui-design', JSON.stringify({ accent: 'brass' }));
    localStorage.setItem('xln-ui-density', 'compact');
    return localStorage.getItem('xln-ui-active-vault');
  });
  expect(vault).toBeTruthy();
  await flowStep('Return to the entry page and reset the testnet.');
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
  await flowStep('Open the entry page again.');
  await page.goto('/');
  await online();
  await expect(page.getByRole('button', { name: 'Continue' })).toHaveCount(0);
  await flowStep('Open the saved wallet: it has no state here yet, so it is set up like a new one.');
  await page.getByText('Saved wallets', { exact: false }).click();
  await page.locator('.gate-wallet-row').first().click();
  await expect(page.getByTestId('setup-name')).toHaveValue('Kept wallet');
  await expect(page.getByTestId('setup-accept')).not.toBeChecked();
  const [hubId] = await completeWalletSetup(page);
  await expect(page.getByTestId('home-total')).toBeVisible({ timeout: 30_000 });
  await flowStep('The Account with the chosen hub is ready for test money.');
  await expect(page.locator(`[data-testid="account-row"][data-counterparty-id="${hubId}"]`)).toBeVisible({ timeout: 30_000 });
  await expect(page.getByTestId('home-faucet')).toBeEnabled({ timeout: 30_000 });
  expect(await page.evaluate(() => localStorage.getItem('xln-ui-active-vault'))).toBe(vault);
  expect(await page.evaluate(() => Object.keys(localStorage).some(key => key.startsWith('xln-first-testnet-open:')))).toBe(false);
  expect(dialogs).toEqual([]);
  await flowStep('Open a page whose file does not arrive: the wallet says so, and a reload opens it.');
  const swapFile = /\/Swap[^/]*\.(tsx|js)/;
  await page.route(swapFile, route => route.abort());
  await page.getByTestId('nav-swap').locator('visible=true').first().click();
  await expect(page.getByTestId('page-failure')).toContainText('Your wallet is still in this browser.');
  await page.unroute(swapFile);
  await page.getByRole('button', { name: 'Reload wallet' }).click();
  await page.getByRole('button', { name: 'Continue', exact: true }).click({ timeout: 30_000 });
  await expect(page.getByTestId('swap-screen')).toBeVisible({ timeout: 30_000 });
});

test('a new wallet shows its level, its missing backup and its own passphrase', { tag: '@functional' }, async ({ page }) => {
  test.setTimeout(90_000);
  await flowStep('Open the entry page.');
  await page.goto('/');
  await expect(page.getByTestId('gate-stack')).toHaveAttribute('data-state', 'online', { timeout: 15_000 });
  await createWallet(page);
  await expect(page.getByRole('button', { name: NOT_BACKED_UP })).toBeVisible();
  await expect(page.getByTestId('mode-simple')).toHaveAttribute('aria-pressed', 'true');

  await flowStep('Look at the security level in Settings.');
  await open(page, 'settings');
  await expect(page.getByTestId('vault-level')).toContainText('1 shard');
  await expect(page.getByTestId('profile-publish')).toBeEnabled();
  await flowStep('Reveal the recovery phrase: a wrong passphrase is refused, the right one shows it.');
  await page.getByRole('button', { name: 'Reveal recovery phrase', exact: true }).click();
  await page.getByTestId('reveal-secret').fill('not the passphrase');
  await page.getByTestId('reveal-submit').click();
  await expect(page.getByRole('dialog').getByRole('alert')).toContainText('Incorrect passphrase');
  await expect(page.getByTestId('reveal-words')).toHaveCount(0);
  await page.getByTestId('reveal-secret').fill(PASSPHRASE);
  await page.getByTestId('reveal-submit').click();
  await expect(page.getByTestId('reveal-words')).toHaveText(/^(\w+ ){11,23}\w+$/);
  await page.keyboard.press('Escape');
  await flowStep('Lock the wallet and come back to its passphrase.');
  await page.getByTestId('settings-lock').click();
  await page.getByRole('button', { name: 'Continue', exact: true }).click();
  await expect(page.getByLabel('Passphrase', { exact: true })).toBeVisible();

  await flowStep('Open the test wallet beside it.');
  // Another wallet starts at its own Home, not on the page the first one left open.
  await page.reload();
  await expect(page).toHaveURL(/\/settings$/);
  await page.getByTestId('gate-learn').click();
  await completeWalletSetup(page);
  await expect(page.getByTestId('home-total')).toBeVisible({ timeout: 55_000 });
  await expect(page).toHaveURL(/\/$/);

  await flowStep('Download the backup file.');
  // Only a saved file or a tower receipt turns the one backup state.
  await page.getByRole('button', { name: NOT_BACKED_UP }).click();
  const download = page.waitForEvent('download');
  await page.getByTestId('evidence-export').click();
  const file = await download;
  const check = page.getByTestId('backup-check-file');
  await expect(page.getByTestId('backup-notice')).toContainText(NOT_BACKED_UP);
  await flowStep('Check a damaged backup file: it is refused.');
  const bytes = await readFile(await file.path());
  bytes[bytes.length - 1] ^= 1;
  await check.setInputFiles({ name: file.suggestedFilename(), mimeType: 'application/json', buffer: bytes });
  await expect(page.getByTestId('backup-notice').getByRole('alert')).toContainText('exact backup file');
  await expect(page.getByTestId('backup-notice')).toContainText(NOT_BACKED_UP);
  await flowStep('Check the real backup file: the wallet is backed up.');
  await check.setInputFiles(await file.path());
  await expect(page.getByTestId('backup-notice')).toContainText('Backed up just now · File');
  await open(page, 'settings');
  await expect(check).toHaveCount(0);
  await expect(page.getByTestId('settings-lock')).toHaveText('Close demo (no password)');
});

test('restoring from words says what is missing and keeps tower failures beside the address', { tag: '@functional' }, async ({ page }) => {
  await flowStep('Open the entry page.');
  await page.goto('/');
  await expect(page.getByTestId('gate-stack')).toHaveAttribute('data-state', 'online', { timeout: 15_000 });
  await flowStep('Choose to restore from a recovery phrase.');
  await page.getByRole('button', { name: /Restore a wallet/ }).click();
  await expect(page.getByTestId('restore-keys-only')).toContainText('These words restore your keys. Restoring balances also requires a backup');
  await page.locator('textarea').fill(HDNodeWallet.createRandom().mnemonic!.phrase);
  await page.getByTestId('restore-from-tower').check();
  await expect(page.getByTestId('restore-keys-only')).toHaveCount(0);
  await flowStep('Ask a tower with a wrong address and one that does not answer.');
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
