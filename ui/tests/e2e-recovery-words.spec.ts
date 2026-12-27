/**
 * The words are the wallet: with them and the copy on a tower, another device gets the same Accounts
 * and the same money. No picture, video or trace of these tests may show the words.
 */
import { expect, flowStep, test, type Browser, type Page } from './test';
import { chooseFile } from './file-restore-ui';
import { readWalletCheckpoint } from './stack';
import { saveTowerRestore } from './tower-restore';
import { LOCAL_PASSWORD, completeWalletSetup, waitForWalletBoot, pressTestWallet, pressRestore } from './wallet-ui';

test.use({ trace: 'off', video: 'off', screenshot: 'off' });

const towerUrl = (): string => {
  const address = process.env['UI_E2E_TOWER_URL'];
  if (!address) throw new Error('RECOVERY_WORDS_TOWER_REQUIRED');
  return address;
};

type Money = Awaited<ReturnType<typeof readMoney>>;
const readMoney = async (page: Page) => {
  const { runtimeId, entityId, accounts } = await readWalletCheckpoint(page);
  return {
    runtimeId,
    entityId,
    quiet: accounts.every(account => !account.pending && account.mempool === 0),
    accounts: accounts.map(({ leftEntity, rightEntity, balances }) => ({ leftEntity, rightEntity, balances })),
  };
};

/** The answer to the question that stands between the keys and an empty or older wallet. */
async function takeTowerCopy(page: Page, expectedTitle?: string): Promise<void> {
  const question = page.getByTestId('copy-choice');
  if (expectedTitle) await expect(question.getByRole('heading')).toHaveText(expectedTitle, { timeout: 15_000 });
  else await expect(question.getByRole('heading')).toBeVisible({ timeout: 15_000 });
  await question.getByTestId('copy-restore-newest').click();
}

/** Starts at Home. Returns the state that the tower holds once nothing moves any more. */
async function backedUpMoney(page: Page): Promise<Money> {
  await flowStep('Wait until the tower holds the newest state.');
  await page.getByTestId('home-sovereignty').click();
  let money = await readMoney(page);
  await expect(async () => {
    money = await readMoney(page);
    expect(money.quiet).toBe(true);
    await expect(page.getByTestId('backup-notice')).toContainText(/· Watchtower\.(?! Newer)/, { timeout: 1_000 });
    expect(await readMoney(page)).toEqual(money);
  }).toPass({ timeout: 40_000 });
  return money;
}

/**
 * Starts at Home of the first device. After it is lost, only the words, the tower and an old file are left.
 * Returns the last state at the tower, of the other device when that one went on.
 */
async function loseAndRestore(
  page: Page, browser: Browser, enter: (device: Page) => Promise<void>, goOn?: (device: Page) => Promise<void>,
): Promise<Money> {
  const total = await page.getByTestId('home-total').innerText();
  const before = await backedUpMoney(page);
  expect(before.accounts).toHaveLength(1);
  await flowStep('Lose the device.');
  await page.close();

  const device = await browser.newContext();
  try {
    await flowStep('Open the wallet page on another device.');
    const restored = await device.newPage();
    await restored.goto('/');
    await enter(restored);
    await saveTowerRestore(restored);
    await expect(restored.getByTestId('home-total')).toHaveText(total, { timeout: 30_000 });
    await expect(async () => expect(await readMoney(restored)).toEqual(before)).toPass({ timeout: 10_000 });
    if (!goOn) return before;
    await goOn(restored);
    return await backedUpMoney(restored);
  } finally {
    await device.close();
  }
}

