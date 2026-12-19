import { expect, test } from 'bun:test';
import { reserveDepositFixture } from '../onchain/attribution.fixture';
import { assignSignedReserve, recordReserveTransfer } from '../onchain/ledger';
import { CustodyStore } from '../store';
import { incomingStream } from './incoming';

// HTTP can split one event across reads or coalesce it with the next heartbeat.
async function* frames(response: Response) {
  expect(response.headers.get('content-type')).toBe('text/event-stream');
  let buffer = '';
  for await (const chunk of response.body!.pipeThrough(new TextDecoderStream())) {
    buffer += chunk;
    let end: number;
    while ((end = buffer.indexOf('\n\n')) >= 0) {
      const frame = buffer.slice(0, end);
      buffer = buffer.slice(end + 2);
      yield frame;
    }
  }
  expect(buffer).toBe('');
}

test('incoming SSE delivers late credits, resumes by Last-Event-ID and stops on logout', async () => {
  const store = new CustodyStore(':memory:');
  const session = store.openWalletSession('0x' + '42'.repeat(20), 'owner');
  const server = Bun.serve({
    hostname: '127.0.0.1',
    port: 0,
    fetch(req) {
      const owner = store.getSessionByToken(session.token);
      return owner ? incomingStream(req, store, owner) : new Response(null, { status: 401 });
    },
  });
  try {
    const first = await reserveDepositFixture(session.userId, 'r2r', 7n);
    const second = await reserveDepositFixture(session.userId, 'r2c', 8n);
    const last = await reserveDepositFixture(session.userId, 'r2r', 9n);
    for (const { transfer } of [first, second, last]) recordReserveTransfer(store, transfer);
    const url = new URL('/api/incoming?after=0', server.url);
    const signal = AbortSignal.timeout(8000);
    const live = frames(await fetch(url, { signal }));
    expect((await live.next()).value).toBe(': live');
    expect(assignSignedReserve(store, first.deposit)).toBe(true);
    const initial = (await live.next()).value;
    expect(initial).toStartWith('id: 1\nevent: deposit\ndata: ');
    expect(initial).toContain(first.transfer.eventKey);
    expect(initial).toContain('"rail":"r2r"');
    await live.return();

    expect(assignSignedReserve(store, second.deposit)).toBe(true);
    const resumed = frames(await fetch(url, { signal, headers: { 'Last-Event-ID': '1' } }));
    const replay = (await resumed.next()).value;
    expect(replay).toStartWith('id: 2\nevent: deposit\ndata: ');
    expect(replay).toContain(second.transfer.eventKey);
    expect(replay).toContain('"rail":"r2c"');
    expect((await resumed.next()).value).toBe(': live');
    store.deleteSession(session.token);
    expect(assignSignedReserve(store, last.deposit)).toBe(true);
    for await (const frame of resumed) expect(frame).toBe(': live');
    expect((await fetch(url, { signal })).status).toBe(401);
  } finally {
    await server.stop(true);
    store.close();
  }
}, 9_000);

test('incoming SSE returns 409 when Last-Event-ID or after exceeds the owner credit sequence', async () => {
  const store = new CustodyStore(':memory:');
  try {
    const session = store.openWalletSession('0x' + '43'.repeat(20), 'owner');
    const url = (after: string) => new URL(`/api/incoming?after=${after}`, 'http://localhost');
    expect(incomingStream(new Request(url('1')), store, session).status).toBe(409);
    expect(
      incomingStream(new Request(url('0'), { headers: { 'Last-Event-ID': '5' } }), store, session).status,
    ).toBe(409);
    const first = await reserveDepositFixture(session.userId, 'r2r', 12n);
    recordReserveTransfer(store, first.transfer);
    expect(assignSignedReserve(store, first.deposit)).toBe(true);
    const atHead = incomingStream(new Request(url('0'), { headers: { 'Last-Event-ID': '1' } }), store, session);
    expect(atHead.status).toBe(200);
    await atHead.body?.cancel();
    expect(
      incomingStream(new Request(url('0'), { headers: { 'Last-Event-ID': '2' } }), store, session).status,
    ).toBe(409);
  } finally {
    store.close();
  }
});

test('incoming SSE caps concurrent streams per user and releases on abort', async () => {
  const store = new CustodyStore(':memory:');
  const controllers: AbortController[] = [];
  try {
    const session = store.openWalletSession('0x' + '44'.repeat(20), 'owner');
    const url = new URL('/api/incoming?after=0', 'http://localhost');
    const responses: Response[] = [];
    for (let i = 0; i < 4; i += 1) {
      const controller = new AbortController();
      controllers.push(controller);
      const response = incomingStream(new Request(url, { signal: controller.signal }), store, session);
      expect(response.status).toBe(200);
      responses.push(response);
    }
    expect(incomingStream(new Request(url), store, session).status).toBe(429);

    controllers[0]!.abort();
    await responses[0]!.body?.cancel();
    const replacement = incomingStream(new Request(url), store, session);
    expect(replacement.status).toBe(200);
    await replacement.body?.cancel();
    for (let i = 1; i < responses.length; i += 1) {
      controllers[i]!.abort();
      await responses[i]!.body?.cancel();
    }
  } finally {
    store.close();
  }
});

test('10.4 incoming SSE enforces global concurrent stream cap across distinct users', async () => {
  const store = new CustodyStore(':memory:');
  const opened: Array<{ controller: AbortController; response: Response }> = [];
  try {
    const url = new URL('/api/incoming?after=0', 'http://localhost');
    for (let userIndex = 0; userIndex < 64; userIndex += 1) {
      const addr = `0x${(userIndex + 100).toString(16).padStart(40, '0')}`;
      const session = store.openWalletSession(addr, `global-token-${userIndex}`);
      for (let streamIndex = 0; streamIndex < 4; streamIndex += 1) {
        const controller = new AbortController();
        const response = incomingStream(new Request(url, { signal: controller.signal }), store, session);
        expect(response.status).toBe(200);
        opened.push({ controller, response });
      }
    }
    const overflowSession = store.openWalletSession(`0x${(999).toString(16).padStart(40, '0')}`, 'global-overflow');
    expect(incomingStream(new Request(url), store, overflowSession).status).toBe(429);

    const released = opened.pop()!;
    released.controller.abort();
    await released.response.body?.cancel();
    const admitted = incomingStream(new Request(url), store, overflowSession);
    expect(admitted.status).toBe(200);
    await admitted.body?.cancel();
  } finally {
    for (const item of opened) {
      item.controller.abort();
      await item.response.body?.cancel();
    }
    store.close();
  }
});
