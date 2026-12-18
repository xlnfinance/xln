import { afterEach, expect, test } from 'bun:test';
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readdirSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import { DaemonRpcClient } from '../../../custody/daemon-client';
import { CustodyStore } from '../../../custody/store';
import {
  custodySeedPin,
  startCustodySupport,
  type StartCustodySupportOptions,
} from '../../node/orchestrator/bootstrap/custody-bootstrap';
import { custodyEntityPin } from '../../node/orchestrator/bootstrap/custody-identity';
import { deriveManagedEntityIdentity } from '../../node/orchestrator/daemon-control';
import { withCustodySeedFile } from '../../node/orchestrator/mesh/mesh-seeds';
import { parseArgs } from '../../node/orchestrator/orchestrator-config';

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

// The jurisdiction does not exist, so a start that passes the identity check stops at the next step, before it
// starts a process: the check is the only thing under test.
const options = (dbRoot: string, seed: string): StartCustodySupportOptions => ({
  apiBaseUrl: 'http://127.0.0.1:1', daemonPort: 1, custodyPort: 1, relayUrl: 'ws://127.0.0.1:1/relay',
  rpcUrl: 'http://127.0.0.1:1', walletUrl: 'http://127.0.0.1:1/app', dbRoot, seed, signerLabel: 'custody-mesh-1',
  profileName: 'Custody', jurisdictionId: 'no-such-jurisdiction',
});

/** The row the Custody service writes on its first start, from the same derivations it and `setup-custody` use. */
const pinAsTheServiceDoes = (dbRoot: string, seed: string): string => {
  const entityId = deriveManagedEntityIdentity({ name: 'Custody', seed, signerLabel: 'custody-mesh-1' }).entityId;
  const ownerRuntimeId = new DaemonRpcClient('ws://127.0.0.1:1/rpc', '', `${seed}:runtime`).ownerRuntimeId!;
  const pin = custodyEntityPin('no-such-jurisdiction', entityId, ownerRuntimeId);
  mkdirSync(dbRoot, { recursive: true });
  const store = new CustodyStore(join(dbRoot, 'custody.sqlite'));
  store.bind('custody_entity', pin);
  store.db.close();
  return pin;
};

const PASSED_THE_IDENTITY_CHECK = 'CUSTODY_JURISDICTION_NOT_FOUND:no-such-jurisdiction';

test('I1: a seed that derives another entity than the ledger holds stops Custody before anything is created', async () => {
  const dbRoot = join(tempDir(), 'custody');
  const pinned = pinAsTheServiceDoes(dbRoot, seedA);
  expect(custodySeedPin(options(dbRoot, seedA))).toBe(pinned);
  const before = readdirSync(dbRoot).sort();

  // The seed file was lost and Custody derives from the mesh root, or the file holds another seed.
  const other = startCustodySupport(options(dbRoot, seedB));
  await expect(other).rejects.toThrow(`CUSTODY_IDENTITY_MISMATCH:ledger=${pinned}:seed=${custodySeedPin(options(dbRoot, seedB))}`);
  await other.catch((error: Error) => {
    expect(error.message).not.toContain(seedA);
    expect(error.message).not.toContain(seedB);
  });
  // No daemon store, no jurisdictions copy: the other entity never existed anywhere.
  expect(readdirSync(dbRoot).sort()).toEqual(before);

  await expect(startCustodySupport(options(dbRoot, seedA))).rejects.toThrow(PASSED_THE_IDENTITY_CHECK);
});

test('I1: a ledger with owners and no pin is refused, and a ledger with nothing to protect is pinned by its first start', async () => {
  const root = tempDir();
  const absent = join(root, 'absent');
  await expect(startCustodySupport(options(absent, seedA))).rejects.toThrow(PASSED_THE_IDENTITY_CHECK);

  const ownerless = join(root, 'ownerless');
  mkdirSync(ownerless);
  new CustodyStore(join(ownerless, 'custody.sqlite')).db.close();
  await expect(startCustodySupport(options(ownerless, seedA))).rejects.toThrow(PASSED_THE_IDENTITY_CHECK);

  // Whatever seed is at hand must not become the identity of a ledger that already served users.
  const unpinned = join(root, 'unpinned');
  mkdirSync(unpinned);
  const store = new CustodyStore(join(unpinned, 'custody.sqlite'));
  store.openWalletSession(`0x${'11'.repeat(20)}`, 'session-token');
  store.db.close();
  await expect(startCustodySupport(options(unpinned, seedA))).rejects.toThrow('CUSTODY_LEDGER_UNPINNED:owners=1');
  expect(existsSync(join(unpinned, 'daemon-db'))).toBeFalse();
});

test('I2: the orchestrator reads a dedicated Custody seed from its file and refuses it from the environment', () => {
  const dir = tempDir();
  const seedFile = join(dir, 'custody.seed');
  expect(parseArgs(['--custody', '--custody-seed-file', seedFile]).custodySeedFile).toBe(seedFile);
  expect(parseArgs(['--custody']).custodySeedFile).toBeNull();

  // Stands and tests name no file: their public test seeds come through the environment map as before.
  expect(withCustodySeedFile({ CUSTODY: 'xln-mesh-custody-seed' }, null)).toEqual({ CUSTODY: 'xln-mesh-custody-seed' });
  // No dedicated seed: Custody derives from the mesh root.
  expect(withCustodySeedFile({ H1: 'hub' }, seedFile)).toEqual({ H1: 'hub' });

  writeFileSync(seedFile, `${seedA}\n`, { mode: 0o600 });
  expect(withCustodySeedFile({ H1: 'hub' }, seedFile)).toEqual({ H1: 'hub', CUSTODY: seedA });
  // The managed start names the file, so a seed in its environment (a PM2 environment, a shell export) stops it.
  expect(() => withCustodySeedFile({ CUSTODY: seedB }, seedFile)).toThrow('CUSTODY_SEED_ENV_FORBIDDEN');
  expect(() => withCustodySeedFile({ CUSTODY: seedA }, join(dir, 'missing.seed'))).toThrow('CUSTODY_SEED_ENV_FORBIDDEN');

  const failure = (prepare: () => void): string => {
    prepare();
    try {
      withCustodySeedFile({}, seedFile);
    } catch (error) {
      return (error as Error).message;
    }
    return '';
  };
  const readable = failure(() => chmodSync(seedFile, 0o640));
  expect(readable).toBe(`CUSTODY_SEED_FILE_UNSAFE:${seedFile}:mode=640`);
  const invalid = failure(() => {
    chmodSync(seedFile, 0o600);
    writeFileSync(seedFile, `${seedA.slice(2)}\n`);
  });
  expect(invalid).toBe(`CUSTODY_SEED_FILE_INVALID:${seedFile}`);
  expect(failure(() => { rmSync(seedFile); mkdirSync(seedFile, { mode: 0o700 }); })).toBe(`CUSTODY_SEED_FILE_UNSAFE:${seedFile}:mode=700`);
});
