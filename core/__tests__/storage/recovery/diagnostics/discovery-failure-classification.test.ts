import { afterEach, expect, test } from 'bun:test';

import { discoverRuntimeRecoveryCandidates } from '../../../../node/storage/recovery/discovery';
import { safeStringify } from '../../../../protocol/serialization';

const seed = 'abandon abandon abandon abandon abandon abandon abandon abandon abandon abandon abandon about';
const servers: Array<ReturnType<typeof Bun.serve>> = [];

afterEach(() => {
  for (const server of servers.splice(0)) server.stop(true);
});

const serveTower = (restoreBody: unknown): string => {
  const server = Bun.serve({
    port: 0,
    hostname: '127.0.0.1',
    fetch: request => {
      const path = new URL(request.url).pathname;
      if (path === '/api/recovery/discover') return new Response(safeStringify({ ok: true, available: true }));
      if (path === '/api/tower/restore') return new Response(safeStringify(restoreBody));
      return new Response('not found', { status: 404 });
    },
  });
  servers.push(server);
  return `http://127.0.0.1:${server.port}`;
};

test('a tower serving another identity\'s bundle is a contradiction even when it echoes transport words', async () => {
  // Classification read substrings of the whole message, and the mismatch
  // message echoes the tower-supplied runtimeId: "network" made a hostile
  // tower look like a retryable outage instead of contradicting evidence.
  const url = serveTower({
    ok: true,
    bundles: [{
      version: 1, runtimeId: 'network timeout', lookupKey: `0x${'00'.repeat(32)}`,
      bundleHash: `0x${'00'.repeat(32)}`, iv: '0x00', ciphertext: '0x00',
    }],
  });
  const result = await discoverRuntimeRecoveryCandidates(seed, { towers: [{ url }] });
  expect(result.candidates).toEqual([]);
  expect(result.failures.map(({ category, code }) => ({ category, code }))).toEqual([
    { category: 'Contradiction', code: 'RECOVERY_BUNDLE_TRUSTED_RUNTIME_ID_MISMATCH' },
  ]);
});

test('an unreachable tower is coded where fetch fails and stays a retryable outage', async () => {
  const probe = Bun.serve({ port: 0, hostname: '127.0.0.1', fetch: () => new Response('') });
  const url = `http://127.0.0.1:${probe.port}`;
  probe.stop(true);
  const result = await discoverRuntimeRecoveryCandidates(seed, { towers: [{ url }] });
  expect(result.failures.map(({ category, code }) => ({ category, code }))).toEqual([
    { category: 'TransientRace', code: 'RECOVERY_TOWER_UNREACHABLE' },
  ]);
});

test('a tower that cannot answer its health check is an outage, not a contradiction', async () => {
  const { fetchTowerServerInfo } = await import('../../../../node/storage/recovery/discovery/tower-http');
  const failing = Bun.serve({ port: 0, hostname: '127.0.0.1', fetch: () => new Response('', { status: 503 }) });
  servers.push(failing);
  await expect(fetchTowerServerInfo(`http://127.0.0.1:${failing.port}`)).rejects.toThrow(/^RECOVERY_TOWER_UNHEALTHY: HTTP_503$/);
  const closed = Bun.serve({ port: 0, hostname: '127.0.0.1', fetch: () => new Response('') });
  const url = `http://127.0.0.1:${closed.port}`;
  closed.stop(true);
  await expect(fetchTowerServerInfo(url)).rejects.toThrow(/^RECOVERY_TOWER_UNREACHABLE: /);
});

test('a restored backup keeps the warning when the tower answers its health check with 404', async () => {
  const { requireRuntimeIdForSeed } = await import('../../../../node/storage/recovery/discovery/candidates');
  const runtimeId = requireRuntimeIdForSeed(seed);
  const good = {
    version: 1, runtimeId, lookupKey: 'lookup', height: 7, createdAt: 10,
    bundleHash: 'good', iv: 'iv', ciphertext: 'valid',
  };
  // serveTower knows no /api/tower/healthz, so the health check gets 404.
  const url = serveTower({ ok: true, bundles: [good], receipt: { bundleHash: 'good', sequence: 50 } });
  const result = await discoverRuntimeRecoveryCandidates(seed, {
    towers: [{ url }],
    crypto: {
      deriveRuntimeRecoveryLookupKey: () => good.lookupKey,
      decryptRuntimeRecoveryBundle: async () => ({
        version: 1, kind: 'snapshot', runtimeId, runtimeHeight: 7, runtimeTimestamp: 10,
        createdAt: 10, checkpointHash: 'checkpoint', signers: [], signature: 'fixture',
      }),
    },
  });
  expect(result.candidates).toHaveLength(1);
  expect(result.failures.map(({ category, code }) => ({ category, code }))).toEqual([
    { category: 'TransientRace', code: 'RECOVERY_TOWER_UNHEALTHY' },
  ]);
});

