import { expect, test } from 'bun:test';
import { join } from 'node:path';
import { readFileSync } from 'node:fs';
import { safeStringify } from '../../../../protocol/serialization';
import { readAuthenticatedReceiptRange } from '../../../../jurisdiction/adapter/receipt-root';
import { receiptSession } from '../../../../../jurisdictions/scripts/usdc-cross-j-preflight/operators/gateway/access';
import { preflightRpcError } from '../../../../../jurisdictions/scripts/usdc-cross-j-preflight/provider';
import { ZeroHash, toQuantity } from 'ethers';
import { createXlnJsonRpcProvider } from '../../../../jurisdiction/adapter';
import { RpcAnswerError, RpcTransportUnavailableError } from '../../../../jurisdiction/adapter/kernel/failure';
import { isTransientRpcUnavailableError } from '../../../../jurisdiction/adapter/rpc-public';
import {
  createRpcReceiptBatch,
  RPC_RECEIPT_BATCH_METHOD,
} from '../../../../jurisdiction/adapter/rpc/watcher/rpc-watcher-block-range';
import { createUsdcFixture, until } from '../../../market/startup/usdc-session/fixture';
import { tlsUpstream } from './cache/upstreams';

type Fixture = Awaited<ReturnType<typeof createUsdcFixture>>;

test('indexed reads retry a serialized Gateway throttle but keep malformed replies terminal', () => {
  const serialized = (code: number) => preflightRpcError({
    code: 'UNKNOWN_ERROR', error: { code, message: 'Upstream unavailable' },
  });
  const failure = (message: string) => new Error('J_WATCHER_POLL_FAILED', {
    cause: new Error(`J_RECEIPT_BATCH_CALL_FAILED:3:eth_getLogs:${message}`),
  });
  for (const code of [429, 500, 502, 503, 504]) {
    const reply = serialized(code);
    const { message } = reply;
    expect(reply.code).toBe(code);
    for (const method of ['eth_getLogs', 'eth_getProof', 'eth_getBlockByNumber']) {
      const cause = new RpcAnswerError(3, method, reply);
      expect(isTransientRpcUnavailableError(new Error('J_WATCHER_POLL_FAILED', { cause }))).toBe(true);
    }
    expect(isTransientRpcUnavailableError(failure(message))).toBe(false);
    expect(isTransientRpcUnavailableError(failure(`${message} in an untrusted reply`))).toBe(false);
  }
  const timeout = preflightRpcError({ code: 'TIMEOUT' });
  expect(isTransientRpcUnavailableError(new RpcAnswerError(3, 'eth_getProof', timeout))).toBe(true);
  for (const code of [401, 403, -32602]) {
    expect(isTransientRpcUnavailableError(failure(serialized(code).message))).toBe(false);
  }
});

const startGateway = async (fixture: Fixture, network: ReturnType<typeof tlsUpstream>, env: NodeJS.ProcessEnv = {}) => {
  const child = fixture.launch(
    'gateway',
    'jurisdictions/scripts/usdc-cross-j-preflight/operators/gateway.ts',
    ['--api-base', fixture.apiBase],
    {
      ...env,
      PATH: process.env['PATH'],
      NODE_EXTRA_CA_CERTS: network.cert,
      ETH_SEPOLIA_RPC: fixture.rpcUpstreams.get('/rpc'),
      ARB_SEPOLIA_RPC: network.url + '/rpc2',
      POC_HYPERRPC_ETHEREUM_RECEIPT_BATCH_CALLS: '2',
      POC_HYPERRPC_11155111_RPC: network.url + '/rpc',
      POC_RPC_READ_PACING: '1',
      POC_RPC_RECEIPT_INTERVAL_MS: '150',
    },
  );
  await until('gateway', async () => {
    if (child.exitCode !== null) throw new Error('GATEWAY_EXIT');
    return readFileSync(join(fixture.root, 'gateway.log'), 'utf8').includes('service.listen');
  });
};

const transactions = async (fixture: Fixture, path: string) => {
  const provider = createXlnJsonRpcProvider(fixture.rpcUpstreams.get(path)!);
  try {
    const logs = await provider.getLogs({
      address: fixture.chains[path === '/rpc' ? 0 : 1]!.tokens.USDC.address,
      fromBlock: 1,
    });
    return [logs[0]!, logs.at(-1)!].map(({ blockNumber: height, blockHash }) => ({ height, blockHash }));
  } finally {
    provider.destroy();
  }
};

const withGateway = async (run: (fixture: Fixture, network: ReturnType<typeof tlsUpstream>) => Promise<void>) => {
  const fixture = await createUsdcFixture({ operators: 'defer' });
  try {
    fixture.closeGateway();
    const network = tlsUpstream(fixture);
    try {
      await startGateway(fixture, network);
      await run(fixture, network);
    } finally {
      network.close();
    }
  } finally {
    await fixture.close();
  }
};

