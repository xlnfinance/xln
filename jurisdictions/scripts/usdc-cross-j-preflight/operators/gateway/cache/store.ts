import { Level } from 'level';
import { type Block, CacheIntegrityError, decodeSet, encodeRows, type Network, readSets, rowKey } from './rows';

export { type Block, CacheIntegrityError, type Network };

type Database = Level<Buffer, Buffer>;
type Totals = Record<Network, number>;
type Budget = { used: Totals; limits: Totals };
type Mutation = ReturnType<Database['batch']>;

const classifyStorageFailure = (error: unknown): never => {
  for (let reason = error; reason instanceof Error; reason = reason.cause) {
    if (/\bcorruption\b|checksum mismatch/i.test(reason.message))
      throw new CacheIntegrityError('CACHE_LEVEL_CORRUPTION', { cause: error });
  }
  throw error;
};

const readHeight = async (db: Database, network: Network, height: number) => {
  const rows = db.iterator<Buffer, Buffer>({ gte: rowKey(network, height, 0), lte: rowKey(network, height, 65535) });
  // Exhaust the prefix. A trailing unexpected part is corruption as well.
  let result = null;
  for await (const set of readSets(rows)) result = set;
  return result;
};

const remove = (batch: Mutation, set: { network: Network; height: number; rows: number }) => {
  for (let index = 0; index < set.rows; index++) batch.del(rowKey(set.network, set.height, index));
};

// An older incoming set must never displace a higher block. Only commit
// these staged deletes if admitting the complete incoming set is possible.
const makeRoom = async (db: Database, batch: Mutation, network: Network, excess: number, before?: number) => {
  let freed = 0;
  let evictions = 0;
  if (excess > 0) {
    const upper =
      before === undefined
        ? { lte: rowKey(network, Number.MAX_SAFE_INTEGER, 65535) }
        : { lt: rowKey(network, before, 0) };
    const rows = db.iterator<Buffer, Buffer>({ gte: rowKey(network, 0, 0), ...upper });
    for await (const set of readSets(rows)) {
      remove(batch, set);
      freed += set.size;
      evictions++;
      if (freed >= excess) break;
    }
  }
  return { freed, evictions };
};

const put = async (db: Database, budget: Budget, network: Network, block: Block, receipts: unknown[]) => {
  const skipped = { stored: false, evictions: 0 };
  const entry = encodeRows(network, block, receipts);
  if (!entry || entry.size > budget.limits[network]) return skipped;
  const previous = await readHeight(db, network, block.height);
  const next = budget.used[network] - (previous?.size ?? 0) + entry.size;
  const batch = db.batch();
  const excess = next - budget.limits[network];
  const { freed, evictions } = await makeRoom(db, batch, network, excess, block.height);
  if (freed < excess) {
    await batch.close();
    return skipped;
  }
  if (previous) remove(batch, previous);
  for (const { key, value } of entry.rows) batch.put(key, value);
  await batch.write({ sync: true });
  budget.used[network] = next - freed;
  return { stored: true, evictions };
};

const restoreBudget = async (db: Database, limits: Totals): Promise<Budget> => {
  const used = { 11155111: 0, 421614: 0 };
  for await (const set of readSets(db.iterator())) used[set.network] += set.size;
  for (const network of [11155111, 421614] as const) {
    if (used[network] <= limits[network]) continue;
    const batch = db.batch();
    const { freed } = await makeRoom(db, batch, network, used[network] - limits[network]);
    await batch.write({ sync: true });
    used[network] -= freed;
  }
  return { used, limits };
};

// One FIFO covers the entire group read, mutation including fsync, and close.
// The caller sees the failure even when more work is already queued.
const exclusiveAccess = () => {
  let tail = Promise.resolve();
  return async <T>(work: () => Promise<T>): Promise<T> => {
    const previous = tail;
    const { resolve, promise } = Promise.withResolvers<void>();
    tail = promise;
    await previous;
    try {
      return await work();
    } catch (error) {
      return classifyStorageFailure(error);
    } finally {
      resolve();
    }
  };
};

export const openStore = async (directory: string, limits: Totals) => {
  const db = new Level<Buffer, Buffer>(directory, {
    keyEncoding: 'buffer',
    valueEncoding: 'buffer',
    compression: false,
  });
  const exclusive = exclusiveAccess();
  try {
    await db.open();
    const budget = await restoreBudget(db, limits);
    return {
      stats: (): Totals => ({ ...budget.used }),
      lookup: (network: Network, block: Block) =>
        exclusive(async () => {
          const set = await readHeight(db, network, block.height);
          if (!set) return null;
          const receipts = decodeSet(set);
          return set.blockHash === block.blockHash ? receipts : null;
        }),
      put: (network: Network, block: Block, receipts: unknown[]) =>
        exclusive(() => put(db, budget, network, block, receipts)),
      close: () => exclusive(() => db.close()),
    };
  } catch (error) {
    await db.close();
    return classifyStorageFailure(error);
  }
};
