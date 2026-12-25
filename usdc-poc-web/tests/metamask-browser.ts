import { strict as assert } from 'node:assert';
import { expect } from '@playwright/test';
import type { Page, Response as BrowserResponse } from 'playwright';
import {
  confirmInMetaMask,
  type prepareMetaMask,
} from '../../.scratch/usdc-poc-metamask-only/approve-prototype/metamask';
import type { prepareHostedJPrefix } from '../../core/api/server/hosted-wallet/j-prefix/prepare';
import type { startApprovalStand } from './deposit-stand';

export type Wallet = Awaited<ReturnType<typeof prepareMetaMask>>;
export type Stand = Pick<
  Awaited<ReturnType<typeof startApprovalStand>>,
  'origin' | 'rpc' | 'chainId' | 'wallet' | 'runId' | 'entityId'
>;
type View = ReturnType<typeof prepareHostedJPrefix>;

export const api = '/api/hosted-wallet/';
export const prepare = 'j-prefix/prepare';
export const timeout = 25_000;

const connectButton = (page: Page) => page.getByRole('button', { name: 'Connect MetaMask', exact: true });
export const signButton = (page: Page, name: string) => page.getByRole('button', { name, exact: true });
export const isEndpoint = (url: string, endpoint: string) => new URL(url).pathname === api + endpoint;

export async function selectAnvil(page: Page, wallet: Wallet, stand: Pick<Stand, 'rpc' | 'chainId'>, name = 'XLN Local Anvil') {
  await page.waitForFunction(() => 'ethereum' in window);
  await confirmInMetaMask(
    wallet,
    page.evaluate(
      async ({ rpc, chainId, name }) => {
        const { ethereum } = window as Window &
          typeof globalThis & {
            ethereum: { request(input: { method: string; params?: unknown[] }): Promise<unknown> };
          };
        const chain = `0x${chainId.toString(16)}`;
        try {
          await ethereum.request({
            method: 'wallet_addEthereumChain',
            params: [
              {
                chainId: chain,
                chainName: `${name} ${chainId}`,
                rpcUrls: [rpc],
                nativeCurrency: { name: 'Test Ether', symbol: 'ETH', decimals: 18 },
              },
            ],
          });
          if ((await ethereum.request({ method: 'eth_chainId' })) !== chain) {
            await ethereum.request({ method: 'wallet_switchEthereumChain', params: [{ chainId: chain }] });
          }
        } catch (reason) {
          const error = reason as { code?: number; message?: string };
          throw new Error(`MetaMask chain ${chainId}: ${error.code} ${error.message}`);
        }
      },
      { rpc: stand.rpc, chainId: stand.chainId, name },
    ),
  );
}

function expectedFailure(url: string, status: number) {
  return (
    (status === 401 && isEndpoint(url, 'session')) || (status === 409 && isEndpoint(url, 'j-prefix/j-event/verify'))
  );
}

function auditBrowser(page: Page, origin: string, accepts = expectedFailure) {
  const unexpected: string[] = [];
  const walletWarnings: string[] = [];
  const statuses: Record<number, number> = {};
  const entries: Array<{ endpoint: string; status: number }> = [];
  page.on('pageerror', error => unexpected.push(error.message));
  page.on('console', message => {
    if (message.type() !== 'error' && message.type() !== 'warning') return;
    const text = message.text();
    const { url } = message.location();
    if (
      url.startsWith('chrome-extension://') &&
      message.type() === 'warning' &&
      /^(MaxListenersExceededWarning:|ObjectMultiplex - orphaned data for stream "(app-init-liveness|background-liveness)")/.test(
        text,
      )
    ) {
      walletWarnings.push(text);
      return;
    }
    const status = text.match(/^Failed to load resource.*status of (\d+)/)?.[1];
    if (url && status && accepts(url, Number(status))) return;
    unexpected.push(`${message.type()}: ${text} (${url})`);
  });
  page.on('request', request => {
    const url = new URL(request.url());
    if (url.protocol === 'data:' || url.protocol === 'blob:') return;
    if (url.origin !== origin) unexpected.push(`Unexpected browser origin for ${url.pathname}`);
    if (['fetch', 'xhr'].includes(request.resourceType()) && !url.pathname.startsWith(api)) {
      unexpected.push(`Unexpected application request to ${url.pathname}`);
    }
  });
  page.on('response', response => {
    const endpoint = new URL(response.url()).pathname;
    const status = response.status();
    if (status >= 400 && !accepts(response.url(), status))
      unexpected.push(`Unexpected HTTP ${status} from ${endpoint}`);
    if (!endpoint.startsWith(api)) return;
    statuses[status] = (statuses[status] ?? 0) + 1;
    entries.push({ endpoint: endpoint.slice(api.length), status });
  });
  return { unexpected, walletWarnings, statuses, entries };
}

