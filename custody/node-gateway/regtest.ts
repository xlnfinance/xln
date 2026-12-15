import { Database } from 'bun:sqlite';
import assert from 'node:assert/strict';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { createInterface } from 'node:readline';
import { CustodyStore } from '../store';
import { Rails, SocketNetwork } from '../bridge/rails';
import { NodeGateway } from './gateway';
import { browserPayout, type BrowserPayout } from './browser-payout';
import { bitcoin } from './scanners';
import { jsonRpc, field, object } from './rpc';
import { Exchange } from '../exchange/exchange';
import { Listing } from '../bridge/listing';
import { reconcile } from '../reconcile';
import { getAsset } from '../bridge/markets';

// Only the parent process controls mining over stdin. No addresses, monetary
// values or RPC endpoints are accepted from the test, browser or environment.
async function browserRail(
  gateway: NodeGateway,
  db: Database,
  path: string,
  pool: string,
  outgoing: BrowserPayout,
  fund: () => Promise<string>,
  mine: (n: number) => Promise<unknown>,
  confirmations: (txId: string) => Promise<number>,
) {
  const input = createInterface({ input: process.stdin });
  const stop = () => input.close();
  process.once('SIGTERM', stop);
  process.once('SIGINT', stop);
  const emit = (value: object) => console.log('XLN_REGTEST ' + JSON.stringify(value));
  let stage = 0,
    observed = 0,
    txId = '';
  // The real custody poll drives the scanner, even while wallet onboarding
  // is in progress. Announce each stage only after the HTTP page was served.
  const server = Bun.serve({
    unix: path,
    async fetch(request) {
      if (new URL(request.url).pathname !== '/v1/deposits') return gateway.handle(request);
      const requested = stage;
      await gateway.sync();
      const result = await gateway.handle(request);
      if (result.ok) observed = requested;
      return result;
    },
  });
  try {
    emit({ stage: 'ready', socket: path, pool, destination: outgoing.destination });
    for await (const command of input) {
      if (command === 'stop') break;
      if (command === 'receipt') {
        emit(await outgoing.receipt());
        continue;
      }
      const route = db
        .query<{ owner: string }, [string]>("SELECT owner FROM routes WHERE symbol='BTC' AND address=?")
        .get(pool);
      assert.ok(route, 'No BTC address has been assigned by the gateway');
      if (command === 'deposit' && stage === 0) {
        txId = await fund();
        await mine(5);
        stage = 5;
      } else if (command === 'finalize' && stage === 5) {
        await mine(1);
        stage = 6;
      } else throw new Error('UNEXPECTED_REGTEST_COMMAND');
      assert.equal(await confirmations(txId), stage);
      const deadline = Date.now() + 15_000;
      while (observed !== stage && Date.now() < deadline) await Bun.sleep(50);
      assert.equal(observed, stage, 'Custody did not poll the regtest gateway');
      const { events } = gateway.page(0, 100);
      assert.equal(events.length, stage === 5 ? 0 : 1);
      if (stage === 6) {
        assert.equal(events[0]?.txId, txId);
        assert.equal(events[0]?.address, pool);
        assert.equal(events[0]?.amount, '0.0001');
        assert.equal(events[0]?.confirmations, 6);
        outgoing.bind(route.owner);
      }
      emit({ stage, txId, owner: route.owner });
    }
  } finally {
    process.off('SIGTERM', stop);
    process.off('SIGINT', stop);
    input.close();
    await server.stop(true);
  }
}

// Never accept an existing node URL, data directory, wallet or payout address.
// Each invocation has a temporary regtest chain with all peer traffic disabled.
async function run() {
  const browser = Bun.argv.includes('--browser');
  const binary = process.env['BITCOIND'] || Bun.which('bitcoind');
  if (!binary) throw new Error('Set BITCOIND to a Bitcoin Core bitcoind binary');
  const dir = mkdtempSync(join(tmpdir(), 'bridge-regtest-'));
  try {
    await isolatedChain(binary, dir, browser);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
}

async function isolatedChain(binary: string, dir: string, browser: boolean) {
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
  let database: Database | undefined;
  let custody: CustodyStore | undefined;
  let server: ReturnType<typeof Bun.serve> | undefined;
  try {
    const db = (database = new Database(join(dir, 'gateway.sqlite'), { create: true, strict: true }));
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
    const createAddress = async () => field(await rpc('getnewaddress'), /^bcrt1[a-z0-9]+$/);
    let recipient: string | undefined;
    if (browser) {
      // Unload the recipient before funding the operator: the recipient's
      // output must never be spendable by the wallet sending the payout.
      await rpc('createwallet', ['browser-recipient']);
      recipient = await createAddress();
      await rpc('unloadwallet', ['browser-recipient']);
    }
    await rpc('createwallet', ['temporary-regtest']);
    const send = (to: string, value: string) =>
      rpc('sendtoaddress', [to, value, '', '', false, false, null, 'unset', false, 5]);
    const funder = await createAddress(),
      pool = await createAddress(),
      receiver = recipient ?? (await createAddress());
    const mine = (n: number) => rpc('generatetoaddress', [n, funder]);
    console.info('Starting regtest chain');
    for (let i = 0; i < 7; i++) await mine(15);
    console.info('Checking confirmed outputs');
    const scanner = bitcoin(rpc);
    const outgoing = browser
      ? browserPayout(scanner, 'BTC', receiver, '0.0000899', async amount => {
          const txId = field(await send(receiver, amount), /^[0-9a-f]{64}$/);
          await mine(scanner.confirmations);
          return txId;
        })
      : undefined;
    let payout: string | undefined;
    let broadcasts = 0;
    const gateway = new NodeGateway(db, { BTC: { pool: [pool], scanner } }, async (intent, release) => {
      if (outgoing) return outgoing.approve(intent, release);
      assert.equal(intent.network, 'bitcoin-regtest');
      assert.equal(intent.address, receiver);
      assert.equal(intent.amount, '0.00095');
      if (!payout) {
        ++broadcasts;
        payout = field(await send(receiver, '0.00095'), /^[0-9a-f]{64}$/);
      }
      const count = Number(object(await rpc('gettransaction', [payout]))['confirmations']);
      return { id: intent.id, txId: payout, status: count >= 6 ? 'finalized' : 'sent' };
    });
    await gateway.sync();
    if (outgoing) {
      return await browserRail(
        gateway,
        db,
        path,
        pool,
        outgoing,
        async () => field(await send(pool, '0.0001'), /^[0-9a-f]{64}$/),
        mine,
        async id => Number(object(await rpc('gettransaction', [id]))['confirmations']),
      );
    }
    const ledger = (custody = new CustodyStore(join(dir, 'custody.sqlite')));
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
    new Exchange(ledger.db, new Listing(ledger.db, false));
    const request = {
      address: receiver,
      amount: '0.001',
      fee: '0.00005',
      clientId: crypto.randomUUID(),
      symbol: 'BTC',
    };
    ledger.approveDestination(trader, { network: 'BTC', address: receiver, memo: '' }, 'regtest');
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
      'BTC regtest passed: 5 blocks = 0, 6 blocks = 1000001 sat, one payout = 95000 sat + 5000 sat fee, balance = 900001 sat',
    );
  } finally {
    try {
      await server?.stop(true);
      database?.close();
      custody?.close();
    } finally {
      if (proc.exitCode === null) proc.kill('SIGTERM');
      await proc.exited;
    }
  }
}
if (import.meta.main) await run();
