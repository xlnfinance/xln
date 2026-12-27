import assert from 'node:assert/strict';
import { execFileSync, spawnSync } from 'node:child_process';
import { createHash, randomUUID } from 'node:crypto';
import {
  cpSync, existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, renameSync, rmSync, writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { Bridge } from '../../../../custody/bridge/bridge-api';
import { CustodyStore } from '../../../../custody/store';
import { safeStringify } from '../../../protocol/serialization';
import { childSecretFdEnv } from '../../../support/process/child-secrets';
import type { PersistenceInspectionSummary } from '../../../node/storage/read/persistence-inspect';

export function assertArchivedWalReplay(
  dbRoot: string, runtimeId: string, seed: string, height: number, expectedStateHash: string,
): void {
  const dir = mkdtempSync(join(tmpdir(), 'xln-persistence-archive-'));
  const archive = join(dir, 'store.tar');
  const scratch = join(dir, 'restored');
  const tarEnv = { ...process.env, COPYFILE_DISABLE: '1' };
  const digest = () => createHash('sha256').update(readFileSync(archive)).digest('hex');
  const inspect = (root: string, secret?: string) => {
    const env: NodeJS.ProcessEnv = { ...process.env, XLN_DB_PATH: root };
    delete env['XLN_CHILD_SECRET_FD'];
    return spawnSync(process.execPath, [
      'run', 'debug:persistence', '--runtime-id', runtimeId, '--strict', '--json', ...(secret ? ['--verify'] : []),
    ], {
      env: secret ? { ...env, ...childSecretFdEnv() } : env,
      input: secret ? safeStringify({ runtimeSeed: secret }) : '',
      encoding: 'utf8',
      timeout: 15_000,
    });
  };
  try {
    const stores = [`${runtimeId}-wal`, `${runtimeId}-history-views`, `${runtimeId}-storage-current`];
    const epochPrefix = `${runtimeId}-wal-epoch-`;
    for (const entry of readdirSync(dbRoot)) {
      if (entry.startsWith(epochPrefix) && /^\d+-\d+$/.test(entry.slice(epochPrefix.length))) {
        stores.push(entry);
      }
    }
    execFileSync('tar', ['-cf', archive, '-C', dbRoot, ...stores], { env: tarEnv });
    const sealedDigest = digest();
    mkdirSync(scratch);
    execFileSync('tar', ['-xf', archive, '-C', scratch], { env: tarEnv });

    const metadata = inspect(scratch);
    assert.equal(metadata.status, 0, metadata.stderr);
    assert.equal((JSON.parse(metadata.stdout) as PersistenceInspectionSummary).latestHeight, height);
    const replay = inspect(scratch, seed);
    assert.equal(replay.status, 0, replay.stderr);
    const report = JSON.parse(replay.stdout) as PersistenceInspectionSummary;
    assert.equal(report.status, 'ok');
    assert.equal(report.verification?.ok, true);
    assert.equal(report.verification.restoredHeight, height);
    assert.equal(report.verification.actualStateHash, expectedStateHash);
    assert.equal(report.verification.expectedStateHash, expectedStateHash);
    assert.ok(!replay.stdout.includes(seed) && !replay.stderr.includes(seed));

    // A current-state database on its own must never certify a restored Runtime.
    renameSync(join(scratch, `${runtimeId}-wal`), join(dir, 'withheld-wal'));
    const missingWal = inspect(scratch, seed);
    assert.equal(missingWal.status, 2);
    const incomplete = JSON.parse(missingWal.stdout) as PersistenceInspectionSummary;
    assert.ok(incomplete.issues.some(issue => issue.code === 'PERSISTENCE_EMPTY' && issue.severity === 'critical'));
    assert.equal(digest(), sealedDigest);

    const unopened = join(dir, 'wrong-owner');
    const mismatch = inspect(unopened, randomUUID());
    assert.equal(mismatch.status, 2);
    assert.match(mismatch.stderr, /PERSISTENCE_INSPECT_RUNTIME_ID_MISMATCH/);
    assert.equal(existsSync(unopened), false);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
}

/** Runs the operator's drill on a state folder with a hub and an exchange beside its daemon, as the server has them. */
export function assertStoreDrill(
  dbRoot: string, runtimeId: string, seed: string, height: number, expectedStateHash: string,
): void {
  const dir = mkdtempSync(join(tmpdir(), 'xln-store-drill-'));
  const state = join(dir, 'state');
  const drill = (scratch: string, ...options: string[]) => spawnSync(process.execPath, [
    'run', 'drill:stores', '--state', state, '--scratch', join(dir, scratch), ...options,
  ], {
    env: { ...process.env, ...childSecretFdEnv() },
    input: safeStringify({ hub: seed }),
    encoding: 'utf8',
    timeout: 60_000,
  });
  const readLedgerThrough = (through: number) => {
    const ledger = new CustodyStore(join(state, 'custody', 'custody.sqlite'));
    new Bridge(ledger, { mode: 'custody', dbPath: ':memory:', enabled: [] }, 'http://localhost/');
    ledger.setStateNumber('journal_cursor', through);
    ledger.close();
  };
  try {
    for (const folder of [join(state, 'h1'), join(state, 'custody', 'daemon-db')]) {
      mkdirSync(folder, { recursive: true });
      for (const name of readdirSync(dbRoot).filter(entry => entry.startsWith(runtimeId))) {
        cpSync(join(dbRoot, name), join(folder, name), { recursive: true });
      }
    }
    // The exchange has read only the first frame, so the drill must compare the ledger with the events of all others.
    readLedgerThrough(1);
    const passed = drill('passed', '--older-release', process.cwd());
    assert.equal(passed.status, 0, passed.stderr);
    const report = JSON.parse(passed.stdout) as {
      runtimes: Record<string, unknown>[]; ledgers: { daemonEvents: number }[];
    };
    const tip = { runtimeId, height, stateHash: expectedStateHash, olderRelease: 'works' };
    assert.deepEqual(report.runtimes.sort((a, b) => String(a['store']) < String(b['store']) ? -1 : 1), [
      { store: join('custody', 'daemon-db'), ...tip }, { store: 'h1', ...tip },
    ]);
    const daemonEvents = report.ledgers[0]?.daemonEvents ?? 0;
    assert.ok(daemonEvents >= height - 1, `every frame has an event, but the drill read ${daemonEvents}`);
    assert.deepEqual(report.ledgers, [{
      ledger: join('custody', 'custody.sqlite'), mode: 'custody', withdrawalsResolved: true,
      ledgerReadThrough: 1, daemonHeight: height, daemonEvents,
    }]);
    assert.ok(!passed.stdout.includes(seed) && !passed.stderr.includes(seed));

    // The ledger was copied after its daemon: the two belong to different moments.
    readLedgerThrough(height + 1);
    const mixed = drill('mixed');
    assert.equal(mixed.status, 1);
    assert.match(mixed.stderr, /CUSTODY_LEDGER_NEWER_THAN_DAEMON/);

    // A service that still runs changes its files during the copy.
    writeFileSync(join(state, 'h1', `${runtimeId}-writer.lock`), safeStringify({ pid: process.pid }));
    const live = drill('live');
    assert.equal(live.status, 1);
    assert.match(live.stderr, /STORE_DRILL_STATE_IN_USE/);
    assert.equal(existsSync(join(dir, 'live')), false);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
}
