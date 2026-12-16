import { Database } from 'bun:sqlite';
import { chmodSync, mkdirSync } from 'node:fs';
import { isAbsolute, join } from 'node:path';
import { MARKETS } from '../bridge/markets';
import { startMarketMaker } from '../market-maker';
import { claimLedger, clearSocket } from '../node-gateway/process-lock';
import { TestCoins } from './coins';
import { publishPrices } from './prices';

/**
 * Everything that our testnet exchange needs from outside: the simulated coin networks, real prices and one market
 * maker. With real money `node-gateway` with an approver, an own price source and `market-maker.ts` replace it.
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

if (process.env['BRIDGE_MM_RUNTIME']) {
  // Our hubs swap WETH at a fixed demo price. Real prices here would let anyone drain the maker, so it quotes dollars.
  const limits = MARKETS.filter(({ quote }) => quote.symbol !== 'WETH').map(({ id }) => [id, '200']);
  startMarketMaker({
    ...process.env,
    BRIDGE_MM_MARKS: marksFile,
    BRIDGE_MM_LIMITS: JSON.stringify(Object.fromEntries(limits)),
  });
}

async function stop() {
  clearInterval(timer);
  await server.stop(false);
  db.close();
  lock.close();
}
process.once('SIGTERM', stop);
process.once('SIGINT', stop);
