import { afterEach, expect, spyOn, test } from 'bun:test';
import { ChildProcess } from 'node:child_process';
import { createHash } from 'node:crypto';
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, statSync, symlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import { DaemonRpcClient } from '../../../custody/daemon-client';
import { CustodyStore } from '../../../custody/store';
import {
  custodySeedPin,
  spawnBunChild,
  startCustodySupport,
  type StartCustodySupportOptions,
} from '../../node/orchestrator/bootstrap/custody-bootstrap';
import { custodyEntityPin } from '../../node/orchestrator/bootstrap/custody-identity';
import { deriveManagedEntityIdentity } from '../../node/orchestrator/daemon-control';
import { withCustodySeedFile } from '../../node/orchestrator/mesh/mesh-seeds';
import { parseArgs } from '../../node/orchestrator/orchestrator-config';
import { safeStringify } from '../../protocol/serialization';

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
  rpcUrl: 'http://127.0.0.1:1', walletUrl: 'http://127.0.0.1:1/app', dbRoot, seed, signerLabel: 'custody-mesh-1',
  profileName: 'Custody', jurisdictionId: 'no-such-jurisdiction',
});

const PASSED_THE_IDENTITY_STEP = 'CUSTODY_JURISDICTION_NOT_FOUND:no-such-jurisdiction';

const failure = async (start: Promise<unknown>): Promise<string> =>
  start.then(() => 'STARTED', (error: Error) => error.message);

/** The pin row as it is on disk, read by a connection of its own after the start under test has ended. */
const pinOnDisk = (dbRoot: string): string | undefined => {
  if (!existsSync(join(dbRoot, 'custody.sqlite'))) return undefined;
  const store = new CustodyStore(join(dbRoot, 'custody.sqlite'));
  try {
    return store.db.query<{ value: string }, []>("SELECT value FROM service_state WHERE key='custody_entity'").get()?.value;
  } finally {
    store.close();
  }
};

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

test('I1: the pin the orchestrator claims is the pin the Custody service binds', () => {
  const dbRoot = join(tempDir(), 'custody');
  const entityId = deriveManagedEntityIdentity({ name: 'Custody', seed: seedA, signerLabel: 'custody-mesh-1' }).entityId;
  const ownerRuntimeId = new DaemonRpcClient('ws://127.0.0.1:1/rpc', '', `${seedA}:runtime`).ownerRuntimeId!;
  expect(custodySeedPin(options(dbRoot, seedA))).toBe(custodyEntityPin('no-such-jurisdiction', entityId, ownerRuntimeId));
});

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
  ledger(dbRoot, store => store.bind('custody_entity', pinA));
  expect(() => ledger(dbRoot, store => store.bind('custody_entity', custodySeedPin(options(dbRoot, seedB))))).toThrow('LEDGER_BOUND_ELSEWHERE');
});

test('I1: of first starts that race with different seeds exactly one claims the ledger', async () => {
  const dbRoot = join(tempDir(), 'custody');
  const seeds = ['c1', 'c2', 'c3', 'c4', 'c5', 'c6'].map(byte => byte.repeat(32));
  const starts = seeds.map(seed => Bun.spawn(
    ['bun', 'core/__tests__/fixtures/process/custody-first-start.ts', safeStringify(options(dbRoot, seed))],
    { cwd: repoRoot, stdout: 'pipe', stderr: 'pipe' },
  ));
  const ends = await Promise.all(starts.map(async start => (await new Response(start.stdout).text()).trim()));
  expect(ends.toSorted()).toEqual(['CUSTODY_JURISDICTION_NOT_FOUND', ...seeds.slice(1).map(() => 'CUSTODY_IDENTITY_MISMATCH')].toSorted());
  expect(pinOnDisk(dbRoot)).toBe(custodySeedPin(options(dbRoot, seeds[ends.indexOf('CUSTODY_JURISDICTION_NOT_FOUND')]!)));
  // The private files the losers built their ledgers in are gone.
  expect(readdirSync(dbRoot).filter(name => name.includes('.new'))).toEqual([]);
}, 60_000);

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

