import { expect, test } from 'bun:test';

import { isTransientRpcUnavailableError } from '../../../jurisdiction/adapter/rpc-public';
import { readErc20TokenInfo } from '../../../jurisdiction/adapter/rpc/rpc-reads';
import { ReceiptAvailabilityError } from '../../../jurisdiction/adapter/receipt-root';
import { replacedBlockError, RpcTransportUnavailableError } from '../../../jurisdiction/adapter/kernel/failure';
import { createRpcChainIo } from '../../../jurisdiction/adapter/rpc/rpc-chain-io';
import type { JAdapterConfig } from '../../../jurisdiction/adapter/types';
import { ethers } from 'ethers';

const serve = (answer: (request: Request) => Response | Promise<Response>) => {
  const server = Bun.serve({ port: 0, fetch: answer });
  const url = `http://127.0.0.1:${server.port}`;
  const provider = new ethers.JsonRpcProvider(url, 1, { staticNetwork: true, batchMaxCount: 1 });
  const chainIo = (mode: 'rpc' | 'tron') => createRpcChainIo(
    { mode, rpcUrl: url, ...(mode === 'tron' ? { tronFullHost: url } : {}) } as JAdapterConfig,
    provider,
    ethers.Wallet.createRandom(),
  );
  return { url, provider, chainIo, stop: async () => { provider.destroy(); await server.stop(true); } };
};

const failureOf = (read: Promise<unknown>): Promise<unknown> => read.then(
  () => { throw new Error('READ_SUCCEEDED'); },
  (error: unknown) => error,
);

const rpcError = (code: number, message: string, data?: string) => async (request: Request) => {
  const body = await request.json() as { id?: number } | Array<{ id: number }>;
  const answer = (id: number | undefined) => ({ jsonrpc: '2.0', id, error: { code, message, data } });
  return Response.json(Array.isArray(body) ? body.map(({ id }) => answer(id)) : answer(body.id));
};

/**
 * One node serves one chain, the Runtime serves many. Whatever a node answers instead of the asked bytes is read again:
 * a watcher that stopped on an unknown text took down every other chain with it.
 */
test('no unusable answer of a node stops the watcher', async () => {
  const answers: Record<string, (request: Request) => Response | Promise<Response>> = {
    throttle: rpcError(429, 'Your app has exceeded its compute units per second capacity'),
    limit: rpcError(-32005, 'limit exceeded'),
    lag: rpcError(-32000, 'header not found'),
    unauthorized: () => new Response('no key', { status: 401 }),
    outage: () => new Response('busy', { status: 503 }),
    html: () => new Response('<html>maintenance</html>'),
    object: () => Response.json({ jsonrpc: '2.0', id: null, error: { code: 429, message: 'slow down' } }),
    missing: () => Response.json([]),
  };
  for (const [name, answer] of Object.entries(answers)) {
    const node = serve(answer);
    try {
      const io = node.chainIo('rpc');
      for (const read of [
        io.sendAuthenticatedBatch([{ method: 'eth_getLogs', params: [{}] }]),
        io.readBlockHeaders([7]),
        node.chainIo('tron').sendAuthenticatedBatch([{ method: 'eth_getLogs', params: [{}] }]),
      ]) {
        const failure = await failureOf(read);
        expect(failure, name).toBeInstanceOf(RpcTransportUnavailableError);
        expect(isTransientRpcUnavailableError(new Error('J_WATCHER_POLL_FAILED', { cause: failure }))).toBe(true);
      }
      if (name === 'missing') continue;
      expect(isTransientRpcUnavailableError(await failureOf(node.provider.send('eth_blockNumber', []))), name).toBe(true);
    } finally {
      await node.stop();
    }
  }
  const stopped = serve(() => new Response());
  await stopped.stop();
  expect(isTransientRpcUnavailableError(await failureOf(stopped.chainIo('rpc').readBlockHeaders([7])))).toBe(true);
}, 20_000);

test('RPC error text cannot turn log discovery into a contract revert or forge a retry', async () => {
  const node = serve(rpcError(-32000, 'indexing interrupted: block reverted'));
  try {
    const failure = await failureOf(node.chainIo('rpc').sendAuthenticatedBatch([{ method: 'eth_getLogs', params: [{}] }]));
    expect(isTransientRpcUnavailableError(failure)).toBeTrue();
    expect(failure).toMatchObject({ method: 'eth_getLogs', rpcCode: -32000 });
  } finally {
    await node.stop();
  }
  for (const text of ['RPC_BATCH_HTTP_429', 'Failed to fetch', 'J_RECEIPT_BATCH_CALL_FAILED:3:eth_getLogs:RPC_BATCH_HTTP_503'])
    expect(isTransientRpcUnavailableError(new Error(text))).toBeFalse();
});

test('a node that is behind or saw a reorg is read again', () => {
  for (const error of [
    new ReceiptAvailabilityError('J_RECEIPT_BLOCK_MISSING', '123'),
    new ReceiptAvailabilityError('J_RECEIPT_TRANSACTION_RECEIPT_MISSING', '0x1234'),
    replacedBlockError(null, 'height=5'),
    new RpcTransportUnavailableError('RPC_BATCH_UNREACHABLE', { cause: new TypeError('Failed to fetch') }),
  ]) {
    expect(isTransientRpcUnavailableError(error)).toBe(true);
  }
});

