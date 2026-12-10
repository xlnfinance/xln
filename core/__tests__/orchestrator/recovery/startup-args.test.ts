import { expect, test } from 'bun:test';
import { mkdtempSync, readFileSync, readdirSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { parseArgs } from '../../../node/orchestrator/orchestrator-config';

test('normal startup consumes valued options in both forms and value-free switches', () => {
  const rpc = 'http://127.0.0.1:12345';
  const args = parseArgs(['--host=127.0.0.1', '--port', '22000', '--db-root=-mesh', '--mm', '--custody',
    '--allow-reset', '--manual-dispute-hub', 'H2', '--defer-initial-reset', '--rpc-url', rpc,
    ...Array.from({ length: 7 }, (_, i) => `--rpc${i + 2}-url=${rpc}`)]);
  expect(args).toMatchObject({ host: '127.0.0.1', port: 22000, dbRoot: resolve('-mesh'), mmEnabled: true,
    custodyEnabled: true, resetAllowed: true, manualDisputeHub: 'H2', deferInitialReset: true });
  expect(Object.values(args.rpcUrls)).toEqual(Array(8).fill('http://localhost:12345/'));
});

test('normal startup rejects unread, duplicate, missing and ambiguous arguments', () => {
  for (const argv of [['--unknown'], ['--defer-initial-resetx=true'], ['--rpc1-url=x'], ['--'], ['-h'],
    ['--mm', 'false'], ['--mm', '--mm'], ['--mm=true'], ['--port=1', '--port', '2'],
    ['--db-root', '--mm', 'dir'], ['--db-root', '-h'], ['--db-root='], ['record.json']]) {
    expect(() => parseArgs(argv)).toThrow('CLI_');
  }
});

test('an invalid option exits the real CLI before starting services or touching its database', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'xln-orchestrator-args-'));
  const guard = join(dir, 'no-services.cjs');
  const sentinel = join(dir, 'sentinel');
  try {
    writeFileSync(sentinel, 'keep');
    writeFileSync(guard, `
      const deny = () => process.exit(92);
      for (const key of ['serve', 'spawn', 'spawnSync', 'connect']) Bun[key] = deny;
      const cp = require('node:child_process');
      for (const key of ['exec', 'execSync', 'execFile', 'execFileSync', 'spawn', 'spawnSync', 'fork']) cp[key] = deny;
      global.fetch = deny; require('node:fs').rmSync = deny;
      const net = require('node:net'); net.Server.prototype.listen = deny; net.Socket.prototype.connect = deny;
    `);
    const cli = resolve(import.meta.dir, '../../../node/orchestrator/orchestrator.ts');
    const child = Bun.spawn([process.execPath, '--preload', guard, cli, '--db-root', dir, '--defer-initial-resetx=true'],
      { cwd: dir, env: { PATH: '', NODE_ENV: 'test' }, stdout: 'pipe', stderr: 'pipe', timeout: 8_000 });
    const [code, stdout, stderr] = await Promise.all([child.exited, new Response(child.stdout).text(), new Response(child.stderr).text()]);
    expect(code).toBe(1);
    expect(stderr).toContain('CLI_ARGUMENT_UNEXPECTED_AT:3');
    expect(stdout).not.toContain('CONTROL_READY');
    expect(readdirSync(dir).sort()).toEqual(['no-services.cjs', 'sentinel']);
    expect(readFileSync(sentinel, 'utf8')).toBe('keep');
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});
