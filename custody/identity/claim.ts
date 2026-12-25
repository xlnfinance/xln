import { Database } from 'bun:sqlite';
import { closeSync, fsyncSync, linkSync, mkdirSync, openSync, readdirSync, rmSync, statSync } from 'node:fs';
import { basename, dirname, join, resolve } from 'node:path';
import { CustodyStore, CUSTODY_SCHEMA_VERSION } from '../store';
import { readSeedFile, resolveMeshRuntimeSeed, withCustodySeedFile } from '../../core/node/orchestrator/mesh/mesh-seeds';
import { CUSTODY_ENTITY_PIN_KEY, CUSTODY_SIGNER_LABEL, PUBLIC_PIN } from './pin';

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

/**
 * The pin the ledger holds, or null when it holds nothing at all; every other ledger is refused. The caller runs
 * this inside one transaction: the pin and the rows are then read from one state of the ledger. Counterexample:
 * two starts with the same seed on an empty ledger; the first reads "no pin", the second commits its pin, and the
 * first then finds a row in a ledger it believes unpinned and refuses a healthy start.
 */
const heldPin = (db: Database, ledgerPath: string): string | null => {
  const tables = db.query("SELECT 1 FROM sqlite_master WHERE type='table' LIMIT 1").get() !== null;
  const version = db.query<{ user_version: number }, []>('PRAGMA user_version').get()!.user_version;
  if (tables && version !== CUSTODY_SCHEMA_VERSION) throw new Error(`CUSTODY_SCHEMA_CHANGED:${version}->${CUSTODY_SCHEMA_VERSION}`);
  const held = tables
    ? db.query<{ value: string }, [string]>('SELECT value FROM service_state WHERE key=?').get(CUSTODY_ENTITY_PIN_KEY)?.value
    : undefined;
  if (held !== undefined) {
    if (!PUBLIC_PIN.test(held)) throw new Error(`CUSTODY_LEDGER_PIN_MALFORMED:path=${ledgerPath}`);
    return held;
  }
  const used = tablesWithRows(db);
  if (used.length > 0) {
    throw new Error(
      `CUSTODY_LEDGER_UNPINNED:tables=${used.join(',')}:path=${ledgerPath}: restore the ledger with its ${CUSTODY_ENTITY_PIN_KEY} row or reset the mesh`,
    );
  }
  return null;
};

const mismatch = (held: string, seedPin: string, ledgerPath: string): Error =>
  new Error(`CUSTODY_IDENTITY_MISMATCH:ledger=${held}:seed=${seedPin}:path=${ledgerPath}`);

/**
 * The pin is read through a connection that refuses every statement that writes (`query_only`) and does no
 * schema work, so a refused start changes no row, no table and no index of the ledger. It is not opened with
 * the read-only flag: SQLite cannot open a write-ahead-log ledger that way once its `-shm` file is gone, which
 * is the state every clean stop leaves. The read is one transaction, which SQLite serves from one state of the
 * ledger whatever another connection commits meanwhile.
 */
const refusingWritesHeldPin = (ledgerPath: string): string | null => {
  const db = new Database(ledgerPath, { readwrite: true, strict: true });
  try {
    db.exec('PRAGMA query_only = ON; PRAGMA busy_timeout = 5000;');
    return db.transaction(() => heldPin(db, ledgerPath))();
  } finally {
    db.close();
  }
};

/**
 * Read-only pin check for services (`custody/server.ts`, `custody/market-maker.ts`) that must never create or
 * modify a ledger before proving it belongs to their entity. Uses `refusingWritesHeldPin` (`PRAGMA query_only = ON`)
 * so a missing table or index is never repaired on a refused start.
 */
export const assertPinnedCustodyLedger = (ledgerPath: string, expectedPin?: string): void => {
  if (inodeOf(ledgerPath) === null) {
    throw new Error(`CUSTODY_LEDGER_MISSING:path=${ledgerPath}: the orchestrator creates and pins the ledger`);
  }
  const held = refusingWritesHeldPin(ledgerPath);
  if (held === null) throw new Error(`LEDGER_NOT_BOUND:${CUSTODY_ENTITY_PIN_KEY}`);
  if (expectedPin !== undefined && held !== expectedPin) {
    throw new Error(`LEDGER_BOUND_ELSEWHERE:${CUSTODY_ENTITY_PIN_KEY}:${held}!=${expectedPin}`);
  }
};

/** Only a ledger that holds nothing is opened for writing. The transaction reads again: another claimant may have won. */
const pinEmptyLedger = (ledgerPath: string, seedPin: string): void => {
  const store = new CustodyStore(ledgerPath, { create: false });
  try {
    store.db
      .transaction(() => {
        const held = heldPin(store.db, ledgerPath);
        if (held === null) store.db.run('INSERT INTO service_state(key,value) VALUES (?,?)', [CUSTODY_ENTITY_PIN_KEY, seedPin]);
        else if (held !== seedPin) throw mismatch(held, seedPin, ledgerPath);
      })
      // The write lock is taken before the read: a second claimant cannot read "no pin" while the first is writing it.
      .immediate();
  } finally {
    store.close();
  }
};

