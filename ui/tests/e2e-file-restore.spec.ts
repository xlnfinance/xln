import { openAccount } from './open-account';
import { expect, flowStep, test as base, type Page } from './test';
import { readFile } from 'node:fs/promises';
import { HDNodeWallet, ZeroHash } from 'ethers';
import { Depository__factory } from '../../jurisdictions/typechain-types/factories/Depository.sol/Depository__factory';
import { chooseFile, completeRestore } from './file-restore-ui';
import { formatMoment } from '../src/runtime/format';
import { enterStack, importStackPhraseUi, readWalletCheckpoint, reopenStack, type StackWallet } from './stack';
import { AMOUNT, WAIT, broadcast, finishSubmission, fundCollateral, manageDispute, readState, replayDispute } from './dispute-wallet';
import { chainMoney, privateChain } from './dispute-chain';
import { openSection } from './wallet-ui';

type FundedBackup = {
  restored: Page;
  wallet: StackWallet;
  hubId: string;
  path: string;
  contents: string;
  funded: Awaited<ReturnType<typeof readState>>;
  before: Awaited<ReturnType<typeof readWalletCheckpoint>>;
  provider: ReturnType<typeof privateChain>;
};

// Each test exports its own funded wallet and stops its original Runtime.
// Integrity/overwrite and financial exit are separate real recovery paths,
// so they never share a live wallet.
const test = base.extend<{ fundedBackup: FundedBackup }>({
  fundedBackup: async ({ browser, baseURL }, use, info) => {
    const provider = privateChain(baseURL);
    const source = await browser.newContext();
    const target = await browser.newContext();
    try {
      const page = await source.newPage();
      const wallet = await enterStack(page);
      await openAccount(page.getByTestId('account-row').first());
      const hubId = new URL(page.url()).pathname.split('/accounts/')[1];
      if (!hubId) throw new Error('Funded Account unavailable');
      await fundCollateral(page, hubId);
      const funded = await readState(page, hubId);
      await flowStep('Download the encrypted backup file.');
      await page.getByTestId('home-sovereignty').click();
      const downloadPromise = page.waitForEvent('download');
      await page.getByTestId('evidence-export').click();
      const download = await downloadPromise;
      const path = info.outputPath('encrypted-recovery.json');
      await download.saveAs(path);
      const contents = await readFile(path, 'utf8');
      expect(contents).not.toContain(wallet.phrase);
      const exported = JSON.parse(contents);
      expect(Array.isArray(exported.bundles)).toBe(true);
      expect(exported.bundles).toHaveLength(1);
      expect(typeof exported.bundles[0].ciphertext).toBe('string');
      expect(exported.bundles[0].runtimeId).toBe(wallet.runtimeId);
      expect(Number.isSafeInteger(exported.bundles[0].height)).toBe(true);
      // Compare the export's exact committed barrier, not an earlier UI frame.
      const before = await readWalletCheckpoint(page, exported.bundles[0].height);
      await source.close();
      await flowStep('Open the wallet page on a new device.');
      const restored = await target.newPage();
      await restored.clock.install();
      await restored.goto('/');
      await use({ restored, wallet, hubId, path, contents, funded, before, provider });
    } finally {
      await source.close();
      await target.close();
      provider.destroy();
    }
  },
});

test.describe.configure({ timeout: 60_000 });

async function assertRestoredCheckpoint({ restored, before, funded, hubId }: FundedBackup) {
  const after = await readWalletCheckpoint(restored, before.frame.height);
  expect(after.runtimeId).toBe(before.runtimeId);
  expect(after.entityId).toBe(before.entityId);
  expect(after.accounts).toEqual(before.accounts);
  expect(await readState(restored, hubId)).toMatchObject({
    accountHeight: funded.accountHeight,
    accountRoot: funded.accountRoot,
    collateral: AMOUNT.toString(),
    reserve: '0',
    ownValue: AMOUNT.toString(),
  });
  return after;
}

