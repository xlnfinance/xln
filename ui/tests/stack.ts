import { flowStep } from '../../tests/utils/flow/recorder.mts';
import { expect, type Page } from '@playwright/test';
import { HDNodeWallet } from 'ethers';
import { fundFromHubUi } from './fund-from-hub';
import { attachRustH1 } from '../../core/scripts/operations/hlt/rust/rust-h1';
import { LOCAL_TEST_STACK_BASES } from '../../core/scripts/e2e/harness/local-test-port-lease';
import type { RuntimeAdapterViewFrame } from '../../core/node/api/public/runtime-module';
import type { StorageHead } from '../../core/node/storage/types';
import type { RuntimeAdapter } from '../../core/node/api/runtime-adapter/types';
import type { RuntimeAdapterFrameSummary } from '../../core/node/api/runtime-adapter/resolve';

import { BOOT_TIMEOUT, LOCAL_PASSWORD, importStackPhraseUi, type WalletSetupAnswers, pressTestWallet } from './wallet-ui';
export { BOOT_TIMEOUT, LOCAL_PASSWORD, importStackPhraseUi } from './wallet-ui';

type DebugWindow = Window & {
  __xln?: {
    adapter: () => RuntimeAdapter | null;
    store: { getState: () => { activeEntityId: string | null; activeVaultId: string | null } };
  };
};

export type StackWallet = Readonly<{ phrase: string; runtimeId: string; entityId: string; vaultId: string }>;

/** A Rust-selected browser gate must trade with the actual native H1, never a healthy TS fallback. */
export async function assertSelectedNativeHub(hubId: string): Promise<void> {
  if (process.env['XLN_HLT_ENGINE'] !== 'rust') return;
  const privateRpc = process.env['XLN_UI_DISPUTE_PRIVATE_RPC'];
  if (!privateRpc) throw new Error('NATIVE_UI_GATE_PRIVATE_STACK_MISSING');
  const url = new URL(privateRpc);
  const portBase = Number(url.port);
  if (url.hostname !== '127.0.0.1' || !LOCAL_TEST_STACK_BASES.some(base => base === portBase)) throw new Error('NATIVE_UI_GATE_PRIVATE_STACK_INVALID');
  // Attest the engine through its canonical supervised API, independently
  // of the runtime-import manifest used to connect the wallet.
  const native = await attachRustH1(`http://127.0.0.1:${portBase + 10}`);
  try {
    expect(hubId.toLowerCase(), 'Selected browser Account must belong to native H1').toBe(native.ready.entityId);
    console.log(`NATIVE_UI_GATE_SOURCE engine=rust label=H1 entityId=${hubId} runtimeId=${native.ready.runtimeId} workers=${native.ready.workers}`);
  } finally {
    await native.stop();
  }
}

async function readWalletIdentity(page: Page): Promise<Omit<StackWallet, 'phrase'>> {
  // The navigation shell renders before asynchronous vault/runtime selection.
  // Observe that selection before reading its identity; Home visibility alone
  // is not evidence that a funded-wallet fixture is ready.
  await expect.poll(() => page.evaluate(() => {
    const debug = (window as DebugWindow).__xln;
    if (!debug) return false;
    const state = debug.store.getState();
    return Boolean(debug.adapter()?.runtimeId && state.activeEntityId && state.activeVaultId);
  })).toBe(true);
  return page.evaluate(() => {
    const debug = (window as DebugWindow).__xln;
    if (!debug) throw new Error('Wallet diagnostics unavailable');
    const adapter = debug.adapter();
    const { activeEntityId: entityId, activeVaultId: vaultId } = debug.store.getState();
    if (!adapter || !entityId || !vaultId) throw new Error('Wallet identity unavailable');
    return { runtimeId: adapter.runtimeId, entityId, vaultId };
  });
}

/** Rust gates trade with native H1; XLN_E2E_FIRST_HUB runs the same tests with another hub of the stand. */
const pinnedFirstHub = (): string | undefined => {
  const requested = process.env['XLN_E2E_FIRST_HUB'] ?? (process.env['XLN_HLT_ENGINE'] === 'rust' ? 'H1' : undefined);
  if (requested && !/^H[123]$/.test(requested)) throw new Error('Invalid first test hub');
  return requested;
};

/** The hubs of this site that the setup form offers a new wallet, by their Entity on the home network; a pinned hub is the only choice. */
export async function firstHubChoices(page: Page): Promise<string[]> {
  await page.goto('/');
  await pressTestWallet(page);
  const pinned = pinnedFirstHub();
  const offered = page.locator(`[data-testid="setup-hub"][data-site-hub${pinned ? `="${pinned}"` : ''}]:not([aria-disabled])`);
  await page.getByTestId('setup-hubs-picker').click({ timeout: 30_000 });
  await expect(offered.first()).toBeVisible({ timeout: 30_000 });
  if (process.env['XLN_LOCAL_PROD_SMOKE_GROWTH'] === '1') {
    await expect(offered.first()).toContainText('Reaches 2 other hubs, 2 directly.');
  }
  return offered.evaluateAll(boxes => boxes.map(box => (box as HTMLElement).dataset['hubIds']!.split(' ')[0]!));
}