test('a tower that drops the connection inside its answer is an outage, not a contradiction', async () => {
  const cut = Bun.listen({
    hostname: '127.0.0.1',
    port: 0,
    socket: {
      data(socket) {
        socket.write('HTTP/1.1 200 OK\r\ncontent-type: application/json\r\ncontent-length: 1000\r\n\r\n{"ok":');
        socket.flush();
        socket.end();
      },
    },
  });
  try {
    const result = await discoverRuntimeRecoveryCandidates(seed, { towers: [{ url: `http://127.0.0.1:${cut.port}` }] });
    expect(result.failures.map(({ category, code }) => ({ category, code }))).toEqual([
      { category: 'TransientRace', code: 'RECOVERY_TOWER_UNREACHABLE' },
    ]);
  } finally {
    cut.stop(true);
  }
});

test('a malformed declared bundle cannot downgrade a backup to its valid prefix', async () => {
  const { extractEncryptedRecoveryBundles } = await import('../../../../node/storage/recovery/discovery/candidates');
  const valid = { version: 1, runtimeId: 'r', lookupKey: 'l', bundleHash: 'b', iv: 'i', ciphertext: 'c' };
  expect(extractEncryptedRecoveryBundles({ bundles: [valid] })).toEqual([valid]);
  for (const bad of [null, {}, { ...valid, ciphertext: undefined }]) {
    expect(() => extractEncryptedRecoveryBundles({ bundles: [valid, bad] })).toThrow('RECOVERY_BACKUP_BUNDLE_INVALID');
  }
});

test('a stalled tower read times out even if the response ignores abort', async () => {
  const { withTowerDeadline } = await import('../../../../node/storage/recovery/discovery/tower-http');
  let stopped = false;
  await expect(withTowerDeadline(undefined, signal => {
    signal.addEventListener('abort', () => { stopped = true; });
    return new Promise<never>(() => {});
  }, 10)).rejects.toThrow('RECOVERY_REQUEST_TIMEOUT');
  expect(stopped).toBe(true);
});

test('tower discovery keeps valid ciphertext paired with its snapshot and excludes unchecked receipt metadata', async () => {
  const { requireRuntimeIdForSeed } = await import('../../../../node/storage/recovery/discovery/candidates');
  const runtimeId = requireRuntimeIdForSeed(seed);
  const good = {
    version: 1, runtimeId, lookupKey: 'lookup', height: 7, createdAt: 10,
    bundleHash: 'good', iv: 'iv', ciphertext: 'valid',
  };
  const url = serveTower({
    ok: true,
    bundles: [null, { ...good, bundleHash: 'bad' }, good],
    receipt: { bundleHash: 'bad', sequence: 50 },
  });
  const result = await discoverRuntimeRecoveryCandidates(seed, {
    towers: [{ url }],
    crypto: {
      deriveRuntimeRecoveryLookupKey: () => good.lookupKey,
      decryptRuntimeRecoveryBundle: async encrypted => {
        if (encrypted.bundleHash === 'bad') throw new Error('RECOVERY_BUNDLE_INVALID');
        return {
          version: 1, kind: 'snapshot', runtimeId, runtimeHeight: 7, runtimeTimestamp: 10,
          createdAt: 10, checkpointHash: 'checkpoint', signers: [], signature: 'fixture',
        };
      },
    },
  });
  expect(result.candidates).toHaveLength(1);
  expect(result.candidates[0]?.encryptedBundles).toEqual([good]);
  expect(result.candidates[0]?.receipt).toBeUndefined();
  expect(result.failures.map(failure => failure.code)).toEqual([
    'RECOVERY_BACKUP_BUNDLE_INVALID', 'RECOVERY_BUNDLE_INVALID', 'TOWER_RECEIPT_HASH_MISMATCH',
  ]);
});

test('discovery bounds simultaneous tower requests and keeps configuration order', async () => {
  let pending = 0;
  let peak = 0;
  let release!: () => void;
  const gate = new Promise<void>(resolve => { release = resolve; });
  const towers = Array.from({ length: 6 }, (_, index) => {
    const server = Bun.serve({
      port: 0,
      hostname: '127.0.0.1',
      fetch: async () => {
        pending++;
        peak = Math.max(peak, pending);
        if (pending === 4) release();
        await gate;
        pending--;
        return new Response(safeStringify({ ok: false, error: 'SOURCE_' + index }));
      },
    });
    servers.push(server);
    return { url: 'http://127.0.0.1:' + server.port };
  });
  const result = await discoverRuntimeRecoveryCandidates(seed, { towers });
  expect(peak).toBe(4);
  expect(result.failures.map(failure => failure.sourceLabel)).toEqual(towers.map(tower => tower.url));
});
