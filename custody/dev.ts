import { mkdirSync, mkdtempSync, rmSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { tmpdir } from 'node:os';
import { bridgeConfig } from './bridge/bridge-config';
import { CustodyStore } from './store';

// Two OS processes use the same local WAL. A failed child stops its sibling.
const wallet = process.argv.includes('--wallet');
if (wallet && !process.env['XLN_STAND_LOCK_TOKEN'])
  throw new Error('Use bun run stand:run --reason bridge --timeout-ms 1800000 -- bun custody/dev.ts --wallet');
const base = process.env['XLN_PORT_BASE'];
const env = {
  ...process.env,
  BRIDGE_MODE: 'simulation',
  CUSTODY_PORT: process.env['CUSTODY_PORT'] || '8097',
  CUSTODY_HOST: '127.0.0.1',
  CUSTODY_HTTPS: '0',
  CUSTODY_WALLET_URL:
    process.env['CUSTODY_WALLET_URL'] || 'http://localhost:' + (base ? Number(base) + 4 : 8080) + '/ui/',
};
const config = bridgeConfig(env);
mkdirSync(dirname(config.dbPath), { recursive: true });
const store = new CustodyStore(config.dbPath);
store.bindMode(config.mode);
store.close();
function start(file: string) {
  return Bun.spawn([process.execPath, import.meta.dir + '/' + file], {
    env,
    stdout: 'inherit',
    stderr: 'inherit',
    stdin: 'ignore',
  });
}
const children = [start('server.ts'), start('market-maker.ts')];
const data = wallet ? mkdtempSync(join(tmpdir(), 'xln-bridge-preview-')) : null;
if (data)
  children.push(
    Bun.spawn([process.execPath, 'scripts/dev/run-dev.ts'], {
      env: { ...process.env, XLN_DEV_DATA_ROOT: data, XLN_DEV_LOG_DIR: join(data, 'logs'), XLN_VITE_FORCE_HTTP: '1' },
      stdout: 'inherit',
      stderr: 'inherit',
      stdin: 'ignore',
    }),
  );
let stopping = false;
async function stop(code: number) {
  if (stopping) return;
  stopping = true;
  for (const child of children) if (child.exitCode === null) child.kill('SIGTERM');
  await Promise.all(children.map(child => child.exited));
  if (data) rmSync(data, { recursive: true, force: true });
  process.exit(code);
}
for (const signal of ['SIGTERM', 'SIGINT'] as const) process.on(signal, () => void stop(0));
await stop(await Promise.race(children.map(child => child.exited)));
