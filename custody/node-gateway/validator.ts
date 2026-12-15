import assert from 'node:assert/strict';
import { Database } from 'bun:sqlite';
import { execFile, execFileSync } from 'node:child_process';
import { mkdtempSync, rmSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { tmpdir } from 'node:os';
import { createInterface } from 'node:readline';
import { promisify } from 'node:util';
import { CustodyStore } from '../store';
import { Rails, SocketNetwork } from '../bridge/rails';
import { Exchange } from '../exchange/exchange';
import { Listing } from '../bridge/listing';
import { reconcile } from '../reconcile';
import { getAsset } from '../bridge/markets';
import { NodeGateway } from './gateway';
import { browserPayout, type BrowserPayout } from './browser-payout';
import { solana } from './scanners';
import { jsonRpc, base58, object, field } from './rpc';

async function eventually<T>(read: () => Promise<T>, ready: (value: T) => boolean) {
  for (let i = 0; i < 120; i++) {
    const value = await read();
    if (ready(value)) return value;
    await Bun.sleep(500);
  }
  throw new Error('VALIDATOR_TIMEOUT');
}

// Addresses and amounts for both transfers are fixed by this local validator.
async function browserRail(
  gateway: NodeGateway,
  db: Database,
  socket: string,
  pool: string,
  outgoing: BrowserPayout,
  fund: () => Promise<string>,
) {
  const emit = (value: object) => console.log('XLN_REGTEST ' + JSON.stringify(value));
  // The scanner owns a paginated cursor. Share one in-flight scan between the
  // parent's finality check and the regular custody polls, including after it.
  let scanning: ReturnType<typeof gateway.sync> | undefined;
  const sync = () =>
    (scanning ??= gateway.sync().finally(() => {
      scanning = undefined;
    }));
  const server = Bun.serve({
    unix: socket,
    async fetch(request) {
      await sync();
      return gateway.handle(request);
    },
  });
  const input = createInterface({ input: process.stdin });
  const stop = () => input.close();
  process.once('SIGTERM', stop);
  process.once('SIGINT', stop);
  try {
    emit({ stage: 'ready', socket, pool, destination: outgoing.destination });
    let submitted = false;
    for await (const command of input) {
      if (command === 'stop') break;
      if (command === 'receipt') {
        emit(await outgoing.receipt());
        continue;
      }
      if (command !== 'deposit' || submitted) throw Error('UNEXPECTED_VALIDATOR_COMMAND');
      const route = db
        .query<{ owner: string }, [string]>("SELECT owner FROM routes WHERE symbol='SOL' AND address=?")
        .get(pool);
      assert.ok(route, 'No SOL address has been assigned by the gateway');
      submitted = true;
      const txId = await fund();
      const events = await eventually(
        async () => {
          await sync();
          return gateway.page(0, 100).events;
        },
        rows => rows.length > 0,
      );
      assert.equal(events.length, 1);
      const [receipt] = events;
      assert.equal(receipt?.txId, txId);
      assert.equal(receipt?.address, pool);
      assert.equal(receipt?.amount, '0.05');
      assert.equal(receipt?.finalized, true);
      outgoing.bind(route.owner);
      emit({ stage: 'finalized', txId, owner: route.owner });
    }
  } finally {
    process.off('SIGTERM', stop);
    process.off('SIGINT', stop);
    input.close();
    await server.stop(true);
    await scanning;
  }
}

// A private validator with an ephemeral genesis mint and no external cluster URL.
async function run() {
  const binary = process.env['SOLANA_VALIDATOR'] || Bun.which('solana-test-validator');
  if (!binary) throw new Error('Set SOLANA_VALIDATOR to solana-test-validator alongside solana and solana-keygen');
  const dir = mkdtempSync(join(tmpdir(), 'xln-sol-'));
  try {
    await isolatedValidator(binary, dir, Bun.argv.includes('--browser'));
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
}

async function isolatedValidator(binary: string, dir: string, browser: boolean) {
  const bin = dirname(binary);
  const cliOptions = {
    cwd: dir,
    env: { PATH: process.env['PATH'], HOME: dir },
    encoding: 'utf8' as const,
    timeout: 40_000,
  };
  function cli(file: string, args: string[]) {
    return execFileSync(join(bin, file), args, cliOptions).trim();
  }
  function account(name: string) {
    const path = join(dir, name + '.json');
    cli('solana-keygen', ['new', '--no-bip39-passphrase', '--silent', '-o', path]);
    return { path, id: base58(cli('solana-keygen', ['pubkey', path]), 32) };
  }
  const mint = account('mint'),
    deposit = account('deposit'),
    destination = account('receiver');
  const path = join(dir, 'node.sock');
  const probe = Bun.serve({ hostname: '127.0.0.1', port: 0, fetch: () => new Response() });
  const port = probe.port!;
  await probe.stop(true);
  const url = 'http://127.0.0.1:' + port;
  const rpc = jsonRpc(url);
  const ledger = new CustodyStore(join(dir, 'custody.sqlite'));
  const db = new Database(join(dir, 'gateway.sqlite'), { create: true, strict: true });
  const proc = Bun.spawn(
    [
      binary,
      '--quiet',
      '--ledger',
      join(dir, 'chain'),
      '--mint',
      mint.id,
      '--bind-address',
      '127.0.0.1',
      '--rpc-port',
      String(port),
      '--faucet-port',
      String(port + 2),
      '--gossip-port',
      '27999',
      '--dynamic-port-range',
      '28000-28100',
    ],
    {
      cwd: dir,
      env: { PATH: process.env['PATH'], HOME: dir },
      stdout: browser ? 'ignore' : 'inherit',
      stderr: 'inherit',
    },
  );
  let server: ReturnType<typeof Bun.serve> | undefined;
  try {
    const genesis = await eventually(
      async () => {
        if (proc.exitCode !== null) {
          const log = await Bun.file(join(dir, 'chain', 'validator.log'))
            .text()
            .catch(() => '');
          console.error(
            log
              .split('\n')
              .filter(line => /ERROR|WARN|failed|panic|limit|[Ee]rror/.test(line))
              .slice(-6)
              .join('\n'),
          );
          throw Error('VALIDATOR_EXIT');
        }
        return await rpc('getGenesisHash').catch(() => null);
      },
      value => !!value,
    );
    const genesisId = base58(genesis, 32);
    const finality = { commitment: 'finalized' };
    const balance = async (address: string) =>
      BigInt(field(object(await rpc('getBalance', [address, finality]))['value'], /^\d+$/));
    await eventually(
      () => balance(mint.id),
      n => n > 2_000_000_000n,
    );
    const scanner = solana(rpc, genesisId);
    const transfer = async (from: string, to: string, amount: string) => {
      assert.equal(await rpc('getGenesisHash'), genesisId);
      const args = [
        'transfer',
        to,
        amount,
        '--allow-unfunded-recipient',
        '--from',
        from,
        '--keypair',
        mint.path,
        '--fee-payer',
        mint.path,
        '--url',
        url,
        '--output',
        'json',
        '--commitment',
        'confirmed',
      ];
      // Keep the gateway responsive while the CLI waits for confirmation.
      const output = browser
        ? (await promisify(execFile)(join(bin, 'solana'), args, cliOptions)).stdout
        : cli('solana', args);
      const data = JSON.parse(output);
      return base58(data.signature, 64);
    };
    // The temporary mint covers the transfer and fees. Paying from the
    // deposit would leave a balance below Solana's rent-exempt minimum.
    const outgoing = browser
      ? browserPayout(scanner, 'SOL', destination.id, '0.04895', amount => transfer(mint.path, destination.id, amount))
      : undefined;
    let payout: string | undefined;
    let count = 0;
    const gateway = new NodeGateway(db, { SOL: { scanner, pool: [deposit.id] } }, async (intent, release) => {
      if (outgoing) return outgoing.approve(intent, release);
      assert.equal(intent.address, destination.id);
      assert.equal(intent.amount, '0.099');
      assert.equal(intent.network, scanner.network);
      if (!payout) {
        assert.equal(++count, 1);
        payout = await transfer(deposit.path, destination.id, '0.099');
      }
      const settled = (await balance(destination.id)) === 99_000_000n;
      return { id: intent.id, txId: payout, status: settled ? 'finalized' : 'sent' };
    });
    await gateway.sync();
    if (outgoing)
      return await browserRail(gateway, db, path, deposit.id, outgoing, () => transfer(mint.path, deposit.id, '0.05'));
    server = Bun.serve({ unix: path, fetch: req => gateway.handle(req) });
    const rails = new Rails(
      ledger,
      { mode: 'custody', dbPath: join(dir, 'custody.sqlite'), enabled: ['SOL'] },
      new SocketNetwork(path),
    );
    const trader = 'validator-recipient';
    const sync = async () => {
      await gateway.sync();
      await rails.sync();
    };
    const available = () => ledger.getBalanceAmount(trader, getAsset('SOL').tokenId);
    new Exchange(ledger.db, new Listing(ledger.db, false));
    await sync();
    assert.equal((await rails.address(trader, 'SOL')).address, deposit.id);
    console.info('Checking SOL finality');
    const txId = await transfer(mint.path, deposit.id, '1.000000001');
    await eventually(
      async () => {
        await sync();
        return available();
      },
      n => n === 1_000_000_001n,
    );
    assert.equal(rails.list(trader)[0]?.txId, txId);
    const intent = {
      clientId: crypto.randomUUID(),
      address: destination.id,
      amount: '0.1',
      fee: '0.001',
      symbol: 'SOL',
    };
    ledger.approveDestination(trader, { network: 'SOL', address: destination.id, memo: '' }, 'validator');
    const issue = () => rails.request(trader, 'withdrawal', intent);
    assert.equal(issue().status, 'reserved');
    await eventually(
      async () => {
        await sync();
        return issue().status;
      },
      s => s === 'finalized',
    );
    assert.equal(count, 1);
    assert.equal(available(), 900_000_001n);
    // The exchange keeps the 0.001 SOL fee: the node holds it on top of what the user still owns.
    assert.equal(await balance(deposit.id), 901_000_001n);
    assert.equal(reconcile(ledger.db).ok, true);
    console.log(
      'Solana validator passed: 1000000001 lamports in, one payout of 99000000 + 1000000 fee, user balance 900000001',
    );
  } finally {
    try {
      await server?.stop(true);
      db.close();
      ledger.close();
    } finally {
      if (proc.exitCode === null) proc.kill('SIGTERM');
      await proc.exited;
    }
  }
}
if (import.meta.main) await run();