export async function openReact(
  wallet: Wallet, stand: Stand, accepts?: (url: string, status: number) => boolean,
  beforeNavigation?: (page: Page) => Promise<void>,
) {
  const page = await wallet.context.newPage();
  const audit = auditBrowser(
    page,
    stand.origin,
    (url, status) => expectedFailure(url, status) || accepts?.(url, status) === true,
  );
  await beforeNavigation?.(page);
  await page.goto(stand.origin);
  return { page, audit };
}

export async function waitForStatus(page: Page, stand: Stand, view: View) {
  await expect(page.getByTestId('run-id')).toHaveText(stand.runId, { timeout });
  await expect(page.getByText(stand.entityId, { exact: true })).toBeVisible({ timeout });
  await expect(page.getByTestId('scan-height')).toHaveText(String(view.scannedThroughHeight), { timeout });
  await expect(page.getByTestId('certified-height')).toHaveText(String(view.certifiedThroughHeight), { timeout });
}

export async function readView(wallet: Wallet, stand: Stand): Promise<View> {
  const response = await wallet.context.request.post(stand.origin + api + prepare, {
    headers: { origin: stand.origin },
    data: { entityId: stand.entityId },
  });
  assert.equal(response.status(), 200, await response.text());
  return response.json();
}

export function nextResponse(page: Page, endpoint: string, status: number | 'any' = 200): Promise<BrowserResponse> {
  return page.waitForResponse(
    response => isEndpoint(response.url(), endpoint) && (status === 'any' || response.status() === status),
    {
      timeout,
    },
  );
}

export async function clickWithMetaMask(
  wallet: Wallet,
  page: Page,
  name: string,
  endpoint: string,
  status: number | 'any' = 200,
) {
  const result = nextResponse(page, endpoint, status);
  try {
    await signButton(page, name).click({ timeout });
    return await confirmInMetaMask(wallet, result);
  } catch (error) {
    await result.catch(() => undefined);
    const alert = await page.getByRole('alert').allTextContents();
    if (alert.length) throw new Error(`${name}: ${alert.join(' | ')}`, { cause: error });
    throw error;
  }
}

export async function reconnect(wallet: Wallet, page: Page) {
  const connect = connectButton(page);
  const connected = page.getByRole('button', { name: /^Reconnect MetaMask · / });
  await expect(connect.or(connected)).toBeVisible({ timeout });
  if (await connected.isVisible()) return;
  await connect.click({ timeout }).catch(async error => {
    if (error.name !== 'TimeoutError' || !(await connected.isVisible())) throw error;
  });
  await confirmInMetaMask(wallet, expect(connected).toBeVisible({ timeout }));
}

export async function signIn(wallet: Wallet, page: Page, stand: Stand, networkAlreadySelected = false) {
  if (!networkAlreadySelected) await selectAnvil(page, wallet, stand);
  const login = signButton(page, 'Sign in with Ethereum');
  await connectButton(page).click({ timeout });
  await confirmInMetaMask(wallet, login.waitFor({ timeout }));
  if (networkAlreadySelected) {
    await confirmInMetaMask(wallet, page.evaluate(async chainId => {
      const { ethereum } = window as Window & { ethereum: { request(input: object): Promise<unknown> } };
      const chain = `0x${chainId.toString(16)}`;
      if ((await ethereum.request({ method: 'eth_chainId' })) !== chain) {
        await ethereum.request({ method: 'wallet_switchEthereumChain', params: [{ chainId: chain }] });
      }
      if ((await ethereum.request({ method: 'eth_chainId' })) !== chain) {
        throw new Error(`The connected MetaMask account is not on chain ${chainId}.`);
      }
    }, stand.chainId));
  }
  assert.notEqual(
    await page
      .getByTestId('run-id')
      .textContent({ timeout: 500 })
      .catch(() => null),
    stand.runId,
  );
  const challenge = nextResponse(page, 'challenge');
  const response = await clickWithMetaMask(wallet, page, 'Sign in with Ethereum', 'login');
  assert.equal((await challenge).request().postDataJSON().chainId, stand.chainId);
  const session = await response.json();
  assert.equal(session.runId, stand.runId);
  assert.equal(session.walletAddress.toLowerCase(), stand.wallet.address.toLowerCase());
  return session;
}
