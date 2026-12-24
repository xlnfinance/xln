import { describe, expect, test } from 'bun:test';
import { Store } from 'mppx';
import {
  createAgentPayer,
  createPaidService,
  formatXlnCurrency,
  type StoredAgentIntent,
} from '../../../node/api/payments/agent-sdk';
import type {
  RuntimeAdapter,
  RuntimeAdapterEntityCoreDoc,
  RuntimeAdapterFrameReceipt,
  RuntimeAdapterFrameReceiptResponse,
  RuntimeAdapterPaymentRoutesResponse,
  RuntimeAdapterReadQuery,
  RuntimeAdapterSendOptions,
  RuntimeAdapterSendResult,
} from '../../../node/api/runtime-adapter/types';
import { buildHtlcFinalizedEventPayload, buildHtlcReceivedEventPayload } from '../../../protocol/htlc/events';
import { safeStringify } from '../../../protocol/serialization';

const chainId = 31337;
const depositoryAddress = `0x${'22'.repeat(20)}`;
const currency = formatXlnCurrency({ chainId, depositoryAddress, tokenId: 1 });
const payerEntity = `0x${'11'.repeat(32)}`;
const hubEntity = `0x${'aa'.repeat(32)}`;
const merchantEntity = `0x${'33'.repeat(32)}`;
const signerId = `0x${'55'.repeat(20)}`;
const runtimeId = `0x${'66'.repeat(20)}`;
const serverFingerprint = `0x${'77'.repeat(32)}`;

class MockParticipantAdapter {
  status: RuntimeAdapter['status'] = 'connected';
  commandReady = true;
  authLevel: RuntimeAdapter['authLevel'] = 'admin';
  commandLaneKind: RuntimeAdapter['commandLaneKind'] = 'owner';
  runtimeId = runtimeId;
  serverFingerprint = serverFingerprint;
  currentHeight = 5;
  nextCommandSequence = 1;
  sent: Array<{ input: unknown; options: RuntimeAdapterSendOptions | undefined }> = [];
  private seenCommandIds = new Set<string>();
  disableDedup = false;
  receipts: RuntimeAdapterFrameReceipt[] = [];
  routeFee = 10n;
  onSend?: (commandId: string, description: string, amount: bigint, hashlock: string) => void;

  async ensureOwnerCommandLane(): Promise<void> {}

  async send(input: unknown, options?: RuntimeAdapterSendOptions): Promise<RuntimeAdapterSendResult> {
    const commandId = options?.commandId ?? 'cmd';
    if (!this.disableDedup && this.seenCommandIds.has(commandId)) return { height: this.currentHeight };
    this.seenCommandIds.add(commandId);
    this.sent.push({ input, options });
    this.nextCommandSequence += 1;
    const txData = (input as { entityInputs: Array<{ entityTxs: Array<{ data: { description?: string; amount: bigint } }> }> })
      .entityInputs[0]?.entityTxs[0]?.data;
    const description = txData?.description ?? '';
    const amount = txData?.amount ?? 0n;
    const hashlock = `0x${Buffer.from(commandId).toString('hex').padEnd(64, '0').slice(0, 64)}`;
    this.onSend?.(commandId, description, amount, hashlock);
    return { height: this.currentHeight };
  }

  async read<T>(path: string, query: RuntimeAdapterReadQuery = {}): Promise<T> {
    if (path === 'payment-routes') {
      const response: RuntimeAdapterPaymentRoutesResponse = {
        routes: [{
          path: [payerEntity, hubEntity, merchantEntity],
          totalFee: this.routeFee.toString(),
          senderAmount: (1000n + this.routeFee).toString(),
          recipientAmount: '1000',
        }],
      };
      return response as T;
    }
    if (path.startsWith('entity/')) {
      const doc: RuntimeAdapterEntityCoreDoc = {
        entityId: payerEntity,
        config: {
          mode: 'proposer-based',
          threshold: 1n,
          validators: [signerId],
          shares: { [signerId]: 1n },
          jurisdiction: { name: 'anvil', chainId, entityRegistryAddress: depositoryAddress, depositoryAddress },
        },
        reserves: {},
        accounts: [],
        txQueue: [],
        pendingFrames: 0,
      };
      return doc as T;
    }
    if (path === 'frame-receipts') {
      // The same page bounds as readRuntimeFrameReceipts: at most 500 frames, never past the head.
      const fromHeight = query.fromHeight ?? 1;
      const toHeight = Math.min(this.currentHeight, query.toHeight ?? this.currentHeight, fromHeight + 499);
      const receipts = this.receipts.filter(frame => frame.height >= fromHeight && frame.height <= toHeight);
      const res: RuntimeAdapterFrameReceiptResponse = { fromHeight, toHeight, returned: receipts.length, receipts };
      return res as T;
    }
    throw new Error(`UNEXPECTED_READ:${path}`);
  }
}

