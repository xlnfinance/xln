import { flowStep } from '../flow/recorder.mts';
import { Wallet } from 'ethers';
import { expect, type Page } from '../../global-setup.mts';
import { APP_BASE_URL } from '../e2e-baseline';
import { gotoApp } from '../e2e-demo-users';
import {
  createWalletIdentity,
  readWalletIdentity,
  waitForWalletBoot,
  type WalletSetupAnswers,
} from '../../../ui/tests/wallet-ui';
import { waitForResumedWallet } from '../browser/resumed-wallet';

export async function openHubWallet(page: Page, label: string, answers?: WalletSetupAnswers) {
  await gotoApp(page, { appBaseUrl: APP_BASE_URL, initTimeoutMs: 30_000, settleMs: 0 });
  const phrase = Wallet.createRandom().mnemonic?.phrase;
  if (!phrase) throw new Error('TEST_WALLET_MNEMONIC_MISSING');
  const identity = await createWalletIdentity(page, label, phrase, answers);
  await expect(page.getByTestId('account-row')).toHaveCount(1);
  return identity;
}

export async function reopenHubWallet(
  page: Page,
  identity: Awaited<ReturnType<typeof readWalletIdentity>>,
  accounts: number,
) {
  await flowStep('Reload: the wallet opens by itself.');
  await page.reload({ waitUntil: 'domcontentloaded' });
  await waitForResumedWallet(page);
  await waitForWalletBoot(page);
  await page.getByTestId('nav-home').locator('visible=true').first().click();
  await expect(page.getByTestId('account-row')).toHaveCount(accounts);
  expect(await readWalletIdentity(page)).toEqual(identity);
}
