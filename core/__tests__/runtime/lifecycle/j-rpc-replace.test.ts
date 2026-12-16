import { afterAll, beforeAll, describe, expect, test } from 'bun:test';

import { createEmptyEnv } from '../../../runtime';
import { getLiveJAdapter } from '../../../runtime/j-submit/live-jadapters';
import { replaceJurisdictionRpc } from '../../../runtime/recovery/j-rpc-replace';
import { connectVerifiedJAdapter } from '../../../runtime/recovery/j-adapter-restore';
import { safeStringify } from '../../../protocol/serialization';
import { createTestJReplica } from '../../helpers/j-replica';
import { startRuntimeAdapterRpc } from '../../helpers/runtime-jadapter';

const contracts = {
  depository: `0x${'41'.repeat(20)}`,
  entityRegistry: `0x${'42'.repeat(20)}`,
  account: `0x${'43'.repeat(20)}`,
  clauseEvaluator: `0x${'44'.repeat(20)}`,
};

const envWith = (rpcs: string[], chainId = 31_337) => {
  const env = createEmptyEnv('j-rpc-replace');
  env.quietRuntimeLogs = true;
  env.state.jReplicas.set(
    'Testnet',
    createTestJReplica({
      name: 'Testnet',
      chainId,
      rpcs,
      contracts,
      entityRegistryDeploymentBlock: 1,
    }),
  );
  return env;
};

// An owner whose Hub-published RPC died must reach the same chain elsewhere,
// but a replacement endpoint never changes committed state and never retires
// the current connection unless it is verified first.
describe('replaceJurisdictionRpc', () => {
  test('rejects an unknown jurisdiction and a BrowserVM jurisdiction', async () => {
    await expect(
      replaceJurisdictionRpc(envWith(['http://127.0.0.1:1/rpc']), 'Other', 'http://127.0.0.1:2'),
    ).rejects.toThrow('J_RPC_REPLACE_JURISDICTION_MISSING:Other');
    await expect(replaceJurisdictionRpc(envWith([]), 'Testnet', 'http://127.0.0.1:2')).rejects.toThrow(
      'J_RPC_REPLACE_NOT_RPC_BACKED:Testnet',
    );
  });

  test('one public TRON address replaces all three endpoints once its headers match, without changing committed state', async () => {
    const blockNumber = 42;
    const timestampMs = 1_700_000_042_000;
    const blockHashHex = `${blockNumber.toString(16).padStart(16, '0')}${'ab'.repeat(24)}`;
    let fullMismatch = false;
    const server = Bun.serve({
      hostname: '127.0.0.1',
      port: 0,
      async fetch(request) {
        const path = new URL(request.url).pathname;
        if (path === '/walletsolidity/getnowblock' || path === '/wallet/getblockbynum') {
          const hash = path === '/wallet/getblockbynum' && fullMismatch
            ? `${blockNumber.toString(16).padStart(16, '0')}${'cd'.repeat(24)}`
            : blockHashHex;
          return Response.json({ blockID: hash, block_header: { raw_data: { number: blockNumber, timestamp: timestampMs } } });
        }
        const body = await request.json() as { id: number; method: string; params?: Array<{ data?: string; to?: string }> } | Array<{ id: number; method: string; params?: Array<{ data?: string; to?: string }> }>;
        const handle = (entry: { id: number; method: string; params?: Array<{ data?: string; to?: string }> }) => {
          if (entry.method === 'eth_chainId') return { jsonrpc: '2.0', id: entry.id, result: '0x2b6653dc' };
          if (entry.method === 'eth_blockNumber') return { jsonrpc: '2.0', id: entry.id, result: `0x${blockNumber.toString(16)}` };
          if (entry.method === 'eth_getCode') return { jsonrpc: '2.0', id: entry.id, result: '0x6001' };
          if (entry.method === 'eth_call') {
            const call = entry.params?.[0];
            const data = String(call?.data || '').toLowerCase();
            if (data === '0x0bb18d3f') return { jsonrpc: '2.0', id: entry.id, result: `0x${'0'.repeat(24)}${contracts.entityRegistry.slice(2)}` };
            if (data === '0xa8b90116') return { jsonrpc: '2.0', id: entry.id, result: `0x${'0'.repeat(24)}${contracts.clauseEvaluator.slice(2)}` };
            if (call?.to?.toLowerCase() === contracts.entityRegistry) {
              return { jsonrpc: '2.0', id: entry.id, result: `0x${'0'.repeat(24)}${contracts.depository.slice(2)}` };
            }
            return { jsonrpc: '2.0', id: entry.id, result: `0x${'0'.repeat(64)}` };
          }
          if (entry.method === 'eth_getBlockReceipts') {
            return {
              jsonrpc: '2.0',
              id: entry.id,
              result: [{ contractAddress: contracts.entityRegistry, blockNumber: '0x1', status: '0x1' }],
            };
          }
          if (entry.method === 'eth_getBlockByNumber') {
            return {
              jsonrpc: '2.0',
              id: entry.id,
              result: {
                hash: `0x${blockHashHex}`,
                number: `0x${blockNumber.toString(16)}`,
                timestamp: `0x${Math.floor(timestampMs / 1000).toString(16)}`,
              },
            };
          }
          return { jsonrpc: '2.0', id: entry.id, error: { message: 'unsupported' } };
        };
        return Response.json(Array.isArray(body) ? body.map(handle) : handle(body));
      },
    });
    const env = createEmptyEnv('j-rpc-replace-tron');
    env.quietRuntimeLogs = true;
    env.state.jReplicas.set(
      'Tron',
      createTestJReplica({
        name: 'Tron',
        chainId: 728_126_428,
        rpcs: ['http://127.0.0.1:1/jsonrpc'],
        contracts,
        entityRegistryDeploymentBlock: 1,
        watcherReceiptCommitment: 'tron-rpc-attested',
      }),
    );
    const rpcUrl = `${server.url.origin}/jsonrpc`;
    const hostUrl = server.url.origin;
    try {
      fullMismatch = true;
      await expect(replaceJurisdictionRpc(env, 'Tron', rpcUrl)).rejects.toThrow('TRON_SOLID_FULL_HEADER_MISMATCH');
      expect(getLiveJAdapter(env, 'Tron')).toBeUndefined();

      fullMismatch = false;
      await replaceJurisdictionRpc(env, 'Tron', rpcUrl);
      const live = getLiveJAdapter(env, 'Tron');
      expect(live?.mode).toBe('tron');
      expect(live?.chainId).toBe(728_126_428);
      expect([...(env.infrastructure?.trustedJurisdictionRpcUrls?.values() ?? [])]).toEqual([rpcUrl]);
      expect([...(env.infrastructure?.trustedJurisdictionTronHosts?.values() ?? [])]).toEqual([
        { tronFullHost: hostUrl, tronSolidityHost: hostUrl },
      ]);
      expect(env.state.jReplicas.get('Tron')?.rpcs).toEqual(['http://127.0.0.1:1/jsonrpc']);
      await live?.close();
    } finally {
      server.stop(true);
    }
  });

  test('rejects non-HTTP and credential-bearing URLs before touching live bindings', async () => {
    const env = envWith(['http://127.0.0.1:1/rpc']);
    for (const url of ['ws://127.0.0.1:2', 'http://user:pass@127.0.0.1:2', 'not a url']) {
      await expect(replaceJurisdictionRpc(env, 'Testnet', url)).rejects.toThrow('J_RPC_REPLACE_URL_INVALID');
    }
    expect(env.infrastructure?.trustedJurisdictionRpcUrls).toBeUndefined();
  });

  test('an unreachable endpoint leaves bindings, adapter and committed rpcs unchanged', async () => {
    const env = envWith(['http://127.0.0.1:1/rpc']);
    await expect(replaceJurisdictionRpc(env, 'Testnet', 'http://127.0.0.1:9/')).rejects.toThrow();
    expect(env.infrastructure?.trustedJurisdictionRpcUrls).toBeUndefined();
    expect(getLiveJAdapter(env, 'Testnet')).toBeUndefined();
    expect(env.state.jReplicas.get('Testnet')?.rpcs).toEqual(['http://127.0.0.1:1/rpc']);
  });
});

