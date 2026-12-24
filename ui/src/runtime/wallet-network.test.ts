import { expect, test } from 'bun:test';
import { loadHubDirectory, HubListUnavailable } from '../../../frontend/src/lib/utils/onboarding/hub-directory';
import type { WalletView } from './views';
import { onWalletNetwork } from './wallet-network';

const network = { name: 'Testnet', chainId: 31337, depositoryAddress: `0x${'aa'.repeat(20)}` };
const wallet = { frame: { activeEntity: { core: { config: { jurisdiction: network } } } } } as unknown as Pick<WalletView, 'frame'>;

test('networks are the same by chain and contracts, never by the name on the screen', () => {
  expect(onWalletNetwork({ jurisdiction: { ...network, name: 'arrakis' } }, wallet)).toBe(true);
  expect(onWalletNetwork({ jurisdiction: { ...network, chainId: 31338 } }, wallet)).toBe(false);
  expect(onWalletNetwork({ jurisdiction: { ...network, depositoryAddress: `0x${'bb'.repeat(20)}` } }, wallet)).toBe(false);
  expect(onWalletNetwork({}, wallet)).toBe(true);
});

test('a node without an answer from the site says that its hubs are unknown, and any other failure stays a failure', async () => {
  let answer = Response.json({ success: false, code: 'HUBS_PROXY_FAILED', error: 'x' }, { status: 502 });
  const node = Bun.serve({ port: 0, hostname: '127.0.0.1', fetch: () => answer });
  const ask = () => loadHubDirectory(node.url.href, AbortSignal.timeout(2_000));
  try {
    await expect(ask()).rejects.toBeInstanceOf(HubListUnavailable);
    answer = Response.json({ code: 'OTHER' }, { status: 502 });
    await expect(ask()).rejects.toThrow('HTTP 502');
    answer = Response.json({}, { status: 503 });
    await expect(ask()).rejects.toThrow('HTTP 503');
  } finally {
    node.stop(true);
  }
});
