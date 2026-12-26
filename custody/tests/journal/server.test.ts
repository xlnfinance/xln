import { afterEach, expect, test } from 'bun:test';
import { createHash } from 'node:crypto';
import { mkdtempSync, rmSync } from 'node:fs';
import { createServer } from 'node:net';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { DaemonRpcClient } from '../../daemon-client';
import { claimCustodyStoreIdentity } from '../../identity/claim';
import { custodyEntityPin } from '../../identity/pin';
import { CustodyStore } from '../../store';

const root = mkdtempSync(join(tmpdir(), 'xln-custody-server-'));
let service: ReturnType<typeof Bun.spawn> | null = null;
afterEach(async () => {
  service?.kill('SIGKILL');
  await service?.exited;
  rmSync(root, { recursive: true, force: true });
});

const freePort = () =>
  new Promise<number>(resolve => {
    const probe = createServer().listen(0, '127.0.0.1', () => {
      const { port } = probe.address() as { port: number };
      probe.close(() => resolve(port));
    });
  });

test('while the journal cannot be followed the service takes no new work, says why, and still cancels', async () => {
  const path = join(root, 'custody.sqlite');
  const seed = 'test test test test test test test test test test test junk';
  const entity = '0x' + '71'.repeat(32);
  // The orchestrator's claim comes before every service start: the service requires its pin and never writes it.
  claimCustodyStoreIdentity(path, custodyEntityPin('testnet', entity, new DaemonRpcClient('', '', seed).ownerRuntimeId!));
  const store = new CustodyStore(path);
  const cookie = 'c'.repeat(64);
  store.openWalletSession('0x' + '51'.repeat(20), createHash('sha256').update(cookie).digest('hex'));
  store.close();
  const [port, closed] = [await freePort(), await freePort()];
  service = Bun.spawn([process.execPath, join(import.meta.dir, '../../server.ts')], {
    env: {
      PATH: process.env['PATH'] ?? '',
      CUSTODY_HOST: '127.0.0.1',
      CUSTODY_PORT: String(port),
      CUSTODY_HTTPS: '0',
      CUSTODY_TRUST_PROXY: '1',
      CUSTODY_DB_PATH: path,
      CUSTODY_DAEMON_WS: `ws://127.0.0.1:${closed}/rpc`,
      CUSTODY_DAEMON_AUTH_AUDIENCE: '0x' + '61'.repeat(20),
      CUSTODY_ENTITY_ID: entity,
      CUSTODY_SIGNER_ID: '0x' + '81'.repeat(20),
      CUSTODY_JURISDICTION_ID: 'testnet',
      BRIDGE_SHOP_RUNTIME: '0x' + '51'.repeat(20),
      XLN_CHILD_SECRET_FD: '0',
    },
    stdin: new Blob([JSON.stringify({ daemonRuntimeSeed: seed, daemonAuthSeed: seed })]),
    stdout: 'ignore',
    stderr: 'ignore',
  });
  const origin = `http://127.0.0.1:${port}`;
  const health = async () => {
    for (let tries = 0; tries < 100; tries++) {
      const response = await fetch(origin + '/api/health').catch(() => null);
      if (response) return response.json();
      await Bun.sleep(100);
    }
    throw new Error('The service did not start');
  };
  expect(await health()).toMatchObject({
    ok: false,
    waiting: { unassignedReceipts: 0, heldDeposits: 0, withdrawalsInReview: 0 },
    custody: { stopped: 'CUSTODY_JOURNAL_NOT_READ_YET' },
  });
  // The web server in front of the exchange names its visitor. What waits for the operator is not for him.
  const visitor = await fetch(origin + '/api/health', { headers: { 'x-real-ip': '192.0.2.1' } });
  const visitorBody = await visitor.json();
  expect(visitorBody).not.toHaveProperty('waiting');
  expect(visitorBody.custody.stopped).toBe('JOURNAL_STOPPED');
  const headers = { origin, 'content-type': 'application/json', cookie: `xln_bridge_${port}=${cookie}` };
  const post = async (name: string) => {
    const response = await fetch(`${origin}/api/${name}`, { method: 'POST', headers, body: '{}' });
    return [response.status, (await response.json()).error];
  };
  for (const name of ['withdraw', 'native-withdraw', 'orders', 'address', 'delivery', 'withdraw/quote'])
    expect(await post(name)).toEqual([503, 'JOURNAL_STOPPED']);
  // A crowd behind one address may place sixty shop orders at once, and it does not use up the orders of another one.
  const orders = async (address: string, count: number) => {
    const order = { method: 'POST', headers: { ...headers, 'x-real-ip': address }, body: '{}' };
    const answers = await Promise.all(Array.from({ length: count }, () => fetch(`${origin}/api/shop/checkout`, order)));
    return [...new Set(answers.map(answer => answer.status))];
  };
  expect(await orders('192.0.2.7', 60)).toEqual([503]);
  expect(await orders('192.0.2.7', 1)).toEqual([429]);
  expect(await orders('192.0.2.8', 1)).toEqual([503]);
  // Cancelling only frees money inside this ledger.
  expect((await post('cancel'))[0]).not.toBe(503);

  // /api/reserve-deposit rejects non-JSON bodies before buffering a large proof payload.
  const badContentType = await fetch(`${origin}/api/reserve-deposit`, {
    method: 'POST',
    headers: { 'content-type': 'text/plain' },
    body: 'x'.repeat(20_000),
  });
  expect([badContentType.status, (await badContentType.json()).error]).toEqual([415, 'CUSTODY_JSON_REQUIRED']);

  // /api/qr rejects non-GET methods and caches repeated SVGs.
  const qrPost = await fetch(`${origin}/api/qr?data=hello`, { method: 'POST' });
  expect([qrPost.status, (await qrPost.json()).error]).toEqual([405, 'METHOD_NOT_ALLOWED']);
  const qrFirst = await fetch(`${origin}/api/qr?data=hello-cache`);
  const qrSecond = await fetch(`${origin}/api/qr?data=hello-cache`);
  expect(qrFirst.status).toBe(200);
  expect(qrSecond.status).toBe(200);
  expect(await qrSecond.text()).toBe(await qrFirst.text());
}, 20_000);
