import { createRepeatFilter } from '../../core/support/repeat-log';
import { Database } from 'bun:sqlite';
import { chmodSync } from 'node:fs';
import { isAbsolute, resolve } from 'node:path';
import { NodeGateway, type Nodes, type Approve } from './gateway';
import { bitcoin, solana } from './scanners';
import { claimLedger, clearSocket } from './process-lock';
import { chain, DEVNET, field, jsonRpc, list, object } from './rpc';

function required(name: string): string {
  const value = process.env[name];
  if (!value) throw Error(name + '_REQUIRED');
  return value;
}

function absolutePath(name: string) {
  const path = required(name);
  if (!isAbsolute(path)) throw Error('ABSOLUTE_PATH_REQUIRED');
  return resolve(path);
}

function local(name: string) {
  const url = new URL(required(name));
  if (
    url.protocol !== 'http:' ||
    !['localhost', '127.0.0.1', '[::1]'].includes(url.hostname) ||
    url.pathname !== '/' ||
    url.password ||
    url.username ||
    url.search ||
    url.hash
  )
    throw Error('LOOPBACK_RPC_REQUIRED');
  return url.origin;
}

function approver(unix: string): Approve {
  return async (intent, release) => {
    const response = await fetch('http://localhost/v1/withdrawal', {
      unix,
      method: 'POST',
      headers: { 'content-type': 'application/json', 'idempotency-key': intent.id },
      body: JSON.stringify({ ...intent, release }),
      redirect: 'error',
      signal: AbortSignal.timeout(3000),
    });
    if (!response.ok) throw Error('APPROVER_OFFLINE');
    return response.json();
  };
}

async function configure() {
  const nodes: Nodes = {};
  const pools = object(await Bun.file(required('GATEWAY_POOL_FILE')).json());
  for (const [symbol, addresses] of Object.entries(pools)) {
    const pool = list(addresses).map(v => field(v, /^[a-zA-Z0-9]{15,90}$/));
    if (chain(symbol) === 'BTC') {
      const auth = process.env['BTC_RPC_BASIC'];
      nodes.BTC = { pool, scanner: bitcoin(jsonRpc(local('BTC_REGTEST_RPC'), auth ? 'Basic ' + auth : undefined)) };
    } else {
      const dev = required('SOL_NETWORK') === 'devnet';
      if (!dev && required('SOL_NETWORK') !== 'validator') throw Error('SOL_TEST_NETWORK_REQUIRED');
      const url = dev ? 'https://api.devnet.solana.com' : local('SOL_VALIDATOR_RPC');
      nodes.SOL = { pool, scanner: solana(jsonRpc(url), dev ? DEVNET : required('SOL_VALIDATOR_GENESIS')) };
    }
  }
  return nodes;
}

if (import.meta.main) {
  process.umask(0o077);
  const unix = absolutePath('BRIDGE_NATIVE_SOCKET');
  const out = absolutePath('GATEWAY_APPROVER_SOCKET');
  const file = absolutePath('GATEWAY_DB');
  if (new Set([unix, out, file]).size !== 3) throw Error('SEPARATE_GATEWAY_PATHS_REQUIRED');
  const lock = claimLedger(file);
  const nodes = await configure();
  const db = new Database(file, { create: true, strict: true });
  const service = new NodeGateway(db, nodes, approver(out));
  clearSocket(unix);
  const server = Bun.serve({ unix, maxRequestBodySize: 8192, fetch: req => service.handle(req) });
  chmodSync(unix, 0o600);
  const stop = new AbortController();
  const repeats = createRepeatFilter();
  for (const signal of ['SIGTERM', 'SIGINT'] as const) process.once(signal, () => stop.abort());
  while (!stop.signal.aborted) {
    const failed = await service.sync();
    for (const symbol of Object.keys(nodes)) {
      const reason = failed[symbol as keyof typeof failed];
      const repeated = reason === undefined ? null : repeats.next(symbol, reason);
      if (reason === undefined) repeats.clear(symbol);
      if (repeated !== null) console.error('node-gateway scan failed', symbol, reason, 'repeated', repeated);
    }
    await Promise.race([Bun.sleep(3000), new Promise(done => stop.signal.addEventListener('abort', done))]);
  }
  // Finish every accepted withdrawal request before the ledger closes.
  await server.stop(false);
  db.close();
  lock.close();
  process.exit(0);
}
