#!/usr/bin/env bun

import { spawnSync } from 'node:child_process';
import { mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { assertCheckEnvironment } from '../../../../tools/checks/check-environment';
import { sanitizeChildProcessEnv } from '../../../node/api/server/child-process-env';
import { safeStringify } from '../../../protocol/serialization';
import { assertEveryUnitTestFileRanOnce } from './unit-test-files';
import { planUnitShard } from './unit-test-plan';

assertCheckEnvironment();
const groups = planUnitShard(process.cwd(), Number(process.env['SHARD']), Number(process.env['SHARDS']));
if (process.argv.includes('--plan')) {
  console.log(safeStringify(groups));
  process.exit(0);
}

/** A group that hangs ends here under its own name, and the job still has time for the groups behind it. */
const GROUP_LIMIT_MS = 15 * 60_000;

const run = (args: string[]): boolean => {
  const result = spawnSync('bun', args, {
    stdio: 'inherit', env: sanitizeChildProcessEnv(process.env), timeout: GROUP_LIMIT_MS, killSignal: 'SIGKILL',
  });
  if (result.error) throw result.error;
  return result.status === 0;
};

// Keep a separate Bun process per directory. A directory substring can also
// select a different package, so pass only exact files and verify the report.
const reports = mkdtempSync(join(tmpdir(), 'xln-unit-shard-'));
const failed: string[] = [];
try {
  for (const [index, { label, files, standMs }] of groups.entries()) {
    console.log('::group::' + label);
    try {
      const report = join(reports, index + '.xml');
      const test = ['test', ...files.map(file => './' + file), '--reporter=junit', '--reporter-outfile=' + report];
      if (standMs && !run(['run', 'stand:status'])) throw new Error('UNIT_STAND_STATUS_FAILED');
      const command = standMs
        ? ['run', 'stand:run', '--reason', 'ci-unit-runtime', '--timeout-ms', String(standMs), '--', 'bun', ...test]
        : test;
      if (!run(command)) throw new Error('UNIT_TEST_GROUP_FAILED:' + label);
      const ran = assertEveryUnitTestFileRanOnce(files, readFileSync(report, 'utf8'));
      console.log('[unit-tests]', label, ran);
    } catch (error) {
      console.error(error);
      failed.push(label);
    } finally {
      console.log('::endgroup::');
    }
  }
} finally {
  rmSync(reports, { recursive: true, force: true });
}
if (failed.length) throw new Error('UNIT_TEST_SHARD_FAILED:' + failed.join(','));
