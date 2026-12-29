import type { ChildProcess } from 'node:child_process';
import { once } from 'node:events';
import { afterAll, beforeAll, expect, test } from 'bun:test';
import { ethers } from 'ethers';
import { createXlnJsonRpcProvider, DEFAULT_PRIVATE_KEY } from '../../../jurisdiction/adapter/kernel/factory';
import { classifyJAdapterFailure } from '../../../protocol/errors/j-adapter-failure';
import { createRpcChainIo } from '../../../jurisdiction/adapter/rpc/rpc-chain-io';
import { spawnChain } from '../../../support/process/owned-chain';

let anvil: ChildProcess;
let rpcUrl: string;

beforeAll(async () => {
  const reservation = Bun.serve({ hostname: '127.0.0.1', port: 0, fetch: () => new Response('reserved') });
  rpcUrl = `http://127.0.0.1:${reservation.port}`;
  const port = reservation.port;
  await reservation.stop(true);
  anvil = spawnChain(['--host', '127.0.0.1', '--port', String(port), '--quiet'], {
    stdio: ['ignore', 'ignore', 'inherit'],
  });
  for (let attempt = 0; attempt < 100; attempt += 1) {
    try {
      const response = await fetch(rpcUrl, {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: '{"jsonrpc":"2.0","id":1,"method":"eth_chainId","params":[]}',
      });
      if (response.ok) return;
    } catch {
      // Only readiness of this test-owned real Anvil socket is retried.
    }
    await Bun.sleep(25);
  }
  throw new Error('RPC_CLOSE_ANVIL_START_TIMEOUT');
});

afterAll(async () => {
  const ended = once(anvil, 'exit');
  anvil.kill('SIGTERM');
  await ended;
});

test('closing waits for an in-flight real RPC read before destroying its provider', async () => {
  const entered = Promise.withResolvers<void>();
  const release = Promise.withResolvers<void>();
  const proxy = Bun.serve({
    hostname: '127.0.0.1',
    port: 0,
    async fetch(request) {
      const body = await request.text();
      const response = await fetch(rpcUrl, {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body,
      });
      if (body.includes('"eth_blockNumber"')) {
        entered.resolve();
        await release.promise;
      }
      return response;
    },
  });
  const provider = createXlnJsonRpcProvider(`http://127.0.0.1:${proxy.port}`, 31337);
  try {
    const read = provider.getBlockNumber();
    await entered.promise;
    let closed = false;
    const close = Promise.resolve(provider.destroy()).then(() => {
      closed = true;
    });
    await Bun.sleep(20);
    expect(closed).toBe(false);
    expect(provider.destroyed).toBe(false);
    release.resolve();
    expect(await read).toBeGreaterThanOrEqual(0);
    await close;
    expect(provider.destroyed).toBe(true);
    await expect(provider.getBlockNumber()).rejects.toThrow('provider destroyed');
  } finally {
    release.resolve();
    await provider.destroy();
    await proxy.stop(true);
  }
});

test('real receipt polling settles before immediate adapter-provider shutdown', async () => {
  const provider = createXlnJsonRpcProvider(rpcUrl, 31337);
  const wallet = new ethers.Wallet(DEFAULT_PRIVATE_KEY, provider);
  const receiver = `0x${'12'.repeat(20)}`;
  const before = await provider.getBalance(receiver);
  const io = createRpcChainIo({ mode: 'rpc', chainId: 31337, rpcUrl }, provider, wallet);
  provider.pollingInterval = 1;
  try {
    await provider.send('evm_setAutomine', [false]);
    const tx = await wallet.sendTransaction({ to: receiver, value: 1n });
    const receipt = io.waitForReceipt(tx, 'close-race');
    await Bun.sleep(20);
    await provider.send('evm_mine', []);
    await Promise.all([provider.send('evm_mine', []), provider.send('evm_mine', [])]);
    expect((await receipt).hash).toBe(tx.hash);
    await provider.destroy();
    const observer = createXlnJsonRpcProvider(rpcUrl, 31337);
    try {
      expect(await observer.getBalance(receiver)).toBe(before + 1n);
      expect((await observer.getTransactionReceipt(tx.hash))?.status).toBe(1);
    } finally {
      await observer.destroy();
    }
  } finally {
    await provider.destroy();
  }
}, 15_000);