describe('wallet restore during an RPC outage', () => {
  let rpc: Awaited<ReturnType<typeof startRuntimeAdapterRpc>>;
  beforeAll(async () => {
    rpc = await startRuntimeAdapterRpc();
  });
  afterAll(async () => {
    await rpc.close();
  });

  const restore = async (env: ReturnType<typeof envWith>) => {
    const replica = env.state.jReplicas.get('Testnet');
    if (!replica) throw new Error('TEST_J_REPLICA_MISSING');
    return connectVerifiedJAdapter(env, 'Testnet', replica, {
      attempts: 1,
      skipOperatorTransport: true,
      tolerateUnreachable: true,
    });
  };

  test.each([31_338, 503, 504])('a reachable wrong chain %i remains a hard failure', async chainId => {
    const env = envWith([rpc.rpcUrl], chainId);
    await expect(restore(env)).rejects.toMatchObject({
      code: 'INVALID_ARGUMENT',
      message: expect.stringContaining('chainId mismatch'),
    });
    expect(getLiveJAdapter(env, 'Testnet')).toBeUndefined();
    expect(env.state.jReplicas.get('Testnet')?.rpcs).toEqual([rpc.rpcUrl]);
  });

  test('reachable addresses without contract code remain a hard failure', async () => {
    await expect(restore(envWith([rpc.rpcUrl]))).rejects.toThrow('contract addresses have no code');
  });

  // Only a browser asks the operator API for TRON hosts, so this runs as one in its own process.
  test.each([404, 502])('a TRON chain restores without its operator API (HTTP %i)', async status => {
    const script = `
      globalThis.window = globalThis;
      globalThis.fetch = async () => new Response('down', { status: ${status} });
      const { createEmptyEnv } = await import('./core/runtime');
      const { connectVerifiedJAdapter } = await import('./core/runtime/recovery/j-adapter-restore');
      const { createTestJReplica } = await import('./core/__tests__/helpers/j-replica');
      const replica = createTestJReplica({
        name: 'Tron', chainId: 728126428, rpcs: ['http://127.0.0.1:9/rpc2'],
        contracts: ${safeStringify(contracts)}, watcherReceiptCommitment: 'tron-rpc-attested',
      });
      const adapter = await connectVerifiedJAdapter(createEmptyEnv('tron-outage'), 'Tron', replica, {
        attempts: 1, tolerateUnreachable: true,
      });
      process.exit(adapter === null ? 0 : 1);`;
    const child = Bun.spawn([process.execPath, '-e', script], { stdout: 'ignore', stderr: 'pipe' });
    const stderr = await new Response(child.stderr).text();
    expect(await child.exited, stderr).toBe(0);
  });

  test('an unavailable transport leaves the restored chain without a live adapter', async () => {
    const env = envWith(['http://127.0.0.1:9/']);
    expect(await restore(env)).toBeNull();
    expect(getLiveJAdapter(env, 'Testnet')).toBeUndefined();
    expect(env.state.jReplicas.get('Testnet')?.rpcs).toEqual(['http://127.0.0.1:9/']);
  });
});
