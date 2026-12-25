import { Database } from 'bun:sqlite';
import { safeStringify } from '../../../protocol/serialization';
import { creditFacilityKey } from './policy';
import type { CreditRequest } from './proof';

/** What a decision reserves: the money it adds, and the whole facility it asks the bank for. */
export type CreditReservation = {
  approved: boolean;
  usd: bigint;
  facilityUsd: bigint;
  /** The day's sum that the decision was made with. */
  spentUsd: bigint;
  /** Global per-Hub day sum that the decision was made with (W1-35 F1). */
  hubSpentUsd?: bigint;
};

/** Officer-owned reservations are not financial state. Persist BEFORE sending:
 * an ambiguous command consumes its allowance; a restart never grants it twice.
 * SQLite serializes competing processes and fsyncs reservations and audit rows. */
export class CreditLedger {
  private db: Database;
  constructor(path: string) {
    this.db = new Database(path, { create: true });
    this.db.exec('PRAGMA busy_timeout = 5000; PRAGMA journal_mode=WAL; PRAGMA synchronous=FULL;');
    this.db.exec(`CREATE TABLE IF NOT EXISTS decisions (
      id INTEGER PRIMARY KEY, hub TEXT NOT NULL, borrower TEXT NOT NULL, day TEXT NOT NULL,
      nonce TEXT NOT NULL, usd TEXT NOT NULL, facility TEXT NOT NULL, facilityUsd TEXT NOT NULL,
      reserved INTEGER NOT NULL, evidence TEXT NOT NULL,
      UNIQUE(hub, borrower, day, nonce));
      CREATE TABLE IF NOT EXISTS audit (id INTEGER PRIMARY KEY, evidence TEXT NOT NULL);
      CREATE TABLE IF NOT EXISTS observations (
        hub TEXT NOT NULL, borrower TEXT NOT NULL, firstSeenAt INTEGER NOT NULL,
        PRIMARY KEY(hub, borrower));`);
  }
  /** Called only after a verified committed read. Peer timestamps never age a
   * borrower; the first officer observation survives restarts and competing writers. */
  observe(r: CreditRequest, now: number): number {
    if (!Number.isSafeInteger(now) || now < 0) throw new Error('INVALID_OFFICER_TIME');
    return this.db
      .transaction(() => {
        this.db
          .query('INSERT INTO observations(hub,borrower,firstSeenAt) VALUES(?,?,?) ON CONFLICT DO NOTHING')
          .run(r.hubEntityId, r.borrowerEntityId, now);
        const row = this.db
          .query<{ firstSeenAt: number }, [string, string]>(
            'SELECT firstSeenAt FROM observations WHERE hub=? AND borrower=?',
          )
          .get(r.hubEntityId, r.borrowerEntityId);
        if (!row) throw new Error('CREDIT_OBSERVATION_MISSING');
        return row.firstSeenAt;
      })
      .immediate();
  }
  spent(r: CreditRequest): bigint {
    const rows = this.db
      .query<{ usd: string }, [string, string, string]>(
        'SELECT usd FROM decisions WHERE hub=? AND borrower=? AND day=? AND reserved=1',
      )
      .all(r.hubEntityId, r.borrowerEntityId, r.day);
    return rows.reduce((sum, row) => sum + BigInt(row.usd), 0n);
  }
  hubSpent(r: CreditRequest): bigint {
    const rows = this.db
      .query<{ usd: string }, [string, string]>(
        'SELECT usd FROM decisions WHERE hub=? AND day=? AND reserved=1',
      )
      .all(r.hubEntityId, r.day);
    return rows.reduce((sum, row) => sum + BigInt(row.usd), 0n);
  }
  /** The largest facility reserved this day per asset and term. The bank may not have committed the last one yet. */
  facilities(r: CreditRequest): Map<string, bigint> {
    const rows = this.db
      .query<{ facility: string; facilityUsd: string }, [string, string, string]>(
        'SELECT facility, facilityUsd FROM decisions WHERE hub=? AND borrower=? AND day=? AND reserved=1',
      )
      .all(r.hubEntityId, r.borrowerEntityId, r.day);
    const largest = new Map<string, bigint>();
    for (const row of rows) {
      const usd = BigInt(row.facilityUsd);
      if (usd > (largest.get(row.facility) ?? 0n)) largest.set(row.facility, usd);
    }
    return largest;
  }
  record(r: CreditRequest, decision: CreditReservation, evidence: unknown): void {
    this.db
      .transaction(() => {
        const prior = this.db
          .query('SELECT id FROM decisions WHERE hub=? AND borrower=? AND day=? AND nonce=?')
          .get(r.hubEntityId, r.borrowerEntityId, r.day, r.nonce);
        if (prior) throw new Error('PROOF_REUSED');
        // Another process reserved since the decision was made, so its limits no longer hold.
        if (decision.approved && (
          this.spent(r) !== decision.spentUsd ||
          (decision.hubSpentUsd !== undefined && this.hubSpent(r) !== decision.hubSpentUsd)
        )) throw new Error('OFFICER_BUSY');
        this.db
          .query(
            'INSERT INTO decisions(hub,borrower,day,nonce,usd,facility,facilityUsd,reserved,evidence) VALUES(?,?,?,?,?,?,?,?,?)',
          )
          .run(
            r.hubEntityId,
            r.borrowerEntityId,
            r.day,
            r.nonce,
            decision.usd.toString(),
            creditFacilityKey(r),
            decision.facilityUsd.toString(),
            decision.approved ? 1 : 0,
            safeStringify(evidence),
          );
      })
      .immediate();
  }
  audit(evidence: unknown): void {
    this.db.query('INSERT INTO audit(evidence) VALUES(?)').run(safeStringify(evidence));
    console.log(safeStringify(evidence));
  }
  close(): void {
    this.db.close();
  }
}
