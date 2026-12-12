import { Database } from 'bun:sqlite';
import assert from 'node:assert/strict';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { CustodyStore } from '../store';
import { Rails, SocketNetwork } from '../bridge/rails';
import { NodeGateway } from './gateway';
import { bitcoin } from './scanners';
import { jsonRpc, field, object } from './rpc';
import { Exchange } from '../exchange/exchange';
import { reconcile } from '../reconcile';
import { getAsset } from '../bridge/markets';

// Never accept an existing node URL, data directory, wallet or payout address.
// Each invocation has a temporary regtest chain with all peer traffic disabled.
async function run() {
  const binary = process.env['BITCOIND'] || Bun.which('bitcoind');
  if (!binary) throw new Error('Set BITCOIND to a Bitcoin Core bitcoind binary');
  const dir = mkdtempSync(join(tmpdir(), 'bridge-regtest-'));
  const path = join(dir, 'gateway.sock');
  const probe = Bun.serve({ hostname: '127.0.0.1', port: 0, fetch: () => new Response() });
  const port = probe.port;
  await probe.stop(true);
  const password = crypto.randomUUID();
  writeFileSync(
    join(dir, 'bitcoin.conf'),
    [
      'regtest=1',
      'server=1',
      'listen=0',
      'networkactive=0',
      'dnsseed=0',
      'discover=0',
      'rpcuser=xln_regression',
      'rpcpassword=' + password,
      '[regtest]',
      'rpcport=' + port,
      'rpcbind=127.0.0.1',
      'rpcallowip=127.0.0.1',
    ].join('\n') + '\n',
    { mode: 0o600 },
  );
  const proc = Bun.spawn([binary, '-regtest', '-datadir=' + dir, '-printtoconsole=0'], {
    stdout: 'ignore',
    stderr: 'inherit',
  });
  const connection = jsonRpc(
    'http://127.0.0.1:' + port,
    'Basic ' + Buffer.from('xln_regression:' + password).toString('base64'),
  );
  const rpc: typeof connection = async (method, params) => {
    try {
      return await connection(method, params);
    } catch (err) {
      if (!(err instanceof Error && err.message.includes('Unable to connect')))
        console.info('regtest RPC method', method);
      throw err;
    }
  };
  const ledger = new CustodyStore(join(dir, 'custody.sqlite'));
  const db = new Database(join(dir, 'gateway.sqlite'), { create: true, strict: true });
  let server: ReturnType<typeof Bun.serve> | undefined;
  try {
    for (let i = 0; i < 120; i++) {
      try {
        await rpc('getblockchaininfo');
        break;
      } catch {
        if (proc.exitCode !== null) throw Error('BITCOIN_CORE_EXIT');
        await Bun.sleep(200);
      }
    }
    assert.equal(object(await rpc('getblockchaininfo'))['chain'], 'regtest');
    await rpc('createwallet', ['temporary-regtest']);
    const send = (to: string, value: string) =>
      rpc('sendtoaddress', [to, value, '', '', false, false, null, 'unset', false, 5]);
    const createAddress = async () => field(await rpc('getnewaddress'), /^bcrt1[a-z0-9]+$/);
    const funder = await createAddress(),
      pool = await createAddress(),
      receiver = await createAddress();
    const mine = (n: number) => rpc('generatetoaddress', [n, funder]);
    console.info('Starting regtest chain');
    for (let i = 0; i < 7; i++) await mine(15);
    console.info('Checking confirmed outputs');
    const scanner = bitcoin(rpc);
    let payout: string | undefined;
    let broadcasts = 0;
    const gateway = new NodeGateway(db, { BTC: { pool: [pool], scanner } }, async intent => {
      assert.equal(intent.network, 'bitcoin-regtest');
      assert.equal(intent.address, receiver);
      assert.equal(intent.amount, '0.001');
      if (!payout) {
        ++broadcasts;
        payout = field(await send(receiver, '0.001'), /^[0-9a-f]{64}$/);
      }
      const count = Number(object(await rpc('gettransaction', [payout]))['confirmations']);
      return { id: intent.id, txId: payout, status: count >= 6 ? 'finalized' : 'sent' };
    });
    await gateway.prepare();
    server = Bun.serve({ unix: path, fetch: req => gateway.handle(req) });
    const rails = new Rails(
      ledger,
      { mode: 'custody', dbPath: join(dir, 'custody.sqlite'), enabled: ['BTC'] },
      new SocketNetwork(path),
    );
    const trader = 'regtest-recipient';
    const sync = async () => {
      await gateway.sync();
      await rails.sync();
    };
    const amount = () => ledger.getBalanceAmount(trader, getAsset('BTC').tokenId);
    await sync();
    assert.equal((await rails.address(trader, 'BTC')).address, pool);
    await send(pool, '0.01000001');
    await mine(5);
    await sync();
    assert.equal(amount(), 0n);
    await mine(1);
    await sync();
    await sync();
    assert.equal(amount(), 1_000_001n);
    new Exchange(ledger.db);
    const request = { address: receiver, amount: '0.001', clientId: crypto.randomUUID(), symbol: 'BTC' };
    const issue = () => rails.request(trader, 'withdrawal', request);
    assert.equal(issue().status, 'reserved');
    await sync();
    assert.equal(issue().status, 'sent');
    await mine(6);
    await sync();
    assert.equal(issue().status, 'finalized');
    assert.equal(amount(), 900_001n);
    assert.equal(broadcasts, 1);
    assert.equal(reconcile(ledger.db).ok, true);
    console.log(
      'BTC regtest passed: 5 blocks = 0, 6 blocks = 1000001 sat, one payout = 100000 sat, balance = 900001 sat',
    );
  } finally {
    await server?.stop(true);
    db.close();
    ledger.close();
    if (proc.exitCode === null) proc.kill('SIGTERM');
    await proc.exited;
    rmSync(dir, { recursive: true, force: true });
  }
}
if (import.meta.main) await run();
