import { afterEach, expect, test } from 'bun:test';
import { reservePort } from '../../helpers/process/free-port';

const children: Bun.Subprocess[] = [];

afterEach(() => {
  for (const child of children.splice(0)) {
    if (child.exitCode === null) child.kill('SIGKILL');
  }
});

test('startup failure closes the already-bound HTTP listener and exits nonzero', async () => {
  const port = await reservePort();
  const child = Bun.spawn([
    'bun',
    'core/node/api/server/index.ts',
    '--port',
    String(port),
    '--host',
    '127.0.0.1',
  ], {
    cwd: process.cwd(),
    env: {
      ...process.env,
      NODE_ENV: 'production',
      USE_ANVIL: 'true',
      XLN_RUNTIME_SEED: 'startup-failure-listener-regression',
      // Earlier files in the same test process leave a short adapter seed in
      // process.env; production rejects it before the storage check under test.
      XLN_RADAPTER_AUTH_SEED: 'startup-failure-listener-regression-auth',
      XLN_DB_PATH: `/tmp/xln-startup-failure-${process.pid}-${port}`,
      XLN_STORAGE_FORCE_RESTORE: '1',
      XLN_SKIP_SERVER_BOOTSTRAP: '1',
    },
    stdout: 'pipe',
    stderr: 'pipe',
  });
  children.push(child);

  const exitCode = await Promise.race([
    child.exited,
    new Promise<never>((_resolve, reject) => {
      setTimeout(() => reject(new Error('SERVER_STARTUP_FAILURE_DID_NOT_EXIT')), 10_000);
    }),
  ]);
  const output = `${await new Response(child.stdout).text()}\n${await new Response(child.stderr).text()}`;

  expect(exitCode).not.toBe(0);
  expect(output).toContain('STORAGE_SAFETY_OVERRIDE_FORBIDDEN_IN_PRODUCTION');
  await expect(fetch(`http://127.0.0.1:${port}/api/health`)).rejects.toThrow();
}, 15_000);
