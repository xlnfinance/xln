import assert from 'node:assert/strict';
import { execFileSync, spawnSync } from 'node:child_process';
import { createHash, randomUUID } from 'node:crypto';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, renameSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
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
    const previous = `${runtimeId}-storage-previous`;
    if (existsSync(join(dbRoot, previous))) stores.push(previous);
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
