import { Database } from 'bun:sqlite';
import { existsSync } from 'node:fs';

/** The value the Custody ledger binds under `custody_entity` on its first start (custody/server.ts). */
export const custodyEntityPin = (jurisdictionId: string, entityId: string, ownerRuntimeId: string): string =>
  [jurisdictionId, entityId, ownerRuntimeId].join(':');

/**
 * Invariant I1: Custody never starts under an entity other than the one its ledger was created with, whatever
 * started the server and whatever seed it was given. The ledger holds the pin itself: three public ids, written
 * by its first start and deleted only together with it. The pin that the seed at hand derives must equal it
 * before the daemon exists, because the daemon creates and announces an entity for any seed.
 * Counterexample: a rollout lost the dedicated seed; the daemon derived a second "Custody" entity from the mesh
 * root, opened accounts with the Hubs and advertised itself, and only afterwards did the ledger refuse.
 * A ledger with wallet owners and no pin cannot prove its entity, so it is refused instead of taking the seed at
 * hand. A ledger that is absent or has no owner has nothing to protect; its first start pins it.
 */
export const requireCustodyStoreIdentity = (ledgerPath: string, seedPin: string): void => {
  if (!existsSync(ledgerPath)) return;
  const ledger = new Database(ledgerPath, { readonly: true });
  try {
    const tables = new Set(
      ledger.query<{ name: string }, []>("SELECT name FROM sqlite_master WHERE type='table'").all().map(row => row.name),
    );
    const pinned = tables.has('service_state')
      ? ledger.query<{ value: string }, []>("SELECT value FROM service_state WHERE key='custody_entity'").get()?.value
      : undefined;
    if (pinned === seedPin) return;
    if (pinned !== undefined) {
      throw new Error(`CUSTODY_IDENTITY_MISMATCH:ledger=${pinned}:seed=${seedPin}:path=${ledgerPath}`);
    }
    const owners = tables.has('wallet_owners')
      ? ledger.query<{ owners: number }, []>('SELECT count(*) AS owners FROM wallet_owners').get()!.owners
      : 0;
    if (owners > 0) {
      throw new Error(
        `CUSTODY_LEDGER_UNPINNED:owners=${owners}:path=${ledgerPath}: restore the ledger with its custody_entity row or reset the mesh`,
      );
    }
  } finally {
    ledger.close();
  }
};