async function approvalFixture(initialAllowance: bigint) {
  const { createJAdapter } = await import('../../../jurisdiction/adapter');
  const { ERC20Mock__factory } = await import('../../../../jurisdictions/typechain-types');
  const provider = createXlnJsonRpcProvider(rpcUrl, 31337);
  provider.pollingInterval = 1;
  await provider.send('evm_setAutomine', [true]);
  const owner = new ethers.Wallet(DEFAULT_PRIVATE_KEY, provider);
  try {
    const token = await new ERC20Mock__factory(owner).deploy('Approval boundary', 'AB', 18, 1000n);
    await token.waitForDeployment();
    const tokenAddress = await token.getAddress();
    if (initialAllowance) {
      const nonce = Number(await provider.send('eth_getTransactionCount', [owner.address, 'pending']));
      await (await token.approve(tokenAddress, initialAllowance, { nonce })).wait();
    }
    const adapter = await createJAdapter({ mode: 'rpc', chainId: 31337, rpcUrl });
    return { adapter, tokenAddress, owner: owner.address, key: ethers.getBytes(DEFAULT_PRIVATE_KEY) };
  } finally {
    await provider.destroy();
  }
}

for (const initial of [0n, 5n])
  test(`approval without Entity telemetry reaches the requested allowance from ${initial}`, async () => {
    const { adapter, tokenAddress, owner, key } = await approvalFixture(initial);
    try {
      expect(await adapter.approveErc20(key, tokenAddress, tokenAddress, 999n)).toEqual([]);
      expect(await adapter.getErc20Allowance(tokenAddress, owner, tokenAddress)).toBe(999n);
    } finally {
      await adapter.close();
    }
  });

test('a revoke is one transaction and concurrent approvals never change one non-zero allowance to another', async () => {
  const { adapter, tokenAddress, owner, key } = await approvalFixture(5n);
  const observer = createXlnJsonRpcProvider(rpcUrl, 31337);
  const sentBy = async (work: () => Promise<unknown>): Promise<number> => {
    const before = Number(await observer.send('eth_getTransactionCount', [owner, 'latest']));
    await work();
    return Number(await observer.send('eth_getTransactionCount', [owner, 'latest'])) - before;
  };
  try {
    expect(await sentBy(() => adapter.approveErc20(key, tokenAddress, tokenAddress, 0n))).toBe(1);
    // USDT reverts a change between two non-zero allowances: the second approval must reset first.
    expect(await sentBy(() => Promise.all([100n, 200n].map(amount =>
      adapter.approveErc20(key, tokenAddress, tokenAddress, amount))))).toBe(3);
  } finally {
    await observer.destroy();
    await adapter.close();
  }
});

test('supplied noncanonical approval identity is rejected before nonce or allowance mutation', async () => {
  const { adapter, tokenAddress, owner, key } = await approvalFixture(5n);
  const observer = createXlnJsonRpcProvider(rpcUrl, 31337);
  try {
    for (const entityId of ['', '0x1', `0x${'AB'.repeat(32)}`]) {
      const nonce = await observer.send('eth_getTransactionCount', [owner, 'pending']);
      await expect(
        adapter.approveErc20(key, tokenAddress, tokenAddress, 999n, { entityId, tokenId: 1 }),
      ).rejects.toThrow('Invalid EntityId');
      expect(await observer.send('eth_getTransactionCount', [owner, 'pending'])).toBe(nonce);
      expect(await adapter.getErc20Allowance(tokenAddress, owner, tokenAddress)).toBe(5n);
    }
  } finally {
    await observer.destroy();
    await adapter.close();
  }
});

test('a transaction mined before the first block poll is still reported on a chain that makes no other block', async () => {
  let unseen = 2; // wait() asks once itself and once when it subscribes.
  const proxy = Bun.serve({
    hostname: '127.0.0.1',
    port: 0,
    async fetch(request) {
      const body = await request.text();
      const response = await fetch(rpcUrl, { method: 'POST', headers: { 'content-type': 'application/json' }, body });
      if (!body.includes('"eth_getTransactionReceipt"') || unseen === 0) return response;
      unseen -= 1;
      return Response.json({ ...await response.json() as object, result: null });
    },
  });
  const provider = createXlnJsonRpcProvider(`http://127.0.0.1:${proxy.port}`, 31337);
  provider.pollingInterval = 20;
  try {
    const wallet = new ethers.Wallet(DEFAULT_PRIVATE_KEY, provider);
    const sent = await wallet.sendTransaction({ to: wallet.address, value: 1n });
    expect((await sent.wait(1, 2_000))?.hash).toBe(sent.hash);
    expect(unseen).toBe(0);
  } finally {
    await provider.destroy();
    await proxy.stop(true);
  }
});