const makeAdapter = (mock: MockParticipantAdapter): RuntimeAdapter => mock as unknown as RuntimeAdapter;

const createLinkedPair = (failWithReason?: string) => {
  const payerMock = new MockParticipantAdapter();
  const merchantMock = new MockParticipantAdapter();
  const pair = { payerMock, merchantMock, failWithReason };

  payerMock.onSend = (_commandId, description, amount, hashlock) => {
    payerMock.currentHeight += 1;
    payerMock.receipts.push({
      height: payerMock.currentHeight,
      timestamp: payerMock.currentHeight * 1000,
      logs: [{
        id: 1,
        timestamp: payerMock.currentHeight * 1000,
        level: 'info',
        category: 'runtime',
        message: 'HtlcInitiated',
        entityId: payerEntity,
        data: {
          entityId: payerEntity,
          toEntity: merchantEntity,
          tokenId: 1,
          amount: amount.toString(),
          senderAmount: (amount + payerMock.routeFee).toString(),
          hashlock,
          description,
        },
      }],
    });
    payerMock.currentHeight += 1;
    if (pair.failWithReason) {
      payerMock.receipts.push({
        height: payerMock.currentHeight,
        timestamp: payerMock.currentHeight * 1000,
        logs: [{
          id: 2,
          timestamp: payerMock.currentHeight * 1000,
          level: 'warn',
          category: 'runtime',
          message: 'HtlcFailed',
          entityId: payerEntity,
          data: { entityId: payerEntity, toEntity: hubEntity, hashlock, reason: pair.failWithReason },
        }],
      });
      return;
    }
    payerMock.receipts.push({
      height: payerMock.currentHeight,
      timestamp: payerMock.currentHeight * 1000,
      logs: [{
        id: 2,
        timestamp: payerMock.currentHeight * 1000,
        level: 'info',
        category: 'runtime',
        message: 'HtlcFinalized',
        entityId: payerEntity,
        data: buildHtlcFinalizedEventPayload({
          entityId: payerEntity,
          toEntity: hubEntity,
          tokenId: 1,
          amount: amount + payerMock.routeFee,
          hashlock,
          startedAtMs: 1000,
          finalizedAtMs: 1042,
        }),
      }],
    });
    merchantMock.currentHeight += 1;
    merchantMock.receipts.push({
      height: merchantMock.currentHeight,
      timestamp: merchantMock.currentHeight * 1000,
      logs: [{
        id: 1,
        timestamp: merchantMock.currentHeight * 1000,
        level: 'info',
        category: 'runtime',
        message: 'HtlcReceived',
        entityId: merchantEntity,
        data: buildHtlcReceivedEventPayload({
          entityId: merchantEntity,
          fromEntity: hubEntity,
          toEntity: merchantEntity,
          tokenId: 1,
          amount,
          hashlock,
          description,
          receivedAtMs: 1040,
        }),
      }],
    });
  };

  return pair;
};

