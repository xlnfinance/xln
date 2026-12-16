import { expect, test } from 'bun:test';
import { randomUUID } from 'node:crypto';
import { existsSync } from 'node:fs';
import { deserializeTaggedJson } from '../../../../protocol/serialization';
import { requireBoundaryRecord } from '../../../../protocol/boundary-validation';
import {
  fetchHostControl, HostBatchSockets, postHostRuntimeInputBatch, serveHostControl,
} from '../../../../scripts/operations/hlt/lanes/host-batch';
import { queueLaneRuntimeInputWave, waitForLaneFinancialReadiness } from '../../../../scripts/operations/hlt/lanes/lane-runtimes';

const ingress = (sockets: HostBatchSockets, port: number) =>
  sockets.createIngress({ port, id: 'local-worker', authKey: randomUUID() });
const entries = [{ runtimeId: '0x' + 'ab'.repeat(20), input: { runtimeTxs: [], entityInputs: [], timestamp: 123 } }];
const ack = (wave: number) => Response.json({ ok: true, wave, accepted: entries.length });

test('financial readiness, account heads and counters use one authenticated Unix dispatcher', async () => {
  const sockets = new HostBatchSockets();
  const host = ingress(sockets, 12003);
  const routes: string[] = [];
  const bodies: unknown[] = [];
  const server = serveHostControl(sockets.directory, 12003, async (request, route) => {
    if (request.headers.get('authorization') !== 'Bearer ' + host.authKey) return new Response(null, { status: 401 });
    routes.push(request.method + ' ' + route);
    if (request.method === 'POST') bodies.push(deserializeTaggedJson(await request.text()));
    if (route === 'financial-readiness') {
      return Response.json({ ok: true, ready: true, missing: [], details: [] });
    }
    return Response.json({ ok: true });
  });
  const runtimeId = '0x' + 'ab'.repeat(20);
  const entityId = '0x' + 'cd'.repeat(32);
  const hubEntityId = '0x' + 'ef'.repeat(32);
  const windows = [{ tokenId: 1, minimum: 10n ** 21n }];
  try {
    await waitForLaneFinancialReadiness([{
      lane: { runtimeId, hostIngress: host, identity: { entityId } }, hubEntityId, windows,
    }], 'user', true);
    const heads = await fetchHostControl(host, { route: 'account-heads', body: '{}' });
    const counters = await fetchHostControl(host, { route: 'op-counters' });
    expect(await heads.json()).toEqual({ ok: true });
    expect(await counters.json()).toEqual({ ok: true });
    expect(bodies).toEqual([{
      perspective: 'user', requireProfile: true, targets: [{ runtimeId, entityId, hubEntityId, windows }],
    }, {}]);
    const wrongMethod = await fetch(host.baseUrl + '/api/hlt/financial-readiness', { unix: host.batch.unix });
    expect(wrongMethod.status).toBe(404);
    const unauthorized = await fetchHostControl({ ...host, authKey: randomUUID() }, { route: 'op-counters' });
    expect(unauthorized.status).toBe(401);
    expect(routes).toEqual(['POST financial-readiness', 'POST account-heads', 'GET op-counters']);
  } finally {
    await server.stop(true);
    sockets.close();
  }
});

test('concurrent batch waves reach the authenticated Unix endpoint and wait for their own ACK', async () => {
  let tcpRequests = 0;
  const tcp = Bun.serve({
    hostname: '127.0.0.1', port: 0,
    fetch() {
      tcpRequests++;
      return new Response(null, { status: 500 });
    },
  });
  const port = tcp.port;
  if (!port) throw new Error('TEST_TCP_PORT_REQUIRED');
  const sockets = new HostBatchSockets();
  const host = ingress(sockets, port);
  const hold = Promise.withResolvers<void>();
  const arrived = Promise.withResolvers<void>();
  const received: unknown[] = [];
  const server = serveHostControl(sockets.directory, port, async request => {
    if (request.headers.get('authorization') !== 'Bearer ' + host.authKey ||
        request.headers.get('content-type') !== 'application/json') return new Response(null, { status: 401 });
    const body = requireBoundaryRecord(deserializeTaggedJson(await request.text()), 'TEST_BATCH');
    received.push(body);
    if (body['wave'] === 0) {
      arrived.resolve();
      await hold.promise;
      return ack(0);
    }
    return ack(1);
  });
  let firstDone = false;
  const submissions = entries.map(({ runtimeId, input }) => ({ lane: { runtimeId, hostIngress: host }, input }));
  const first = queueLaneRuntimeInputWave(65, submissions, { waitForCommit: true }).then(() => { firstDone = true; });
  try {
    await Promise.race([arrived.promise, first]);
    await queueLaneRuntimeInputWave(66, submissions);
    expect(firstDone).toBe(false);
    hold.resolve();
    await first;
    expect(received).toEqual([{ wave: 0, entries, waitForCommit: true }, { wave: 1, entries, waitForCommit: false }]);
    expect(host.sequence.nextWave).toBe(2);
    expect(tcpRequests).toBe(0);
  } finally {
    hold.resolve();
    await Promise.all([server.stop(true), tcp.stop(true)]);
    sockets.close();
  }
  expect(existsSync(sockets.directory)).toBe(false);
  await expect(queueLaneRuntimeInputWave(67, submissions)).rejects.toThrow('BATCH_CLOSED');
});

test('a wrong wave, extra field, short ACK, rejection or redirect fails without another admission', async () => {
  const sockets = new HostBatchSockets();
  const host = ingress(sockets, 12001);
  let requests = 0;
  const server = serveHostControl(sockets.directory, 12001, async request => {
    await request.text();
    switch (++requests) {
      case 1: return ack(1);
      case 2: return Response.json({ ok: true, accepted: 1, wave: 1, extra: true });
      case 3: return Response.json({ ok: true, accepted: 0, wave: 2 });
      case 4: return Response.json({ ok: false }, { status: 401 });
      case 5: return Response.redirect(request.url, 307);
      default: return ack(4);
    }
  });
  try {
    for (const [wave, reason] of [
      'RESPONSE_MISMATCH', 'RESPONSE_FIELDS_INVALID', 'RESPONSE_MISMATCH', 'REJECTED:status=401', 'TRANSPORT_FAILED',
    ].entries()) {
      await expect(postHostRuntimeInputBatch(host, wave, entries, false)).rejects.toThrow(reason);
      expect(requests).toBe(wave + 1);
    }
  } finally {
    await server.stop(true);
    sockets.close();
  }
});

test('an ambiguous admission is never replayed after timeout or shutdown', async () => {
  const sockets = new HostBatchSockets();
  const host = ingress(sockets, 12002);
  const hold = Promise.withResolvers<void>();
  const second = Promise.withResolvers<void>();
  let requests = 0;
  const server = serveHostControl(sockets.directory, 12002, async request => {
    await request.text();
    if (++requests === 2) second.resolve();
    await hold.promise;
    return ack(0);
  });
  try {
    const first = postHostRuntimeInputBatch(host, 0, entries, false, AbortSignal.timeout(250));
    await expect(first).rejects.toThrow('TRANSPORT_FAILED:host=local-worker:wave=0');
    expect(requests).toBe(1);
    const pending = postHostRuntimeInputBatch(host, 1, entries, false);
    await Promise.race([second.promise, pending]);
    sockets.close();
    await expect(pending).rejects.toThrow('TRANSPORT_FAILED:host=local-worker:wave=1');
    expect(requests).toBe(2);
  } finally {
    hold.resolve();
    await server.stop(true);
    sockets.close();
  }
});
