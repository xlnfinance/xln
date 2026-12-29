import { afterEach, expect, test } from 'bun:test';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { connect } from 'node:net';
import { Wallet } from 'ethers';

import { RuntimeP2P } from '../../node/network/p2p/p2p';
import { startStandaloneWatchtowerServer, type StandaloneWatchtowerServer } from '../../node/watchtower/standalone-server';
import { runDisputeWatchSweep, type DisputeWatchStore } from '../../node/watchtower/dispute-watch';
import { createSerialLock, startIntervalSweep } from '../../node/watchtower/sweep-health';
import { createWatchtowerStore } from '../../node/watchtower/store';
import { createPushStore } from '../../node/watchtower/push/store';
import { createStructuredLogger } from '../../support/logger';

const tempDirs: string[] = [];
const servers: StandaloneWatchtowerServer[] = [];

afterEach(async () => {
  while (servers.length > 0) {
    const server = servers.pop();
    if (server) await server.close();
  }
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop();
    if (dir) rmSync(dir, { recursive: true, force: true });
  }
});

const sendRawHttp = (port: number, rawRequest: string): Promise<string> =>
  new Promise((resolve, reject) => {
    const socket = connect({ host: '127.0.0.1', port });
    let buffer = '';
    socket.setTimeout(5_000, () => {
      socket.destroy();
      reject(new Error('RAW_HTTP_TIMEOUT'));
    });
    socket.on('connect', () => {
      socket.write(rawRequest);
    });
    socket.on('data', chunk => {
      buffer += chunk.toString('utf8');
    });
    socket.on('end', () => resolve(buffer));
    socket.on('close', () => resolve(buffer));
    socket.on('error', reject);
  });

test('standalone watchtower returns HTTP 400 INVALID_REQUEST_URL on malformed Host header', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'xln-net-p0-wt-'));
  tempDirs.push(dir);
  const wt = startStandaloneWatchtowerServer({
    host: '127.0.0.1',
    port: 0,
    dbPath: join(dir, 'wt.sqlite'),
    enableOperatorApi: true,
    operatorToken: 'secret-token',
    towerPrivateKey: Wallet.createRandom().privateKey,
  });
  servers.push(wt);
  const port = wt.server.port;
  if (!port) throw new Error('WATCHTOWER_PORT_MISSING');

  const raw = await sendRawHttp(
    port,
    'GET /health HTTP/1.1\r\nHost: bad host:with spaces\r\nConnection: close\r\n\r\n',
  );
  expect(raw).toContain('400');
  expect(raw).toContain('INVALID_REQUEST_URL');

  const unauthSweep = await fetch(`http://127.0.0.1:${port}/api/watchtower/sweep`, { method: 'POST' });
  expect(unauthSweep.status).toBe(401);
  expect(await unauthSweep.json()).toEqual({ ok: false, error: 'WATCHTOWER_OPERATOR_AUTH_REQUIRED' });

  const unhandled: unknown[] = [];
  const onUnhandled = (reason: unknown) => unhandled.push(reason);
  process.on('unhandledRejection', onUnhandled);
  try {
    const badEncoded = await fetch(`http://127.0.0.1:${port}/api/tower/receipt/%FF`);
    expect(badEncoded.status).toBe(400);
    const badOperatorEncoded = await fetch(`http://127.0.0.1:${port}/api/watchtower/actions/%FF`, {
      headers: { authorization: 'Bearer secret-token' },
    });
    expect(badOperatorEncoded.status).toBe(400);
    const health = await fetch(`http://127.0.0.1:${port}/healthz`);
    expect(health.status).toBe(200);
    expect(unhandled).toHaveLength(0);
  } finally {
    process.off('unhandledRejection', onUnhandled);
  }
});

test('watchtower store and push store refuse post-close reopen and close idempotently', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'xln-net-p0-store-'));
  tempDirs.push(dir);
  const store = createWatchtowerStore({
    dbPath: join(dir, 'tower.level'),
    towerPrivateKey: Wallet.createRandom().privateKey,
  });
  await store.getStats();
  await Promise.all([store.close(), store.close()]);
  await expect(store.getStats()).rejects.toThrow('WATCHTOWER_STORE_CLOSED');

  const pushStore = createPushStore({ dbPath: join(dir, 'push.level') });
  await pushStore.getStats();
  await Promise.all([pushStore.close(), pushStore.close()]);
  await expect(pushStore.getStats()).rejects.toThrow('PUSH_STORE_CLOSED');
});

test('watchtower store closes cleanly even when never explicitly opened', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'xln-net-p0-unopened-'));
  tempDirs.push(dir);
  const store = createWatchtowerStore({
    dbPath: join(dir, 'tower.level'),
    towerPrivateKey: Wallet.createRandom().privateKey,
  });
  await store.close();
  await expect(store.getStats()).rejects.toThrow('WATCHTOWER_STORE_CLOSED');
});

