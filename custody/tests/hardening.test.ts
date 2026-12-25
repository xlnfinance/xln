import { expect, test } from 'bun:test';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, statSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { custodySeedPin } from '../../core/node/orchestrator/bootstrap/custody-bootstrap';
import { Listing } from '../bridge/listing';
import { Rails } from '../bridge/rails';
import { Exchange } from '../exchange/exchange';
import { claimCustodyStoreIdentity } from '../identity/claim';
import { CUSTODY_SIGNER_LABEL } from '../identity/pin';
import { operateCli } from '../operator';
import { reconcileFile } from '../reconcile';
import { CustodyStore } from '../store';

const pinFor = (seed: string, jurisdictionId = 'testnet') =>
  custodySeedPin({ jurisdictionId, profileName: 'Custody', seed, signerLabel: CUSTODY_SIGNER_LABEL });

const seedA = 'a1'.repeat(32);
const meshRoot = 'd4'.repeat(32);

test('A15-05: claim.ts --check --require-custody-seed fails closed on ENOENT and checks expected jurisdiction', () => {
  const dir = mkdtempSync(join(tmpdir(), 'xln-claim-hardening-'));
  try {
    const ledgerPath = join(dir, 'custody.sqlite');
    const missingSeed = join(dir, 'missing-custody.seed');
    const presentSeed = join(dir, 'custody.seed');
    const rootSeedFile = join(dir, 'mesh-root.seed');
    writeFileSync(rootSeedFile, `${meshRoot}\n`, { mode: 0o600 });
    writeFileSync(presentSeed, `${seedA}\n`, { mode: 0o600 });

    const runCheck = (args: string[]) =>
      Bun.spawnSync([process.execPath, 'custody/identity/claim.ts', '--check', ...args], {
        cwd: join(import.meta.dir, '../..'),
      });

    // Absent ledger still fails closed when dedicated custody.seed is required.
    const absent = runCheck(['--require-custody-seed', ledgerPath, missingSeed, rootSeedFile]);
    expect(absent.exitCode).toBe(1);
    expect(absent.stderr.toString()).toContain(`CUSTODY_SEED_MISSING:${missingSeed}`);

    // Pinned ledger fails closed when dedicated custody.seed is missing instead of falling back to mesh-root.seed.
    claimCustodyStoreIdentity(ledgerPath, pinFor(seedA, 'sepolia'));
    const missing = runCheck(['--require-custody-seed', ledgerPath, missingSeed, rootSeedFile]);
    expect(missing.exitCode).toBe(1);
    expect(missing.stderr.toString()).toContain(`CUSTODY_SEED_MISSING:${missingSeed}`);

    // Matching seed + matching jurisdiction passes.
    const ok = runCheck(['--require-custody-seed', '--jurisdiction', 'sepolia', ledgerPath, presentSeed, rootSeedFile]);
    expect(ok.exitCode, ok.stderr.toString()).toBe(0);

    // Matching seed + wrong expected jurisdiction fails loudly.
    const wrongJ = runCheck(['--require-custody-seed', '--jurisdiction', 'mainnet', ledgerPath, presentSeed, rootSeedFile]);
    expect(wrongJ.exitCode).toBe(1);
    expect(wrongJ.stderr.toString()).toContain('CUSTODY_IDENTITY_MISMATCH');
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('A15-01: operator.ts enforces entity pin, requireReserveCutover, and keeps read-only commands pure', () => {
  const dir = mkdtempSync(join(tmpdir(), 'xln-operator-hardening-'));
  try {
    const unpinnedPath = join(dir, 'unpinned.sqlite');
    const unpinnedStore = new CustodyStore(unpinnedPath);
    unpinnedStore.close();
    const beforeUnpinned = readFileSync(unpinnedPath);
    const custodyConfig = { mode: 'custody' as const, dbPath: unpinnedPath, enabled: ['BTC'] as const };

    // Unpinned custody DB is rejected for both read-only and mutating commands without writing bytes.
    expect(() => operateCli(custodyConfig, ['show'])).toThrow('LEDGER_NOT_BOUND:custody_entity');
    expect(() => operateCli(custodyConfig, ['unmatched'])).toThrow('LEDGER_NOT_BOUND:custody_entity');
    expect(() => operateCli(custodyConfig, ['set', 'BTC-USDC', 'phase=full', '--by', 'op', '--note', 'test'])).toThrow(
      'LEDGER_NOT_BOUND:custody_entity',
    );
    expect(readFileSync(unpinnedPath).equals(beforeUnpinned)).toBe(true);

    // Pinned custody DB without bridge_mode or bridge_* tables: read-only show does not mutate DB or create tables.
    const pinnedPath = join(dir, 'pinned.sqlite');
    claimCustodyStoreIdentity(pinnedPath, pinFor(seedA));
    const pinnedConfig = { mode: 'custody' as const, dbPath: pinnedPath, enabled: ['BTC'] as const };
    const snap = () => ({ mtimeNs: statSync(pinnedPath, { bigint: true }).mtimeNs, hash: Bun.hash(readFileSync(pinnedPath)) });
    const beforePinned = snap();
    expect(operateCli(pinnedConfig, ['show', 'BTC-USDC'])).toMatchObject([{ subject: 'BTC-USDC' }]);
    expect(snap()).toEqual(beforePinned);
    // unmatched fails loudly without creating bridge_unmatched table.
    expect(() => operateCli(pinnedConfig, ['unmatched'])).toThrow('no such table: bridge_unmatched');
    expect(snap()).toEqual(beforePinned);

    // assign refuses pre-cutover reserve deposits because requireReserveCutover is enabled in custody mode.
    const store = new CustodyStore(pinnedPath, { create: false });
    new Rails(store, pinnedConfig);
    store.db.run('INSERT INTO wallet_owners(runtime_id, user_id) VALUES (?,?)', ['rt-1', 'u1']);
    store.db.run(
      `INSERT INTO deposits(event_key, user_id, token_id, amount_minor, description, from_entity_id, hashlock, reserve_transfer, frame_height, created_at)
       VALUES (?, NULL, ?, ?, ?, ?, NULL, ?, ?, ?)`,
      ['pre-cutover-dep', 1, '100', 'test', `0x${'11'.repeat(32)}`, JSON.stringify({ kind: 'r2r' }), 1, 1],
    );
    store.close();
    expect(() => operateCli(pinnedConfig, ['assign', 'pre-cutover-dep', 'u1'])).toThrow('CUSTODY_RESERVE_BEFORE_CUTOVER');
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('A15-06: reconcileFile opens cleanly stopped WAL DB without -shm and creates no file when absent', () => {
  const dir = mkdtempSync(join(tmpdir(), 'xln-reconcile-wal-'));
  try {
    const dbPath = join(dir, 'custody.sqlite');
    const store = new CustodyStore(dbPath);
    new Rails(store, { mode: 'custody', dbPath, enabled: ['BTC'] });
    new Exchange(store.db, new Listing(store.db, true));
    store.close();
    // Cleanly stopped WAL databases remove -shm and -wal files.
    rmSync(`${dbPath}-shm`, { force: true });
    rmSync(`${dbPath}-wal`, { force: true });
    expect(existsSync(`${dbPath}-shm`)).toBe(false);
    // Verify WAL mode header byte (offset 18 == 2).
    const before = readFileSync(dbPath);
    expect(before[18]).toBe(2);
    const report = reconcileFile(dbPath);
    expect(report.ok).toBe(true);
    expect(readFileSync(dbPath).equals(before)).toBe(true);
    expect(() => reconcileFile(join(dir, 'missing.sqlite'))).toThrow();
    expect(existsSync(join(dir, 'missing.sqlite'))).toBe(false);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});