test(
  'Gateway binds sparse HyperRPC replies by id and cancels queued reads before dispatch',
  () =>
    withGateway(async (fixture, network) => {
      const blocks = await transactions(fixture, '/rpc');
      const [first, last] = blocks;
      expect(last!.height - first!.height).toBeGreaterThan(1);
      const url = fixture.apiBase + '/rpc';
      const raw = createXlnJsonRpcProvider(url, 11155111);
      try {
        for (const bad of [
          [],
          [first!.height],
          [{ height: first!.height }],
          [{ ...first, blockHash: '0x00' }],
          [{ ...first, height: 0 }],
          [{ ...first, height: 1.5 }],
          [{ ...first, chainId: 421614 }],
          [first, first],
          [last, first],
          [...blocks, last],
        ]) {
          await expect(raw.send(RPC_RECEIPT_BATCH_METHOD, [bad])).rejects.toThrow();
        }
      } finally {
        raw.destroy();
      }
      expect(network.sent).toHaveLength(0);
      const batch = createRpcReceiptBatch(url, 2);
      const receipts = await batch.read(blocks);
      expect(receipts).toHaveLength(2);
      for (const [index, result] of receipts.entries()) {
        if (!Array.isArray(result)) throw new Error('RECEIPTS_MISSING');
        expect(result[0].blockHash).toBe(blocks[index]!.blockHash);
      }
      expect(network.sent[0]).toMatchObject({
        path: '/rpc',
        methods: ['eth_getBlockReceipts', 'eth_getBlockReceipts'],
        heights: blocks.map(b => b.height),
      });
      const abort = new AbortController();
      const queued = createRpcReceiptBatch(url, 2, abort.signal);
      const pending = Promise.allSettled(Array.from({ length: 3 }, () => queued.read(blocks)));
      await Bun.sleep(100);
      abort.abort();
      for (const reply of await pending) {
        expect(reply.status).toBe('rejected');
        if (reply.status === 'rejected') expect(reply.reason).toBeInstanceOf(RpcTransportUnavailableError);
      }
      network.state.fault = 'omit';
      await expect(batch.read(blocks)).rejects.toThrow('J_WATCHER_GATEWAY_REPLY_INVALID');
      expect(network.sent).toHaveLength(2);
      expect(network.sent[1]!.time - network.sent[0]!.time).toBeGreaterThan(12_000);
    }),
  60_000,
);

test(
  'paced archive Gateway maps availability but rejects invalid replies and wrong branches',
  () =>
    withGateway(async (fixture, network) => {
      const blocks = await transactions(fixture, '/rpc2');
      const block = blocks[0]!;
      const url = fixture.apiBase + '/rpc2';
      const archive = createRpcReceiptBatch(url, 'individual');
      await expect(archive.read([{ ...block, blockHash: ZeroHash }])).rejects.toThrow(
        'J_WATCHER_GATEWAY_REPLY_INVALID',
      );
      for (const fault of ['omit', 'generic', 'malformed', 'duplicate', 'both', 'busy', 'timeout'] as const) {
        network.state.fault = fault;
        const failure = await archive.read([block]).catch((error: unknown) => error);
        const transient = fault === 'busy' || fault === 'timeout';
        expect(failure).toBeInstanceOf(Error);
        expect(failure instanceof RpcTransportUnavailableError).toBe(transient);
        expect(isTransientRpcUnavailableError(failure)).toBe(transient);
      }
      await until('timeout-abort', async () => network.state.cancelled === 1);
      const owner = new AbortController();
      const active = createRpcReceiptBatch(url, 'individual', owner.signal).read([block]);
      await until('active', async () => network.sent.length === 9);
      owner.abort();
      await expect(active).rejects.toThrow('RPC_BATCH_CANCELLED');
      await until('disconnect', async () => network.state.cancelled === 2);
      expect(
        network.sent.every(
          s => s.path === '/rpc2' && s.methods.length === 1 && s.methods[0] === 'eth_getBlockReceipts',
        ),
      ).toBe(true);
      for (const [i, call] of network.sent.slice(1).entries())
        expect(call.time - network.sent[i]!.time).toBeGreaterThan(100);
    }),
  60_000,
);