const namedBusy = (error: unknown, ledgerPath: string): unknown =>
  String((error as { code?: unknown }).code).startsWith('SQLITE_BUSY')
    ? new Error(`CUSTODY_LEDGER_BUSY:path=${ledgerPath}: another process held the ledger for more than 5 s`, { cause: error })
    : error;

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
    if (absent) publishPinnedLedger(ledgerPath, seedPin);
    // Before the ledger is opened: the SQLite of macOS ends with SQLITE_IOERR_VNODE when another claimant removes
    // the private name of a ledger that is open here.
    removeStalePrivateNames(ledgerPath);
    // The pin outlives a power loss only together with the name of the file that holds it.
    syncDirectory(directory);
    const held = refusingWritesHeldPin(ledgerPath);
    if (held === null) pinEmptyLedger(ledgerPath, seedPin);
    else if (held !== seedPin) throw mismatch(held, seedPin, ledgerPath);
  } catch (error) {
    throw namedBusy(error, ledgerPath);
  }
};

export type CheckCustodyIdentityOptions = {
  /** Refuse a missing dedicated custody seed instead of falling back to mesh-root.seed. */
  requireCustodySeed?: boolean;
  /** Compare against this target jurisdiction instead of reading the jurisdiction from the ledger pin. */
  expectedJurisdictionId?: string;
};

/**
 * Invariant I1, rollout side: a rollout asks this before it ends the stack that still serves, so a forgotten,
 * swapped or damaged seed file is found while there is something to keep running. It makes the seed the start
 * would make (the dedicated file, or without it when `requireCustodySeed` is false the Custody child of the
 * mesh root) and compares the entity and the owner that seed gives with the ledger's pin, through the
 * connection that refuses writes. When `expectedJurisdictionId` is omitted, the jurisdiction is taken from the
 * pin and the start compares it. A ledger that is absent or holds nothing has no pin to disagree with: the
 * start will pin it. This program reads the seed files itself, under the rule of `readSeedFile`; the shell
 * that calls it holds paths only.
 */
export const checkCustodyStoreIdentity = async (
  ledgerPath: string,
  seedFile: string,
  meshRootSeedFile: string,
  options: CheckCustodyIdentityOptions = {},
): Promise<void> => {
  try {
    // First, whatever the ledger is: a seed file the start would refuse stops the rollout too.
    const overrides = withCustodySeedFile({}, seedFile, false);
    if (options.requireCustodySeed && !overrides['CUSTODY']) {
      throw new Error(`CUSTODY_SEED_MISSING:${seedFile}`);
    }
    const remnant = ledgerRemnant(ledgerPath);
    if (inodeOf(ledgerPath) === null) {
      if (remnant === null) return;
      throw new Error(`CUSTODY_LEDGER_REMNANT:file=${remnant}: restore the ledger this file belongs to or reset the mesh`);
    }
    const held = refusingWritesHeldPin(ledgerPath);
    if (held === null) return;
    const meshRoot = overrides['CUSTODY'] ? '' : readSeedFile(meshRootSeedFile);
    if (meshRoot === null) throw new Error(`CUSTODY_SEED_MISSING:${seedFile}:${meshRootSeedFile}`);
    // Loaded here: the claim of every start does not need the code that derives an entity from a seed.
    const { custodySeedPin } = await import('../../core/node/orchestrator/bootstrap/custody-bootstrap');
    const jurisdictionId = options.expectedJurisdictionId ?? held.slice(0, held.indexOf(':'));
    const seedPin = custodySeedPin({
      jurisdictionId, profileName: 'Custody',
      seed: resolveMeshRuntimeSeed(meshRoot, overrides, 'CUSTODY'), signerLabel: CUSTODY_SIGNER_LABEL,
    });
    if (held !== seedPin) throw mismatch(held, seedPin, ledgerPath);
  } catch (error) {
    throw namedBusy(error, ledgerPath);
  }
};

const USAGE = 'CUSTODY_CLAIM_USAGE: claim.ts <ledger path> <pin> | claim.ts --check [--require-custody-seed] [--jurisdiction <id>] <ledger path> <seed file> <mesh root seed file>';

// Run as a program: SQLite exists only in Bun, and the Custody browser test runs `startCustodySupport` in Node.
// `claim.ts <ledger path> <pin>` is the claim of a start; the seed never reaches this process.
// `claim.ts --check [--require-custody-seed] [--jurisdiction <id>] <ledger path> <seed file> <mesh root seed file>`
// is the comparison a rollout asks for. Both end with status 0 or print one line of codes, public ids and paths.
if (import.meta.main) {
  const [first, ...rest] = process.argv.slice(2);
  try {
    if (first === '--check') {
      const options: CheckCustodyIdentityOptions = {};
      const positional: string[] = [];
      for (let i = 0; i < rest.length; i += 1) {
        const arg = rest[i]!;
        if (arg === '--require-custody-seed') {
          options.requireCustodySeed = true;
        } else if (arg === '--jurisdiction') {
          const id = rest[i + 1];
          if (!id || id.startsWith('--')) throw new Error(USAGE);
          options.expectedJurisdictionId = id;
          i += 1;
        } else {
          positional.push(arg);
        }
      }
      if (positional.length !== 3) throw new Error(USAGE);
      await checkCustodyStoreIdentity(positional[0]!, positional[1]!, positional[2]!, options);
    } else if (first && rest.length === 1) claimCustodyStoreIdentity(first, rest[0]!);
    else throw new Error(USAGE);
  } catch (error) {
    console.error((error as Error).message);
    process.exit(1);
  }
}
