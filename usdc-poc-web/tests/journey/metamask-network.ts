import { expect } from '@playwright/test';
import type { Page } from 'playwright';
import { confirmInMetaMask } from '../../../.scratch/usdc-poc-metamask-only/approve-prototype/metamask';
import type { Wallet } from '../metamask-browser';
import { timeout } from '../metamask-browser';

export async function selectSepoliaRpc(wallet: Wallet, page: Page, rpc: string) {
  const settings = await wallet.context.newPage();
  try {
    await settings.goto(`${wallet.origin}/home.html#/`);
    await settings.getByTestId('account-options-menu-button').click({ timeout });
    await settings.getByTestId('global-menu-networks').click({ timeout });
    await settings.getByText('Show test networks', { exact: true }).waitFor({ timeout });
    const showTestNetworks = settings.locator('label.toggle-button').filter({
      has: settings.locator('[data-testid$="show-test-networks"]'),
    });
    const sepolia = settings.getByText('Sepolia', { exact: true });
    if (!(await sepolia.isVisible())) await showTestNetworks.click({ timeout });
    await sepolia.hover({ timeout });
    const row = sepolia.locator('xpath=ancestor::*[starts-with(@data-testid,"network-list-item-")][1]');
    await row.getByRole('button', { name: 'Network options', exact: true }).click({ timeout });
    await settings.getByTestId('network-list-item-options-edit').click({ timeout });
    await settings.getByTestId('test-add-rpc-drop-down').click({ timeout });
    await settings.getByText('Add RPC URL', { exact: true }).click({ timeout });
    await settings.getByTestId('rpc-url-input-test').fill(rpc, { timeout });
    await settings.locator('#rpcName').fill('XLN Local Anvil', { timeout });
    await settings.getByRole('button', { name: 'Add URL', exact: true }).click({ timeout });
    const rpcSelector = settings.getByTestId('test-add-rpc-drop-down');
    await rpcSelector.waitFor({ timeout });
    if (!(await rpcSelector.innerText()).includes('XLN Local Anvil')) {
      await rpcSelector.click({ timeout });
      await settings.getByTestId('network-form-rpc-option-XLN Local Anvil').click({ timeout });
    }
    await settings.getByRole('button', { name: 'Save', exact: true }).click({ timeout });
    await expect(row.getByTestId(/^network-rpc-name-button-/)).toContainText('XLN Local Anvil', {
      timeout,
    });
    await confirmInMetaMask(
      wallet,
      page.evaluate(async () => {
        const { ethereum } = window as Window & { ethereum: { request(input: object): Promise<unknown> } };
        await ethereum.request({ method: 'wallet_switchEthereumChain', params: [{ chainId: '0xaa36a7' }] });
      }),
    );
  } catch (error) {
    throw new Error(`MetaMask Sepolia settings: ${await settings.locator('body').innerText()}`, {
      cause: error,
    });
  } finally {
    await settings.close();
  }
}