test('cancelling a delivered block keeps it confirmable by a longer overlapping HyperRPC read', async () => {
  const fixture = await createUsdcFixture({ operators: 'defer' });
  fixture.closeGateway();
  const network = tlsUpstream(fixture);
  const url = fixture.apiBase + '/rpc';
  const provider = createXlnJsonRpcProvider(fixture.rpcUpstreams.get('/rpc')!);
  const hold = Promise.withResolvers<void>();
  try {
    const address = fixture.chains[0]!.tokens.USDC.address;
    const [first, second] = await provider.getLogs({ address, fromBlock: 1 });
    const access = receiptSession(fixture.root);
    await startGateway(fixture, network, access.gateway);
    const logs = () => readFileSync(join(fixture.root, 'gateway.log'), 'utf8');
    const scope = (role: 'user' | 'hub' | 'mm') =>
      createRpcReceiptBatch(url, 2, undefined, undefined, access.watcher(role).XLN_J_WATCHER_RECEIPT_TOKEN!)
        .openRange!();
    const read = (range: ReturnType<typeof scope>, to: number) =>
      readAuthenticatedReceiptRange((m, p) => provider.send(m, p), first!.blockNumber, to, [address], {
        receiptBatch: range.batch,
      });
    network.state.hold = hold.promise;
    const short = scope('hub');
    const single = read(short, first!.blockNumber);
    await until('first receipt dispatch', async () => network.sent.length === 1);
    const long = scope('mm');
    const both = read(long, second!.blockNumber);
    await until('shared first block', async () => logs().includes('"event":"shared"'));
    hold.resolve();
    await single;
    await short.settle(false);
    const verified = await both;
    await long.settle(true);
    expect(logs()).toContain('"accepted":2');
    await until('both sets stored', async () => logs().match(/"event":"completed"/g)?.length === 2);
    const again = scope('user');
    expect(await read(again, second!.blockNumber)).toEqual(verified);
    await again.settle(true);
    expect(network.sent.map(request => request.heights)).toEqual([[first!.blockNumber], [second!.blockNumber]]);
  } finally {
    hold.resolve();
    provider.destroy();
    network.close();
    await fixture.close();
  }
}, 60_000);

test('two sequential HyperRPC chunks finish under byte pressure and a partial hit fetches only the last set', async () => {
  const fixture = await createUsdcFixture({ operators: 'defer' });
  fixture.closeGateway();
  const network = tlsUpstream(fixture);
  const direct = createXlnJsonRpcProvider(fixture.rpcUpstreams.get('/rpc')!);
  const url = fixture.apiBase + '/rpc';
  const client = createXlnJsonRpcProvider(url, 11155111);
  try {
    const address = fixture.chains[0]!.tokens.USDC.address;
    const blocks = await direct.getLogs({ address, fromBlock: 1 });
    expect(blocks).toHaveLength(3);
    const from = blocks[0]!.blockNumber;
    const to = blocks[2]!.blockNumber;
    const reference = await readAuthenticatedReceiptRange((m, p) => direct.send(m, p), from, to, [address]);
    const sizes = await Promise.all(
      blocks.map(async b =>
        Buffer.byteLength(safeStringify(await direct.send('eth_getBlockReceipts', [toQuantity(b.blockNumber)]))),
      ),
    );
    const budget = sizes[0]! + sizes[1]!;
    expect(sizes[2]!).toBeLessThanOrEqual(budget);
    const access = receiptSession(fixture.root);
    await startGateway(fixture, network, { ...access.gateway, POC_RECEIPT_PENDING_BYTES: String(budget) });
    const read = async (role: 'user' | 'hub' | 'mm') => {
      const token = access.watcher(role).XLN_J_WATCHER_RECEIPT_TOKEN!;
      const range = createRpcReceiptBatch(url, 2, undefined, undefined, token).openRange!();
      const result = await readAuthenticatedReceiptRange((m, p) => client.send(m, p), from, to, [address], {
        receiptBatch: range.batch,
      });
      expect(result).toEqual(reference);
      await range.settle(true);
    };
    await read('user');
    const logs = () => readFileSync(join(fixture.root, 'gateway.log'), 'utf8');
    expect(logs()).toContain('"reason":"bytes"');
    expect(logs().match(/"event":"retained"/g)).toHaveLength(2);
    expect(network.sent.map(r => r.heights)).toEqual([[from, blocks[1]!.blockNumber], [to]]);
    await read('hub');
    expect(network.sent.map(r => r.heights)).toEqual([[from, blocks[1]!.blockNumber], [to], [to]]);
    await read('mm');
    expect(network.sent).toHaveLength(3);
    expect(logs().match(/"event":"completed"/g)).toHaveLength(3);
    expect(logs().match(/"outcome":"hit"/g)).toHaveLength(5);
    console.log('HYPERRPC_BYTE_LIMIT', budget, sizes);
  } finally {
    direct.destroy();
    client.destroy();
    network.close();
    await fixture.close();
  }
}, 60_000);
