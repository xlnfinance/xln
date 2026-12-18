import { Database } from 'bun:sqlite';
import { closeSync, fsyncSync, linkSync, mkdirSync, openSync, readdirSync, rmSync, statSync } from 'node:fs';
import { basename, dirname, join, resolve } from 'node:path';
import { CustodyStore, CUSTODY_SCHEMA_VERSION } from '../store';
import { CUSTODY_ENTITY_PIN_KEY, PUBLIC_PIN } from './pin';

const syncDirectory = (path: string): void => {
  const directory = openSync(path, 'r');
  try {
    fsyncSync(directory);
  } finally {
    closeSync(directory);
  }
};

/**
 * Creates the directory and every missing parent. A name lives in its parent directory, so the parent of each
 * directory made here is synced; without that a power loss can drop the whole new branch, the ledger with it.
 * Returns the directories it synced.
 */
export const createDirectoryDurably = (directory: string): string[] => {
  const target = resolve(directory);
  const first = mkdirSync(target, { recursive: true });
  if (first === undefined) return [];
  const synced: string[] = [];
  for (let made = target; ; made = dirname(made)) {
    syncDirectory(dirname(made));
    synced.push(dirname(made));
    if (made === resolve(first) || made === dirname(made)) return synced;
  }
};

const processRuns = (pid: number): boolean => {
  try {
    process.kill(pid, 0);
    return true;
  } catch (error) {
    return (error as NodeJS.ErrnoException).code === 'EPERM';
  }
};

const inodeOf = (path: string): bigint | null => statSync(path, { bigint: true, throwIfNoEntry: false })?.ino ?? null;

/**
 * A claimant that died between publishing its ledger and removing its private name left `<ledger>.<pid>.new`.
 * Such a name is removed when it is another name of the ledger itself or when its process is gone. The private
 * file of a claimant that still runs is left alone.
 */
const removeStalePrivateNames = (ledgerPath: string): void => {
  const directory = dirname(ledgerPath);
  const prefix = `${basename(ledgerPath)}.`;
  const ledger = inodeOf(ledgerPath);
  for (const name of readdirSync(directory)) {
    const pid = name.startsWith(prefix) ? /^(\d+)\.new(-wal|-shm)?$/.exec(name.slice(prefix.length))?.[1] : undefined;
    if (pid === undefined) continue;
    const path = join(directory, name);
    if ((ledger !== null && inodeOf(path) === ledger) || !processRuns(Number(pid))) rmSync(path, { force: true });
  }
};

/**
 * SQLite opens a database together with the `-wal`, `-shm` or `-journal` file beside it and replays the pages it
 * finds there. Such a file without its ledger is what an incomplete restore leaves, and its pages belong to a
 * ledger of an unknown entity; it is named and never deleted here.
 */
const ledgerRemnant = (ledgerPath: string): string | null =>
  ['-wal', '-shm', '-journal'].map(suffix => `${ledgerPath}${suffix}`).find(path => inodeOf(path) !== null) ?? null;

/**
 * A new ledger is made whole under a private name, its pin included, and published by a hard link, which fails
 * when the name is taken. So the ledger never exists without its pin: no other process (the market maker opens
 * the same file) can write a row into it before the claim. SQLite also cannot make two processes wait for each
 * other while one switches a new file to WAL; two first starts that created the ledger in place would stop one
 * of them with "database is locked" instead of the pin.
 */
const publishPinnedLedger = (ledgerPath: string, seedPin: string): void => {
  const fresh = `${ledgerPath}.${process.pid}.new`;
  const leftovers = [fresh, `${fresh}-wal`, `${fresh}-shm`];
  for (const path of leftovers) rmSync(path, { force: true });
  try {
    const store = new CustodyStore(fresh);
    try {
      store.db.run('INSERT INTO service_state(key,value) VALUES (?,?)', [CUSTODY_ENTITY_PIN_KEY, seedPin]);
      // The link publishes the main file alone: everything must be in it, nothing in the write-ahead log.
      const moved = store.db.query<{ busy: number }, []>('PRAGMA wal_checkpoint(TRUNCATE)').get();
      if (moved?.busy !== 0) throw new Error(`CUSTODY_LEDGER_CHECKPOINT_FAILED:path=${fresh}`);
    } finally {
      store.close();
    }
    linkSync(fresh, ledgerPath);
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== 'EEXIST') throw error;
  } finally {
    for (const path of leftovers) rmSync(path, { force: true });
  }
};

const tablesWithRows = (db: Database): string[] =>
  db
    .query<{ name: string }, []>("SELECT name FROM sqlite_master WHERE type='table' AND name NOT LIKE 'sqlite\\_%' ESCAPE '\\' ORDER BY name")
    .all()
    .map(row => row.name)
    // SQLite resolves the quoted name itself, in any letter case the file uses.
    .filter(name => db.query(`SELECT 1 FROM "${name.replaceAll('"', '""')}" LIMIT 1`).get() !== null);