test(
  'a rejected file import preserves existing wallet records even without a saved vault',
  { tag: '@resilience' },
  async ({ page, context, baseURL }) => {
    const partial = HDNodeWallet.createRandom();
    const other = HDNodeWallet.createRandom();
    const origin = new URL('/', baseURL).origin;
    const store = `db-${partial.address.toLowerCase()}-infra`;
    const database = {
      name: `level-js-${store}`, version: 1,
      stores: [{ name: store, autoIncrement: false, indexes: [], records: [{ key: 'unfinished', value: 'keep' }] }],
    };
    // A partial browser profile can have a durable record and no vault entry or Runtime head.
    const profile = { cookies: [], origins: [{ origin, localStorage: [], indexedDB: [database] }] };
    await context.setStorageState(profile);
    await flowStep('Open the wallet page in a browser with unfinished data.');
    await page.goto('/');
    await chooseFile(page, other.mnemonic!.phrase);
    const submitFile = async (name: string, contents: string) => {
      await page.getByTestId('restore-file').setInputFiles({
        name, mimeType: 'application/json', buffer: Buffer.from(contents),
      });
      await page.getByRole('button', { name: 'Restore wallet', exact: true }).click();
    };
    const alert = page.getByRole('alert');
    await flowStep('Choose an incomplete backup file: it is refused.');
    await submitFile('incomplete.json', '{');
    await expect(alert).toContainText('Choose the original encrypted backup file');
    await expect(alert).toContainText('RECOVERY_BACKUP_FILE_JSON_INVALID');

    await flowStep('Choose an empty backup: it is refused.');
    await submitFile('empty.json', '{"bundles":[]}');
    await expect(alert).toContainText('This file contains no encrypted wallet backup.');
    await expect(alert).toContainText('Choose another backup');
    await expect(alert).toContainText('RECOVERY_BACKUP_FILE_EMPTY');

    await flowStep('Use a phrase whose data is already here: the import stops.');
    await page.getByLabel('Recovery phrase').fill(partial.mnemonic!.phrase);
    await submitFile('incomplete.json', '{');
    await expect(alert).toContainText('This browser already holds this wallet.');
    await expect(alert).toContainText('choose Settings, Backups, Load a newer state');
    await expect(page.getByRole('heading', { name: 'Set a local password' })).toHaveCount(0);
    await flowStep('Reload: the old data is untouched.');
    await page.reload();
    const saved = await context.storageState({ indexedDB: true });
    expect(saved.origins.find(entry => entry.origin === origin)).toMatchObject({
      indexedDB: expect.arrayContaining([database]),
    });
  },
);

/** The hub already has an Account with these keys, so it never answers the first frame of a new one. */
const expectUnanswered = (page: Page) =>
  expect(async () => {
    const { accounts } = await readWalletCheckpoint(page);
    expect(accounts.map(({ height, pending }) => ({ height, pending }))).toEqual([{ height: 0, pending: true }]);
  }).toPass({ timeout: 30_000 });

const offerInSettings = async (page: Page, path: string): Promise<void> => {
  await openSection(page, 'settings');
  await page.getByTestId('newer-state-file').setInputFiles(path);
};

/** Agrees to load the newer copy. Returns the file of the present state, which its owner has to show next. */
async function loadNewerCopy(page: Page, path: string): Promise<string> {
  await offerInSettings(page, path);
  const downloading = page.waitForEvent('download');
  await page.getByRole('button', { name: 'Load the newer state', exact: true }).click({ timeout: 15_000 });
  return (await downloading).path();
}

test(
  'a downloaded backup rejects corruption and replaces only a state that is behind it, after a file of that state is shown',
  { tag: '@resilience' },
  async ({ fundedBackup }) => {
    test.setTimeout(100_000);
    const { restored, wallet, hubId, path, contents } = fundedBackup;
    const damaged = JSON.parse(contents);
    damaged.bundles[0].ciphertext = (damaged.bundles[0].ciphertext[0] === 'A' ? 'B' : 'A') + damaged.bundles[0].ciphertext.slice(1);
    await chooseFile(restored, wallet.phrase);
    await flowStep('Choose a damaged backup file: it is refused.');
    await restored
      .getByTestId('restore-file')
      .setInputFiles({
        name: 'corrupted.json',
        mimeType: 'application/json',
        buffer: Buffer.from(JSON.stringify(damaged)),
      });
    await restored.getByRole('button', { name: 'Restore wallet', exact: true }).click();
    await expect(restored.getByRole('alert')).toBeVisible();
    await expect(restored.getByRole('heading', { name: 'Set a local password' })).toHaveCount(0);
    await flowStep('Open the same words without the backup: the wallet is empty, and its hub does not answer.');
    // A reload keeps the open step of the entry page.
    await restored.reload();
    await restored.getByRole('button', { name: 'Back', exact: true }).click();
    await importStackPhraseUi(restored, wallet.phrase, { hub: hubId });
    await expect(restored.getByTestId('home-total')).toBeVisible();
    await expectUnanswered(restored);
    await flowStep('Try to restore over the wallet: it is refused, and the refusal names the way.');
    await restored.goto('/?gate=1');
    await chooseFile(restored, wallet.phrase);
    await restored.getByTestId('restore-file').setInputFiles(path);
    await restored.getByRole('button', { name: 'Restore wallet', exact: true }).click();
    await expect(restored.getByRole('alert')).toContainText('choose Settings, Backups, Load a newer state');
    await restored.goto('/');
    await reopenStack(restored, wallet);

    await flowStep('Load the backup in Settings, then keep the present state: nothing is replaced.');
    await loadNewerCopy(restored, path);
    const question = restored.getByTestId('newer-state-file-check');
    await restored.getByTestId('newer-state-saved').setInputFiles(path);
    await expect(question.getByRole('alert')).toContainText('exact backup file');
    await question.getByRole('button', { name: 'Go on with the state on this device', exact: true }).click();
    await expect(restored.getByText('Nothing changed. This wallet goes on from its own state.')).toBeVisible(WAIT);
    await expectUnanswered(restored);

    await flowStep('Load it again and show the saved file: every Account is back as in the backup.');
    const present = await loadNewerCopy(restored, path);
    await restored.getByTestId('newer-state-saved').setInputFiles(present);
    await expect(restored.getByText('The newer state is loaded.')).toBeVisible(WAIT);
    await assertRestoredCheckpoint(fundedBackup);
    await flowStep('Offer both files once more: this device is as new or newer, so nothing changes.');
    for (const file of [path, present]) {
      await offerInSettings(restored, file);
      await expect(restored.getByTestId('newer-state-answer')).toHaveText('Your state here is as new or newer. Nothing changed.', WAIT);
    }
    await assertRestoredCheckpoint(fundedBackup);
  },
);

