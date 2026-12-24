import { Database } from 'bun:sqlite';
import { afterEach, expect, spyOn, test } from 'bun:test';
import { ChildProcess } from 'node:child_process';
import { createHash } from 'node:crypto';
import { chmodSync, existsSync, linkSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, statSync, symlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';

import { DaemonRpcClient } from '../../../custody/daemon-client';
import { createDirectoryDurably } from '../../../custody/identity/claim';
import { custodyEntityPin } from '../../../custody/identity/pin';
import { startMarketMaker } from '../../../custody/market-maker';
import { CustodyStore } from '../../../custody/store';
import {
  bunExecutable,
  buildCustodyServiceLaunch,
  buildSetupCustodyArgs,
  custodySeedPin,
  runDaemonControl,
  spawnBunChild,
  startCustodySupport,
  type StartCustodySupportOptions,
} from '../../node/orchestrator/bootstrap/custody-bootstrap';
import { withCustodySeedFile } from '../../node/orchestrator/mesh/mesh-seeds';
import { parseArgs } from '../../node/orchestrator/orchestrator-config';
import { deserializeTaggedJson, safeStringify, serializeTaggedJson } from '../../protocol/serialization';

const repoRoot = join(import.meta.dir, '../../..');
const roots: string[] = [];

afterEach(() => {
  for (const root of roots.splice(0)) rmSync(root, { recursive: true, force: true });
});

const tempDir = (): string => {
  const root = mkdtempSync(join(tmpdir(), 'xln-custody-identity-'));
  roots.push(root);
  return root;
};

const seedA = 'a1'.repeat(32);
const seedB = 'b2'.repeat(32);

// The jurisdiction does not exist, so a start that passes the identity step stops at the next one, before it
// starts a process: the identity step is the only thing under test.
const options = (dbRoot: string, seed: string): StartCustodySupportOptions => ({
  apiBaseUrl: 'http://127.0.0.1:1', daemonPort: 1, custodyPort: 1, relayUrl: 'ws://127.0.0.1:1/relay',
  rpcUrl: 'http://127.0.0.1:1', walletUrl: 'http://127.0.0.1:1/ui/', dbRoot, seed, signerLabel: 'custody-mesh-1',
  profileName: 'Custody', jurisdictionId: 'no-such-jurisdiction',
});

const PASSED_THE_IDENTITY_STEP = 'CUSTODY_JURISDICTION_NOT_FOUND:no-such-jurisdiction';

const failure = async (start: Promise<unknown>): Promise<string> =>
  start.then(() => 'STARTED', (error: Error) => error.message);

/** The pin row as it is on disk, read by a connection of its own after the start under test has ended. */
const readServiceState = (dbRoot: string, file = 'custody.sqlite'): { key: string; value: string }[] => {
  if (!existsSync(join(dbRoot, file))) return [];
  const store = new CustodyStore(join(dbRoot, file));
  try {
    return store.db.query<{ key: string; value: string }, []>('SELECT key, value FROM service_state ORDER BY key').all();
  } finally {
    store.close();
  }
};

const pinOnDisk = (dbRoot: string, file = 'custody.sqlite'): string | undefined =>
  readServiceState(dbRoot, file).find(row => row.key === 'custody_entity')?.value;

/** A ledger a test fills by hand, as a restore or an earlier service left it. */
const ledger = (dbRoot: string, fill: (store: CustodyStore) => void): string => {
  mkdirSync(dbRoot, { recursive: true });
  const store = new CustodyStore(join(dbRoot, 'custody.sqlite'));
  fill(store);
  store.close();
  return dbRoot;
};

/** Every file under the store with its bytes and modification time. `-shm` is SQLite's lock index, not data: SQLite rewrites it for every connection, a reader included. */
const filesOf = (dir: string): string[] =>
  readdirSync(dir, { recursive: true, withFileTypes: true })
    .filter(entry => entry.isFile() && !entry.name.endsWith('-shm'))
    .map(entry => join(entry.parentPath, entry.name))
    .sort()
    .map(path => `${path} ${statSync(path, { bigint: true }).mtimeNs} ${createHash('sha256').update(readFileSync(path)).digest('hex')}`);

test('I1: the pin the claim writes names the entity the real setup-custody creates and the owner the service signs as', async () => {
  const dbRoot = join(tempDir(), 'custody');
  const start = options(dbRoot, seedA);
  // The daemon's control API as `setup-custody` uses it up to the point where the entity exists: it records what
  // it is told to import and advertise and lists the import, as the daemon does once it is committed. Connecting
  // to Hubs is not under test, so the first question about a Hub ends the setup.
  const imported: { entityId: string; signerId: string }[] = [];
  const advertised: string[] = [];
  const daemon = Bun.serve({
    port: 0, hostname: '127.0.0.1',
    fetch: async request => {
      const path = new URL(request.url).pathname;
      const body = request.method === 'POST' ? deserializeTaggedJson(await request.text()) as Record<string, unknown> : {};
      const answer = (value: unknown) => new Response(serializeTaggedJson(value), { headers: { 'content-type': 'application/json' } });
      if (path === '/api/control/signers/register') return answer({ ok: true, signerId: body['signerId'] });
      if (path === '/api/control/runtime-input') {
        for (const tx of body['runtimeTxs'] as { type: string; entityId: string; signerId: string }[]) {
          if (tx.type === 'importReplica') imported.push({ entityId: tx.entityId, signerId: tx.signerId });
        }
        return answer({ ok: true });
      }
      if (path === '/api/control/entities') {
        return answer({
          ok: true, runtimeId: null,
          entities: imported.map(entity => ({
            ...entity, name: 'Custody', isRoutingEnabled: false, isHub: false, runtimeId: null,
            accountCount: 0, publicAccountCount: 0, accountEntityIds: [],
          })),
        });
      }
      if (path === '/api/control/p2p') {
        advertised.push(...(body['advertiseEntityIds'] as string[]));
        return answer({ ok: true, config: { relayUrls: body['relayUrls'], advertiseEntityIds: body['advertiseEntityIds'], directEntityIds: null, directRoutesOpen: null, gossipPollMs: body['gossipPollMs'] } });
      }
      return new Response('', { status: 500 });
    },
  });
  try {
    // The same program, arguments and secret channel `startCustodySupport` uses after the claim.
    const setup = await failure(runDaemonControl(
      buildSetupCustodyArgs(start, `http://127.0.0.1:${daemon.port}`, [`0x${'44'.repeat(32)}`]),
      { USE_ANVIL: 'true' },
      { seed: start.seed, authKey: 'test-auth-key' },
    ));
    // It got as far as asking for the Hub's profile.
    expect(setup).toContain('hasGossipProfile');
    expect(imported).toHaveLength(1);
    expect(advertised).toEqual([imported[0]!.entityId]);
    const identity = { ...imported[0]!, name: start.profileName };
    // The service derives its owner id from the seed `startCustodySupport` hands it, through its own client.
    const service = buildCustodyServiceLaunch(start, identity, { seed: 'auth', audience: 'audience' }, false);
    const ownerRuntimeId = new DaemonRpcClient(service.env['CUSTODY_DAEMON_WS']!, '', service.secrets.daemonRuntimeSeed).ownerRuntimeId!;
    expect(custodySeedPin(start)).toBe(custodyEntityPin(service.env['CUSTODY_JURISDICTION_ID']!, service.env['CUSTODY_ENTITY_ID']!, ownerRuntimeId));
  } finally {
    await daemon.stop(true);
  }
}, 60_000);

test('I1: a first start claims the ledger before any other step, so a crash before the service runs cannot admit another seed', async () => {
  const dbRoot = join(tempDir(), 'custody');
  const pinA = custodySeedPin(options(dbRoot, seedA));
  // This start ends right after the identity step, like a crash between the claim and the service's own bind.
  expect(await failure(startCustodySupport(options(dbRoot, seedA)))).toBe(PASSED_THE_IDENTITY_STEP);
  expect(pinOnDisk(dbRoot)).toBe(pinA);

  // The restart comes with another seed: the dedicated file was lost, or holds something else.
  const other = await failure(startCustodySupport(options(dbRoot, seedB)));
  expect(other).toStartWith(`CUSTODY_IDENTITY_MISMATCH:ledger=${pinA}:seed=${custodySeedPin(options(dbRoot, seedB))}`);
  expect(other).not.toContain(seedA);
  expect(other).not.toContain(seedB);
  expect(pinOnDisk(dbRoot)).toBe(pinA);

  // The same seed again is the same claim, and the service's bind finds its own pin.
  expect(await failure(startCustodySupport(options(dbRoot, seedA)))).toBe(PASSED_THE_IDENTITY_STEP);
  ledger(dbRoot, store => store.requireBound('custody_entity', pinA));
  expect(() => ledger(dbRoot, store => store.requireBound('custody_entity', custodySeedPin(options(dbRoot, seedB))))).toThrow('LEDGER_BOUND_ELSEWHERE');
});

test('I1: starts that race with one seed all pass; with different seeds exactly one claims the ledger and the rest are refused as a mismatch', async () => {
  const root = tempDir();
  const race = async (dbRoot: string, seeds: string[]): Promise<string[]> => {
    const starts = seeds.map(seed => Bun.spawn(
      [process.execPath, 'core/__tests__/fixtures/process/custody-first-start.ts', safeStringify(options(dbRoot, seed))],
      { cwd: repoRoot, stdout: 'pipe', stderr: 'pipe' },
    ));
    return Promise.all(starts.map(async start => (await new Response(start.stdout).text()).trim()));
  };
  // A ledger that exists and holds nothing. Its many empty tables only make the claim's look at it last long
  // enough for another claimant to commit meanwhile; the exchange and the bridge keep tables in this file too.
  const initialised = (name: string) => ledger(join(root, name), store =>
    store.db.transaction(() => {
      for (let table = 0; table < 2_000; table += 1) store.db.run(`CREATE TABLE extra_${table}(value TEXT)`);
    })());
  const different = ['c1', 'c2', 'c3', 'c4', 'c5', 'c6'].map(byte => byte.repeat(32));
  const same = different.map(() => seedA);

  for (const dbRoot of [join(root, 'absent-same'), initialised('empty-same')]) {
    // A healthy start beside another healthy start of the same entity is never refused.
    expect(await race(dbRoot, same)).toEqual(same.map(() => 'CUSTODY_JURISDICTION_NOT_FOUND'));
    expect(pinOnDisk(dbRoot)).toBe(custodySeedPin(options(dbRoot, seedA)));
  }
  for (const dbRoot of [join(root, 'absent-different'), initialised('empty-different')]) {
    const ends = await race(dbRoot, different);
    expect(ends.toSorted()).toEqual(['CUSTODY_JURISDICTION_NOT_FOUND', ...different.slice(1).map(() => 'CUSTODY_IDENTITY_MISMATCH')].toSorted());
    expect(pinOnDisk(dbRoot)).toBe(custodySeedPin(options(dbRoot, different[ends.indexOf('CUSTODY_JURISDICTION_NOT_FOUND')]!)));
    // The private files the losers built their ledgers in are gone.
    expect(readdirSync(dbRoot).filter(name => name.includes('.new'))).toEqual([]);
  }
}, 180_000);

test('I1: a start under Bun runs the claim and its children with the Bun it runs on, whatever the PATH names', async () => {
  const dbRoot = join(tempDir(), 'custody');
  const path = process.env['PATH'];
  // A PM2 daemon or a unit file can hand the orchestrator a PATH that has no `bun`, or another release of it.
  process.env['PATH'] = tempDir();
  try {
    expect(await failure(startCustodySupport(options(dbRoot, seedA)))).toBe(PASSED_THE_IDENTITY_STEP);
    expect(pinOnDisk(dbRoot)).toBe(custodySeedPin(options(dbRoot, seedA)));
    const child = spawnBunChild('path-proof', ['--version'], {});
    const ended = await new Promise<number | string>(resolve => {
      child.proc.once('error', error => resolve(error.message));
      child.proc.once('close', code => resolve(code ?? -1));
    });
    expect(ended).toBe(0);
    expect(bunExecutable()).toBe(process.execPath);
  } finally {
    process.env['PATH'] = path;
  }
}, 30_000);

test('I1: a ledger that holds any row and no pin is refused; a ledger that holds nothing is pinned by its first start', async () => {
  const root = tempDir();
  const start = (dbRoot: string, seed = seedA) => failure(startCustodySupport(options(dbRoot, seed)));
  const refusedFor = (tables: string, dbRoot: string) =>
    `CUSTODY_LEDGER_UNPINNED:tables=${tables}:path=${join(dbRoot, 'custody.sqlite')}: restore the ledger with its custody_entity row or reset the mesh`;

  const empty = ledger(join(root, 'empty'), () => {});
  expect(await start(empty)).toBe(PASSED_THE_IDENTITY_STEP);
  expect(pinOnDisk(empty)).toBe(custodySeedPin(options(empty, seedA)));

  // Whatever seed is at hand must not become the identity of a ledger that already served users.
  const owners = ledger(join(root, 'owners'), store => store.openWalletSession(`0x${'11'.repeat(20)}`, 'session-token'));
  expect(await start(owners)).toBe(refusedFor('sessions,wallet_owners', owners));

  // A partial restore: the owners and the pin are gone, the money is not.
  const balance = ledger(join(root, 'balance'), store =>
    store.db.run("INSERT INTO balances(user_id,token_id,amount_minor,updated_at) VALUES ('usr_1',1,'5',1)"));
  expect(await start(balance)).toBe(refusedFor('balances', balance));

  // A journal position alone says the ledger followed some entity's frames.
  const journal = ledger(join(root, 'journal'), store => store.setStateNumber('journal_height', 7));
  expect(await start(journal)).toBe(refusedFor('service_state', journal));

  // A table the store's base schema does not name: the exchange and the bridge create theirs in the same file.
  const later = ledger(join(root, 'later'), store =>
    store.db.exec('CREATE TABLE Exchange_Ledger(amount TEXT); INSERT INTO Exchange_Ledger VALUES (1)'));
  expect(await start(later)).toBe(refusedFor('Exchange_Ledger', later));

  for (const dbRoot of [owners, balance, journal, later]) {
    expect(pinOnDisk(dbRoot)).toBeUndefined();
    expect(existsSync(join(dbRoot, 'jurisdictions.json'))).toBeFalse();
  }

  // SQLite reads table names in any letter case, so a restored `Service_State` holds the pin all the same.
  const renamed = ledger(join(root, 'renamed'), store => {
    store.bind('custody_entity', custodySeedPin(options(join(root, 'renamed'), seedA)));
    store.db.exec('ALTER TABLE service_state RENAME TO moved; ALTER TABLE moved RENAME TO Service_State');
  });
  expect(await start(renamed, seedB)).toStartWith('CUSTODY_IDENTITY_MISMATCH:');
  expect(await start(renamed, seedA)).toBe(PASSED_THE_IDENTITY_STEP);
});

test('I1: a pin row that is not three public ids stops the start and is never printed', async () => {
  const root = tempDir();
  // A recovery mistake put the seed itself, or the seed after a plausible prefix, where the pin belongs.
  for (const [name, stored] of [['raw', seedA], ['prefixed', `no-such-jurisdiction:${seedA}:0x${'22'.repeat(20)}`]] as const) {
    const dbRoot = ledger(join(root, name), store => store.bind('custody_entity', stored));
    for (const seed of [seedA, seedB]) {
      const refused = await failure(startCustodySupport(options(dbRoot, seed)));
      expect(refused).toBe(`CUSTODY_LEDGER_PIN_MALFORMED:path=${join(dbRoot, 'custody.sqlite')}`);
      expect(refused).not.toContain(seedA);
    }
    expect(pinOnDisk(dbRoot)).toBe(stored);
  }
});

test('I1: a refused start starts no Custody process and changes no file of the store', async () => {
  const root = tempDir();
  // Every lasting child of this process is made by this one call, whatever program it runs; the watch calls
  // through. The claim itself is a program that has ended before the start returns.
  const spawned = spyOn(ChildProcess.prototype as unknown as { spawn: () => void }, 'spawn');
  try {
    const refusals: [string, string, string][] = [
      ['mismatch', seedB, 'CUSTODY_IDENTITY_MISMATCH:'],
      // A restore that kept the pin and lost an index: a connection that writes would repair it before the refusal.
      ['unrepaired', seedB, 'CUSTODY_IDENTITY_MISMATCH:'],
      ['unpinned', seedA, 'CUSTODY_LEDGER_UNPINNED:'],
      ['malformed', seedA, 'CUSTODY_LEDGER_PIN_MALFORMED:'],
    ];
    for (const [name, seed, code] of refusals) {
      const dbRoot = ledger(join(root, name), store => {
        if (name === 'mismatch' || name === 'unrepaired') store.bind('custody_entity', custodySeedPin(options(join(root, name), seedA)));
        if (name === 'unrepaired') store.db.exec('DROP INDEX session_expiry');
        if (name === 'unpinned') store.openWalletSession(`0x${'11'.repeat(20)}`, 'session-token');
        if (name === 'malformed') store.bind('custody_entity', seedA);
      });
      // What an earlier run left next to the ledger.
      mkdirSync(join(dbRoot, 'daemon-db'));
      writeFileSync(join(dbRoot, 'daemon-db', 'CURRENT'), 'MANIFEST-000001\n');
      writeFileSync(join(dbRoot, 'jurisdictions.json'), '{"earlier":true}');
      const before = filesOf(dbRoot);
      expect(before.length).toBeGreaterThanOrEqual(3);
      await Bun.sleep(20);
      expect(await failure(startCustodySupport(options(dbRoot, seed)))).toStartWith(code);
      expect(filesOf(dbRoot)).toEqual(before);
    }
    expect(spawned).toHaveBeenCalledTimes(0);

    // The watch does see a Custody child: the same spawn the daemon and the service go through.
    const child = spawnBunChild('watch-proof', ['--version'], {});
    await new Promise(resolve => child.proc.once('close', resolve));
    expect(spawned).toHaveBeenCalledTimes(1);
  } finally {
    spawned.mockRestore();
  }
});

test('I1: the seed is read from the caller once, before the first wait', async () => {
  const dbRoot = join(tempDir(), 'custody');
  let reads = 0;
  // A caller whose object changes under the start: every read after the first gives another seed.
  const changing = Object.defineProperty({ ...options(dbRoot, '') }, 'seed', {
    enumerable: true,
    get: () => (reads++ === 0 ? seedA : seedB),
  }) as StartCustodySupportOptions;
  expect(await failure(startCustodySupport(changing))).toBe(PASSED_THE_IDENTITY_STEP);
  expect(reads).toBe(1);
  expect(pinOnDisk(dbRoot)).toBe(custodySeedPin(options(dbRoot, seedA)));
});

test('I2: the orchestrator reads a dedicated Custody seed from its file and takes one from the environment only on a test stand', () => {
  const dir = tempDir();
  const seedFile = join(dir, 'custody.seed');
  expect(parseArgs(['--custody', '--custody-seed-file', seedFile]).custodySeedFile).toBe(seedFile);
  expect(parseArgs(['--custody']).custodySeedFile).toBeNull();

  // A test stand names no file: its public test seed comes through the environment map.
  expect(withCustodySeedFile({ CUSTODY: 'xln-mesh-custody-seed' }, null, true)).toEqual({ CUSTODY: 'xln-mesh-custody-seed' });
  // The one launcher that passes a Custody seed this way declares the stand in the same environment.
  const runner = readFileSync(join(repoRoot, 'core/scripts/e2e/runners/run-e2e-parallel-isolated.ts'), 'utf8');
  expect(runner).toMatch(/XLN_EPHEMERAL_TESTNET: '1',[\s\S]{0,1500}XLN_MESH_RUNTIME_SEEDS_JSON: JSON\.stringify\(\{[^}]*CUSTODY:/);
  // No dedicated seed: Custody derives from the mesh root.
  expect(withCustodySeedFile({ H1: 'hub' }, seedFile, false)).toEqual({ H1: 'hub' });
  expect(withCustodySeedFile({ H1: 'hub' }, null, false)).toEqual({ H1: 'hub' });

  writeFileSync(seedFile, `${seedA}\n`, { mode: 0o600 });
  expect(withCustodySeedFile({ H1: 'hub' }, seedFile, false)).toEqual({ H1: 'hub', CUSTODY: seedA });
  // The managed start names the file, so a seed in its environment (a PM2 environment, a shell export) stops it,
  // stand or not.
  expect(() => withCustodySeedFile({ CUSTODY: seedB }, seedFile, false)).toThrow('CUSTODY_SEED_ENV_FORBIDDEN');
  expect(() => withCustodySeedFile({ CUSTODY: seedB }, seedFile, true)).toThrow('CUSTODY_SEED_ENV_FORBIDDEN');
  expect(() => withCustodySeedFile({ CUSTODY: seedA }, join(dir, 'missing.seed'), true)).toThrow('CUSTODY_SEED_ENV_FORBIDDEN');
  // Any other start that leaves the flag out, whatever its NODE_ENV, cannot bring the seed through the environment.
  const manual = (() => {
    try {
      withCustodySeedFile({ CUSTODY: seedB }, null, false);
    } catch (error) {
      return (error as Error).message;
    }
    return '';
  })();
  expect(manual).toBe('CUSTODY_SEED_ENV_FORBIDDEN: only a test stand (XLN_EPHEMERAL_TESTNET=1) takes a Custody seed from the environment');
});

test('I2: the seed file is one regular file of this user with mode 600, checked and read through one descriptor', () => {
  const dir = tempDir();
  const seedFile = join(dir, 'custody.seed');
  const refusal = (prepare: () => void): string => {
    rmSync(seedFile, { recursive: true, force: true });
    prepare();
    try {
      withCustodySeedFile({}, seedFile, false);
    } catch (error) {
      expect((error as Error).message).not.toContain(seedA);
      return (error as Error).message;
    }
    return 'READ';
  };
  const file = (mode: number) => () => {
    writeFileSync(seedFile, `${seedA}\n`);
    chmodSync(seedFile, mode);
  };
  expect(refusal(file(0o600))).toBe('READ');
  expect(refusal(file(0o640))).toBe(`CUSTODY_SEED_FILE_UNSAFE:${seedFile}:mode=640`);
  expect(refusal(file(0o604))).toBe(`CUSTODY_SEED_FILE_UNSAFE:${seedFile}:mode=604`);
  // Wider than 600 for the owner alone is still not the mode the secret was stored with.
  expect(refusal(file(0o700))).toBe(`CUSTODY_SEED_FILE_UNSAFE:${seedFile}:mode=700`);
  expect(refusal(() => mkdirSync(seedFile, { mode: 0o700 }))).toBe(`CUSTODY_SEED_FILE_UNSAFE:${seedFile}:not-a-file`);
  // A link to a perfectly good seed: the name can be pointed elsewhere after any check, so it is never followed.
  const target = join(dir, 'real.seed');
  writeFileSync(target, `${seedA}\n`, { mode: 0o600 });
  expect(refusal(() => symlinkSync(target, seedFile))).toBe(`CUSTODY_SEED_FILE_UNSAFE:${seedFile}:symlink`);
  expect(refusal(() => symlinkSync(join(dir, 'nowhere'), seedFile))).toBe(`CUSTODY_SEED_FILE_UNSAFE:${seedFile}:symlink`);
  expect(refusal(() => { file(0o600)(); writeFileSync(seedFile, `${seedA.slice(2)}\n`); })).toBe(`CUSTODY_SEED_FILE_INVALID:${seedFile}`);
  expect(refusal(() => { file(0o600)(); writeFileSync(seedFile, `${seedA.slice(0, 32)}\n${seedA.slice(32)}\n`); })).toBe(`CUSTODY_SEED_FILE_INVALID:${seedFile}`);
});

test('I2: the orchestrator itself, started by hand with NODE_ENV unset and no flag, stops on a Custody seed in its environment', () => {
  const dir = tempDir();
  const env: Record<string, string | undefined> = {
    ...process.env, XLN_MESH_ROOT_SEED: 'e5'.repeat(32), XLN_MESH_RUNTIME_SEEDS_JSON: `{"custody":"${seedB}"}`,
  };
  delete env['NODE_ENV'];
  delete env['XLN_EPHEMERAL_TESTNET'];
  // No chain, no free port to find: if the rule were gone this start could reach nothing and is killed below.
  const start = Bun.spawnSync(
    ['bun', 'core/node/orchestrator/orchestrator.ts', '--custody', '--db-root', join(dir, 'db'), '--port', '39411', '--rpc-url', 'http://127.0.0.1:1'],
    { cwd: repoRoot, stdout: 'pipe', stderr: 'pipe', timeout: 20_000, killSignal: 'SIGKILL', env },
  );
  const output = start.stdout.toString() + start.stderr.toString();
  expect(output).toContain('CUSTODY_SEED_ENV_FORBIDDEN: only a test stand (XLN_EPHEMERAL_TESTNET=1) takes a Custody seed from the environment');
  expect(output).not.toContain(seedB);
  expect(start.exitCode).toBe(1);
  expect(readdirSync(dir, { withFileTypes: true }).filter(entry => entry.isDirectory())).toEqual([]);
}, 30_000);

test('I1: a ledger file SQLite left beside a ledger that is gone stops the start and stays as it was', async () => {
  for (const remnant of ['custody.sqlite-wal', 'custody.sqlite-shm', 'custody.sqlite-journal']) {
    const dbRoot = join(tempDir(), 'custody');
    // An incomplete restore: the ledger of another identity is gone and one of its SQLite files is still there.
    // A fresh ledger published beside it would be opened together with that file.
    mkdirSync(dbRoot, { recursive: true });
    writeFileSync(join(dbRoot, remnant), 'pages of another ledger');
    const before = readdirSync(dbRoot).map(name => `${name} ${statSync(join(dbRoot, name), { bigint: true }).mtimeNs} ${readFileSync(join(dbRoot, name), 'utf8')}`);
    for (const seed of [seedA, seedB]) {
      expect(await failure(startCustodySupport(options(dbRoot, seed)))).toBe(`CUSTODY_LEDGER_REMNANT:file=${join(dbRoot, remnant)}: restore the ledger this file belongs to or reset the mesh`);
    }
    expect(readdirSync(dbRoot).map(name => `${name} ${statSync(join(dbRoot, name), { bigint: true }).mtimeNs} ${readFileSync(join(dbRoot, name), 'utf8')}`)).toEqual(before);
  }
});

test('I1: every directory the first start creates is synced into its parent', () => {
  const root = tempDir();
  // A name lives in its parent: each new directory's parent is synced, up to the one that already existed.
  expect(createDirectoryDurably(join(root, 'mesh', 'custody'))).toEqual([join(root, 'mesh'), root]);
  expect(createDirectoryDurably(join(root, 'mesh', 'custody'))).toEqual([]);
  expect(createDirectoryDurably(join(root, 'mesh', 'custody', 'deeper'))).toEqual([join(root, 'mesh', 'custody')]);
  expect(existsSync(join(root, 'mesh', 'custody', 'deeper'))).toBeTrue();
});

test('I1: the first start publishes the ledger with its pin already in it and removes what a crashed claim left', async () => {
  const dbRoot = join(tempDir(), 'mesh', 'custody');
  const ledgerPath = join(dbRoot, 'custody.sqlite');
  expect(await failure(startCustodySupport(options(dbRoot, seedA)))).toBe(PASSED_THE_IDENTITY_STEP);
  // The pin is in the main file itself, not in a write-ahead log a link would not carry.
  const copy = join(tempDir(), 'copy.sqlite');
  writeFileSync(copy, readFileSync(ledgerPath));
  expect(pinOnDisk(dirname(copy), 'copy.sqlite')).toBe(custodySeedPin(options(dbRoot, seedA)));

  // A claim died after its link and before its cleanup; another died while it still built its private file.
  const gone = Bun.spawnSync(['true']).pid;
  linkSync(ledgerPath, `${ledgerPath}.${process.pid}.new`);
  writeFileSync(`${ledgerPath}.${gone}.new`, 'half a ledger');
  writeFileSync(`${ledgerPath}.${gone}.new-wal`, '');
  // A claimant that still runs keeps its private file, and a file of another name is nobody's leftover.
  writeFileSync(`${ledgerPath}.${process.ppid}.new`, 'being built');
  writeFileSync(`${ledgerPath}.backup`, 'kept');
  expect(await failure(startCustodySupport(options(dbRoot, seedA)))).toBe(PASSED_THE_IDENTITY_STEP);
  expect(readdirSync(dbRoot).filter(name => name.includes('.new') || name.endsWith('.backup')).sort())
    .toEqual([`custody.sqlite.${process.ppid}.new`, 'custody.sqlite.backup']);
  expect(pinOnDisk(dbRoot)).toBe(custodySeedPin(options(dbRoot, seedA)));
});

test('I1: a ledger another process holds for longer than the wait is refused by name, not as a bare lock error', async () => {
  const dbRoot = ledger(join(tempDir(), 'custody'), () => {});
  const holder = new CustodyStore(join(dbRoot, 'custody.sqlite'));
  try {
    holder.db.exec('BEGIN IMMEDIATE');
    expect(await failure(startCustodySupport(options(dbRoot, seedA))))
      .toBe(`CUSTODY_LEDGER_BUSY:path=${join(dbRoot, 'custody.sqlite')}: another process held the ledger for more than 5 s`);
  } finally {
    holder.db.exec('ROLLBACK');
    holder.close();
  }
  expect(pinOnDisk(dbRoot)).toBeUndefined();
}, 30_000);

/** The Custody service started directly, as `bun custody/server.ts` would, for an entity the environment names. */
const startServiceDirectly = (ledgerPath: string) => Bun.spawnSync([process.execPath, 'custody/server.ts'], {
  cwd: repoRoot, stdout: 'pipe', stderr: 'pipe', timeout: 15_000, killSignal: 'SIGKILL',
  stdin: new Blob([safeStringify({ daemonRuntimeSeed: seedB, daemonAuthSeed: seedB })]),
  env: {
    PATH: process.env['PATH'] ?? '', CUSTODY_HOST: '127.0.0.1', CUSTODY_PORT: '39417', CUSTODY_HTTPS: '0',
    CUSTODY_DB_PATH: ledgerPath, CUSTODY_DAEMON_WS: 'ws://127.0.0.1:1/rpc', CUSTODY_DAEMON_AUTH_AUDIENCE: 'audience',
    CUSTODY_ENTITY_ID: `0x${'71'.repeat(32)}`, CUSTODY_SIGNER_ID: `0x${'81'.repeat(20)}`,
    CUSTODY_JURISDICTION_ID: 'testnet', XLN_CHILD_SECRET_FD: '0',
  },
});

test('I1: the service started directly never creates a ledger and never gives one its entity', () => {
  const root = tempDir();
  const missing = startServiceDirectly(join(root, 'none', 'custody.sqlite'));
  expect(missing.stderr.toString()).toContain('CUSTODY_LEDGER_MISSING:');
  expect(missing.exitCode).toBe(1);
  expect(existsSync(join(root, 'none'))).toBeFalse();

  // An empty ledger and a ledger that already served users: neither takes the entity this start names.
  const users = (store: CustodyStore) => store.openWalletSession(`0x${'11'.repeat(20)}`, 'session-token');
  for (const [name, fill, expected] of [
    ['empty', () => {}, 'LEDGER_NOT_BOUND:custody_entity'],
    ['users', users, 'CUSTODY_LEDGER_UNPINNED:tables=sessions,wallet_owners'],
  ] as const) {
    const dbRoot = ledger(join(root, name), fill);
    const refused = startServiceDirectly(join(dbRoot, 'custody.sqlite'));
    expect(refused.stderr.toString()).toContain(expected);
    expect(refused.exitCode).toBe(1);
    expect(pinOnDisk(dbRoot)).toBeUndefined();
  }

  const other = ledger(join(root, 'other'), store => store.bind('custody_entity', custodySeedPin(options(join(root, 'other'), seedA))));
  const elsewhere = startServiceDirectly(join(other, 'custody.sqlite'));
  expect(elsewhere.stderr.toString()).toContain('LEDGER_BOUND_ELSEWHERE:custody_entity');
  expect(elsewhere.exitCode).toBe(1);

  // A refused service start must not repair missing indexes/tables before checking the pin.
  const missingIndex = ledger(join(root, 'missing-index'), store => {
    store.bind('custody_entity', custodySeedPin(options(join(root, 'missing-index'), seedA)));
    store.db.exec('DROP INDEX session_expiry');
  });
  const missingIndexRefused = startServiceDirectly(join(missingIndex, 'custody.sqlite'));
  expect(missingIndexRefused.stderr.toString()).toContain('LEDGER_BOUND_ELSEWHERE:custody_entity');
  expect(missingIndexRefused.exitCode).toBe(1);
  const checkDb = new Database(join(missingIndex, 'custody.sqlite'), { readonly: true });
  try {
    expect(checkDb.query("SELECT 1 FROM sqlite_master WHERE type='index' AND name='session_expiry'").get()).toBeNull();
  } finally {
    checkDb.close();
  }
}, 90_000);

test('I1: the market maker never creates a custody ledger and writes nothing into one that has no pin', () => {
  const root = tempDir();
  const maker = (ledgerPath: string) => () => startMarketMaker({
    CUSTODY_DB_PATH: ledgerPath, BRIDGE_NATIVE_ASSETS: 'BTC', BRIDGE_NATIVE_SOCKET: join(root, 'coins.sock'),
    BRIDGE_MM_RUNTIME: `0x${'31'.repeat(20)}`, BRIDGE_MM_MARKS: join(root, 'marks.json'), BRIDGE_MM_LIMITS: '{"BTC-USDC":"250"}',
  });
  expect(maker(join(root, 'none', 'custody.sqlite'))).toThrow('CUSTODY_LEDGER_MISSING:');
  expect(existsSync(join(root, 'none'))).toBeFalse();

  const unpinned = ledger(join(root, 'unpinned'), () => {});
  expect(maker(join(unpinned, 'custody.sqlite'))).toThrow('LEDGER_NOT_BOUND:custody_entity');
  // No `bridge_mode` row: the next Custody start still finds a ledger that holds nothing and pins it.
  expect(readServiceState(unpinned)).toEqual([]);

  // With the pin the maker goes on: it records its mode and stops at its own rule about its wallet.
  const pin = custodySeedPin(options(join(root, 'pinned'), seedA));
  const pinned = ledger(join(root, 'pinned'), store => store.bind('custody_entity', pin));
  expect(maker(join(pinned, 'custody.sqlite'))).toThrow('BRIDGE_MM_RUNTIME must already own a funded account');
  expect(readServiceState(pinned)).toEqual([{ key: 'bridge_mode', value: 'custody' }, { key: 'custody_entity', value: pin }]);
});

test('I2: a named pipe in place of the seed file is refused at once instead of waiting for a writer', () => {
  const dir = tempDir();
  const seedFile = join(dir, 'custody.seed');
  expect(Bun.spawnSync(['mkfifo', '-m', '600', seedFile]).exitCode).toBe(0);
  const read = Bun.spawnSync(
    [process.execPath, '-e', `import { withCustodySeedFile } from './core/node/orchestrator/mesh/mesh-seeds';
      try { withCustodySeedFile({}, process.argv[1], false); console.log('READ'); } catch (error) { console.log(error.message); }`, seedFile],
    { cwd: repoRoot, stdout: 'pipe', stderr: 'pipe', timeout: 10_000, killSignal: 'SIGKILL' },
  );
  expect(read.stdout.toString().trim()).toBe(`CUSTODY_SEED_FILE_UNSAFE:${seedFile}:not-a-file`);
  expect(read.exitCode).toBe(0);
}, 20_000);