test('a block poll that outlives its subscription hides no block from the next one, and a lower tip is reported', async () => {
  const held = Promise.withResolvers<void>();
  const tips = [10, 10, 8];
  let polls = 0;
  const node = Bun.serve({
    hostname: '127.0.0.1',
    port: 0,
    async fetch(request) {
      const { id } = await request.json() as { id: number };
      const tip = tips[Math.min(polls, 2)]!;
      polls += 1;
      if (polls === 1) await held.promise;
      return Response.json({ jsonrpc: '2.0', id, result: `0x${tip.toString(16)}` });
    },
  });
  const provider = createXlnJsonRpcProvider(`http://127.0.0.1:${node.port}`, 31337);
  provider.pollingInterval = 20;
  try {
    const stale: number[] = [];
    const seen: number[] = [];
    const old = (block: number): void => void stale.push(block);
    await provider.on('block', old);
    while (polls < 1) await Bun.sleep(1);
    await provider.off('block', old);
    held.resolve();
    await provider.on('block', (block: number) => void seen.push(block));
    while (polls < 5) await Bun.sleep(5);
    expect(stale).toEqual([]);
    expect(seen).toEqual([10, 8]);
  } finally {
    held.resolve();
    await provider.destroy();
    await node.stop(true);
  }
});

test('a receipt that appears after its block is found without another block, and failed reads only delay it', async () => {
  const unhandled: unknown[] = [];
  const onUnhandled = (reason: unknown): void => void unhandled.push(reason);
  process.on('unhandledRejection', onUnhandled);
  let missing = 4; // The RPC shows the block at once and its receipt later.
  let receiptFailures = 2;
  let heightFailures = 2;
  const proxy = Bun.serve({
    hostname: '127.0.0.1',
    port: 0,
    async fetch(request) {
      const body = await request.text();
      const { id } = JSON.parse(body) as { id: number };
      const refuse = (): Response => Response.json({ jsonrpc: '2.0', id, error: { code: -32603, message: 'internal error' } });
      const receiptRead = body.includes('"eth_getTransactionReceipt"');
      if (receiptRead && missing > 0) {
        missing -= 1;
        return Response.json({ jsonrpc: '2.0', id, result: null });
      }
      if (receiptRead && receiptFailures > 0) {
        receiptFailures -= 1;
        return refuse();
      }
      // From here the receipt is known, so the next height read belongs to its confirmations.
      if (body.includes('"eth_blockNumber"') && missing === 0 && receiptFailures === 0 && heightFailures > 0) {
        heightFailures -= 1;
        return refuse();
      }
      return fetch(rpcUrl, { method: 'POST', headers: { 'content-type': 'application/json' }, body });
    },
  });
  const provider = createXlnJsonRpcProvider(`http://127.0.0.1:${proxy.port}`, 31337);
  provider.pollingInterval = 20;
  try {
    const wallet = new ethers.Wallet(DEFAULT_PRIVATE_KEY, provider);
    const sent = await wallet.sendTransaction({ to: wallet.address, value: 1n });
    expect((await sent.wait(1, 5_000))?.hash).toBe(sent.hash);
    expect([missing, receiptFailures, heightFailures]).toEqual([0, 0, 0]);
    await Bun.sleep(50);
    expect(unhandled).toEqual([]);
  } finally {
    process.off('unhandledRejection', onUnhandled);
    await provider.destroy().catch(() => undefined); // Reports the reads that this test refused.
    await proxy.stop(true);
  }
});

test.each(['no answer', 'headers and no body'] as const)('a silent node costs one time limit, and its connection closes: %s', async silence => {
  const held = Promise.withResolvers<void>();
  let closed = 0;
  const node = Bun.serve({
    hostname: '127.0.0.1',
    port: 0,
    async fetch(request) {
      request.signal.addEventListener('abort', () => { closed += 1; });
      if (silence === 'no answer') await held.promise;
      return new Response(new ReadableStream({
        async start(controller) {
          controller.enqueue(new TextEncoder().encode('{"jsonrpc":'));
          await held.promise;
          controller.close();
        },
      }), { headers: { 'content-type': 'application/json' } });
    },
  });
  const provider = createXlnJsonRpcProvider(`http://127.0.0.1:${node.port}`, 31337, 200);
  try {
    const started = performance.now();
    const error = await provider.getBlockNumber().then(() => null, (failure: unknown) => failure);
    expect(error).toMatchObject({ code: 'TIMEOUT' });
    expect(classifyJAdapterFailure(error).category).toBe('transient');
    expect(performance.now() - started).toBeLessThan(2_000);
    while (closed === 0) await Bun.sleep(5);
  } finally {
    held.resolve();
    await provider.destroy();
    await node.stop(true);
  }
});