test('a contradiction and a revert still stop the caller', async () => {
  for (const error of [
    new Error('DEPOSITORY_ENTITY_PROVIDER_BINDING_MISMATCH'),
    new Error('J_RECEIPT_ROOT_MISMATCH'),
    new Error('J_HISTORY_FINALIZED_REORG:34'),
    new Error('EXTERNAL_WALLET_BASELINE_MISSING'),
    replacedBlockError('J_RECEIPT_FINALIZED_PARENT_REORG', 'height=5'),
  ]) {
    expect(isTransientRpcUnavailableError(error)).toBe(false);
  }
  const node = serve(async request => {
    const { id } = await request.json() as { id: number };
    return Response.json({ jsonrpc: '2.0', id, error: { code: 3, message: 'execution reverted', data: '0x' } });
  });
  try {
    const revert = await failureOf(node.provider.call({ to: ethers.ZeroAddress, data: '0x' }));
    expect(isTransientRpcUnavailableError(revert)).toBe(false);
  } finally {
    await node.stop();
  }
});

test('an execution error code or revert bytes stop eth_call even without a revert message', async () => {
  for (const error of [{ code: 3, message: 'unavailable' }, { code: -32000, message: 'busy', data: '0x' }]) {
    const node = serve(rpcError(error.code, error.message, error.data));
    try {
      const failure = await failureOf(node.chainIo('rpc').sendAuthenticatedBatch([{ method: 'eth_call', params: [] }]));
      expect(isTransientRpcUnavailableError(failure)).toBeFalse();
    } finally { await node.stop(); }
  }
});

test('ERC20 metadata reads retry HTTP-200 RPC pressure through provider.call', async () => {
  const token = new ethers.Interface(['function symbol() view returns (string)', 'function decimals() view returns (uint8)']);
  const read = async (error: { code: number; message: string; data?: string } | null, name = 'USD Coin') => {
    const node = serve(async request => {
      type Call = { id: number; params: [{ data: string }] };
      const body = await request.json() as Call | [Call];
      const { id, params } = Array.isArray(body) ? body[0] : body;
      const reply = (answer: object) => Response.json(Array.isArray(body) ? [answer] : answer);
      const { data } = params[0];
      if (data === token.encodeFunctionData('decimals')) {
        return reply({ jsonrpc: '2.0', id, result: token.encodeFunctionResult('decimals', [6]) });
      }
      return reply({ jsonrpc: '2.0', id, ...(error ? { error } : { result: token.encodeFunctionResult('symbol', [name]) }) });
    });
    try {
      return await readErc20TokenInfo(node.provider, 3, `0x${'77'.repeat(20)}`, 0n);
    } finally {
      await node.stop();
    }
  };
  for (const error of [
    { code: 429, message: 'too many requests' },
    { code: -32016, message: 'over rate limit' },
    { code: -32000, message: 'missing revert data' },
    { code: -32000, message: 'header not found' },
  ]) {
    const failure = await failureOf(read(error, ''));
    expect(isTransientRpcUnavailableError(failure)).toBe(true);
  }
  expect(isTransientRpcUnavailableError(Object.assign(new Error('invalid bytes'), { code: 'BAD_DATA' }))).toBe(false);
  expect(await read(null)).toMatchObject({ symbol: 'USD Coin', name: 'USD Coin', decimals: 6 });
  expect(String(await failureOf(read(null, '   ')))).toContain('TOKEN_METADATA_INVALID:3:symbol');
});

test('a header audit wider than one proxy batch is split, never answered with 413', async () => {
  const hashAt = (height: number) => ethers.zeroPadValue(ethers.toBeHex(height + 1), 32);
  const batchSizes: number[] = [];
  const server = Bun.serve({
    port: 0,
    fetch: async request => {
      const batch = await request.json() as Array<{ id: number; params: [string, boolean] }>;
      batchSizes.push(batch.length);
      if (batch.length > 128) return new Response('too many calls', { status: 413 });
      return Response.json(batch.map(({ id, params }) => {
        const height = Number(params[0]);
        return { jsonrpc: '2.0', id, result: { number: params[0], hash: hashAt(height), parentHash: hashAt(height - 1) } };
      }));
    },
  });
  try {
    const rpcUrl = `http://127.0.0.1:${server.port}`;
    const chainIo = createRpcChainIo(
      { mode: 'rpc', rpcUrl } as JAdapterConfig,
      new ethers.JsonRpcProvider(rpcUrl),
      ethers.Wallet.createRandom(),
    );
    const heights = Array.from({ length: 300 }, (_, index) => index + 1);
    const headers = await chainIo.readBlockHeaders([...heights].reverse());
    expect(headers.map(header => header.jHeight)).toEqual(heights);
    expect(headers.at(-1)?.jBlockHash).toBe(hashAt(300));
    expect(Math.max(...batchSizes)).toBeLessThanOrEqual(128);
  } finally {
    await server.stop(true);
  }
});
