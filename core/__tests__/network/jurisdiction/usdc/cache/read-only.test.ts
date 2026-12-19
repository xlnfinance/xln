import { expect, test } from 'bun:test';
import { toQuantity } from 'ethers';
import { safeStringify } from '../../../../../protocol/serialization';
import { positions, stand, verify } from './stand';

const rpc = async (url: string, payload: unknown) => {
  const response = await fetch(url, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: safeStringify(payload),
    redirect: 'error',
    signal: AbortSignal.timeout(4_000),
  });
  expect(response.status).toBe(200);
  return response.json();
};

const read = { jsonrpc: '2.0', id: 1, method: 'eth_chainId', params: [] };
const rejected = (id: number) => ({
  jsonrpc: '2.0',
  id,
  error: { code: -32000, message: 'USDC_PREFLIGHT_RPC_REJECTED' },
});

async function checkRoute(url: string, chainId: number, counts: () => number[]) {
  expect(await rpc(url, read)).toEqual({ jsonrpc: '2.0', id: read.id, result: toQuantity(chainId) });
  const before = counts();
  for (const method of ['xln_executionAuthority', 'eth_sendRawTransaction', 'eth_sendTransaction', 'personal_sign']) {
    const denied = { jsonrpc: '2.0', id: 2, method, params: method === 'eth_sendRawTransaction' ? ['0x'] : [] };
    expect(await rpc(url, denied)).toEqual(rejected(denied.id));
    // The first read must not escape while a later method is still being checked.
    expect(await rpc(url, [read, denied])).toEqual([rejected(read.id), rejected(denied.id)]);
    expect(counts()).toEqual(before);
  }
}

test('read-only Gateway rejects the entire packet on all six routes and preserves authenticated receipt reuse', async () => {
  const s = await stand();
  try {
    const gateway = await s.launch();
    const counts = () => s.lanes.map(lane => lane.upstream.calls.length);
    const routes = new Set<string>();
    for (const [index, lane] of s.lanes.entries()) {
      const { height } = (await positions(lane))[0]!;
      const first = await verify(lane, 'hub', height, height);
      await gateway.wait('completed', index + 1);
      expect(lane.receipts()).toHaveLength(1);
      for (const prefix of ['', '/current', '/history']) {
        const url = new URL(lane.chain.rpc);
        url.pathname = prefix + url.pathname;
        routes.add(url.href);
        await checkRoute(url.href, lane.chain.chainId, counts);
      }
      expect(await verify(lane, 'user', height, height)).toEqual(first);
      expect(lane.receipts()).toHaveLength(1);
    }
    expect(routes.size).toBe(6);
    expect(gateway.events('lookup').filter(event => event.outcome === 'hit')).toHaveLength(2);
  } finally {
    await s.close();
  }
}, 30_000);
