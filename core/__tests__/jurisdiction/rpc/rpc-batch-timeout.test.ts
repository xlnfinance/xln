import { describe, expect, test } from 'bun:test';
import { readRpcBatch, sendRpcBatch, type RpcBatchRequest } from '../../../jurisdiction/adapter/rpc-utils';
import { asRpcTxResponse } from '../../../jurisdiction/adapter/rpc/rpc-boundary';
import { RpcAnswerError, RpcTransportUnavailableError } from '../../../protocol/errors/j-adapter-failure';

const chainId: RpcBatchRequest = { id: 1, jsonrpc: '2.0', method: 'eth_chainId', params: [] };

const serveRpc = (reply: (batch: unknown) => Response | Promise<Response>) => Bun.serve({
  hostname: '127.0.0.1',
  port: 0,
  async fetch(request) {
    return reply(await request.json());
  },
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
    let received: unknown;
    const server = serveRpc(batch => {
      received = batch;
      return upstream.promise;
    });
    const startedAt = performance.now();
    try {
      await expect(sendRpcBatch(server.url.href, [chainId], 25)).rejects.toThrow('RPC_BATCH_TIMEOUT:25');
      expect(received).toEqual([chainId]);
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
    const server = serveRpc(() => new Response(
      new ReadableStream({ start: controller => controller.enqueue(new TextEncoder().encode('[')) }),
      { headers: { 'content-type': 'application/json' } },
    ));
    try {
      const failure = await sendRpcBatch(server.url.href, [chainId], 25).catch((error: unknown) => error);
      expect(failure).toBeInstanceOf(RpcTransportUnavailableError);
      expect((failure as Error).message).toBe('RPC_BATCH_TIMEOUT:25');
    } finally {
      await server.stop(true);
    }
  }, 2_000);

  test('rejects a malformed provider batch item instead of treating it as an empty response', async () => {
    const server = serveRpc(() => Response.json([{ id: '1', result: '0x1' }]));
    try {
      await expect(sendRpcBatch(server.url.href, [chainId])).rejects.toThrow('RPC_BATCH_ITEM_ID_INVALID');
    } finally {
      await server.stop(true);
    }
  });

  test('a refusal of each call under HTTP 400 is an answer, and a throttle is an outage', async () => {
    // Observed at a public Arbitrum node for a range of 101 blocks, for every call of the batch.
    const refusal = { jsonrpc: '2.0', id: 1, error: { code: 35, message: 'ranges over 100 blocks are not supported on free plan' } };
    let status = 400;
    const server = serveRpc(() => Response.json([refusal], { status }));
    const read = () => readRpcBatch([{ method: 'eth_getLogs', params: [] }], batch => sendRpcBatch(server.url.href, batch))
      .catch((error: unknown) => error);
    try {
      expect(await read()).toBeInstanceOf(RpcAnswerError);
      status = 429;
      const throttled = await read();
      expect(throttled).toBeInstanceOf(RpcTransportUnavailableError);
      expect(throttled).not.toBeInstanceOf(RpcAnswerError);
    } finally {
      await server.stop(true);
    }
  });

  test('keeps a successful JSON-RPC result free of a synthetic error', async () => {
    const server = serveRpc(() => Response.json([{ jsonrpc: '2.0', id: 1, result: { number: '0x1' } }]));
    try {
      const responses = await sendRpcBatch(server.url.href, [{
        id: 1,
        jsonrpc: '2.0',
        method: 'eth_getBlockByNumber',
        params: ['0x1', false],
      }]);
      expect(responses.get(1)).toEqual({ id: 1, result: { number: '0x1' } });
      expect(responses.get(1)?.error).toBeUndefined();
    } finally {
      await server.stop(true);
    }
  });
});
