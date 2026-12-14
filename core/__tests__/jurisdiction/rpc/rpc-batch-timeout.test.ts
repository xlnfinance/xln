import { describe, expect, test } from 'bun:test';
import { sendRpcBatch } from '../../../jurisdiction/adapter/rpc-utils';
import { asRpcTxResponse } from '../../../jurisdiction/adapter/rpc/rpc-boundary';
import { RpcTransportUnavailableError } from '../../../jurisdiction/adapter/kernel/failure';
import { createRpcReceiptBatch } from '../../../jurisdiction/adapter/rpc/watcher/rpc-watcher-block-range';

describe('watcher receipt confirmation authority', () => {
  const token = 'ab'.repeat(32);
  const blocks = [{ height: 7, blockHash: `0x${'cd'.repeat(32)}` }];

  test('requires a loopback Gateway and closes each cancelled range independently', async () => {
    const url = 'http://127.0.0.1:8080/rpc';
    const create = (endpoint: string, credential: string) =>
      createRpcReceiptBatch(endpoint, 'individual', undefined, undefined, credential);
    for (const endpoint of [
      'http://127.0.0.1.example/rpc',
      'http://localhost@external.example/rpc',
      'http://user:pass@127.0.0.1/rpc',
      'http://0.0.0.0/rpc',
      'file:///rpc',
    ]) {
      expect(() => create(endpoint, token)).toThrow('J_WATCHER_RECEIPT_AUTH_INVALID');
    }
    for (const invalid of ['', token.slice(1), token.toUpperCase(), token + '0'])
      expect(() => create(url, invalid)).toThrow('J_WATCHER_RECEIPT_AUTH_INVALID');
    const scope = create(url, token).openRange!();
    await scope.settle(false);
    await expect(scope.batch.read(blocks)).rejects.toThrow('J_WATCHER_RECEIPT_SCOPE_CLOSED');
    await scope.settle(true);
  });

  test('a 307 cannot forward the capability and each range has a distinct owner', async () => {
    const arrivals: Array<{ path: string; watcher: string | null }> = [];
    const redirect = Bun.serve({
      hostname: '127.0.0.1',
      port: 0,
      fetch(request) {
        const path = new URL(request.url).pathname;
        arrivals.push({ path, watcher: request.headers.get('x-xln-watcher') });
        return path === '/rpc' ? Response.redirect(new URL('/other', request.url), 307) : new Response(null);
      },
    });
    try {
      const reader = createRpcReceiptBatch(redirect.url.origin + '/rpc', 2, undefined, undefined, token);
      for (let i = 0; i < 2; i++) {
        const scope = reader.openRange!();
        await expect(scope.batch.read(blocks)).rejects.toBeInstanceOf(RpcTransportUnavailableError);
        await scope.settle(false);
      }
      expect(arrivals.map(item => item.path)).toEqual(['/rpc', '/rpc']);
      expect(new Set(arrivals.map(item => item.watcher)).size).toBe(2);
      expect(arrivals.every(item => item.watcher?.startsWith(token + '.'))).toBe(true);
    } finally {
      await redirect.stop(true);
    }
  });
});

describe('RPC batch transport timeouts', () => {
  test('preserves the provider transaction receiver when awaiting a receipt', async () => {
    class ForeignTransaction {
      readonly hash = `0x${'ab'.repeat(32)}`;
      readonly #receipt = { status: 1 };

      async wait(): Promise<unknown> {
        return this.#receipt;
      }
    }

    const tx = asRpcTxResponse(new ForeignTransaction());
    expect(await tx.wait()).toEqual({ status: 1 });
  });

  test('fails fast when upstream accepts the request but never responds', async () => {
    const upstream = Promise.withResolvers<Response>();
    const server = Bun.serve({
      port: 0,
      fetch: () => upstream.promise,
    });
    const startedAt = performance.now();
    try {
      await expect(
        sendRpcBatch(
          `http://127.0.0.1:${server.port}`,
          [
            {
              id: 1,
              jsonrpc: '2.0',
              method: 'eth_chainId',
              params: [],
            },
          ],
          25,
        ),
      ).rejects.toThrow('RPC_BATCH_TIMEOUT:25');
      expect(performance.now() - startedAt).toBeLessThan(1_000);
    } finally {
      // The provider stays silent through both timeout assertions; teardown owns its pending handler.
      upstream.resolve(new Response(null, { status: 204 }));
      await server.stop(true);
    }
  }, 2_000);

  test('times out a provider that sends headers and then stalls the body', async () => {
    // The timeout used to end once headers arrived, so a stalled body hung
    // the watcher poll (and the frame waiting on it) forever.
    const server = Bun.serve({
      port: 0,
      fetch: () =>
        new Response(new ReadableStream({ start: controller => controller.enqueue(new TextEncoder().encode('[')) }), {
          headers: { 'content-type': 'application/json' },
        }),
    });
    try {
      const failure = await sendRpcBatch(
        `http://127.0.0.1:${server.port}`,
        [
          {
            id: 1,
            jsonrpc: '2.0',
            method: 'eth_chainId',
            params: [],
          },
        ],
        25,
      ).catch((error: unknown) => error);
      expect(failure).toBeInstanceOf(RpcTransportUnavailableError);
      expect((failure as Error).message).toBe('RPC_BATCH_TIMEOUT:25');
    } finally {
      await server.stop(true);
    }
  }, 2_000);

  test('rejects a malformed provider batch item instead of treating it as an empty response', async () => {
    const server = Bun.serve({
      port: 0,
      fetch: () => Response.json([{ id: '1', result: '0x1' }]),
    });
    try {
      await expect(
        sendRpcBatch(`http://127.0.0.1:${server.port}`, [
          {
            id: 1,
            jsonrpc: '2.0',
            method: 'eth_chainId',
            params: [],
          },
        ]),
      ).rejects.toThrow('RPC_BATCH_ITEM_ID_INVALID');
    } finally {
      await server.stop(true);
    }
  });

  test('keeps a successful JSON-RPC result free of a synthetic error', async () => {
    let reply: unknown = [{ jsonrpc: '2.0', id: 1, result: { number: '0x1' } }];
    const server = Bun.serve({
      port: 0,
      fetch: () => Response.json(reply),
    });
    try {
      const responses = await sendRpcBatch(`http://127.0.0.1:${server.port}`, [
        {
          id: 1,
          jsonrpc: '2.0',
          method: 'eth_getBlockByNumber',
          params: ['0x1', false],
        },
      ]);
      expect(responses.get(1)).toEqual({ id: 1, result: { number: '0x1' } });
      expect(responses.get(1)?.error).toBeUndefined();
      reply = [
        {
          jsonrpc: '2.0',
          id: 1,
          error: { code: 429, message: 'Your app has exceeded its compute units per second capacity.' },
        },
      ];
      const throttled = await sendRpcBatch(`http://127.0.0.1:${server.port}`, [
        { id: 1, jsonrpc: '2.0', method: 'eth_getBlockByNumber', params: ['0x1', false] },
      ]);
      expect(throttled.get(1)?.error).toEqual({
        code: 429,
        message: 'Your app has exceeded its compute units per second capacity.',
      });
      reply = [{ id: 1, error: { code: '429', message: 'Malformed error code' } }];
      await expect(
        sendRpcBatch(`http://127.0.0.1:${server.port}`, [
          { id: 1, jsonrpc: '2.0', method: 'eth_blockNumber', params: [] },
        ]),
      ).rejects.toThrow('RPC_BATCH_ITEM_ERROR_CODE_INVALID');
    } finally {
      await server.stop(true);
    }
  });
});
