import { strict as assert } from 'node:assert';

type RpcCall = { id: string | number | null; method: string; params?: unknown[] };
type RpcResult = { id: string | number | null; result?: string; error?: { code: number; message: string } };
type Exchange = { calls: RpcCall[]; body: string };
type ReadRound = { methods: string[]; queuedAt: number; sentAt?: number; repliedAt?: number };
const delayedReadMethods = new Set([
  'eth_call', 'eth_getTransactionByHash', 'eth_getTransactionReceipt', 'eth_getBlockByNumber',
]);
const otherReadMethods = new Set([
  'eth_blockNumber', 'eth_chainId', 'eth_estimateGas', 'eth_gasPrice', 'eth_getTransactionCount',
  'eth_maxPriorityFeePerGas',
]);

export function rawWire(call: RpcCall): string | undefined {
  return call.method === 'eth_sendRawTransaction' && typeof call.params?.[0] === 'string' ? call.params[0] : undefined;
}

export async function sendRaw(rpc: string, raw: string): Promise<RpcResult> {
  const response = await fetch(rpc, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'eth_sendRawTransaction', params: [raw] }),
    signal: AbortSignal.timeout(20_000),
  });
  assert.equal(response.status, 200, await response.clone().text());
  return response.json();
}

/** A locally bound handler can consume an exchange. Return its reply once,
 * forwarding only unhandled traffic to the original upstream. */
export function observeRpc(target: string) {
  type Cut = {
    select(call: RpcCall): boolean;
    reach(call: RpcCall): void;
    proceed: Promise<boolean>;
  };
  let before: Cut | undefined;
  let discardReply:
    { select(call: RpcCall): boolean; observe(answer: RpcResult): void; received(call: RpcCall): void } | undefined;
  let readDelay: { ms: number; rounds: ReadRound[] } | undefined;
  const rawTransactions: string[] = [];
  let inspect: ((body: string) => Promise<Response | undefined>) | undefined;
  const server = Bun.serve({
    hostname: '127.0.0.1',
    port: 0,
    idleTimeout: 45,
    async fetch(request) {
      const body = await request.text();
      const exchange = body ? readExchange(body) : undefined;
      const cut = before;
      const pause = cut && exchange?.calls.find(cut.select);
      if (pause) {
        cut.reach(pause);
        if (!(await cut.proceed)) return new Response(null, { status: 503 });
      }
      const handled = exchange && inspect ? await inspect(exchange.body) : undefined;
      for (const call of exchange?.calls ?? []) {
        const raw = rawWire(call);
        if (raw) rawTransactions.push(raw);
      }
      const discard = discardReply;
      const lost = discard && exchange?.calls.find(discard.select);
      if (lost) {
        discardReply = undefined;
        discard.received(lost);
      }
      const delay = readDelay;
      const methods = delay && exchange?.calls.map(call => call.method);
      const round: ReadRound | undefined = methods && methods.some(method => delayedReadMethods.has(method)) &&
        methods.every(method => delayedReadMethods.has(method) || otherReadMethods.has(method))
        ? { methods, queuedAt: performance.now() } : undefined;
      if (delay && round) {
        delay.rounds.push(round);
        await Bun.sleep(delay.ms);
        round.sentAt = performance.now();
      }
      const response = handled ?? await fetch(target, {
        method: request.method,
        headers: { 'content-type': 'application/json' },
        ...(exchange && { body: exchange.body }),
      }).catch(error => {
        if (!(error instanceof TypeError)) throw error;
        return new Response(null, { status: 503 });
      });
      if (round) round.repliedAt = performance.now();
      if (!lost) return response;
      const decoded = (await response.json()) as RpcResult | RpcResult[];
      const answer = (Array.isArray(decoded) ? decoded : [decoded]).find(result => result.id === lost.id);
      assert(answer);
      discard.observe(answer);
      return new Response(null, { status: 503 });
    },
  });
  return {
    rpc: `http://127.0.0.1:${server.port}`,
    rawTransactions,
    beforeForward(check: (body: string) => Promise<Response | undefined>) {
      assert(!inspect, 'Cannot replace the upstream inspection');
      inspect = check;
    },
    delayReads(ms: number) {
      assert(!readDelay && Number.isSafeInteger(ms) && ms > 0);
      const rounds: ReadRound[] = [];
      readDelay = { ms, rounds };
      return () => {
        readDelay = undefined;
        return rounds;
      };
    },
    pause(select: Cut['select']) {
      assert(!before);
      const reached = Promise.withResolvers<RpcCall>();
      const released = Promise.withResolvers<boolean>();
      before = { select, reach: reached.resolve, proceed: released.promise };
      return {
        seen: reached.promise,
        resume: (forward: boolean) => {
          before = undefined;
          released.resolve(forward);
        },
      };
    },
    discardNextReply(select: Cut['select']) {
      assert(!discardReply);
      const received = Promise.withResolvers<RpcCall>();
      const reply = Promise.withResolvers<RpcResult>();
      discardReply = { select, observe: reply.resolve, received: received.resolve };
      return { received: received.promise, reply: reply.promise };
    },
    close: () => server.stop(true),
  };
}

function readExchange(body: string): Exchange {
  const request = JSON.parse(body) as RpcCall | RpcCall[];
  return { calls: Array.isArray(request) ? request : [request], body };
}

export async function reached<T>(promise: Promise<T>, stage: string): Promise<T> {
  let timer: ReturnType<typeof setTimeout>;
  const timeout = new Promise<never>((_, reject) => {
    timer = setTimeout(() => reject(new Error(`RPC test did not reach ${stage}`)), 18_000);
  });
  try {
    return await Promise.race([promise, timeout]);
  } finally {
    clearTimeout(timer!);
  }
}