/** True when the ledger holds this pin, false when it holds nothing at all; every other ledger is refused. */
const holdsPin = (db: Database, ledgerPath: string, seedPin: string): boolean => {
  const tables = db.query("SELECT 1 FROM sqlite_master WHERE type='table' LIMIT 1").get() !== null;
  const version = db.query<{ user_version: number }, []>('PRAGMA user_version').get()!.user_version;
  if (tables && version !== CUSTODY_SCHEMA_VERSION) throw new Error(`CUSTODY_SCHEMA_CHANGED:${version}->${CUSTODY_SCHEMA_VERSION}`);
  const held = tables
    ? db.query<{ value: string }, [string]>('SELECT value FROM service_state WHERE key=?').get(CUSTODY_ENTITY_PIN_KEY)?.value
    : undefined;
  if (held === seedPin) return true;
  if (held !== undefined) {
    if (!PUBLIC_PIN.test(held)) throw new Error(`CUSTODY_LEDGER_PIN_MALFORMED:path=${ledgerPath}`);
    throw new Error(`CUSTODY_IDENTITY_MISMATCH:ledger=${held}:seed=${seedPin}:path=${ledgerPath}`);
  }
  const used = tablesWithRows(db);
  if (used.length > 0) {
    throw new Error(
      `CUSTODY_LEDGER_UNPINNED:tables=${used.join(',')}:path=${ledgerPath}: restore the ledger with its ${CUSTODY_ENTITY_PIN_KEY} row or reset the mesh`,
    );
  }
  return false;
};

/**
 * The pin is compared through a connection that refuses every statement that writes (`query_only`) and does no
 * schema work, so a refused start changes no row, no table and no index of the ledger. It is not opened with
 * the read-only flag: SQLite cannot open a write-ahead-log ledger that way once its `-shm` file is gone, which
 * is the state every clean stop leaves.
 */
const refusingWritesHoldsPin = (ledgerPath: string, seedPin: string): boolean => {
  const db = new Database(ledgerPath, { readwrite: true, strict: true });
  try {
    db.exec('PRAGMA query_only = ON; PRAGMA busy_timeout = 5000;');
    return holdsPin(db, ledgerPath, seedPin);
  } finally {
    db.close();
  }
};

/** Only a ledger that holds nothing is opened for writing. The transaction reads again: another claimant may have won. */
const pinEmptyLedger = (ledgerPath: string, seedPin: string): void => {
  const store = new CustodyStore(ledgerPath, { create: false });
  try {
    store.db
      .transaction(() => {
        if (holdsPin(store.db, ledgerPath, seedPin)) return;
        store.db.run('INSERT INTO service_state(key,value) VALUES (?,?)', [CUSTODY_ENTITY_PIN_KEY, seedPin]);
      })
      // The write lock is taken before the read: a second claimant cannot read "no pin" while the first is writing it.
      .immediate();
  } finally {
    store.close();
  }
};

/**
 * Invariant I1: Custody never runs under an entity other than the one its ledger was created with, whatever
 * started the server and whatever seed it was given. The ledger holds the pin itself: one row of three public
 * ids, deleted only together with the ledger. This claim is the first Custody step of every start. A ledger
 * that does not exist is published with the pin of the seed at hand already in it. A ledger that exists is read
 * through a connection that refuses writes and is written only when it holds nothing at all. Every later step, the daemon
 * that creates and announces an entity for any seed included, runs after the claim, and the Custody service and
 * the market maker then require the row they find.
 * Counterexamples, each refused here before anything else exists:
 * - a rollout lost the dedicated seed and the daemon derived a second "Custody" entity from the mesh root;
 * - the first start crashed after the daemon opened Hub accounts and before the service ran, and the restart
 *   came with another seed: the pin was already committed by the claim;
 * - two first starts with different seeds: one link wins, the other start reads the winner's pin;
 * - a restore kept deposits, balances or journal positions and lost the pin: a ledger with any row in any table
 *   and no pin cannot prove its entity, so it does not take the seed at hand;
 * - a restored ledger lacks an index and the start comes with a wrong seed: it is refused unchanged, because the
 *   schema is repaired only by a connection that writes;
 * - a recovery wrote something else into the pin row: it is refused and never printed;
 * - a restore lost the ledger and kept its write-ahead log: a fresh ledger beside it would replay the pages of
 *   another entity under the new pin, so "no ledger" means none of the ledger's four file names exists.
 */
export const claimCustodyStoreIdentity = (ledgerPath: string, seedPin: string): void => {
  if (!PUBLIC_PIN.test(seedPin)) throw new Error('CUSTODY_IDENTITY_INVALID: the derived pin is not three public ids');
  const directory = dirname(ledgerPath);
  createDirectoryDurably(directory);
  try {
    // Read before the ledger's own name: a claimant that published the ledger meanwhile and opened it has made
    // these files too, and then the ledger is found below and they are its own.
    const remnant = ledgerRemnant(ledgerPath);
    const absent = inodeOf(ledgerPath) === null;
    if (absent && remnant !== null) {
      throw new Error(`CUSTODY_LEDGER_REMNANT:file=${remnant}: restore the ledger this file belongs to or reset the mesh`);
    }
    removeStalePrivateNames(ledgerPath);
    if (absent) publishPinnedLedger(ledgerPath, seedPin);
    // The pin outlives a power loss only together with the name of the file that holds it.
    syncDirectory(directory);
    if (!refusingWritesHoldsPin(ledgerPath, seedPin)) pinEmptyLedger(ledgerPath, seedPin);
  } catch (error) {
    if (String((error as { code?: unknown }).code).startsWith('SQLITE_BUSY')) {
      throw new Error(`CUSTODY_LEDGER_BUSY:path=${ledgerPath}: another process held the ledger for more than 5 s`, { cause: error });
    }
    throw error;
  }
};

// Run as a program by `startCustodySupport`: SQLite exists only in Bun, and the Custody browser test runs that
// function in Node. The arguments are the ledger path and the public pin; the seed never reaches this process.
if (import.meta.main) {
  const [ledgerPath, seedPin] = process.argv.slice(2);
  try {
    if (!ledgerPath || !seedPin) throw new Error('CUSTODY_CLAIM_USAGE: claim.ts <ledger path> <pin>');
    claimCustodyStoreIdentity(ledgerPath, seedPin);
  } catch (error) {
    console.error((error as Error).message);
    process.exit(1);
  }
}