describe('agent-sdk A2A and paid Qwen inference parity', () => {
  test('formatXlnCurrency validates inputs cleanly', () => {
    expect(currency).toBe(`xln:eip155:31337/depository:${depositoryAddress}/token:1`);
    expect(() => formatXlnCurrency({ chainId: 0, depositoryAddress, tokenId: 1 })).toThrow('AGENT_SDK_CHAIN_INVALID');
    expect(() => formatXlnCurrency({ chainId, depositoryAddress: '0x123', tokenId: 1 })).toThrow('AGENT_SDK_DEPOSITORY_INVALID');
    expect(() => formatXlnCurrency({ chainId, depositoryAddress, tokenId: 0 })).toThrow('AGENT_SDK_TOKEN_INVALID');
  });

  test('A2A payAgent prepares, settles, skips send on settled retry even without runtime dedup, and rejects invalid caps', async () => {
    const { payerMock } = createLinkedPair();
    // Disable mock commandId dedup so only SDK status pre-check can prevent a second adapter.send().
    payerMock.disableDedup = true;
    const intents = Store.memory<Record<string, StoredAgentIntent>>();
    const rawPayer = createAgentPayer({
      adapter: makeAdapter(payerMock),
      entityId: payerEntity,
      signerId,
      intents,
    });
    const req = {
      commandId: 'a2a-order-00000001',
      targetEntityId: merchantEntity,
      tokenId: 1,
      amount: '1000',
      maxDebit: '1050',
      pollIntervalMs: 5,
    };

    const first = await rawPayer.payAgent(req);
    expect(first.status).toBe('settled');
    expect(first.senderAmount).toBe('1010');
    expect(payerMock.sent).toHaveLength(1);

    const saved = await intents.get(req.commandId);
    expect(saved).toBeDefined();
    if (!saved) throw new Error('expected saved intent');
    const verifiedStatus = await rawPayer.readPaymentStatus(saved.payment);
    expect(verifiedStatus.status).toBe('settled');
    expect(verifiedStatus.hashlock).toBe(first.hashlock);
    expect(verifiedStatus.senderAmount).toBe('1010');

    const retry = await rawPayer.payAgent(req);
    expect(retry.hashlock).toBe(first.hashlock);
    expect(retry.terminalHeight).toBe(first.terminalHeight);
    expect(payerMock.sent).toHaveLength(1);

    await expect(rawPayer.payAgent({ ...req, maxDebit: 'bad' })).rejects.toThrow('AGENT_PAYMENT_INVALID:amount');
    await expect(rawPayer.payAgent({ ...req, amount: '999' })).rejects.toThrow('AGENT_PAYMENT_SAVED_INTENT_MISMATCH');

    const sharedIntents = Store.memory<Record<string, StoredAgentIntent>>();
    const firstSigner = createAgentPayer({
      adapter: makeAdapter(payerMock),
      entityId: payerEntity,
      signerId,
      intents: sharedIntents,
    });
    const otherSigner = createAgentPayer({
      adapter: makeAdapter(payerMock),
      entityId: payerEntity,
      signerId: `0x${'99'.repeat(20)}`,
      intents: sharedIntents,
    });
    await firstSigner.payAgent({ ...req, commandId: 'a2a-signer-order-01' });
    await expect(otherSigner.payAgent({ ...req, commandId: 'a2a-signer-order-01' })).rejects.toThrow(
      'AGENT_PAYMENT_SAVED_INTENT_MISMATCH',
    );
  });

  test('A2A payAgent fails loudly on incomplete settled receipt', async () => {
    const mock = new MockParticipantAdapter();
    mock.onSend = (_cid, description, amount) => {
      mock.currentHeight += 1;
      mock.receipts.push({
        height: mock.currentHeight,
        timestamp: mock.currentHeight * 1000,
        logs: [{
          id: 1,
          timestamp: mock.currentHeight * 1000,
          level: 'info',
          category: 'runtime',
          message: 'HtlcInitiated',
          entityId: payerEntity,
          data: {
            entityId: payerEntity,
            toEntity: merchantEntity,
            tokenId: 1,
            amount: amount.toString(),
            senderAmount: (amount + mock.routeFee).toString(),
            hashlock: `0x${'ab'.repeat(32)}`,
            description,
          },
        }],
      });
      mock.currentHeight += 1;
      // Missing hashlock / non-matching terminal receipt triggers incomplete vs unresolved -> supply missing hashlock directly?
      mock.receipts.push({
        height: mock.currentHeight,
        timestamp: mock.currentHeight * 1000,
        logs: [{
          id: 2,
          timestamp: mock.currentHeight * 1000,
          level: 'info',
          category: 'runtime',
          message: 'HtlcFinalized',
          entityId: payerEntity,
          data: { entityId: payerEntity, hashlock: `0x${'ab'.repeat(32)}` },
        }],
      });
    };
    const payer = createAgentPayer({
      adapter: makeAdapter(mock),
      entityId: payerEntity,
      signerId,
      intents: Store.memory<Record<string, StoredAgentIntent>>(),
    });
    // Force missing terminal height in mocked frame receipt -> status settled without terminalHeight -> incomplete.
    const origRead = mock.read.bind(mock);
    mock.read = async <T>(path: string, query?: RuntimeAdapterReadQuery): Promise<T> => {
      const res = await origRead<T>(path, query);
      if (path === 'frame-receipts') {
        const page = res as unknown as RuntimeAdapterFrameReceiptResponse;
        for (const r of page.receipts) {
          if (r.logs.some(l => l.message === 'HtlcFinalized')) {
            (r as { height: number | undefined }).height = undefined;
          }
        }
      }
      return res;
    };
    await expect(
      payer.payAgent({
        commandId: 'a2a-incomplete-0001',
        targetEntityId: merchantEntity,
        tokenId: 1,
        amount: '1000',
        maxDebit: '1050',
        pollIntervalMs: 5,
      }),
    ).rejects.toThrow('AGENT_PAYMENT_SETTLED_RECEIPT_INCOMPLETE');
  });

  test('a refused payment is reported, and the same order can be paid again once it was refunded', async () => {
    const pair = createLinkedPair('INSUFFICIENT_ROUTE_LIQUIDITY');
    const { payerMock, merchantMock } = pair;
    const payer = createAgentPayer({
      adapter: makeAdapter(payerMock),
      entityId: payerEntity,
      signerId,
      intents: Store.memory<Record<string, StoredAgentIntent>>(),
    });

    const order = {
      commandId: 'a2a-fail-00000001',
      targetEntityId: merchantEntity,
      tokenId: 1,
      amount: '1000',
      maxDebit: '1050',
      pollIntervalMs: 5,
    };
    await expect(payer.payAgent(order)).rejects.toThrow('AGENT_PAYMENT_FAILED:INSUFFICIENT_ROUTE_LIQUIDITY');
    expect(payerMock.sent).toHaveLength(1);
    pair.failWithReason = undefined;
    // The refund may be long ago when the agent comes back.
    payerMock.currentHeight += 20_000;
    const paid = await payer.payAgent(order);
    expect(paid.commandId).toBe(order.commandId);
    expect(payerMock.sent).toHaveLength(2);
    expect(payerMock.sent[1]?.options?.commandId).not.toBe(payerMock.sent[0]?.options?.commandId);
    // The merchant recognises the order, not the attempt.
    expect(merchantMock.receipts[0]?.logs[0]?.data?.['description']).toBe(`xln-agent:${order.commandId}`);
    expect((await payer.payAgent(order)).hashlock).toBe(paid.hashlock);
    expect(payerMock.sent).toHaveLength(2);
  });

  test('an order far older than the merchant head still gives access after it is paid', async () => {
    const { payerMock, merchantMock } = createLinkedPair();
    merchantMock.currentHeight = 60_000;
    const realm = 'old-order.local';
    const service = createPaidService({
      adapter: makeAdapter(merchantMock),
      recipient: merchantEntity,
      currency,
      realm,
      secretKey: 'test-old-order-hmac-secret-32-byte',
    });
    const order = service.issueOrder({ orderId: 'merchant-old-order-01', amount: '1000', fromHeight: 1 });
    const shop = Bun.serve({
      hostname: '127.0.0.1', port: 0,
      fetch: request => service.serve(order, request, () => Response.json({ access: true })),
    });
    try {
      const buyer = createAgentPayer({
        adapter: makeAdapter(payerMock),
        entityId: payerEntity,
        signerId,
        intents: Store.memory<Record<string, StoredAgentIntent>>(),
      });
      for (const protocol of ['mpp', 'x402'] as const) {
        const response = await buyer.fetchPaid(`http://127.0.0.1:${shop.port}/`, {
          protocol, realm, recipient: merchantEntity, currency, maxDebit: '1050',
        });
        expect(response.status).toBe(200);
        expect(await response.json()).toEqual({ access: true });
        // The next customer comes much later: the receipt now lies behind many pages.
        merchantMock.currentHeight += 20_000;
      }
      expect(payerMock.sent).toHaveLength(1);
    } finally {
      await shop.stop(true);
    }
  });

  test('paid Qwen inference works end-to-end over both MPP and x402 with real HTTP 402 gating and idempotency', async () => {
    const { payerMock, merchantMock } = createLinkedPair();
    const realm = 'qwen-agent.local';
    const service = createPaidService({
      adapter: makeAdapter(merchantMock),
      recipient: merchantEntity,
      currency,
      realm,
      secretKey: 'test-qwen-inference-hmac-secret-32b',
    });

    let upstreamCalls = 0;
    const qwenUpstream = Bun.serve({
      hostname: '127.0.0.1', port: 0,
      async fetch(req) {
        upstreamCalls += 1;
        const body = (await req.json()) as { model: string; messages: Array<{ content: string }> };
        return Response.json({
          id: `chatcmpl-${upstreamCalls}`,
          model: body.model,
          choices: [{ index: 0, message: { role: 'assistant', content: `Qwen OK: ${body.messages[0]?.content}` } }],
        });
      },
    });

    const orders = new Map<string, ReturnType<typeof service.issueOrder>>();
    const fulfilled = new Map<string, unknown>();
    const paidProxy = Bun.serve({
      hostname: '127.0.0.1', port: 0,
      async fetch(request) {
        const orderId = request.headers.get('x-order-id')?.trim() ?? '';
        if (orderId.length < 16 || orderId.length > 128) {
          return Response.json({ error: 'ORDER_ID_HEADER_REQUIRED' }, { status: 400 });
        }
        const order = orders.get(orderId) ?? service.issueOrder({ orderId, amount: '1000' });
        orders.set(orderId, order);
        const body = (await request.clone().json().catch(() => ({}))) as { prompt?: string };
        return service.serve(order, request, async () => {
          const cached = fulfilled.get(orderId);
          if (cached) return Response.json(cached);
          const upstream = await fetch(`http://127.0.0.1:${qwenUpstream.port}/v1/chat/completions`, {
            method: 'POST',
            headers: { 'content-type': 'application/json' },
            body: safeStringify({ model: 'qwen2.5:0.5b', messages: [{ role: 'user', content: body.prompt ?? 'ping' }] }),
          });
          const data = await upstream.json();
          fulfilled.set(orderId, data);
          return Response.json(data);
        });
      },
    });

    try {
      const endpoint = `http://127.0.0.1:${paidProxy.port}/v1/chat/completions`;
      const missingOrder = await fetch(endpoint, { method: 'POST' });
      expect(missingOrder.status).toBe(400);

      const unpaid = await fetch(endpoint, { method: 'POST', headers: { 'x-order-id': 'qwen-unpaid-000001' } });
      expect(unpaid.status).toBe(402);

      const intents = Store.memory<Record<string, StoredAgentIntent>>();
      const buyer = createAgentPayer({
        adapter: makeAdapter(payerMock),
        entityId: payerEntity,
        signerId,
        intents,
      });

      const mppResponse = await buyer.fetchPaid(endpoint, {
        protocol: 'mpp',
        realm,
        recipient: merchantEntity,
        currency,
        maxDebit: '1050',
        init: {
          method: 'POST',
          headers: { 'content-type': 'application/json', 'x-order-id': 'qwen-mpp-order-0001' },
          body: safeStringify({ prompt: 'pay via mpp' }),
        },
      });
      expect(mppResponse.status).toBe(200);
      expect(mppResponse.headers.get('Payment-Receipt')).toBeTruthy();
      const mppJson = (await mppResponse.json()) as { model: string; choices: Array<{ message: { content: string } }> };
      expect(mppJson.model).toBe('qwen2.5:0.5b');
      expect(mppJson.choices[0]?.message.content).toBe('Qwen OK: pay via mpp');
      expect(payerMock.sent).toHaveLength(1);

      // Re-fetching an already paid order hits cache without charging or calling upstream Qwen again.
      const mppReplay = await buyer.fetchPaid(endpoint, {
        protocol: 'mpp',
        realm,
        recipient: merchantEntity,
        currency,
        maxDebit: '1050',
        init: {
          method: 'POST',
          headers: { 'content-type': 'application/json', 'x-order-id': 'qwen-mpp-order-0001' },
          body: safeStringify({ prompt: 'pay via mpp' }),
        },
      });
      expect(mppReplay.status).toBe(200);
      expect(payerMock.sent).toHaveLength(1);
      expect(upstreamCalls).toBe(1);

      const x402Response = await buyer.fetchPaid(endpoint, {
        protocol: 'x402',
        realm,
        recipient: merchantEntity,
        currency,
        maxDebit: '1050',
        init: {
          method: 'POST',
          headers: {
            'content-type': 'application/json',
            'x-order-id': 'qwen-x402-order-0001',
          },
          body: safeStringify({ prompt: 'pay via x402' }),
        },
      });
      expect(x402Response.status).toBe(200);
      expect(x402Response.headers.get('PAYMENT-RESPONSE')).toBeTruthy();
      const x402Json = (await x402Response.json()) as { choices: Array<{ message: { content: string } }> };
      expect(x402Json.choices[0]?.message.content).toBe('Qwen OK: pay via x402');
      expect(payerMock.sent).toHaveLength(2);
      expect(upstreamCalls).toBe(2);
    } finally {
      await paidProxy.stop(true);
      await qwenUpstream.stop(true);
    }
  });
});
