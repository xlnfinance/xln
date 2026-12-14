import { readdirSync, statSync } from 'node:fs';
import { join } from 'node:path';
import { startParentLivenessWatch } from '../../../../../../core/support/process/parent-watch';
import { CacheIntegrityError, openStore } from './store';
import { decodeRequest, type Reply, type Request } from './ipc';

const [parent, directory] = process.argv.slice(2);
if (!directory || !parent || process.ppid !== Number(parent) || !process.send || !process.connected)
  throw new Error('USDC_RECEIPT_CACHE_PRIVATE_IPC_REQUIRED');
const limits = { 11155111: 512 * 1024 ** 2, 421614: 32 * 1024 ** 2 };
type Store = Awaited<ReturnType<typeof openStore>>;
let lastSample = -Infinity;
const disk = () => {
  let diskBytes = 0;
  let allocatedBytes = 0;
  for (const name of readdirSync(directory)) {
    // LevelDB compaction can retire files during a sample.
    const stat = statSync(join(directory, name), { throwIfNoEntry: false });
    if (!stat) continue;
    diskBytes += stat.size;
    allocatedBytes += stat.blocks * 512;
  }
  lastSample = performance.now();
  return { diskBytes, allocatedBytes };
};
const usage = (store: Store) => ({
  peakRssBytes: process.resourceUsage().maxRSS * 1024,
  compressedBytes: store.stats(),
});

let closing = false;
const stop = () => {
  if (closing) return;
  closing = true;
  stopWatch();
  setTimeout(() => process.exit(1), 1_500).unref();
  void close().catch(error => {
    console.error('USDC_RECEIPT_CACHE_CLOSE_FAILED', error);
    process.exit(1);
  });
};
const stopWatch = startParentLivenessWatch('PoC receipt cache', parent, stop, 500);
process.on('SIGTERM', stop);
process.on('SIGINT', stop);
process.on('disconnect', stop);
process.on('error', error => {
  console.error('USDC_RECEIPT_CACHE_IPC_ERROR', error);
  stop();
});

const send = (reply: Reply) => {
  if (!process.connected) return stop();
  process.send!(reply, (error: Error | null) => {
    if (error) {
      console.error('USDC_RECEIPT_CACHE_SEND_FAILED', error.message);
      stop();
    }
  });
};
const failure = (id: number, error: unknown) =>
  send({
    kind: error instanceof CacheIntegrityError ? 'integrity' : 'outage',
    id,
    reason: error instanceof Error ? error.message : 'CACHE_OPERATION_FAILED',
  });

// The store serializes the whole read (manifest and parts) with all mutations.
const handle = async (store: Store, request: Request) => {
  const { id, network, height, blockHash } = request;
  const block = { height, blockHash };
  if (request.method === 'lookup') {
    const receipts = await store.lookup(network, block);
    send({ kind: 'lookup', id, receipts, usage: usage(store) });
    return;
  }
  const result = await store.put(network, block, request.receipts);
  const sample = result.evictions || performance.now() - lastSample >= 1_000 ? disk() : {};
  send({ kind: 'put', id, ...result, usage: { ...usage(store), ...sample } });
};

const started = performance.now();
const opening = openStore(directory, limits);
async function close() {
  const store = await opening;
  await store.close();
  if (process.connected) send({ kind: 'stopped', usage: { ...usage(store), ...disk() } });
  process.exit(0);
}
try {
  const store = await opening;
  if (!closing) {
    process.on('message', raw => {
      if (closing) return;
      try {
        const request = decodeRequest(raw);
        void handle(store, request).catch(error => failure(request.id, error));
      } catch {
        send({ kind: 'integrity', id: 0, reason: 'USDC_RECEIPT_CACHE_IPC_INVALID' });
      }
    });
    send({
      kind: 'ready',
      openMs: Math.round(performance.now() - started),
      envKeys: Object.keys(process.env),
      usage: { ...usage(store), ...disk() },
    });
  }
} catch (error) {
  // Keep the channel open until the Gateway receives the explicit startup
  // disposition. Losing an integrity rejection must never turn it into a miss.
  failure(0, error);
}