const answering = (answer: (body: string, request: Request) => Response | Promise<Response>) => {
  const node = Bun.serve({ hostname: '127.0.0.1', port: 0, fetch: async request => answer(await request.text(), request) });
  return { node, url: `http://127.0.0.1:${node.port}` };
};

test('a node that limits its callers is asked again, but never beyond the one limit', async () => {
  let refusals = 2;
  const { node, url } = answering(body => {
    refusals -= 1;
    return refusals >= 0 ? new Response('slow down', { status: 429 })
      : Response.json({ jsonrpc: '2.0', id: (JSON.parse(body) as { id: number }).id, result: '0x7' });
  });
  const patient = createXlnJsonRpcProvider(url, 31337);
  const hurried = createXlnJsonRpcProvider(url, 31337, 1_000);
  try {
    expect(await patient.getBlockNumber()).toBe(7);
    refusals = Infinity;
    const started = performance.now();
    const error = await hurried.getBlockNumber().then(() => null, (failure: unknown) => failure);
    expect(classifyJAdapterFailure(error).category).toBe('transient');
    expect(performance.now() - started).toBeLessThan(1_500);
  } finally {
    await patient.destroy();
    await hurried.destroy();
    await node.stop(true);
  }
});

test('a redirect keeps the request, and a broadcast may take longer than a read', async () => {
  const target = answering(async (body, request) => {
    const { id, method } = JSON.parse(body) as { id: number; method: string };
    if (method === 'eth_sendRawTransaction') await Bun.sleep(600);
    return Response.json({ jsonrpc: '2.0', id, result: `${request.method} ${method}` });
  });
  const { node, url } = answering(() => new Response(null, { status: 302, headers: { location: target.url } }));
  const provider = createXlnJsonRpcProvider(url, 31337, 300);
  try {
    expect(await provider.send('eth_blockNumber', [])).toBe('POST eth_blockNumber');
    expect(await provider.send('eth_sendRawTransaction', ['0x'])).toBe('POST eth_sendRawTransaction');
  } finally {
    await provider.destroy();
    await node.stop(true);
    await target.node.stop(true);
  }
});

test('a sent transaction keeps its hash when the node is slow after the broadcast', async () => {
  const held = Promise.withResolvers<void>();
  let broadcasts = 0;
  const { node, url } = answering(async body => {
    if (broadcasts > 0 || body.includes('"eth_blockNumber"')) await held.promise;
    const response = await fetch(rpcUrl, { method: 'POST', headers: { 'content-type': 'application/json' }, body });
    if (body.includes('"eth_sendRawTransaction"')) {
      broadcasts += 1;
      await Bun.sleep(600);
    }
    return response;
  });
  const provider = createXlnJsonRpcProvider(url, 31337, 300);
  const direct = createXlnJsonRpcProvider(rpcUrl, 31337);
  try {
    const wallet = new ethers.Wallet(DEFAULT_PRIVATE_KEY, direct);
    const signed = await wallet.signTransaction(await wallet.populateTransaction({ to: wallet.address, value: 1n }));
    const sent = await provider.broadcastTransaction(signed);
    expect(sent.hash).toBe(ethers.Transaction.from(signed).hash!);
    expect((await direct.getTransactionReceipt(sent.hash))?.status).toBe(1);
  } finally {
    held.resolve();
    await provider.destroy().catch(() => undefined);
    await direct.destroy();
    await node.stop(true);
  }
});

test('a node that is down is a failure of the network and is asked again', async () => {
  const provider = createXlnJsonRpcProvider('http://127.0.0.1:1', 31337);
  try {
    const error = await provider.getBlockNumber().then(() => null, (failure: unknown) => failure);
    expect(error).toMatchObject({ code: 'NETWORK_ERROR' });
    expect(classifyJAdapterFailure(error).category).toBe('transient');
  } finally {
    await provider.destroy();
  }
});
