import { afterEach, describe, expect, test } from 'bun:test';
import { createXlnJsonRpcProvider } from '../../../jurisdiction/adapter';
import { readAndAssertRpcChainId } from '../../../jurisdiction/adapter/rpc/rpc-network';

const servers: Array<ReturnType<typeof Bun.serve>> = [];

afterEach(() => {
  for (const server of servers.splice(0)) server.stop(true);
});

describe('JAdapter static jurisdiction network', () => {
  test('does not repeat eth_chainId for calls on a bound provider', async () => {
    const calls = new Map<string, number>();
    const server = Bun.serve({
      hostname: '127.0.0.1',
      port: 0,
      async fetch(request) {
        const payload = await request.json() as { id: number; method: string };
        calls.set(payload.method, (calls.get(payload.method) ?? 0) + 1);
        const result = payload.method === 'eth_chainId' ? '0x7a69' : '0x1';
        return Response.json({ jsonrpc: '2.0', id: payload.id, result });
      },
    });
    servers.push(server);
    const provider = createXlnJsonRpcProvider(`http://127.0.0.1:${server.port}`, 31337);

    await expect(readAndAssertRpcChainId(provider, 31337)).resolves.toBe(31337);
    await provider.getBlockNumber();
    await provider.getBlockNumber();
    await provider.getNetwork();
    provider.destroy();

    expect(calls.get('eth_chainId')).toBe(1);
    expect(calls.get('eth_blockNumber')).toBe(2);
  });

  test('reads a TRON block, which has an empty state root', async () => {
    const zero = (bytes: number) => `0x${'00'.repeat(bytes)}`;
    // The shape that api.trongrid.io and java-tron 4.8.2.1 answer with.
    const block = {
      baseFeePerGas: '0x0', difficulty: '0x0', extraData: '0x', gasLimit: '0x0', gasUsed: '0x0',
      hash: `0x${'35'.repeat(32)}`, logsBloom: zero(256), miner: '0x7e5f4552091a69125d5dfcb7b8c2659029395bdf',
      mixHash: zero(32), nonce: zero(8), number: '0x35', parentHash: `0x${'34'.repeat(32)}`,
      receiptsRoot: zero(32), sha3Uncles: zero(32), size: '0xa6', stateRoot: '0x', timestamp: '0x6b21f3a0',
      totalDifficulty: '0x0', transactions: [], transactionsRoot: zero(32), uncles: [],
    };
    const server = Bun.serve({
      hostname: '127.0.0.1',
      port: 0,
      fetch: async request => Response.json({ jsonrpc: '2.0', id: (await request.json() as { id: number }).id, result: block }),
    });
    servers.push(server);
    const provider = createXlnJsonRpcProvider(`http://127.0.0.1:${server.port}`, 728_126_428);
    expect(await provider.getBlock(0x35)).toMatchObject({ number: 0x35, timestamp: 0x6b21f3a0, hash: block.hash, stateRoot: null });
    provider.destroy();
  });

  test('explicit wire check rejects a mismatched configured jurisdiction', async () => {
    const provider = { send: async () => '0x7a6a' };
    await expect(readAndAssertRpcChainId(provider, 31337)).rejects.toThrow(
      'chainId mismatch: config=31337 rpc=31338',
    );
  });
});
