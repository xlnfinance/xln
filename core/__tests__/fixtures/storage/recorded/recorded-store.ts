/**
 * The store that a fixed sequence of real frames leaves behind, recorded with the storage format number of its day.
 * Three Entities, two Accounts, payments, a hub, a loan and a resting swap offer, all through the production commit.
 *
 * A green test says nothing about what the sequence does not contain:
 * - encrypted (HTLC) payments: their bytes hold random numbers and differ in every run;
 * - events of a chain: deposits, withdrawals, disputes, registrations;
 * - stores written by the Rust engine: only TypeScript writes and opens the rows here.
 * A change of the format in one of these needs the same decision about the number, made by hand.
 *
 *   bun core/__tests__/fixtures/storage/recorded/recorded-store.ts record
 *
 * `record` never decides about the number. With the number of the recording it first opens that recording and
 * refuses when this code cannot.
 */
import { strict as assert } from 'node:assert';
import { mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { gunzipSync, gzipSync } from 'node:zlib';
import { Level } from 'level';

import { STORAGE_SCHEMA_VERSION } from '../../../../node/storage/keys';
import { safeStringify } from '../../../../protocol/serialization';

const RECORDING = join(import.meta.dir, 'recorded-store.json');

/** Database, hexadecimal key, value. */
export type StoreRow = readonly [database: string, key: string, value: string];
type Recording = Readonly<{ storageSchemaVersion: number; rowsGzipBase64: string }>;

export const WHAT_TO_DO = 'The storage format changed, but STORAGE_SCHEMA_VERSION did not. A person who updates a node '
  + 'then has a store that the new version refuses or reads wrongly.\n'
  + 'Either raise STORAGE_SCHEMA_VERSION (core/node/storage/keys.ts and rscore/crates/runtime/src/storage/mod.rs), '
  + 'or keep old stores working, which `record` proves by opening the recorded one. Then run:\n'
  + '  bun core/__tests__/fixtures/storage/recorded/recorded-store.ts record';

export const readRecording = (): { storageSchemaVersion: number; rows: StoreRow[] } => {
  const recording = JSON.parse(readFileSync(RECORDING, 'utf8')) as Recording;
  return {
    storageSchemaVersion: recording.storageSchemaVersion,
    rows: JSON.parse(gunzipSync(Buffer.from(recording.rowsGzipBase64, 'base64')).toString('utf8')) as StoreRow[],
  };
};

const openDatabase = (path: string) =>
  new Level<Buffer, Buffer>(path, { keyEncoding: 'buffer', valueEncoding: 'buffer' });

const readRows = async (root: string): Promise<StoreRow[]> => {
  const rows: StoreRow[] = [];
  // The history views are a cache with a format of their own and are rebuilt from the frames.
  for (const database of readdirSync(root).filter(name => !name.endsWith('-history-views')).sort()) {
    const db = openDatabase(join(root, database));
    for (const [key, value] of await db.iterator().all()) rows.push([database, key.toString('hex'), value.toString('hex')]);
    await db.close();
  }
  return rows;
};

/** The path of the databases is read when the Runtime is loaded, so every store needs a process of its own. */
const inStore = async <T>(mode: 'write' | 'open', use: (root: string, run: () => void) => Promise<T>): Promise<T> => {
  const root = mkdtempSync(join(tmpdir(), 'xln-recorded-store-'));
  try {
    return await use(root, () => {
      const child = Bun.spawnSync([process.execPath, import.meta.path, mode], {
        env: { ...process.env, XLN_DB_PATH: root }, stdout: 'pipe', stderr: 'pipe',
      });
      if (child.exitCode !== 0) throw new Error(`RECORDED_STORE_${mode.toUpperCase()}_FAILED\n${child.stdout}\n${child.stderr}`);
    });
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
};

/** The rows that this code writes for the sequence. */
export const writeStore = (): Promise<StoreRow[]> => inStore('write', async (root, run) => {
  run();
  return readRows(root);
});

/** Opens the rows as a node does at its start: checkpoint, then every later frame, each compared with its hash. */
export const openStore = (rows: readonly StoreRow[]): Promise<void> => inStore('open', async (root, run) => {
  for (const database of new Set(rows.map(([name]) => name))) {
    mkdirSync(join(root, database));
    const db = openDatabase(join(root, database));
    await db.batch(rows.filter(([name]) => name === database).map(([, key, value]) =>
      ({ type: 'put', key: Buffer.from(key, 'hex'), value: Buffer.from(value, 'hex') })));
    await db.close();
  }
  run();
});

const writeSequence = async (): Promise<void> => {
  const { closeInfraDb, closeRuntimeDb } = await import('../../../../runtime');
  const { DEFAULT_SPREAD_DISTRIBUTION } = await import('../../../../books/swap');
  const { deriveSwapNetAuthorization } = await import('../../../../account/swap/swap-net-authorization');
  const { bank, command, fundedLoan, saver } = await import('../lending-runtime');
  const env = await fundedLoan();
  await command(env, bank, { type: 'initOrderbookExt', data: {
    name: 'Bank', spreadDistribution: DEFAULT_SPREAD_DISTRIBUTION, referenceTokenId: 1,
    usdQuoteAuthorityEntityId: bank.entityId, minTradeSize: 0n,
  } });
  await command(env, saver, { type: 'extendCredit', data: { counterpartyEntityId: bank.entityId, tokenId: 3, amount: 100_000n } });
  await command(env, saver, { type: 'placeSwapOffer', data: {
    counterpartyEntityId: bank.entityId, offerId: 'recorded-offer',
    giveTokenId: 1, giveTokenDecimals: 6, giveAmount: 1_000n,
    wantTokenId: 3, wantTokenDecimals: 6, wantAmount: 1_000n,
    ...deriveSwapNetAuthorization(1_000n, 0),
  } });
  await closeRuntimeDb(env);
  await closeInfraDb(env);
};

const openSequence = async (): Promise<void> => {
  const { closeInfraDb, closeRuntimeDb, loadEnvFromDB } = await import('../../../../runtime');
  const { bank, replica, saver, seed } = await import('../lending-runtime');
  const env = await loadEnvFromDB(bank.signerId, seed);
  assert(env);
  const { accounts, lending, orderbookExt } = replica(env, bank).state;
  assert.deepEqual([...lending?.loans.values() ?? []].map(loan => loan.status), ['active']);
  assert.equal(accounts.get(saver.entityId)?.state.swapOffers.size, 1);
  assert.equal(orderbookExt?.books.size, 1);
  await closeRuntimeDb(env);
  await closeInfraDb(env);
};

const record = async (): Promise<void> => {
  const known = await Bun.file(RECORDING).exists() ? readRecording() : null;
  if (known && known.storageSchemaVersion > STORAGE_SCHEMA_VERSION) {
    throw new Error(`STORAGE_SCHEMA_VERSION went back from ${known.storageSchemaVersion} to ${STORAGE_SCHEMA_VERSION}`);
  }
  if (known?.storageSchemaVersion === STORAGE_SCHEMA_VERSION) {
    await openStore(known.rows).catch(error => {
      throw new Error(`This code cannot open the recorded store of format ${STORAGE_SCHEMA_VERSION}. Raise the number.`, { cause: error });
    });
  }
  const rows = await writeStore();
  await openStore(rows);
  writeFileSync(RECORDING, `${safeStringify({
    storageSchemaVersion: STORAGE_SCHEMA_VERSION,
    rowsGzipBase64: gzipSync(safeStringify(rows), { level: 9 }).toString('base64'),
  } satisfies Recording, 2)}\n`);
  console.log(`Recorded ${rows.length} rows of format ${STORAGE_SCHEMA_VERSION}`);
};

if (import.meta.main) {
  const modes: Record<string, () => Promise<void>> = { record, write: writeSequence, open: openSequence };
  const run = modes[process.argv[2] ?? ''];
  if (!run) throw new Error('usage: recorded-store.ts record');
  await run();
  process.exit(0);
}
