import { flowStep } from '../../tests/utils/flow/recorder.mts';
import { expect, type Page } from '@playwright/test';
import type { RuntimeReplica } from '../../core/runtime/types';
import { deriveDelta } from '../../core/account/utils';

// Credit lines are sorted by capacity. The first faucet can be WETH.
export async function requestSvelteUsdc(page: Page): Promise<void> {
  await flowStep('Get 100 test USDC from the hub.');
  const usdc = page.getByTestId('account-preview').locator('.delta-row-stack').filter({
    has: page.getByText('USDC', { exact: true }),
  });
  await usdc.getByRole('button', { name: 'Faucet', exact: true }).click();
}

export async function accountMoney(page: Page) {
  const owner = await page.getByTestId('context-current').getAttribute('data-entity-id');
  if (!owner) throw new Error('SVELTE_OWNER_MISSING');
  const data = await page.evaluate(entityId => {
    const env = (window as Window & { __xln: { liveRuntimeSnapshot: RuntimeReplica } }).__xln.liveRuntimeSnapshot;
    const entity = [...env.state.eReplicas.values()].find(item => item.entityId === entityId);
    const entry = entity && [...entity.state.accounts.entries()][0];
    if (!entry) throw new Error('SVELTE_ACCOUNT_MISSING');
    const [hubId, account] = entry;
    const delta = account.state.deltas.get(1);
    if (!delta) throw new Error('SVELTE_USDC_MISSING');
    return { ownerId: entityId, hubId, tokenId: 1, delta, isLeft: account.state.leftEntity === entityId, pending: Boolean(account.pendingFrame) };
  }, owner);
  const balance = deriveDelta(data.delta, data.isLeft);
  return { ...data, owned: balance.outCollateral + balance.outPeerCredit - balance.inOwnCredit };
}

export async function openSvelteWallet(page: Page) {
  await flowStep('Open the Svelte test wallet and its Account with hub H1.');
  await page.goto(process.env['SVELTE_E2E_BASE_URL'] ?? 'http://localhost:8081/app');
  await page.getByRole('button', { name: 'Open test wallet', exact: true }).click();
  await expect(page.getByTestId('context-current')).toBeVisible();
  await page.getByRole('button', { name: 'Accounts', exact: true }).click();
  await page.getByTestId('hub-discovery-card').filter({ hasText: 'H1' }).getByTestId('hub-connect-button').click();
  await expect(page.getByTestId('account-preview').first()).toBeVisible();
}

/** Select the disposable wallet preset explicitly, leaving production defaults intact. */
export async function selectLocalVaultPreset(page: Page): Promise<void> {
  const host = new URL(page.url()).hostname;
  if (!['127.0.0.1', 'localhost', '[::1]'].includes(host)) throw new Error('SVELTE_TEST_VAULT_LOCAL_ONLY');
  // A network without real money starts at Quick, as in the React wallet.
  await page.getByRole('button', { name: /^Advanced Quick/ }).click();
  await page.getByRole('button', { name: '1 Test', exact: true }).click();
  await page.getByRole('button', { name: /^Advanced Test · 1 shard/ }).click();
  await expect(page.getByText('Testing work factor (1 shard)', { exact: false })).toBeVisible();
}
