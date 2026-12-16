/**
 * bun run stand:run --reason dispute-ack --timeout-ms 60000 -- bun --no-env-file core/__tests__/fixtures/hlt/parity/dispute-ack/run.ts
 *
 * Keep each signed WAL and replay DB for inspection. No live chain or external database is used.
 */
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { randomBytes } from 'node:crypto';
import { closeSync, mkdirSync, mkdtempSync, openSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { assertRustHubBinaryFresh } from '../../../../../node/orchestrator/process/hub-engine-plan';
import { modes, outsideRepository, repository, requireLease, type Mode } from './workspace';

requireLease();
assert.equal(process.argv.length, 2, 'This regression always runs both cases');
const binary = assertRustHubBinaryFresh(repository);
process.umask(0o077);
const suite = mkdtempSync(join(outsideRepository(tmpdir()), 'xln-dispute-ack-'));
console.log(`DISPUTE_ACK_WORK_DIR=${suite}`);
// Reuse the same synthetic identities across the two schedules, never across runs.
const meshSeed = randomBytes(32).toString('hex');

const runStage = (root: string, stage: 'record' | 'manifest' | 'replay', args: string[]) => {
  const lease = requireLease();
  const work = stage === 'replay' ? join(root, 'replay') : root;
  const db = stage === 'replay' ? join(work, 'db') : join(root, 'prod-mesh', 'h1');
  const log = join(work, stage + '.log');
  const fd = openSync(log, 'wx', 0o600);
  try {
    // Set roots before any Runtime import. Child logs remain in the private suite.
    const result = spawnSync(process.execPath, ['--no-env-file', ...args], {
      cwd: repository, stdio: ['ignore', fd, fd],
      env: {
        HOME: process.env['HOME'], PATH: process.env['PATH'], TMPDIR: join(work, 'tmp'),
        XLN_STAND_LOCK_TOKEN: lease.token, XLN_STAND_LOCK_SLOTS: process.env['XLN_STAND_LOCK_SLOTS'] ?? '1',
        XLN_DB_PATH: db, XLN_RDB_ROOT: db,
        XLN_JURISDICTIONS_PATH: join(root, 'prod-mesh', 'jurisdictions.json'),
        XLN_RUNTIME_OP_COUNTERS_DIR: join(work, 'op-counters'),
        ...(stage === 'replay' ? {} : {
          XLN_HLT_ENGINE: 'ts',
          XLN_STORAGE_CANONICAL_HASH_PERIOD_FRAMES: '1',
          XLN_RUNTIME_MIN_FRAME_DELAY_MS: '0',
        }),
      },
    });
    if (result.error) throw result.error;
    if (result.status !== 0) throw new Error(`DISPUTE_ACK_FAILED:${stage}:see ${log}`);
  } finally {
    closeSync(fd);
  }
};

const runCase = (mode: Mode) => {
  const root = join(suite, mode);
  mkdirSync(root, { mode: 0o700 });
  for (const dir of ['secrets', 'prod-mesh/h1', 'tmp', 'replay/tmp', 'replay/db']) {
    mkdirSync(join(root, dir), { recursive: true, mode: 0o700 });
  }
  writeFileSync(join(root, 'secrets', 'mesh-root.seed'), meshSeed + '\n', { mode: 0o600, flag: 'wx' });
  runStage(root, 'record', [join(import.meta.dir, 'record.ts'), root]);
  runStage(root, 'manifest', [
    'core/scripts/operations/hlt/replay/build-hub-recording.ts', '--work-dir', root,
    '--snapshot', join(root, 'base.json'), '--checkpoint', join(root, 'base.concrete-checkpoint.json'),
    '--users', '2', '--workload', 'dispute-ack', '--output', join(root, 'recording-manifest.json'),
  ]);
  runStage(root, 'replay', [join(import.meta.dir, 'replay.ts'), root, binary]);
  console.log(`DISPUTE_ACK_OK mode=${mode} frames=${mode === 'same-frame' ? 1 : 2} ts=W1,W4 rust=W1,W4`);
};

for (const mode of modes) runCase(mode);
requireLease();
