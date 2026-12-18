import { closeSync, existsSync, fsyncSync, linkSync, mkdirSync, openSync, rmSync } from 'node:fs';
import { dirname } from 'node:path';
import { CustodyStore } from '../../../../custody/store';

/** The ledger row that names the entity; the orchestrator claims it and the Custody service binds to the same row. */
export const CUSTODY_ENTITY_PIN_KEY = 'custody_entity';

/** Three public ids. A stored value of any other shape may be a secret written there by mistake. */
const PUBLIC_PIN = /^[^:\s]+:0x[0-9a-f]{64}:0x[0-9a-f]{40}$/;

export const custodyEntityPin = (jurisdictionId: string, entityId: string, ownerRuntimeId: string): string =>
  [jurisdictionId, entityId, ownerRuntimeId].join(':');

const tablesWithRows = (store: CustodyStore): string[] =>
  store.db
    .query<{ name: string }, []>("SELECT name FROM sqlite_master WHERE type='table' AND name NOT LIKE 'sqlite\\_%' ESCAPE '\\' ORDER BY name")
    .all()
    .map(row => row.name)
    // SQLite resolves the quoted name itself, in any letter case the file uses.
    .filter(name => store.db.query(`SELECT 1 FROM "${name.replaceAll('"', '""')}" LIMIT 1`).get() !== null);

/**
 * A new ledger is made whole under a private name and published by a hard link, which fails when the name is
 * taken. SQLite cannot make two processes wait for each other while one switches a new file to WAL, so a ledger
 * that two first starts created in place would stop one of them with "database is locked" instead of the pin.
 */
const publishEmptyLedger = (ledgerPath: string): void => {
  const fresh = `${ledgerPath}.${process.pid}.new`;
  const leftovers = [fresh, `${fresh}-wal`, `${fresh}-shm`];
  for (const path of leftovers) rmSync(path, { force: true });
  try {
    new CustodyStore(fresh).close();
    linkSync(fresh, ledgerPath);
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== 'EEXIST') throw error;
  } finally {
    for (const path of leftovers) rmSync(path, { force: true });
  }
};

const syncDirectory = (path: string): void => {
  const directory = openSync(path, 'r');
  try {
    fsyncSync(directory);
  } finally {
    closeSync(directory);
  }
};

/**
 * Invariant I1: Custody never runs under an entity other than the one its ledger was created with, whatever
 * started the server and whatever seed it was given. The ledger holds the pin itself: one row of three public
 * ids, deleted only together with the ledger. This claim is the first Custody step of a start and one SQLite
 * write transaction: it reads the pin, and only for a ledger that holds nothing it writes the pin of the seed at
 * hand. Every later step, the daemon that creates and announces an entity for any seed included, runs after the
 * commit, and the Custody service then binds to the row it finds.
 * Counterexamples, each refused here before anything else exists:
 * - a rollout lost the dedicated seed and the daemon derived a second "Custody" entity from the mesh root;
 * - the first start crashed after the daemon opened Hub accounts and before the service wrote the pin, and the
 *   restart came with another seed: the pin was already committed by the claim;
 * - two first starts with different seeds: the second transaction waits for the first and reads its pin;
 * - a restore kept deposits, balances or journal positions and lost the pin: a ledger with any row in any table
 *   and no pin cannot prove its entity, so it does not take the seed at hand;
 * - a recovery wrote something else into the pin row: it is refused and never printed.
 */
export const claimCustodyStoreIdentity = (ledgerPath: string, seedPin: string): void => {
  if (!PUBLIC_PIN.test(seedPin)) throw new Error('CUSTODY_IDENTITY_INVALID: the derived pin is not three public ids');
  const created = !existsSync(ledgerPath);
  if (created) {
    mkdirSync(dirname(ledgerPath), { recursive: true });
    publishEmptyLedger(ledgerPath);
  }
  // The store creates its own schema, so the claim and the service read and write the same row of the same table.
  const store = new CustodyStore(ledgerPath);
  try {
    store.db
      .transaction(() => {
        const held = store.db
          .query<{ value: string }, [string]>('SELECT value FROM service_state WHERE key=?')
          .get(CUSTODY_ENTITY_PIN_KEY)?.value;
        if (held === seedPin) return;
        if (held !== undefined) {
          if (!PUBLIC_PIN.test(held)) throw new Error(`CUSTODY_LEDGER_PIN_MALFORMED:path=${ledgerPath}`);
          throw new Error(`CUSTODY_IDENTITY_MISMATCH:ledger=${held}:seed=${seedPin}:path=${ledgerPath}`);
        }
        const used = tablesWithRows(store);
        if (used.length > 0) {
          throw new Error(
            `CUSTODY_LEDGER_UNPINNED:tables=${used.join(',')}:path=${ledgerPath}: restore the ledger with its ${CUSTODY_ENTITY_PIN_KEY} row or reset the mesh`,
          );
        }
        store.db.run('INSERT INTO service_state(key,value) VALUES (?,?)', [CUSTODY_ENTITY_PIN_KEY, seedPin]);
      })
      // The write lock is taken before the read: a second claimant cannot read "no pin" while the first is writing it.
      .immediate();
  } finally {
    store.close();
  }
  // The pin outlives a power loss only together with the names of the files that hold it.
  if (created) syncDirectory(dirname(ledgerPath));
};