test(
  'a downloaded backup restores signed Accounts and exits collateral on a fresh device',
  { tag: '@resilience' },
  async ({ fundedBackup }, info) => {
    const { restored, wallet, hubId, path, funded, before, provider } = fundedBackup;
    await chooseFile(restored, wallet.phrase);
    await completeRestore(restored, path);
    const after = await assertRestoredCheckpoint(fundedBackup);
    await flowStep('Open the restored Account.');
    await openAccount(restored.locator(`[data-testid="account-row"][data-counterparty-id="${hubId}"]`));
    await manageDispute(restored);
    await flowStep('Read how old the state is that the dispute will use.');
    const signed = before.accounts.find(account => [account.leftEntity, account.rightEntity].includes(hubId));
    if (!signed) throw new Error('Backed up Account unavailable');
    await expect(restored.getByTestId('dispute-state-age')).toContainText(formatMoment(signed.signedAt));
    await expect(restored.getByTestId('dispute-state-age')).toContainText('can answer with the newer balance');
    await flowStep('Prepare the dispute.');
    await restored.getByTestId('dispute-prepare').click();
    await restored.getByTestId('dispute-prepare-confirm').click();
    const contract = Depository__factory.connect(funded.depository, provider);
    const initialBlock = await provider.getBlockNumber();
    await broadcast(restored, 'Start a dispute');
    await expect.poll(async () => (await readState(restored, hubId)).dispute?.observedOnChain, WAIT).toBe(true);
    const active = (await readState(restored, hubId)).dispute;
    if (!active) throw new Error('Restored dispute evidence unavailable');
    const starts = await contract.queryFilter(contract.filters.DisputeStarted(wallet.entityId, hubId), initialBlock);
    expect(starts).toHaveLength(1);
    const startedReceipt = await starts[0]!.getTransactionReceipt();
    expect(startedReceipt.status).toBe(1);
    expect(startedReceipt.gasUsed).toBeLessThanOrEqual(5_000_000n);

    await flowStep('Reload while the dispute runs.');
    // Reopen before advancing private time, while the relay and the wallet agree.
    await restored.reload();
    await reopenStack(restored, wallet);
    await expect(restored.getByTestId('home-pay')).toBeEnabled(WAIT);
    expect((await readState(restored, hubId)).dispute).toEqual(active);
    await flowStep('Move the chain clock past the dispute period.');
    await restored.clock.pauseAt(await restored.evaluate(() => Date.now() + 1000));
    const deadline = active.disputeTimeout + 1;
    await provider.send('evm_setNextBlockTimestamp', [deadline]);
    await provider.send('evm_mine', []);
    const hostClock = await restored.evaluate(() => Date.now());
    try {
      await restored.clock.fastForward(deadline * 1000 - hostClock);
    } finally {
      await restored.clock.resume();
    }
    await finishSubmission(restored, hubId);
    await expect
      .poll(async () => {
        const state = await readState(restored, hubId);
        return [state.dispute, state.status, state.reserve, state.collateral];
      }, WAIT)
      .toEqual([null, 'disputed', AMOUNT.toString(), '0']);
    await flowStep('Check on the chain that all the money is back in the reserve.');
    const finalChain = await chainMoney(contract, wallet.entityId, hubId);
    expect(finalChain).toMatchObject({
      reserve: AMOUNT.toString(),
      collateral: '0',
      disputeHash: ZeroHash,
      timeout: 0,
    });
    const finalized = await contract.queryFilter(
      contract.filters.DisputeFinalized(wallet.entityId, hubId),
      initialBlock,
    );
    expect(finalized).toHaveLength(1);
    const receipt = await finalized[0]!.getTransactionReceipt();
    expect(receipt.status).toBe(1);
    expect(receipt.gasUsed).toBeLessThanOrEqual(5_000_000n);
    expect(await replayDispute(restored, hubId)).toMatchObject({
      status: 'disputed',
      reserve: AMOUNT.toString(),
      collateral: '0',
    });
    await info.attach('file-restore-exit', {
      contentType: 'application/json',
      body: JSON.stringify({
        runtimeId: wallet.runtimeId,
        originalAccounts: before.accounts,
        restoredAccounts: after.accounts,
        startTransaction: startedReceipt.hash,
        startGas: startedReceipt.gasUsed.toString(),
        finalTransaction: receipt.hash,
        finalGas: receipt.gasUsed.toString(),
        finalChain,
      }),
    });
    await restored.screenshot({ path: info.outputPath('restored-after-exit.png'), fullPage: true });
  },
);