test('a wallet of 24 random words opens after three of them are typed back, and restores from them', { tag: '@functional' }, async ({ page, browser }) => {
  test.setTimeout(90_000);
  const log: string[] = [];
  page.on('console', message => log.push(message.text()));
  await flowStep('Choose a wallet of 24 random words and write them down.');
  await page.goto('/');
  await expect(page.getByTestId('gate-stack')).toHaveAttribute('data-state', 'online', { timeout: 15_000 });
  await page.getByTestId('gate-by-words').click();
  const shown = page.getByTestId('new-phrase-words').locator('li');
  await page.getByRole('button', { name: 'Generate 12 words' }).click();
  await expect(shown).toHaveCount(12);
  await page.getByRole('button', { name: 'Back', exact: true }).click();
  await page.getByRole('button', { name: 'Generate 24 words' }).click();
  await expect(shown).toHaveCount(24);
  const paper = await shown.allInnerTexts();
  await page.getByRole('button', { name: 'I wrote them down', exact: true }).click();

  await flowStep('Type three of them back: a wrong word is refused.');
  await expect(shown).toHaveCount(0);
  const asked = page.getByLabel(/^Word \d+$/);
  await expect(asked).toHaveCount(3);
  const places = await asked.evaluateAll(fields => fields.map(field => Number((field as HTMLInputElement).name)));
  const next = page.getByRole('button', { name: 'Continue', exact: true });
  for (const [index, place] of places.entries()) await asked.nth(index).fill(index === 2 ? 'typo' : paper[place]!);
  await next.click();
  await expect(page.getByRole('alert')).toContainText(`Word ${places[2]! + 1} is different.`);
  await expect(page.getByTestId('wallet-setup')).toHaveCount(0);
  await asked.nth(2).fill(paper[places[2]!]!);
  await next.click();

  await completeWalletSetup(page, { towerUrl: towerUrl() });
  await page.getByLabel('Password', { exact: true }).fill(LOCAL_PASSWORD);
  await page.getByRole('button', { name: 'Save and open', exact: true }).click();
  await waitForWalletBoot(page);
  await expect(page.getByTestId('account-row').first()).toBeVisible({ timeout: 30_000 });
  const readable = [...log, ...await page.evaluate(() => [JSON.stringify(localStorage), JSON.stringify(sessionStorage), document.URL])];
  expect(readable.some(text => paper.every(word => text.includes(word)))).toBe(false);
  await loseAndRestore(page, browser, async device => {
    await flowStep('Type only the words, as for a new wallet: it says that a copy exists.');
    await pressRestore(device);
    await device.locator('textarea').fill(paper.join(' '));
    await device.getByRole('button', { name: 'Restore keys', exact: true }).click();
    await completeWalletSetup(device, { towerUrl: towerUrl() });
    await takeTowerCopy(device, 'Existing backup found');
  });
});

test('a test wallet goes on at another device although the chosen file is older than the tower copy, and the first device takes the newer state over', { tag: '@resilience' }, async ({ page, browser }, info) => {
  test.setTimeout(160_000);
  await flowStep('Open a test wallet that backs up to a tower, and save a backup file of the empty wallet.');
  await page.goto('/');
  await pressTestWallet(page);
  await completeWalletSetup(page, { towerUrl: towerUrl() });
  await expect(page.getByTestId('home-faucet')).toBeEnabled({ timeout: 55_000 });
  await page.getByTestId('home-sovereignty').click();
  const oldFile = info.outputPath('old-backup.json');
  const downloading = page.waitForEvent('download');
  await page.getByTestId('evidence-export').click();
  await (await downloading).saveAs(oldFile);
  await flowStep('Get test money.');
  await page.getByTestId('nav-home').locator('visible=true').first().click();
  await page.getByTestId('home-faucet').click({ timeout: 55_000 });
  await expect(page.getByTestId('test-money-status')).toHaveText('100 USDC received', { timeout: 30_000 });
  await expect(page.getByTestId('token-net-USDC')).toContainText('100');
  const open = (tab: 'home' | 'settings') => page.getByTestId(`nav-${tab}`).locator('visible=true').first().click();
  await flowStep('Find its recovery phrase in Settings.');
  await open('settings');
  await page.getByRole('button', { name: 'Reveal recovery phrase', exact: true }).click();
  await page.getByTestId('reveal-confirm').click();
  const words = await page.getByTestId('reveal-words').innerText();
  await page.keyboard.press('Escape');
  await open('home');
  const newest = await loseAndRestore(page, browser, async device => {
    await chooseFile(device, words);
    await device.getByTestId('restore-file').setInputFiles(oldFile);
    await device.getByTestId('create-backup').check();
    await device.getByTestId('create-tower-url').fill(towerUrl());
    await device.getByRole('button', { name: 'Restore wallet', exact: true }).click();
    await flowStep('The file is older than the copy at the tower: take the newer one.');
    await takeTowerCopy(device, 'The tower keeps a newer copy');
  }, async device => {
    await flowStep('Get more test money on this device.');
    await device.getByTestId('home-faucet').click({ timeout: 55_000 });
    await expect(device.getByTestId('test-money-status')).toHaveText('100 USDC received', { timeout: 30_000 });
    await expect(device.getByTestId('token-net-USDC')).toContainText('200');
  });
  await flowStep('Find the first device again: it says that the other one went on.');
  const found = await page.context().newPage();
  await found.goto('/');
  const notice = found.getByTestId('tower-notice');
  await expect(notice).toContainText('This wallet was used on another device', { timeout: 55_000 });
  await flowStep('Load the newer state after showing the file of this one: both devices have the same money.');
  const saving = found.waitForEvent('download');
  await notice.getByRole('button', { name: 'Load the newer state', exact: true }).click();
  await found.getByTestId('newer-state-saved').setInputFiles(await (await saving).path());
  await expect(found.getByText('The newer state is loaded.')).toBeVisible({ timeout: 30_000 });
  await expect(async () => expect(await readMoney(found)).toEqual(newest)).toPass({ timeout: 15_000 });
});
