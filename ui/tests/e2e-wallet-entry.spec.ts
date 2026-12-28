import { readFile } from 'node:fs/promises';
import { expect, flowStep, test, type Page } from './test';
import { completeWalletSetup, setupHubs, pressTestWallet, pressRestore } from './wallet-ui';
import { HDNodeWallet } from 'ethers';

const PASSPHRASE = 'Disposable wallet entry E2E 2026!';
const NOT_BACKED_UP = 'Not backed up: your balance is on this device only';
const RAW_CODE = /[A-Z]{3,}_[A-Z]{3,}|0x[0-9a-f]{40}|HTTP \d{3}|\{"/;

const open = (page: Page, tab: 'home' | 'settings') =>
  page.getByTestId(`nav-${tab}`).locator('visible=true').first().click();
const expectNotBackedUp = (page: Page) =>
  expect(page.getByTestId('home-backup-state')).toHaveText(NOT_BACKED_UP, { timeout: 30_000 });
/** Home says that no backup exists. Security makes and checks one. */
const openBackup = async (page: Page) => {
  await expectNotBackedUp(page);
  await page.getByTestId('home-sovereignty').click();
};
const online = (page: Page) =>
  expect(page.getByTestId('gate-stack')).toHaveAttribute('data-state', 'online', { timeout: 15_000 });

/** The hubs of this stand do not forget their Accounts, so a wallet that will start over opens without one. */
async function openTestWalletWithoutHub(page: Page, name: string): Promise<string> {
  await flowStep('Open a test wallet without a hub.');
  await pressTestWallet(page);
  await page.getByTestId('setup-name').fill(name);
  await setupHubs(page, async rows => rows.and(page.locator('[aria-selected="true"]')).click());
  await completeWalletSetup(page, { keepHubs: true });
  await expect(page.getByTestId('home-total')).toBeVisible({ timeout: 30_000 });
  return (await page.evaluate(() => localStorage.getItem('xln-ui-active-vault')))!;
}

/** The data of its old network is gone, its key is not: the saved wallet is set up like a new one. */
async function askSavedWalletAgain(page: Page, name: string): Promise<void> {
  await flowStep('Open the saved wallet: it has no state here yet, so it is set up like a new one.');
  await expect(page.getByRole('button', { name: 'Continue' })).toHaveCount(0);
  await page.getByText('Saved wallets', { exact: false }).click();
  await page.locator('.gate-wallet-row').first().click();
  await expect(page.getByTestId('setup-name')).toHaveValue(name);
  await expect(page.getByTestId('wallet-setup')).toContainText('The test network was reset, so this wallet starts empty. Its keys are the same.');
  await expect(page.getByTestId('setup-accept')).not.toBeChecked();
}

async function startSavedWalletAgain(page: Page, name: string): Promise<string[]> {
  await askSavedWalletAgain(page, name);
  const hubIds = await completeWalletSetup(page);
  await expect(page.getByTestId('home-total')).toBeVisible({ timeout: 30_000 });
  return hubIds;
}

async function createWallet(page: Page): Promise<void> {
  await flowStep('Look at the words and come back: what was typed stays.');
  await page.getByLabel('Name', { exact: true }).fill('entry wallet');
  await page.getByTestId('gate-by-words').click();
  await expect(page.getByLabel('Recovery phrase')).toBeVisible();
  await expect(page.getByTestId('gate-submit')).toBeDisabled();
  await page.getByTestId('gate-by-passphrase').click();
  await expect(page.getByLabel('Name', { exact: true })).toHaveValue('entry wallet');
  await flowStep('Choose a level and a passphrase.');
  const level = page.getByTestId('create-level');
  // Owner decision: every new wallet starts at Test, one shard, without spawning background workers before submit.
  await expect(level).toHaveText('Test · 1 shard');
  await expect(page.getByTestId('create-advanced')).toContainText('fast');
  // One shard is over before anyone can cancel it, so this part takes a longer level.
  await page.getByTestId('create-level-slider').fill('2');
  await expect(level).toHaveText('Quick · 1,000 shards');
  await expect(page.getByTestId('create-advanced')).toContainText(/about \d/, { timeout: 20_000 });
  const create = page.getByRole('button', { name: 'Open', exact: true });
  await expect(page.getByLabel('Repeat passphrase')).toHaveCount(0);
  await expect(create).toBeDisabled();
  const passphrase = page.getByLabel('Passphrase', { exact: true });
  await passphrase.fill(PASSPHRASE);
  await expect(create).toBeEnabled();
  await flowStep('Cancel key creation before setup and keep the entered details.');
  await create.click();
  const busy = page.getByTestId('gate-busy');
  // The progress bar is present even before the first shard finishes.
  await expect(busy.getByRole('progressbar', { name: 'Creating your keys' })).toBeVisible();
  await busy.getByRole('button', { name: 'Cancel' }).click();
  await expect(page.getByLabel('Name', { exact: true })).toHaveValue('entry wallet');
  await expect(passphrase).toHaveValue(PASSPHRASE);
  await expect(level).toHaveText('Quick · 1,000 shards');
  await expect(create).toBeEnabled();
  await expect(page.getByTestId('wallet-setup')).toHaveCount(0);
  await expect(page.getByRole('alert')).toHaveCount(0);
  await flowStep('Create the wallet with one shard and review the setup before accepting the rules.');
  await page.getByTestId('create-advanced').locator('summary').click();
  await page.getByLabel('Exact shards', { exact: true }).fill('1');
  await expect(level).toHaveText('Test · 1 shard');
  await expect(page.getByTestId('create-wallet')).toContainText('Do not put money in this wallet');
  await create.click();
  await expect(page.getByTestId('wallet-setup')).toBeVisible({ timeout: 30_000 });
  await expect(page.getByTestId('setup-entity-id')).toBeVisible();
  await expect(page.getByTestId('setup-name')).toHaveValue('entry wallet');
  await expect(page.getByTestId('setup-accept')).not.toBeChecked();
  await expect(page.getByTestId('setup-open')).toBeDisabled();
  await completeWalletSetup(page);
  await expect(page.getByTestId('home-total')).toBeVisible({ timeout: 30_000 });
}

test('a testnet with a new data format starts clean once and keeps the saved wallet, even with identical contracts', { tag: '@functional' }, async ({ page }) => {
  test.setTimeout(90_000);
  await flowStep('Open the entry page.');
  await page.goto('/');
  await online(page);
  const vault = await openTestWalletWithoutHub(page, 'Old wallet');
  await flowStep('Leave data of an older testnet and a wallet of the retired wallet app in this browser.');
  const schema = await page.evaluate(() => {
    const saved = localStorage.getItem('xln-testnet-storage-schema');
    localStorage.setItem('xln-testnet-storage-schema', '7');
    localStorage.setItem('xln-ui-design', JSON.stringify({ accent: 'brass' }));
    localStorage.setItem('xln-vaults', '{"activeRuntimeId":null,"runtimes":{"0xold":{"loginType":"demo"}}}');
    return saved;
  });
  expect(Number(schema)).toBeGreaterThan(7);
  await flowStep('Reload: the testnet starts clean, with one sentence about the wallet of the retired app.');
  await page.reload();
  // The cleanup reloads the page. Read storage only once the new document is online.
  await online(page);
  expect(await page.evaluate(() => localStorage.getItem('xln-testnet-storage-schema'))).toBe(schema);
  await expect(page.locator('html')).toHaveAttribute('data-accent', 'mono');
  await expect(page.getByTestId('gate-retired-wallet'))
    .toHaveText('This testnet started again. The old demo wallet in this browser cannot be opened here.');
  await startSavedWalletAgain(page, 'Old wallet');
  expect(await page.evaluate(() => localStorage.getItem('xln-ui-active-vault'))).toBe(vault);
  await flowStep('Change a setting and return to the entry page: nothing is cleared again.');
  await page.evaluate(() => localStorage.setItem('xln-ui-density', 'compact'));
  await page.goto('/?gate=1');
  await online(page);
  expect(await page.evaluate(() => localStorage.getItem('xln-ui-density'))).toBe('compact');
  await flowStep('Leave this page open while the testnet starts again, then open the wallet: it does not open from the old data.');
  await page.clock.install();
  await page.evaluate(() => localStorage.setItem('xln-testnet-storage-schema', '7'));
  await page.clock.fastForward(61_000);
  await page.getByRole('button', { name: 'Continue', exact: true }).click();
  await online(page);
  await askSavedWalletAgain(page, 'Old wallet');
});

test('one click starts the new testnet without a confirmation or a second reset', { tag: '@functional' }, async ({ page }) => {
  const dialogs: string[] = [];
  page.on('dialog', async dialog => { dialogs.push(dialog.message()); await dialog.dismiss(); });
  await flowStep('Open the entry page.');
  await page.goto('/');
  await online(page);
  const vault = await openTestWalletWithoutHub(page, 'Kept wallet');
  await flowStep('Leave settings of a retired testnet in this browser.');
  await page.evaluate(() => {
    localStorage.setItem('xln-deploy-version', 'v1-6eb6741a11d6');
    localStorage.removeItem('xln-deploy-ephemeral');
    localStorage.setItem('xln-time-state', 'retired');
    localStorage.setItem('xln-ui-design', JSON.stringify({ accent: 'brass' }));
    localStorage.setItem('xln-ui-density', 'compact');
  });
  await flowStep('Return to the entry page and reset the testnet.');
  await page.goto('/?gate=1');
  const reset = page.getByRole('button', { name: 'Reset testnet' });
  await expect(reset).toBeVisible();
  await expect(page.locator('.ledger-cover, .ledger-engraving, .gate-mark, input')).toHaveCount(0);
  await expect(page.locator('body')).not.toContainText(/DELETE XLN DATA|DEPLOY_VERSION/);
  await reset.click();
  await online(page);
  expect(await page.evaluate(() => localStorage.getItem('xln-time-state'))).toBeNull();
  await expect(page.locator('html')).toHaveAttribute('data-accent', 'mono');
  expect(await page.evaluate(() => localStorage.getItem('xln-ui-active-vault'))).toBeNull();
  await flowStep('Open the entry page again.');
  await page.goto('/');
  await online(page);
  const [hubId] = await startSavedWalletAgain(page, 'Kept wallet');
  await flowStep('The Account with the chosen hub is ready for test money.');
  await expect(page.locator(`[data-testid="account-row"][data-counterparty-id="${hubId}"]`)).toBeVisible({ timeout: 30_000 });
  await expect(page.getByTestId('home-faucet')).toBeEnabled({ timeout: 30_000 });
  expect(await page.evaluate(() => localStorage.getItem('xln-ui-active-vault'))).toBe(vault);
  expect(await page.evaluate(() => Object.keys(localStorage).some(key => key.startsWith('xln-first-testnet-open:')))).toBe(false);
  expect(dialogs).toEqual([]);
  await flowStep('Open a page whose file does not arrive: the wallet says so, and a reload opens it.');
  const swapFile = /\/Swap[^/]*\.(tsx|js)/;
  await page.route(swapFile, route => route.abort());
  await page.getByTestId('home-swap').click();
  await expect(page.getByTestId('page-failure')).toContainText('What you saved in this browser is still here.');
  await page.unroute(swapFile);
  await page.getByRole('button', { name: 'Reload wallet' }).click();
  await expect(page.getByTestId('swap-screen')).toBeVisible({ timeout: 30_000 });
});

test('after a move to another network the owner saves a backup, clears the old data and keeps the keys', { tag: '@resilience' }, async ({ page }) => {
  test.setTimeout(90_000);
  /** What this browser remembers of a network with real money that this site no longer runs. */
  const moveNetwork = async () => {
    await page.evaluate(() => {
      localStorage.setItem('xln-deploy-version', 'v1-1_aaaaaaaaaaaa');
      localStorage.setItem('xln-deploy-ephemeral', '0');
    });
    await page.reload();
  };
  await flowStep('Come back to a site that moved, without a wallet: it opens the new network and asks nothing.');
  await page.goto('/');
  await online(page);
  await moveNetwork();
  await online(page);
  const vault = await openTestWalletWithoutHub(page, 'Moved wallet');

  await flowStep('Come back with a wallet: the page says what to do, and offers nothing new yet.');
  await moveNetwork();
  const status = page.getByTestId('gate-stack');
  await expect(status).toContainText('This site now runs on another network.', { timeout: 15_000 });
  await expect(status).toContainText('Then clear the old data to start on the new network.');
  expect(await page.locator('.gate-sheet').innerText()).not.toMatch(RAW_CODE);
  await expect(page.locator('a[href^="/app"]')).toHaveCount(0);
  await expect(page.getByRole('button', { name: /wallet$/ })).toHaveCount(0);
  const clear = page.getByTestId('clear-old-data');
  await clear.locator('summary').click();
  await expect(clear.getByTestId('clear-unsaved')).toHaveText('No backup yet: Moved wallet.');

  await flowStep('Open the wallet from its own state and save its backup file.');
  await page.getByRole('button', { name: 'Continue', exact: true }).click();
  await openBackup(page);
  const download = page.waitForEvent('download');
  await page.getByTestId('evidence-export').click();
  await page.getByTestId('backup-check-file').setInputFiles(await (await download).path());
  await expect(page.getByTestId('backup-notice')).toContainText('Backed up just now · File');

  await flowStep('Close the wallet and clear the old data: only the exact words do it.');
  await open(page, 'settings');
  await page.getByTestId('settings-lock').click();
  await clear.locator('summary').click({ timeout: 30_000 });
  await expect(clear.getByTestId('clear-unsaved')).toHaveCount(0);
  await expect(clear).toContainText('Kept: your wallets with their names, keys and passwords.');
  const words = clear.getByRole('textbox');
  const button = clear.locator('button');
  await words.fill('delete xln data');
  await expect(button).toBeDisabled();
  await words.fill('DELETE XLN DATA');
  await button.click();
  await online(page);
  await expect(page).toHaveURL(/\/$/);
  expect(await page.evaluate(async () => (await indexedDB.databases()).filter(({ name }) => name?.startsWith('level-js-db-0x')))).toEqual([]);
  await startSavedWalletAgain(page, 'Moved wallet');
  expect(await page.evaluate(() => localStorage.getItem('xln-ui-active-vault'))).toBe(vault);
  await expectNotBackedUp(page);
});

test('a new wallet shows its level, its missing backup and its own passphrase', { tag: '@functional' }, async ({ page }) => {
  test.setTimeout(90_000);
  await flowStep('Open the entry page.');
  await page.goto('/');
  await online(page);
  await createWallet(page);
  await expectNotBackedUp(page);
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
  await pressTestWallet(page);
  await completeWalletSetup(page);
  await expect(page.getByTestId('home-total')).toBeVisible({ timeout: 55_000 });
  await expect(page).toHaveURL(/\/$/);

  await flowStep('Download the backup file.');
  // Only a saved file or a tower receipt turns the one backup state.
  await openBackup(page);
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

  await flowStep('Close the test wallet and discard it: one press only asks, and a wallet that another tab saved stays.');
  await page.getByTestId('settings-lock').click();
  const advanced = page.getByTestId('gate-advanced');
  await advanced.locator('summary').first().click({ timeout: 30_000 });
  await advanced.getByTestId('gate-discard-test').click();
  await advanced.getByRole('button', { name: 'Keep it', exact: true }).click();
  await expect(page.getByRole('button', { name: 'Continue', exact: true })).toBeVisible();
  await page.evaluate(() => {
    const saved = JSON.parse(localStorage.getItem('xln-ui-vaults')!);
    localStorage.setItem('xln-ui-vaults', JSON.stringify([...saved, { ...saved[0], id: `0x${'1'.repeat(40)}`, name: 'Other tab' }]));
  });
  await advanced.getByTestId('gate-discard-test').click();
  await advanced.getByTestId('gate-discard-confirm').click();
  await page.getByText('Saved wallets (2)').click();
  await expect(page.locator('.gate-wallet-row')).toContainText(['entry wallet', 'Other tab']);
});

test('restoring from words says what is missing and keeps tower failures beside the address', { tag: '@functional' }, async ({ page }) => {
  await flowStep('Open the entry page.');
  await page.goto('/');
  await online(page);
  await flowStep('Damage the saved settings and the list of wallets: the page says so and goes on with an empty list.');
  await page.evaluate(() => {
    localStorage.setItem('xln-ui-guide-dock', '{');
    localStorage.setItem('xln-ui-vaults', '{');
  });
  await page.reload();
  await expect(page.getByTestId('page-failure')).toContainText('Your list of saved wallets is damaged');
  await page.getByRole('button', { name: 'Continue with an empty list', exact: true }).click();
  await online(page);
  expect(await page.evaluate(() => localStorage.getItem('xln-ui-vaults-damaged'))).toBe('{');
  await flowStep('Choose to restore from a recovery phrase.');
  await pressRestore(page);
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
