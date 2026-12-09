import { createHash, randomUUID } from 'node:crypto';
import { resolve } from 'node:path';
import { createAgentPayer, createPaidService } from '../../core/node/api/payments/agent-sdk';
import { safeStringify } from '../../core/protocol/serialization';
import { paymentIntentStore } from '../../cli/lib/agent-payments/intent-store';
import { connectParticipant } from '../../cli/scripts/agent-payments/connection';

const mode = process.argv.includes('--mode=client') ? 'client' : 'server';
const protocol = process.argv.includes('--protocol=x402') ? 'x402' : 'mpp';
const priceUnits = process.env['QWEN_PRICE_UNITS'] ?? '1000';
const maxDebitUnits = process.env['QWEN_MAX_DEBIT_UNITS'] ?? '1100';
const port = Number(process.env['PORT'] ?? 8791);
const realm = process.env['XLN_REALM'] ?? `127.0.0.1:${port}`;
const qwenBaseUrl = (process.env['QWEN_BASE_URL'] ?? 'http://127.0.0.1:11434/v1').replace(/\/$/, '');
const qwenModel = process.env['QWEN_MODEL'] ?? 'qwen2.5:0.5b';
const qwenApiKey = process.env['QWEN_API_KEY'] ?? '';

const ORDER_ID_RE = /^[A-Za-z0-9._:-]{16,128}$/;
const MAX_PROMPT_CHARS = 8_192;
const MAX_ORDERS = 1_000;
const ORDER_TTL_MS = 15 * 60_000;

type OrderEntry = {
  order: ReturnType<ReturnType<typeof createPaidService>['issueOrder']>;
  promptHash: string;
  createdAtMs: number;
  inFlight?: Promise<{ status: number; body: unknown }>;
  fulfilled?: { status: number; body: unknown };
};

const hashPrompt = (prompt: string): string => createHash('sha256').update(prompt).digest('hex');

const pruneOrders = (orders: Map<string, OrderEntry>, nowMs: number): void => {
  for (const [id, entry] of orders) {
    if (!entry.inFlight && nowMs - entry.createdAtMs > ORDER_TTL_MS) orders.delete(id);
  }
};

async function forwardToQwen(prompt: string): Promise<unknown> {
  const response = await fetch(`${qwenBaseUrl}/chat/completions`, {
    method: 'POST',
    signal: AbortSignal.timeout(30_000),
    headers: {
      'content-type': 'application/json',
      ...(qwenApiKey ? { authorization: `Bearer ${qwenApiKey}` } : {}),
    },
    body: safeStringify({
      model: qwenModel,
      temperature: 0,
      messages: [{ role: 'user', content: prompt }],
    }),
  });
  if (!response.ok) {
    throw new Error(`QWEN_UPSTREAM_HTTP_${response.status}:${await response.text()}`);
  }
  return response.json();
}

if (mode === 'server') {
  const merchant = await connectParticipant('H3');
  const service = createPaidService({
    adapter: merchant.adapter,
    recipient: merchant.entityId,
    currency: merchant.currency,
    realm,
    // Example default; persist XLN_MPP_SECRET and order records durably in production.
    secretKey: process.env['XLN_MPP_SECRET'] ?? randomUUID().repeat(2),
  });
  const orders = new Map<string, OrderEntry>();
  const server = Bun.serve({
    port,
    async fetch(request) {
      const url = new URL(request.url);
      if (url.pathname !== '/v1/chat/completions' || request.method !== 'POST') {
        return new Response('Not found', { status: 404 });
      }
      const orderId = request.headers.get('x-order-id')?.trim() ?? '';
      if (!ORDER_ID_RE.test(orderId)) {
        return Response.json({ error: 'ORDER_ID_HEADER_INVALID' }, { status: 400 });
      }
      let payload: unknown;
      try {
        payload = await request.clone().json();
      } catch {
        return Response.json({ error: 'INVALID_JSON_BODY' }, { status: 400 });
      }
      const prompt = typeof (payload as { prompt?: unknown })?.prompt === 'string'
        ? (payload as { prompt: string }).prompt.trim()
        : '';
      if (!prompt || prompt.length > MAX_PROMPT_CHARS) {
        return Response.json({ error: 'PROMPT_INVALID' }, { status: 400 });
      }
      const promptHash = hashPrompt(prompt);
      const nowMs = Date.now();
      let entry = orders.get(orderId);
      if (entry) {
        if (entry.promptHash !== promptHash) {
          return Response.json({ error: 'ORDER_PROMPT_MISMATCH' }, { status: 409 });
        }
      } else {
        pruneOrders(orders, nowMs);
        if (orders.size >= MAX_ORDERS) {
          return Response.json({ error: 'ORDER_BACKLOG_FULL' }, { status: 503 });
        }
        entry = {
          order: service.issueOrder({ orderId, amount: priceUnits }),
          promptHash,
          createdAtMs: nowMs,
        };
        orders.set(orderId, entry);
      }
      const boundEntry = entry;
      return service.serve(
        boundEntry.order,
        request,
        async () => {
          if (boundEntry.fulfilled) {
            return Response.json(boundEntry.fulfilled.body, { status: boundEntry.fulfilled.status });
          }
          if (!boundEntry.inFlight) {
            boundEntry.inFlight = forwardToQwen(prompt)
              .then(completion => {
                const done = { status: 200, body: completion };
                boundEntry.fulfilled = done;
                return done;
              })
              .catch(error => ({
                status: 502,
                body: { error: 'QWEN_UPSTREAM_FAILED', detail: error instanceof Error ? error.message : String(error) },
              }))
              .finally(() => {
                boundEntry.inFlight = undefined;
              });
          }
          const result = await boundEntry.inFlight;
          return Response.json(result.body, { status: result.status });
        },
        { protocol: 'auto' },
      );
    },
  });
  console.log(`Paid Qwen inference server listening on http://127.0.0.1:${server.port}/v1/chat/completions (model=${qwenModel}, upstream=${qwenBaseUrl})`);
} else {
  const buyer = await connectParticipant('H2');
  const merchant = await connectParticipant('H3');
  const persistence = paymentIntentStore(resolve(process.env['XLN_AGENT_STORE'] ?? 'db/dev/agent-qwen.sqlite'));
  try {
    const agent = createAgentPayer({
      adapter: buyer.adapter,
      entityId: buyer.entityId,
      signerId: buyer.signerId,
      intents: persistence.store,
    });
    const orderId = process.env['XLN_ORDER_ID'] ?? `qwen-order-${randomUUID()}`;
    const prompt = process.env['QWEN_PROMPT'] ?? 'Explain deterministic settlement in 12 words.';
    const response = await agent.fetchPaid(`http://127.0.0.1:${port}/v1/chat/completions`, {
      protocol,
      realm,
      recipient: merchant.entityId,
      currency: buyer.currency,
      maxDebit: maxDebitUnits,
      init: {
        method: 'POST',
        headers: { 'content-type': 'application/json', 'x-order-id': orderId },
        body: safeStringify({ prompt }),
      },
    });
    const completion = await response.json();
    console.log(safeStringify({ status: response.status, protocol, orderId, receipt: response.headers.get('Payment-Receipt') ?? response.headers.get('PAYMENT-RESPONSE'), completion }));
  } finally {
    buyer.adapter.disconnect();
    merchant.adapter.disconnect();
    persistence.close();
  }
}