test('I1: a refused start starts no process and changes no file of the store', async () => {
  const root = tempDir();
  // Every child of this process is made by this one call, whatever program it runs; the watch calls through.
  const spawned = spyOn(ChildProcess.prototype as unknown as { spawn: () => void }, 'spawn');
  try {
    const refusals: [string, string, string][] = [
      ['mismatch', seedB, 'CUSTODY_IDENTITY_MISMATCH:'],
      ['unpinned', seedA, 'CUSTODY_LEDGER_UNPINNED:'],
      ['malformed', seedA, 'CUSTODY_LEDGER_PIN_MALFORMED:'],
    ];
    for (const [name, seed, code] of refusals) {
      const dbRoot = ledger(join(root, name), store => {
        if (name === 'mismatch') store.bind('custody_entity', custodySeedPin(options(join(root, name), seedA)));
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

test('I2: the orchestrator reads a dedicated Custody seed from its file and refuses it from the environment', () => {
  const dir = tempDir();
  const seedFile = join(dir, 'custody.seed');
  expect(parseArgs(['--custody', '--custody-seed-file', seedFile]).custodySeedFile).toBe(seedFile);
  expect(parseArgs(['--custody']).custodySeedFile).toBeNull();

  // Stands and tests name no file: their public test seeds come through the environment map as before.
  expect(withCustodySeedFile({ CUSTODY: 'xln-mesh-custody-seed' }, null, false)).toEqual({ CUSTODY: 'xln-mesh-custody-seed' });
  // No dedicated seed: Custody derives from the mesh root.
  expect(withCustodySeedFile({ H1: 'hub' }, seedFile, true)).toEqual({ H1: 'hub' });
  expect(withCustodySeedFile({ H1: 'hub' }, null, true)).toEqual({ H1: 'hub' });

  writeFileSync(seedFile, `${seedA}\n`, { mode: 0o600 });
  expect(withCustodySeedFile({ H1: 'hub' }, seedFile, true)).toEqual({ H1: 'hub', CUSTODY: seedA });
  // The managed start names the file, so a seed in its environment (a PM2 environment, a shell export) stops it.
  expect(() => withCustodySeedFile({ CUSTODY: seedB }, seedFile, false)).toThrow('CUSTODY_SEED_ENV_FORBIDDEN');
  expect(() => withCustodySeedFile({ CUSTODY: seedA }, join(dir, 'missing.seed'), false)).toThrow('CUSTODY_SEED_ENV_FORBIDDEN');
  // A manual production start that leaves the flag out cannot bring the seed through the environment either.
  const manual = (() => {
    try {
      withCustodySeedFile({ CUSTODY: seedB }, null, true);
    } catch (error) {
      return (error as Error).message;
    }
    return '';
  })();
  expect(manual).toBe('CUSTODY_SEED_ENV_FORBIDDEN: a production start names --custody-seed-file');
});

test('I2: the seed file is one regular file of this user with mode 600, checked and read through one descriptor', () => {
  const dir = tempDir();
  const seedFile = join(dir, 'custody.seed');
  const refusal = (prepare: () => void): string => {
    rmSync(seedFile, { recursive: true, force: true });
    prepare();
    try {
      withCustodySeedFile({}, seedFile, true);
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
});

test('I2: the orchestrator itself, started for production without the flag, stops on a Custody seed in its environment', () => {
  const dir = tempDir();
  // No chain, no free port to find: if the rule were gone this start could reach nothing and is killed below.
  const start = Bun.spawnSync(
    ['bun', 'core/node/orchestrator/orchestrator.ts', '--custody', '--db-root', join(dir, 'db'), '--port', '39411', '--rpc-url', 'http://127.0.0.1:1'],
    {
      cwd: repoRoot, stdout: 'pipe', stderr: 'pipe', timeout: 20_000, killSignal: 'SIGKILL',
      env: { ...process.env, NODE_ENV: 'production', XLN_MESH_ROOT_SEED: 'e5'.repeat(32), XLN_MESH_RUNTIME_SEEDS_JSON: `{"custody":"${seedB}"}` },
    },
  );
  const output = start.stdout.toString() + start.stderr.toString();
  expect(output).toContain('CUSTODY_SEED_ENV_FORBIDDEN: a production start names --custody-seed-file');
  expect(output).not.toContain(seedB);
  expect(start.exitCode).toBe(1);
  expect(existsSync(join(dir, 'db'))).toBeFalse();
}, 30_000);
