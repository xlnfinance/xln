import { spawn } from 'node:child_process';
import { armShutdownDeadline, startParentLivenessWatch } from '../../../support/process/parent-watch';

const mode = process.argv[2];

if (mode === 'child') {
  const parentPid = process.env['TEST_PARENT_PID'];
  startParentLivenessWatch('subprocess-test-child', parentPid, () => process.exit(42), 25);
  process.stdout.write(`CHILD_READY:${process.pid}\n`);
  setInterval(() => {}, 1_000);
} else if (mode === 'hung-child') {
  // A child whose graceful shutdown never ends and keeps a listener open, like a Hub that waits on a stuck store.
  const stuck = (): void => void new Promise(() => {});
  startParentLivenessWatch('hung-test-child', process.env['TEST_PARENT_PID'], stuck, 25, 300);
  process.on('SIGTERM', () => {
    armShutdownDeadline('hung-test-child', 300);
    stuck();
  });
  Bun.listen({ hostname: '127.0.0.1', port: 0, socket: { data() {} } });
  process.stdout.write(`CHILD_READY:${process.pid}\n`);
} else if (mode === 'parent' || mode === 'hung-parent') {
  const child = spawn('bun', [import.meta.path, mode === 'parent' ? 'child' : 'hung-child'], {
    env: { ...process.env, TEST_PARENT_PID: String(process.pid) },
    stdio: ['ignore', 'pipe', 'pipe'],
  });
  child.stdout.pipe(process.stdout);
  child.stderr.pipe(process.stderr);
  setInterval(() => {}, 1_000);
} else {
  throw new Error(`PARENT_WATCH_TEST_MODE_INVALID:${String(mode)}`);
}
