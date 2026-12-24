import { Database } from 'bun:sqlite';
import { chmodSync, mkdirSync } from 'node:fs';
import { isAbsolute, join } from 'node:path';
import { claimLedger, clearSocket } from '../node-gateway/process-lock';
import { TestCoins } from './coins';
import { readSeed } from './makers/accounts';
import { runTestMakers } from './makers/makers';
import { publishPrices } from './prices';

/**
 * Everything that our testnet exchange needs from outside: the simulated coin networks, real prices and two test
 * accounts that keep every market alive. With real money `node-gateway` with an approver, an own price source and `market-maker.ts` replace it.
 */
process.umask(0o077);
const root = process.env['TEST_COINS_ROOT'] ?? '';
const socket = process.env['BRIDGE_NATIVE_SOCKET'] ?? '';
if (!isAbsolute(root) || !isAbsolute(socket)) throw new Error('TEST_COINS_ROOT and BRIDGE_NATIVE_SOCKET required');
mkdirSync(root, { recursive: true });
const file = join(root, 'coins.sqlite');
const marksFile = join(root, 'marks.json');
const lock = claimLedger(file);
const db = new Database(file, { create: true, strict: true });
const coins = new TestCoins(db);
clearSocket(socket);
const server = Bun.serve({ unix: socket, maxRequestBodySize: 8192, fetch: request => coins.handle(request) });
chmodSync(socket, 0o600);

let healthy: boolean | undefined;
async function prices() {
  try {
    await publishPrices(marksFile);
    if (!healthy) console.info('Test prices are live');
    healthy = true;
  } catch (error) {
    if (healthy !== false) console.error('Test prices stopped', error);
    healthy = false;
  }
}
const timer = setInterval(prices, 10_000);
await prices();

const makers = new AbortController();
const seedFile = process.env['TEST_MAKER_SEED_FILE'];
const running = seedFile
  ? runTestMakers(
      {
        coins,
        marks: marksFile,
        seedFile,
        seed: readSeed(seedFile),
        exchange: process.env['TEST_EXCHANGE_URL'] ?? 'http://127.0.0.1:8087',
        api: process.env['XLN_API_BASE'] ?? 'http://127.0.0.1:8080',
      },
      makers.signal,
    )
  : null;

async function stop() {
  clearInterval(timer);
  makers.abort();
  await running;
  await server.stop(false);
  db.close();
  lock.close();
}
process.once('SIGTERM', stop);
process.once('SIGINT', stop);
