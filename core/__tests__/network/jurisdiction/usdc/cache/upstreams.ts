import { join } from 'node:path';
import type { createUsdcFixture } from '../../../../market/startup/usdc-session/fixture';

type Fixture = Awaited<ReturnType<typeof createUsdcFixture>>;
type Call = { method: string; params: unknown[] };

export const traceRpc = (target: string) => {
  const calls: Call[] = [];
  let active = 0;
  let peak = 0;
  const throttle: { next: boolean; tamper: boolean; replace?: () => Promise<void> } = { next: false, tamper: false };
  const server = Bun.serve({
    hostname: '127.0.0.1',
    port: 0,
    async fetch(request) {
      const body = await request.text();
      const data = JSON.parse(body);
      const batch: Call[] = Array.isArray(data) ? data : [data];
      calls.push(...batch);
      const receipt = batch[0]?.method === 'eth_getBlockReceipts';
      if (receipt) peak = Math.max(peak, ++active);
      try {
        if (receipt && throttle.next) {
          throttle.next = false;
          return new Response(null, { status: 429 });
        }
        if (receipt) await Bun.sleep(50);
        const headers = new Headers({ 'content-type': 'application/json' });
        const credential = request.headers.get('x-xln-watcher');
        if (credential) headers.set('x-xln-watcher', credential);
        const response = await fetch(target, { method: 'POST', headers, body, signal: request.signal });
        if (receipt && throttle.tamper) {
          const reply = await response.json();
          (Array.isArray(reply) ? reply[0] : reply).result[0].cumulativeGasUsed = '0x1';
          return Response.json(reply);
        }
        if (receipt && throttle.replace) {
          const bytes = await response.arrayBuffer();
          await throttle.replace();
          delete throttle.replace;
          return new Response(bytes);
        }
        return response;
      } finally {
        if (receipt) active--;
      }
    },
  });
  return {
    calls,
    url: server.url.origin,
    throttle,
    active: () => active,
    peak: () => peak,
    close: () => server.stop(true),
  };
};

type Fault = 'none' | 'omit' | 'duplicate' | 'both' | 'busy' | 'timeout' | 'generic' | 'malformed';

export const tlsUpstream = (fixture: Fixture) => {
  const key = join(fixture.root, 'key.pem');
  const cert = join(fixture.root, 'cert.pem');
  const generated = Bun.spawnSync([
    'openssl',
    'req',
    '-x509',
    '-newkey',
    'rsa:2048',
    '-nodes',
    '-days',
    '1',
    '-subj',
    '/CN=127.0.0.1',
    '-addext',
    'subjectAltName=IP:127.0.0.1',
    '-keyout',
    key,
    '-out',
    cert,
  ]);
  if (generated.exitCode !== 0) throw new Error(generated.stderr.toString());
  const state = { fault: 'none' as Fault, cancelled: 0, hold: undefined as Promise<void> | undefined };
  const sent: { path: string; methods: string[]; heights: number[]; time: number }[] = [];
  const server = Bun.serve({
    hostname: '127.0.0.1',
    port: 0,
    tls: { key: Bun.file(key), cert: Bun.file(cert) },
    idleTimeout: 20,
    async fetch(request) {
      const path = new URL(request.url).pathname;
      const body = await request.text();
      const calls: { method: string; params: string[] }[] = JSON.parse(body);
      sent.push({
        path,
        time: performance.now(),
        methods: calls.map(c => c.method),
        heights: calls.map(c => Number(c.params[0])),
      });
      if (state.fault === 'busy') return new Response(null, { status: 429 });
      if (state.fault === 'timeout') {
        await new Promise(resolve => request.signal.addEventListener('abort', resolve, { once: true }));
        state.cancelled++;
        return new Response(null, { status: 503 });
      }
      const response = await fetch(fixture.rpcUpstreams.get(path)!, {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body,
        signal: request.signal,
      });
      const replies = await response.json();
      if (state.hold) await state.hold;
      const [first] = replies;
      if (state.fault === 'omit') replies.pop();
      if (state.fault === 'duplicate') replies.push(first);
      if (state.fault === 'malformed') first.result = {};
      if (state.fault === 'both') first.error = { code: 429, message: 'busy' };
      if (state.fault === 'generic') {
        delete first.result;
        first.error = { code: -32000, message: 'RPC_BATCH_TIMEOUT:10000' };
      }
      return Response.json(replies.reverse());
    },
  });
  return { state, sent, cert, url: server.url.origin, close: () => server.stop(true) };
};