/** Enter the wallet on the running stack with a fresh phrase; exactly the Account with the chosen hub, H1 unless told otherwise, must open. */
export async function enterStack(page: Page, providedPhrase?: string, answers?: WalletSetupAnswers): Promise<StackWallet> {
  await flowStep('Import a new wallet and open its Account with the hub.');
  const pinned = pinnedFirstHub();
  await page.goto('/');
  const phrase = providedPhrase ?? HDNodeWallet.createRandom().mnemonic?.phrase;
  if (!phrase) throw new Error('TEST_WALLET_MNEMONIC_MISSING');
  const [hubId] = await importStackPhraseUi(page, phrase, { ...(pinned ? { hub: pinned } : {}), ...answers });
  if (!hubId) throw new Error('TEST_WALLET_HUB_MISSING');
  const identity = await readWalletIdentity(page);
  const accounts = page.getByTestId('account-row');
  await expect(accounts.first()).toBeVisible({ timeout: 90_000 });
  await expect(accounts, 'Fresh wallet must open exactly the chosen hub Account').toHaveCount(1);
  await expect(accounts).toHaveAttribute('data-counterparty-id', hubId);
  await assertSelectedNativeHub(hubId);
  return { phrase, ...identity };
}

/** Reopen the same durable wallet after reload (auto-resumes by default; unlocks if prompted). */
export async function reopenStack(page: Page, wallet: StackWallet): Promise<void> {
  await flowStep('Wait for the wallet to resume.');
  const homeNav = page.getByTestId('nav-home').locator('visible=true').first();
  const continueBtn = page.getByRole('button', { name: 'Continue', exact: true });
  await expect(homeNav.or(continueBtn)).toBeVisible({ timeout: BOOT_TIMEOUT });
  if (await continueBtn.isVisible().catch(() => false)) {
    await continueBtn.click();
    await page.getByLabel('Password', { exact: true }).fill(LOCAL_PASSWORD);
    await page.getByRole('button', { name: 'Unlock', exact: true }).click();
  }
  await homeNav.click({ timeout: BOOT_TIMEOUT });
  await expect(page.getByTestId('home-total')).toBeVisible({ timeout: BOOT_TIMEOUT });
  const identity = await readWalletIdentity(page);
  expect(identity.runtimeId).toBe(wallet.runtimeId);
  expect(identity.entityId).toBe(wallet.entityId);
  expect(identity.vaultId).toBe(wallet.vaultId);
  await page.getByTestId('nav-home').locator('visible=true').first().click();
  await expect(page.getByTestId('home-total')).toBeVisible();
}

/** Read committed heads and exact integer balances through the wallet's existing adapter. */
export async function readWalletCheckpoint(page: Page, atHeight?: number) {
  return page.evaluate(async requestedHeight => {
    const debug = (window as DebugWindow).__xln;
    if (!debug) throw new Error('Wallet diagnostics unavailable');
    const adapter = debug.adapter();
    const { activeEntityId: entityId, activeVaultId: vaultId } = debug.store.getState();
    if (!adapter || !entityId || !vaultId) throw new Error('Wallet identity unavailable');
    // Capture current Accounts and their Runtime height together. Reading HEAD
    // first races live commits and accidentally turns a current read into replay.
    const current = requestedHeight === undefined
      ? await adapter.read<RuntimeAdapterViewFrame>('view-frame', { entityId, accountsLimit: 100 })
      : null;
    const latestHeight = current?.height ?? (await adapter.read<StorageHead>('head')).latestHeight;
    const height = requestedHeight ?? latestHeight;
    const frame = await adapter.read<RuntimeAdapterFrameSummary>(`frame/${height}`);
    const accounts = current?.activeEntity?.accounts ?? await adapter.read<{ items: NonNullable<RuntimeAdapterViewFrame['activeEntity']>['accounts']['items']; nextCursor: string | null }>(
      `entity/${entityId}/accounts`,
      { atHeight: height, accountsLimit: 100 },
    );
    if (accounts.nextCursor !== null) throw new Error('Recovery fixture exceeds one Account page');
    return {
      runtimeId: adapter.runtimeId,
      entityId,
      vaultId,
      latestHeight,
      frame: { height: frame.height, frameHash: frame.frameHash, postStateHash: frame.postStateHash },
      accounts: accounts.items
        .map(account => ({
          leftEntity: account.state.leftEntity,
          rightEntity: account.state.rightEntity,
          height: account.currentHeight,
          signedAt: account.currentFrame.timestamp,
          root: account.currentFrame.accountStateRoot,
          pending: Boolean(account.pendingFrame),
          mempool: account.mempoolCount,
          balances: Array.from(account.state.deltas, ([tokenId, delta]) => ({
            tokenId,
            collateral: delta.collateral.toString(),
            ondelta: delta.ondelta.toString(),
            offdelta: delta.offdelta.toString(),
            leftCreditLimit: delta.leftCreditLimit.toString(),
            rightCreditLimit: delta.rightCreditLimit.toString(),
          })).sort((left, right) => left.tokenId - right.tokenId),
        }))
        .sort((left, right) =>
          `${left.leftEntity}/${left.rightEntity}`.localeCompare(`${right.leftEntity}/${right.rightEntity}`),
        ),
    };
  }, atHeight);
}

/** Ask the stack hub to pay `amount` USDC over credit (the network faucet); Home then shows the USDC lane. */
export async function fundFromHub(page: Page, amount = '100'): Promise<void> {
  await fundFromHubUi(page, expect, amount);
}