test('runDisputeWatchSweep never emits unhandledRejection when RPC stalls past timeout before destroy', async () => {
  const unhandled: unknown[] = [];
  const onUnhandled = (reason: unknown) => unhandled.push(reason);
  process.on('unhandledRejection', onUnhandled);
  const heldResponses: Array<() => void> = [];
  const stallRpc = Bun.serve({
    hostname: '127.0.0.1',
    port: 0,
    fetch: async req => {
      const body = await req.json() as { id?: number; method?: string };
      if (body.method === 'eth_chainId') {
        return Response.json({ jsonrpc: '2.0', id: body.id ?? 1, result: '0x7a69' });
      }
      await new Promise<void>(resolve => { heldResponses.push(resolve); });
      return new Response('boom', { status: 500 });
    },
  });
  try {
    const rpcUrl = `http://127.0.0.1:${stallRpc.port}`;
    const store: DisputeWatchStore = {
      listWatchTargets: async () => [{
        chainId: 31337,
        depositoryAddress: `0x${'11'.repeat(20)}`,
        rpcUrls: [rpcUrl],
      }],
      listRegistrationsForTarget: async () => [{
        runtimeId: `0x${'55'.repeat(20)}`,
        chainId: 31337,
        depositoryAddress: `0x${'11'.repeat(20)}`,
        entityId: `0x${'33'.repeat(32)}`,
        token: 'tok-1',
        tokenHash: `0x${'44'.repeat(32)}`,
        platform: 'web',
        rpcUrl,
        signedAt: 1,
        updatedAt: 1,
      }],
      getCursor: async () => 0,
      setCursor: async () => {},
      wasRecentlyWoken: async () => false,
      markWoken: async () => {},
      listPendingWakes: async () => [],
      savePendingWake: async () => {},
      deletePendingWake: async () => {},
    };
    const result = await runDisputeWatchSweep(
      store,
      { kind: 'test', send: async () => ({ ok: true }) },
      // The chain id has to arrive within this limit on a busy host too; only the held request may run out of it.
      { allowedRpcUrls: [rpcUrl], confirmations: 0, rpcTimeoutMs: 2_000 },
    );
    expect(heldResponses.length).toBeGreaterThan(0);
    for (const release of heldResponses) release();
    await Bun.sleep(60);
    expect(result.targetsScanned).toBe(1);
    expect(result.errors).toBe(1);
    expect(unhandled).toHaveLength(0);
  } finally {
    for (const release of heldResponses) release();
    process.off('unhandledRejection', onUnhandled);
    stallRpc.stop(true);
  }
});

test('RuntimeP2P.ensureDirectClientForRuntime respects pending redial timer and cancels it on drop', async () => {
  const targetRuntimeId = `0x${'aa'.repeat(20)}`;
  const redialKey = `direct:${targetRuntimeId}`;
  let retried = 0;
  let retired = 0;
  let fired = false;
  const pendingTimer = setTimeout(() => { fired = true; }, 40);

  const p2p = Object.create(RuntimeP2P.prototype) as RuntimeP2P & Record<string, unknown>;
  p2p.closing = false;
  p2p.closed = false;
  p2p.runtimeId = `0x${'bb'.repeat(20)}`;
  p2p.directClients = new Map([[targetRuntimeId, { retryInitialConnect: () => { retried += 1; } }]]);
  p2p.directClientUrls = new Map([[targetRuntimeId, 'ws://127.0.0.1:9999']]);
  p2p.redials = new Map([[redialKey, { attempt: 1, timer: pendingTimer }]]);
  p2p.getDirectPeerEndpoint = () => 'ws://127.0.0.1:9999';
  p2p.retireDirectClient = () => { retired += 1; };

  (p2p as unknown as { ensureDirectClientForRuntime(id: string): void }).ensureDirectClientForRuntime(targetRuntimeId);
  expect(retried).toBe(0);
  expect((p2p.redials as Map<string, unknown>).has(redialKey)).toBe(true);

  p2p.getDirectPeerEndpoint = () => null;
  (p2p as unknown as { ensureDirectClientForRuntime(id: string): void }).ensureDirectClientForRuntime(targetRuntimeId);
  await Bun.sleep(70);
  expect(retired).toBe(1);
  expect((p2p.redials as Map<string, unknown>).has(redialKey)).toBe(false);
  expect(fired).toBe(false);
});

test('startIntervalSweep.drain waits for an in-flight sweep and skips queued ticks after close', async () => {
  let startedResolve: () => void = () => {};
  const started = new Promise<void>(resolve => { startedResolve = resolve; });
  let releaseSweep: () => void = () => {};
  const gate = new Promise<void>(resolve => { releaseSweep = resolve; });
  let finished = false;
  let lookupCallsAfterClose = 0;

  const sweep = startIntervalSweep({
    intervalMs: 250,
    resolveDelayMs: async () => {
      if (finished) lookupCallsAfterClose += 1;
      return 250;
    },
    lock: createSerialLock(),
    log: createStructuredLogger('test.sweep_drain'),
    events: { complete: 'complete', failed: 'failed', errorsCode: 'ERRORS' },
    prune: async () => {},
    run: async () => {
      startedResolve();
      await gate;
      finished = true;
      return { items: 1, itemErrors: 0, fields: {} };
    },
  });

  await started;
  sweep.close();
  let drained = false;
  const drainPromise = sweep.drain().then(() => { drained = true; });
  await Bun.sleep(20);
  expect(drained).toBe(false);
  expect(finished).toBe(false);

  releaseSweep();
  await drainPromise;
  expect(finished).toBe(true);
  expect(drained).toBe(true);
  expect(lookupCallsAfterClose).toBe(0);
});
