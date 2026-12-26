import { Database } from 'bun:sqlite';
import { depositFloor, initListing, requireWithdrawals } from './bridge/listing';
import { XLN_ASSETS } from './bridge/markets';
import { customerOf } from './identity/customer-tag';
import type { XlnDestination } from './login/xln-login-message';

type Destination = Omit<XlnDestination, 'owner'>;

export type SessionRecord = {
  token: string;
  entityId?: string;
  userId: string;
  createdAt: number;
  lastSeenAt: number;
};

export type BalanceRecord = {
  tokenId: number;
  amountMinor: bigint;
  updatedAt: number;
};

type DepositRecord = {
  rail: 'account' | 'r2r' | 'r2c';
  creditSeq: number | null;
  eventKey: string;
  userId: string | null;
  tokenId: number;
  amountMinor: bigint;
  description: string;
  fromEntityId: string;
  hashlock: string | null;
  frameHeight: number;
  createdAt: number;
  startedAtMs: number | null;
  /** False while the asset's deposits are paused or the amount is below its minimum. */
  credited: boolean;
};

type WithdrawalStatus = 'submitting' | 'sent' | 'finalized' | 'failed';

export type WithdrawalRecord = {
  id: string;
  userId: string;
  tokenId: number;
  amountMinor: bigint;
  requestedAmountMinor: bigint;
  feeMinor: bigint;
  targetEntityId: string;
  description: string;
  status: WithdrawalStatus;
  hashlock: string | null;
  routeJson: string | null;
  commandId: string;
  commandSequence: number | null;
  daemonError: string | null;
  createdAt: number;
  updatedAt: number;
  finalizedAt: number | null;
  frameHeight: number | null;
  startedAtMs: number | null;
};

export type ActivityRecord = ({ kind: 'deposit' } & DepositRecord) | ({ kind: 'withdrawal' } & WithdrawalRecord);

const toBigInt = (value: string | bigint | number): bigint => {
  if (typeof value === 'bigint') return value;
  if (typeof value === 'number') return BigInt(value);
  return BigInt(value);
};

const now = (): number => Date.now();

const DEFAULT_MAX_CUSTODY_SESSIONS = 100_000;
export const SESSION_SECONDS = 8 * 60 * 60;
const POSITIVE_INT_PATTERN = /^[1-9][0-9]*$/;

type CustodyStoreOptions = {
  maxSessions?: number;
  /** False opens an existing ledger only. In custody mode the orchestrator's claim alone creates the ledger. */
  create?: boolean;
  /** True blocks claiming tagged pending reserve rows until `reserve_cutover_j_height` is pinned. */
  requireReserveCutover?: boolean;
};

function readAvailable(db: Database, userId: string, tokenId: number) {
  const row = db
    .query<{ amount_minor: string }, [string, number]>(
      'SELECT amount_minor FROM balances WHERE user_id=? AND token_id=?',
    )
    .get(userId, tokenId);
  return BigInt(row?.amount_minor ?? '0');
}

function writeAvailable(db: Database, userId: string, tokenId: number, value: bigint, updatedAt: number) {
  if (!db.inTransaction || value < 0n) throw new Error('INVALID_BALANCE_WRITE');
  db.query(
    `
    INSERT INTO balances(user_id, token_id, amount_minor, updated_at) VALUES (?,?,?,?)
    ON CONFLICT(user_id,token_id) DO UPDATE SET amount_minor=excluded.amount_minor,updated_at=excluded.updated_at
  `,
  ).run(userId, tokenId, value.toString(), updatedAt);
}

export function moveAvailable(
  db: Database,
  userId: string,
  tokenId: number,
  delta: bigint,
  updatedAt = Date.now(),
  symbol?: string,
): void {
  const next = readAvailable(db, userId, tokenId) + delta;
  if (next < 0n) throw new Error(symbol ? 'Insufficient custody balance: ' + symbol : 'INSUFFICIENT_BALANCE');
  writeAvailable(db, userId, tokenId, next, updatedAt);
}

function xlnAsset(tokenId: number) {
  const asset = XLN_ASSETS.find(item => item.tokenId === tokenId);
  if (!asset) throw new Error('INVALID_XLN_ASSET');
  return asset;
}

/** Raised with every table change: an older ledger must be migrated on purpose, never opened as is. */
export const CUSTODY_SCHEMA_VERSION = 5;

export function parseReserveCutoverHeight(rawValue: string | null | undefined): number | null {
  if (rawValue === null || rawValue === undefined) return null;
  if (!POSITIVE_INT_PATTERN.test(rawValue)) {
    throw new Error(`CUSTODY_RESERVE_CUTOVER_INVALID:${rawValue}`);
  }
  const parsed = Number(rawValue);
  if (!Number.isSafeInteger(parsed) || parsed < 1) {
    throw new Error(`CUSTODY_RESERVE_CUTOVER_INVALID:${rawValue}`);
  }
  return parsed;
}

export function readUnassignedDeposits(db: Database): { id: string; reason: string; event: string; created: number }[] {
  return db
    .query<{ id: string; reason: string; event: string; created: number }, []>(
      `SELECT event_key AS id, 'DEPOSIT_OWNER_MISSING' AS reason, created_at AS created, json_object(
         'tokenId', token_id, 'amountMinor', amount_minor, 'description', description,
         'attributionHanko', attribution_hanko, 'fromEntityId', from_entity_id,
         'hashlock', hashlock, 'reserve', json(reserve_transfer)) AS event
       FROM deposits WHERE credited = 0 AND user_id IS NULL ORDER BY created_at, event_key`,
    )
    .all();
}

export class CustodyStore {
  readonly db: Database;
  private readonly maxSessions: number;
  private readonly depositListeners = new Map<string, Set<() => void>>();
  private readonly sessionLogoutListeners = new Map<string, Set<() => void>>();
  /** Sessions that ended because the same wallet signed in again, and when. Only an explanation, so never stored. */
  private readonly replacedSessions = new Map<string, number>();
  private readonly pendingDepositWakeUsers = new Set<string>();
  private depositWakeScheduled = false;
  readonly requireReserveCutover: boolean;

  constructor(dbPath: string, options: CustodyStoreOptions = {}) {
    this.maxSessions = options.maxSessions ?? DEFAULT_MAX_CUSTODY_SESSIONS;
    this.requireReserveCutover = options.requireReserveCutover === true;
    if (!Number.isSafeInteger(this.maxSessions) || this.maxSessions < 1) {
      throw new Error('CUSTODY_SESSION_CAPACITY_INVALID');
    }
    try {
      this.db = new Database(dbPath, options.create === false ? { readwrite: true, strict: true } : { create: true, strict: true });
    } catch (error) {
      if (options.create === false && (error as { code?: unknown }).code === 'SQLITE_CANTOPEN') {
        throw new Error(`CUSTODY_LEDGER_MISSING:path=${dbPath}: the orchestrator creates and pins the ledger`, { cause: error });
      }
      throw error;
    }
    this.db.exec('PRAGMA busy_timeout = 5000;');
    this.db.exec('PRAGMA journal_mode = WAL;');
    // Custody acknowledges money-state writes only after SQLite has requested
    // durable WAL sync; NORMAL can lose an acknowledged transaction on power loss.
    this.db.exec('PRAGMA synchronous = FULL;');
    this.initSchema();
  }

  /**
   * One transaction: of two processes that open a new ledger at once, the second waits and finds the whole schema,
   * never half of it. A ledger that already has the schema is not written, so opening it changes no byte of it.
   */
  private initSchema(): void {
    this.db.transaction(() => this.createSchema()).immediate();
  }

  private createSchema(): void {
    const version = this.db.query<{ user_version: number }, []>('PRAGMA user_version').get()!.user_version;
    const used = this.db.query("SELECT 1 FROM sqlite_master WHERE type = 'table' LIMIT 1").get();
    if (used && version !== CUSTODY_SCHEMA_VERSION) throw new Error(`CUSTODY_SCHEMA_CHANGED:${version}->${CUSTODY_SCHEMA_VERSION}`);
    this.db.exec(`
      CREATE TABLE IF NOT EXISTS wallet_owners (
        runtime_id TEXT PRIMARY KEY,
        user_id TEXT NOT NULL UNIQUE
      );

      CREATE TABLE IF NOT EXISTS sessions (
        token TEXT PRIMARY KEY,
        user_id TEXT NOT NULL UNIQUE,
        created_at INTEGER NOT NULL,
        last_seen_at INTEGER NOT NULL,
        entity_id TEXT
      );

      CREATE INDEX IF NOT EXISTS session_expiry ON sessions(created_at);

      CREATE TABLE IF NOT EXISTS destinations (
        user_id TEXT NOT NULL,
        network TEXT NOT NULL,
        address TEXT NOT NULL,
        memo TEXT NOT NULL,
        proof TEXT NOT NULL,
        PRIMARY KEY (user_id, network, address, memo)
      );

      CREATE TABLE IF NOT EXISTS balances (
        user_id TEXT NOT NULL,
        token_id INTEGER NOT NULL,
        amount_minor TEXT NOT NULL,
        updated_at INTEGER NOT NULL,
        PRIMARY KEY (user_id, token_id)
      );

      CREATE TABLE IF NOT EXISTS deposits (
        event_key TEXT PRIMARY KEY,
        user_id TEXT,
        token_id INTEGER NOT NULL,
        amount_minor TEXT NOT NULL,
        description TEXT NOT NULL,
        from_entity_id TEXT NOT NULL,
        hashlock TEXT,
        reserve_transfer TEXT,
        attribution_hanko TEXT,
        frame_height INTEGER NOT NULL,
        created_at INTEGER NOT NULL,
        started_at_ms INTEGER,
        credited INTEGER NOT NULL DEFAULT 0,
        credit_seq INTEGER,
        UNIQUE(user_id, credit_seq),
        CHECK ((hashlock IS NOT NULL) != (reserve_transfer IS NOT NULL)),
        CHECK (attribution_hanko IS NULL OR reserve_transfer IS NOT NULL)
      );
      -- A delayed tag or a listing change may credit an old payment after a newer one.
      CREATE TRIGGER IF NOT EXISTS deposit_sequence AFTER UPDATE OF credited ON deposits
      WHEN OLD.credited = 0 AND NEW.credited = 1
      BEGIN
        UPDATE deposits SET credit_seq =
          (SELECT coalesce(max(credit_seq), 0) + 1 FROM deposits WHERE user_id = NEW.user_id)
          WHERE event_key = NEW.event_key;
      END;
      CREATE INDEX IF NOT EXISTS deposits_by_time ON deposits(user_id, created_at, event_key);
      CREATE INDEX IF NOT EXISTS deposit_waiting
        ON deposits(token_id, length(amount_minor), amount_minor) WHERE credited = 0;
      CREATE INDEX IF NOT EXISTS deposits_unclaimed_tagged
        ON deposits(created_at, event_key) WHERE user_id IS NULL AND credited = 0 AND attribution_hanko IS NOT NULL AND reserve_transfer IS NOT NULL;

      CREATE TABLE IF NOT EXISTS withdrawals (
        id TEXT PRIMARY KEY,
        user_id TEXT NOT NULL,
        token_id INTEGER NOT NULL,
        amount_minor TEXT NOT NULL,
        requested_amount_minor TEXT NOT NULL DEFAULT '0',
        fee_minor TEXT NOT NULL DEFAULT '0',
        target_entity_id TEXT NOT NULL,
        description TEXT NOT NULL,
        status TEXT NOT NULL,
        hashlock TEXT,
        route_json TEXT,
        command_id TEXT,
        command_sequence INTEGER,
        daemon_error TEXT,
        created_at INTEGER NOT NULL,
        updated_at INTEGER NOT NULL,
        finalized_at INTEGER,
        frame_height INTEGER,
        started_at_ms INTEGER
      );

      -- The daemon runs one command per number, so at most one withdrawal that
      -- really started may hold it. A rejected one gives its number to the next.
      CREATE UNIQUE INDEX IF NOT EXISTS withdrawal_started_command
        ON withdrawals(command_sequence) WHERE hashlock IS NOT NULL AND command_sequence IS NOT NULL;
      CREATE INDEX IF NOT EXISTS withdrawal_command ON withdrawals(command_sequence);
      CREATE UNIQUE INDEX IF NOT EXISTS withdrawal_hashlock ON withdrawals(hashlock);
      CREATE INDEX IF NOT EXISTS withdrawals_by_time ON withdrawals(user_id, created_at);
      CREATE INDEX IF NOT EXISTS withdrawal_submitting
        ON withdrawals(command_sequence, created_at, id) WHERE status = 'submitting';

      CREATE TABLE IF NOT EXISTS service_state (
        key TEXT PRIMARY KEY,
        value TEXT NOT NULL
      );
    `);
    initListing(this.db);
    if (!used) this.db.exec(`PRAGMA user_version = ${CUSTODY_SCHEMA_VERSION}`);
  }

  close(): void {
    this.db.close();
  }

  bindMode(mode: 'simulation' | 'custody'): void {
    this.db
      .transaction(() => {
        const key = 'bridge_mode';
        const existing = this.db
          .query<{ value: string }, [string]>('SELECT value FROM service_state WHERE key=?')
          .get(key);
        if (existing) {
          if (existing.value !== mode) throw new Error('BRIDGE_DATABASE_MODE_MISMATCH');
          return;
        }
        if (
          mode === 'simulation' &&
          this.db
            .query(
              `
        SELECT 1 FROM balances UNION ALL SELECT 1 FROM deposits UNION ALL SELECT 1 FROM withdrawals
        UNION ALL SELECT 1 FROM sessions UNION ALL SELECT 1 FROM wallet_owners LIMIT 1
      `,
            )
            .get()
        )
          throw new Error('BRIDGE_DATABASE_NOT_EMPTY');
        this.db.run('INSERT INTO service_state(key,value) VALUES (?,?)', [key, mode]);
      })
      .immediate();
  }

  /** Ties this ledger to one outside identity for good. A wrong setting must stop the start, not skip deposits. */
  /**
   * The row must already be there: the service and the market maker never give a ledger its entity. With a
   * value, the row must hold exactly that value.
   */
  requireBound(key: string, value?: string): void {
    const bound = this.db.query<{ value: string }, [string]>('SELECT value FROM service_state WHERE key=?').get(key);
    if (!bound) throw new Error(`LEDGER_NOT_BOUND:${key}`);
    if (value !== undefined && bound.value !== value) throw new Error(`LEDGER_BOUND_ELSEWHERE:${key}`);
  }

  bind(key: string, value: string): void {
    this.db.run('INSERT OR IGNORE INTO service_state(key,value) VALUES (?,?)', [key, value]);
    const bound = this.db.query<{ value: string }, [string]>('SELECT value FROM service_state WHERE key=?').get(key);
    if (bound?.value !== value) throw new Error(`LEDGER_BOUND_ELSEWHERE:${key}`);
  }

  openWalletSession(runtimeId: string, token: string, entityId?: string): SessionRecord {
    if (!/^0x[0-9a-f]{40}$/.test(runtimeId)) throw new Error('INVALID_RUNTIME');
    let evictedTokens: string[] = [];
    const session = this.db
      .transaction(() => {
        const owner = this.db
          .query<{ user_id: string }, [string]>('SELECT user_id FROM wallet_owners WHERE runtime_id=?')
          .get(runtimeId);
        const userId = owner?.user_id ?? 'usr_' + crypto.randomUUID().replaceAll('-', '').slice(0, 20);
        if (!owner) {
          if (this.userExists(userId)) throw new Error('ACCOUNT_ALREADY_EXISTS');
          this.db.run('INSERT INTO wallet_owners(runtime_id,user_id) VALUES (?,?)', [runtimeId, userId]);
        }
        evictedTokens = this.db
          .query<{ token: string }, [string]>('DELETE FROM sessions WHERE user_id=? RETURNING token')
          .all(userId)
          .map(row => row.token);
        const created = this.createSession(token, userId);
        if (entityId) {
          this.db.run('UPDATE sessions SET entity_id=? WHERE token=?', [entityId, token]);
          created.entityId = entityId;
          this.approveDestination(userId, { network: 'XLN', address: entityId, memo: '' }, 'login');
        }
        return created;
      })
      .immediate();
    this.rememberReplaced(evictedTokens);
    this.notifySessionsDeleted(evictedTokens);
    return session;
  }

  /** `proof` is what the owner's wallet signed; the operator can show it in a dispute. */
  approveDestination(userId: string, { network, address, memo }: Destination, proof: string): void {
    this.db
      .query('INSERT OR IGNORE INTO destinations(user_id,network,address,memo,proof) VALUES (?,?,?,?,?)')
      .run(userId, network, address, memo, proof);
  }

  destinationApproved(userId: string, { network, address, memo }: Destination): boolean {
    return Boolean(
      this.db
        .query('SELECT 1 FROM destinations WHERE user_id=? AND network=? AND address=? AND memo=?')
        .get(userId, network, address, memo),
    );
  }

  runtimeId(userId: string): string | null {
    return (
      this.db
        .query<{ runtime_id: string }, [string]>('SELECT runtime_id FROM wallet_owners WHERE user_id=?')
        .get(userId)?.runtime_id ?? null
    );
  }

  onDepositCredited(userId: string, listener: () => void): () => void {
    let listeners = this.depositListeners.get(userId);
    if (!listeners) {
      listeners = new Set();
      this.depositListeners.set(userId, listeners);
    }
    listeners.add(listener);
    return () => {
      const current = this.depositListeners.get(userId);
      if (!current) return;
      current.delete(listener);
      if (current.size === 0) this.depositListeners.delete(userId);
    };
  }

  onSessionDeleted(token: string, listener: () => void): () => void {
    let listeners = this.sessionLogoutListeners.get(token);
    if (!listeners) {
      listeners = new Set();
      this.sessionLogoutListeners.set(token, listeners);
    }
    listeners.add(listener);
    return () => {
      const current = this.sessionLogoutListeners.get(token);
      if (!current) return;
      current.delete(listener);
      if (current.size === 0) this.sessionLogoutListeners.delete(token);
    };
  }

  private scheduleDepositWake(userId: string): void {
    this.pendingDepositWakeUsers.add(userId);
    if (this.depositWakeScheduled) return;
    this.depositWakeScheduled = true;
    queueMicrotask(() => {
      this.depositWakeScheduled = false;
      const users = [...this.pendingDepositWakeUsers];
      this.pendingDepositWakeUsers.clear();
      for (const user of users) {
        const listeners = this.depositListeners.get(user);
        if (!listeners) continue;
        for (const listener of [...listeners]) listener();
      }
    });
  }

  private notifySessionsDeleted(tokens: readonly string[]): void {
    for (const token of tokens) {
      const listeners = this.sessionLogoutListeners.get(token);
      if (!listeners) continue;
      for (const listener of [...listeners]) listener();
    }
  }

  private rememberReplaced(tokens: readonly string[]): void {
    const at = now();
    for (const token of tokens) this.replacedSessions.set(token, at);
    // The map keeps the order of the sign-ins. A replaced cookie lives no longer than its session would have.
    for (const [token, replacedAt] of this.replacedSessions) {
      if (replacedAt + SESSION_SECONDS * 1000 > at && this.replacedSessions.size <= this.maxSessions) break;
      this.replacedSessions.delete(token);
    }
  }

  sessionReplaced(token: string): boolean {
    return this.replacedSessions.has(token);
  }

  deleteSession(token: string): void {
    this.db.run('DELETE FROM sessions WHERE token=?', [token]);
    this.notifySessionsDeleted([token]);
  }

  moveAvailable(userId: string, tokenId: number, delta: bigint): void {
    moveAvailable(this.db, userId, tokenId, delta);
  }

  getSessionByToken(token: string): SessionRecord | null {
    const row = this.db
      .query<
        { token: string; entity_id: string | null; user_id: string; created_at: number; last_seen_at: number },
        [string]
      >('SELECT token, entity_id, user_id, created_at, last_seen_at FROM sessions WHERE token = ?1')
      .get(token);
    if (!row || row.created_at + SESSION_SECONDS * 1000 <= now()) return null;
    return {
      token: row.token,
      ...(row.entity_id ? { entityId: row.entity_id } : {}),
      userId: row.user_id,
      createdAt: row.created_at,
      lastSeenAt: row.last_seen_at,
    };
  }

  userExists(userId: string): boolean {
    const row = this.db
      .query<{ found: number }, [string]>(
        "SELECT 1 AS found FROM wallet_owners WHERE user_id = ?1 UNION ALL SELECT 1 FROM sessions WHERE user_id = ?1 UNION ALL SELECT 1 FROM service_state WHERE key='demo_merchant' AND value=?1 LIMIT 1",
      )
      .get(userId);
    return !!row?.found;
  }

  createSession(token: string, userId: string): SessionRecord {
    const createdAt = now();
    const countSessions = this.db.query<{ count: number }, []>('SELECT COUNT(*) AS count FROM sessions');
    const insertSession = this.db.query(
      'INSERT INTO sessions (token, user_id, created_at, last_seen_at) VALUES (?1, ?2, ?3, ?3)',
    );
    let expiredTokens: string[] = [];
    this.db.transaction(() => {
      // Login expiry only removes the short-lived row. wallet_owners and its ledger persist.
      expiredTokens = this.db
        .query<{ token: string }, [number]>('DELETE FROM sessions WHERE created_at <= ? RETURNING token')
        .all(createdAt - SESSION_SECONDS * 1000)
        .map(row => row.token);
      if ((countSessions.get()?.count ?? 0) >= this.maxSessions) {
        throw new Error('CUSTODY_SESSION_CAPACITY_REACHED');
      }
      insertSession.run(token, userId, createdAt);
      this.claimTaggedPendingInTxn(userId);
      this.creditWaitingInTxn();
    }).immediate();
    this.notifySessionsDeleted(expiredTokens);
    return { token, userId, createdAt, lastSeenAt: createdAt };
  }

  getBalances(userId: string): BalanceRecord[] {
    const rows = this.db
      .query<{ token_id: number; amount_minor: string; updated_at: number }, [string]>(
        'SELECT token_id, amount_minor, updated_at FROM balances WHERE user_id = ?1 ORDER BY token_id ASC',
      )
      .all(userId);
    return rows.map(row => ({
      tokenId: row.token_id,
      amountMinor: toBigInt(row.amount_minor),
      updatedAt: row.updated_at,
    }));
  }

  getBalanceAmount(userId: string, tokenId: number): bigint {
    return readAvailable(this.db, userId, tokenId);
  }

  getReserveCutoverHeight(): number | null {
    const row = this.db
      .query<{ value: string }, [string]>('SELECT value FROM service_state WHERE key = ?1')
      .get('reserve_cutover_j_height');
    return parseReserveCutoverHeight(row?.value);
  }

  private claimTaggedPendingInTxn(targetUserId?: string): number {
    const cutover = this.getReserveCutoverHeight();
    if (this.requireReserveCutover && cutover === null) return 0;
    const rows =
      cutover !== null
        ? this.db
            .query<{ event_key: string; description: string; token_id: number }, [number]>(
              `SELECT event_key, description, token_id FROM deposits
               WHERE user_id IS NULL AND credited = 0 AND attribution_hanko IS NOT NULL AND reserve_transfer IS NOT NULL
                 AND frame_height > ?
               ORDER BY created_at, event_key`,
            )
            .all(cutover)
        : this.db
            .query<{ event_key: string; description: string; token_id: number }, []>(
              `SELECT event_key, description, token_id FROM deposits
               WHERE user_id IS NULL AND credited = 0 AND attribution_hanko IS NOT NULL AND reserve_transfer IS NOT NULL
               ORDER BY created_at, event_key`,
            )
            .all();
    let claimed = 0;
    for (const row of rows) {
      if (!XLN_ASSETS.some(item => item.tokenId === row.token_id)) continue;
      const userId = customerOf(row.description);
      if (!userId) continue;
      if (targetUserId !== undefined && userId !== targetUserId) continue;
      if (!this.userExists(userId)) continue;
      const updated = this.db
        .query<{ token_id: number }, [string, string]>(
          'UPDATE deposits SET user_id = ? WHERE event_key = ? AND user_id IS NULL RETURNING token_id',
        )
        .get(userId, row.event_key);
      if (!updated) continue;
      xlnAsset(updated.token_id);
      claimed += 1;
    }
    return claimed;
  }

  private creditWaitingInTxn(): void {
    const cutover = this.getReserveCutoverHeight();
    const reserveClause =
      cutover !== null
        ? 'AND (reserve_transfer IS NULL OR frame_height > ?)'
        : this.requireReserveCutover
          ? 'AND reserve_transfer IS NULL'
          : '';
    const sql = `UPDATE deposits SET credited = 1 WHERE credited = 0 AND user_id IS NOT NULL AND token_id = ?
      AND (length(amount_minor), amount_minor) >= (?, ?)
      ${reserveClause}
      RETURNING user_id, amount_minor`;
    for (const asset of XLN_ASSETS) {
      const floor = depositFloor(this.db, asset)?.toString();
      if (floor === undefined) continue;
      const params: (number | string)[] = [asset.tokenId, floor.length, floor];
      if (cutover !== null) params.push(cutover);
      const open = this.db.query<{ user_id: string; amount_minor: string }, (number | string)[]>(sql).all(...params);
      for (const row of open) {
        this.moveAvailable(row.user_id, asset.tokenId, BigInt(row.amount_minor));
        this.scheduleDepositWake(row.user_id);
      }
    }
  }

  /** Claims pending verified-tag reserve deposits whose target user now exists, then credits ready deposits. */
  claimTaggedPendingDeposits(targetUserId?: string): number {
    return this.db
      .transaction(() => {
        const claimed = this.claimTaggedPendingInTxn(targetUserId);
        if (claimed > 0) this.creditWaitingInTxn();
        return claimed;
      })
      .immediate();
  }

  /**
   * Credits every owned deposit that its asset accepts right now. Called when one arrives, when an operator names
   * an owner, and after each journal page, so a deposit made during a pause follows as soon as the pause ends.
   */
  creditWaitingDeposits(): void {
    this.db
      .transaction(() => {
        this.claimTaggedPendingInTxn();
        this.creditWaitingInTxn();
      })
      .immediate();
  }

  /** XLN deposits whose reference names no known user. They wait for `assignDeposit`. */
  unassignedDeposits(): { id: string; reason: string; event: string; created: number }[] {
    return readUnassignedDeposits(this.db);
  }

  /** Operator decision. A deposit gets an owner once and is then credited by the same rules as any other. */
  assignDeposit(eventKey: string, userId: string): void {
    this.db
      .transaction(() => {
        if (!this.userExists(userId)) throw new Error('UNKNOWN_OWNER');
        const target = this.db
          .query<
            {
              reserve_transfer: string | null;
              frame_height: number | null;
              description: string;
              attribution_hanko: string | null;
            },
            [string]
          >(
            'SELECT reserve_transfer, frame_height, description, attribution_hanko FROM deposits WHERE event_key = ? AND user_id IS NULL',
          )
          .get(eventKey);
        if (!target) throw new Error('UNKNOWN_DEPOSIT');
        if (target.attribution_hanko !== null) {
          const taggedUserId = customerOf(target.description);
          if (!taggedUserId || taggedUserId !== userId) {
            throw new Error('CUSTODY_RESERVE_ALREADY_ASSIGNED');
          }
        }
        if (target.reserve_transfer !== null) {
          const cutover = this.getReserveCutoverHeight();
          if (
            (this.requireReserveCutover && cutover === null) ||
            (cutover !== null && (target.frame_height === null || target.frame_height <= cutover))
          ) {
            throw new Error('CUSTODY_RESERVE_BEFORE_CUTOVER');
          }
        }
        const row = this.db
          .query<{ token_id: number }, [string, string]>(
            'UPDATE deposits SET user_id = ? WHERE event_key = ? AND user_id IS NULL RETURNING token_id',
          )
          .get(userId, eventKey);
        if (!row) throw new Error('UNKNOWN_DEPOSIT');
        xlnAsset(row.token_id);
        this.creditWaitingDeposits();
      })
      .immediate();
  }

  private setBalanceAmount(userId: string, tokenId: number, amountMinor: bigint, updatedAt: number): void {
    writeAvailable(this.db, userId, tokenId, amountMinor, updatedAt);
  }

  creditDeposit(params: {
    eventKey: string;
    userId: string | null;
    tokenId: number;
    amountMinor: bigint;
    description: string;
    fromEntityId: string;
    hashlock: string;
    frameHeight: number;
    createdAt: number;
    startedAtMs?: number | null;
  }): { inserted: boolean; credited: boolean } {
    const insertDeposit = this.db.query(`
      INSERT INTO deposits (
        event_key, user_id, token_id, amount_minor, description, from_entity_id, hashlock, frame_height, created_at, started_at_ms
      ) VALUES (?1, ?2, ?3, ?4, ?5, ?6, ?7, ?8, ?9, ?10)
      ON CONFLICT(event_key) DO NOTHING
    `);

    const txn = this.db.transaction((input: typeof params) => {
      const result = insertDeposit.run(
        input.eventKey,
        input.userId && this.userExists(input.userId) ? input.userId : null,
        input.tokenId,
        input.amountMinor.toString(),
        input.description,
        input.fromEntityId,
        input.hashlock,
        input.frameHeight,
        input.createdAt,
        input.startedAtMs ?? null,
      );
      const inserted = Number(result.changes) > 0;
      if (!inserted) {
        const existing = this.db
          .query<
            {
              token_id: number;
              amount_minor: string;
              description: string;
              from_entity_id: string;
              hashlock: string;
              frame_height: number;
              created_at: number;
              started_at_ms: number | null;
            },
            [string]
          >(
            `
          SELECT token_id, amount_minor, description, from_entity_id,
                 hashlock, frame_height, created_at, started_at_ms
          FROM deposits WHERE event_key = ?1
        `,
          )
          .get(input.eventKey);
        // The owner is this ledger's decision, possibly an operator's. All other fields are the daemon's facts.
        const exactReplay =
          existing !== null &&
          existing.token_id === input.tokenId &&
          existing.amount_minor === input.amountMinor.toString() &&
          existing.description === input.description &&
          existing.from_entity_id === input.fromEntityId &&
          existing.hashlock === input.hashlock &&
          existing.frame_height === input.frameHeight &&
          existing.created_at === input.createdAt &&
          existing.started_at_ms === (input.startedAtMs ?? null);
        if (!exactReplay) throw new Error(`CUSTODY_DEPOSIT_EVENT_CONFLICT:${input.eventKey}`);
        return { inserted: false, credited: false };
      }
      this.creditWaitingDeposits();
      const { credited } = this.db
        .query<{ credited: number }, [string]>('SELECT credited FROM deposits WHERE event_key = ?')
        .get(input.eventKey)!;
      return { inserted: true, credited: credited === 1 };
    });

    return txn.immediate(params);
  }

  reserveWithdrawal(params: {
    id: string;
    userId: string;
    tokenId: number;
    amountMinor: bigint;
    requestedAmountMinor: bigint;
    feeMinor: bigint;
    targetEntityId: string;
    description: string;
    routeJson: string;
    commandId: string;
    createdAt: number;
    startedAtMs?: number | null;
  }): WithdrawalRecord {
    const txn = this.db.transaction((input: typeof params) => {
      if (
        input.requestedAmountMinor <= 0n ||
        input.feeMinor < 0n ||
        input.amountMinor !== input.requestedAmountMinor + input.feeMinor
      ) {
        throw new Error('CUSTODY_WITHDRAWAL_AMOUNT_INVARIANT_VIOLATION');
      }
      if (!this.destinationApproved(input.userId, { network: 'XLN', address: input.targetEntityId, memo: '' }))
        throw new Error('WITHDRAWAL_ADDRESS_NOT_APPROVED');
      requireWithdrawals(this.db, xlnAsset(input.tokenId));
      const current = this.getBalanceAmount(input.userId, input.tokenId);
      if (current < input.amountMinor) {
        throw new Error('Insufficient custody balance');
      }
      this.setBalanceAmount(input.userId, input.tokenId, current - input.amountMinor, input.createdAt);
      this.db
        .query(
          `
          INSERT INTO withdrawals (
            id, user_id, token_id, amount_minor, requested_amount_minor, fee_minor, target_entity_id, description, status,
            hashlock, route_json, command_id, command_sequence, daemon_error, created_at, updated_at, finalized_at,
            frame_height, started_at_ms
          ) VALUES (?1, ?2, ?3, ?4, ?5, ?6, ?7, ?8, 'submitting', NULL, ?9, ?10, NULL, NULL, ?11, ?11, NULL, NULL, ?12)
        `,
        )
        .run(
          input.id,
          input.userId,
          input.tokenId,
          input.amountMinor.toString(),
          input.requestedAmountMinor.toString(),
          input.feeMinor.toString(),
          input.targetEntityId,
          input.description,
          input.routeJson,
          input.commandId,
          input.createdAt,
          input.startedAtMs ?? null,
        );
      return this.getWithdrawalById(input.id);
    });

    const withdrawal = txn.immediate(params);
    if (!withdrawal) {
      throw new Error('Failed to create withdrawal');
    }
    return withdrawal;
  }

  getWithdrawalForSubmission(id: string): WithdrawalRecord | null {
    const withdrawal = this.getWithdrawalById(id);
    if (!withdrawal) throw new Error('WITHDRAWAL_MISSING');
    if (withdrawal.status !== 'submitting') return null;
    // A pause holds back what was never sent. A prepared command may already have run, so it is followed to its end.
    if (withdrawal.commandSequence === null) requireWithdrawals(this.db, xlnAsset(withdrawal.tokenId));
    // Until the previous command is observed, the daemon can still advertise
    // its sequence as next. Only its original intent may retry in that window.
    // A `failed` withdrawal with `hashlock IS NULL` intentionally may share its
    // `command_sequence` with a replacement (tested in withdrawal-sequence.test.ts):
    // the partial unique index guarantees at most one acquires a `hashlock`.
    const prepared = this.db
      .query<{ id: string }, []>(
        `SELECT id FROM withdrawals WHERE status = 'submitting' AND command_sequence IS NOT NULL
         ORDER BY command_sequence LIMIT 1`,
      )
      .get();
    if (prepared && prepared.id !== id) throw new Error('CUSTODY_WITHDRAWAL_PREPARED_PENDING');
    return withdrawal;
  }

  setWithdrawalCommandSequence(id: string, commandId: string, commandSequence: number): WithdrawalRecord {
    if (!Number.isSafeInteger(commandSequence) || commandSequence <= 0) {
      throw new Error(`CUSTODY_WITHDRAWAL_COMMAND_SEQUENCE_INVALID:${String(commandSequence)}`);
    }
    // Recheck under a SQLite write lock after the async daemon handshake.
    return this.db
      .transaction(() => {
        const withdrawal = this.getWithdrawalForSubmission(id);
        if (!withdrawal) throw new Error(`CUSTODY_WITHDRAWAL_NOT_SUBMITTING:${id}`);
        if (withdrawal.commandId !== commandId) throw new Error(`CUSTODY_WITHDRAWAL_COMMAND_ID_CONFLICT:${id}`);
        if (withdrawal.commandSequence === commandSequence) return withdrawal;
        if (
          withdrawal.commandSequence !== null ||
          this.db
            .query(
              // A rejected command never ran, and the daemon offers its number again.
              `SELECT 1 FROM withdrawals WHERE command_sequence > ?1
             OR (command_sequence = ?1 AND NOT (status = 'failed' AND hashlock IS NULL)) LIMIT 1`,
            )
            .get(commandSequence)
        ) {
          throw new Error(`CUSTODY_WITHDRAWAL_COMMAND_SEQUENCE_CONFLICT:${id}`);
        }
        this.db
          .query('UPDATE withdrawals SET command_sequence = ?, updated_at = ? WHERE id = ?')
          .run(commandSequence, now(), id);
        const updated = this.getWithdrawalById(id);
        if (!updated || updated.commandSequence !== commandSequence) {
          throw new Error(`CUSTODY_WITHDRAWAL_COMMAND_SEQUENCE_WRITE_FAILED:${id}`);
        }
        return updated;
      })
      .immediate();
  }

  listSubmittingWithdrawals(): WithdrawalRecord[] {
    const rows = this.db
      .query<{ id: string }, []>(
        `SELECT id FROM withdrawals WHERE status = 'submitting'
         ORDER BY command_sequence ASC NULLS LAST, created_at ASC, id ASC`,
      )
      .all();
    return rows.map(row => {
      const withdrawal = this.getWithdrawalById(row.id);
      if (!withdrawal) throw new Error(`CUSTODY_WITHDRAWAL_DISAPPEARED:${row.id}`);
      return withdrawal;
    });
  }

  markWithdrawalSent(params: {
    id: string;
    hashlock: string;
    routeJson: string;
    updatedAt: number;
  }): WithdrawalRecord | null {
    const txn = this.db.transaction((input: typeof params) => {
      const current = this.getWithdrawalById(input.id);
      if (!current) return null;
      const hashlock = input.hashlock.toLowerCase();
      if (current.status === 'sent' || current.status === 'finalized') {
        if (current.hashlock?.toLowerCase() !== hashlock || current.routeJson !== input.routeJson) {
          throw new Error(`CUSTODY_WITHDRAWAL_SENT_REPLAY_CONFLICT:${input.id}`);
        }
        return current;
      }
      // Set aside for review with its funds still reserved: the payment did start.
      const unresolved = publicWithdrawalStatus(current) === 'review';
      if (current.status !== 'submitting' && !unresolved) {
        throw new Error(`CUSTODY_WITHDRAWAL_TERMINAL_CONFLICT:${input.id}:${current.status}->sent`);
      }
      const updated = this.db
        .query(
          `UPDATE withdrawals
           SET status = 'sent', hashlock = ?2, route_json = ?3, updated_at = ?4, daemon_error = NULL, finalized_at = NULL,
               frame_height = NULL
           WHERE id = ?1 AND hashlock IS NULL`,
        )
        .run(input.id, hashlock, input.routeJson, input.updatedAt);
      if (Number(updated.changes) !== 1) {
        throw new Error(`CUSTODY_WITHDRAWAL_SENT_WRITE_CONFLICT:${input.id}`);
      }
      const sent = this.getWithdrawalById(input.id);
      if (!sent || sent.status !== 'sent' || sent.hashlock?.toLowerCase() !== hashlock) {
        throw new Error(`CUSTODY_WITHDRAWAL_SENT_WRITE_FAILED:${input.id}`);
      }
      return sent;
    });
    return txn.immediate(params);
  }

  /** The route may cost less than the approved maximum. What was not spent goes back to the user. */
  settleWithdrawalDebit(id: string, spent: bigint): void {
    this.db
      .transaction(() => {
        const { userId, tokenId, amountMinor, requestedAmountMinor } = this.getWithdrawalById(id)!;
        if (spent > amountMinor || spent < requestedAmountMinor) throw new Error(`CUSTODY_WITHDRAWAL_DEBIT:${id}`);
        if (spent === amountMinor) return;
        moveAvailable(this.db, userId, tokenId, amountMinor - spent);
        this.db.run('UPDATE withdrawals SET amount_minor = ?, fee_minor = ? WHERE id = ?', [
          spent.toString(),
          (spent - requestedAmountMinor).toString(),
          id,
        ]);
      })
      .immediate();
  }

  failWithdrawalById(params: {
    id: string;
    error: string;
    updatedAt: number;
    restoreBalance: boolean;
  }): WithdrawalRecord | null {
    const txn = this.db.transaction((input: typeof params) => {
      const withdrawal = this.getWithdrawalById(input.id);
      if (!withdrawal) return null;
      if (withdrawal.status === 'failed') return withdrawal;
      if (withdrawal.status !== 'submitting') {
        throw new Error(`CUSTODY_WITHDRAWAL_TERMINAL_CONFLICT:${input.id}:${withdrawal.status}->failed`);
      }
      // The sequence is persisted immediately before network I/O. Once it
      // exists, a lost response cannot prove whether the daemon committed the
      // payment, so an automatic refund could pay both the user and recipient.
      if (input.restoreBalance && withdrawal.commandSequence !== null) {
        throw new Error(`CUSTODY_WITHDRAWAL_PREPARED_REFUND_FORBIDDEN:${input.id}`);
      }
      if (input.restoreBalance) {
        const current = this.getBalanceAmount(withdrawal.userId, withdrawal.tokenId);
        this.setBalanceAmount(withdrawal.userId, withdrawal.tokenId, current + withdrawal.amountMinor, input.updatedAt);
      }
      const updated = this.db
        .query(
          `UPDATE withdrawals
           SET status = 'failed', daemon_error = ?2, updated_at = ?3, finalized_at = ?3
           WHERE id = ?1 AND status = 'submitting'`,
        )
        .run(input.id, input.error, input.updatedAt);
      if (Number(updated.changes) !== 1) {
        throw new Error(`CUSTODY_WITHDRAWAL_FAILED_WRITE_CONFLICT:${input.id}`);
      }
      const failed = this.getWithdrawalById(input.id);
      if (!failed || failed.status !== 'failed') {
        throw new Error(`CUSTODY_WITHDRAWAL_FAILED_WRITE_FAILED:${input.id}`);
      }
      return failed;
    });
    return txn.immediate(params);
  }

  /** Withdrawals whose command number is used up without a sign of their payment, and no answer about it yet. */
  listUnansweredWithdrawals(): { id: string; description: string }[] {
    return this.db
      .query<{ id: string; description: string }, []>(
        `SELECT id, description FROM withdrawals WHERE status = 'failed' AND hashlock IS NULL
          AND command_sequence IS NOT NULL AND frame_height IS NULL`,
      )
      .all();
  }

  /** The daemon no longer held this payment at `height`. It started by then, as the journal will show, or never will. */
  markWithdrawalAbsent(id: string, height: number): void {
    this.db.run(
      `UPDATE withdrawals SET frame_height = ?, updated_at = ?
        WHERE id = ? AND status = 'failed' AND hashlock IS NULL AND command_sequence IS NOT NULL`,
      [height, now(), id],
    );
  }

  /** Returns the whole debit of payments absent at a height the journal has now reached without seeing them start. */
  refundAbsentWithdrawals(through: number): void {
    this.db
      .transaction(() => {
        const absent = this.db
          .query<{ id: string }, [number]>(
            `SELECT id FROM withdrawals WHERE status = 'failed' AND hashlock IS NULL
              AND command_sequence IS NOT NULL AND frame_height <= ?`,
          )
          .all(through);
        for (const { id } of absent) {
          const withdrawal = this.getWithdrawalById(id)!;
          moveAvailable(this.db, withdrawal.userId, withdrawal.tokenId, withdrawal.amountMinor);
          this.db.run('UPDATE withdrawals SET command_sequence = NULL, updated_at = ? WHERE id = ?', [now(), id]);
        }
      })
      .immediate();
  }

  finalizeWithdrawalByHashlock(params: { hashlock: string; frameHeight: number; updatedAt: number }): void {
    this.db
      .transaction(() => {
        const withdrawal = this.getWithdrawalByHashlock(params.hashlock);
        if (!withdrawal || withdrawal.status === 'finalized') return;
        if (withdrawal.status !== 'sent') {
          throw new Error(`CUSTODY_WITHDRAWAL_TERMINAL_CONFLICT:${withdrawal.id}:${withdrawal.status}->finalized`);
        }
        this.db.run(
          "UPDATE withdrawals SET status = 'finalized', frame_height = ?, updated_at = ?, finalized_at = ? WHERE id = ?",
          [params.frameHeight, params.updatedAt, params.updatedAt, withdrawal.id],
        );
      })
      .immediate();
  }

  failWithdrawalByHashlock(params: {
    hashlock: string;
    error: string;
    frameHeight: number;
    updatedAt: number;
  }): WithdrawalRecord | null {
    const txn = this.db.transaction((input: typeof params) => {
      const withdrawal = this.getWithdrawalByHashlock(input.hashlock);
      if (!withdrawal) return null;
      if (withdrawal.status === 'failed') return withdrawal;
      if (withdrawal.status === 'finalized') {
        throw new Error(`CUSTODY_WITHDRAWAL_TERMINAL_CONFLICT:${withdrawal.id}:finalized->failed`);
      }
      const current = this.getBalanceAmount(withdrawal.userId, withdrawal.tokenId);
      this.setBalanceAmount(withdrawal.userId, withdrawal.tokenId, current + withdrawal.amountMinor, input.updatedAt);
      const updated = this.db
        .query(
          `UPDATE withdrawals
           SET status = 'failed', daemon_error = ?2, frame_height = ?3, updated_at = ?4, finalized_at = ?4
           WHERE hashlock = ?1 AND status IN ('submitting', 'sent')`,
        )
        .run(input.hashlock, input.error, input.frameHeight, input.updatedAt);
      if (Number(updated.changes) !== 1) {
        throw new Error(`CUSTODY_WITHDRAWAL_FAILED_WRITE_CONFLICT:${withdrawal.id}`);
      }
      const failed = this.getWithdrawalByHashlock(input.hashlock);
      if (!failed || failed.status !== 'failed') {
        throw new Error(`CUSTODY_WITHDRAWAL_FAILED_WRITE_FAILED:${withdrawal.id}`);
      }
      return failed;
    });
    return txn.immediate(params);
  }

  getWithdrawalById(id: string): WithdrawalRecord | null {
    const row = this.db
      .query<
        {
          id: string;
          user_id: string;
          token_id: number;
          amount_minor: string;
          requested_amount_minor: string;
          fee_minor: string;
          target_entity_id: string;
          description: string;
          status: WithdrawalStatus;
          hashlock: string | null;
          route_json: string | null;
          command_id: string | null;
          command_sequence: number | null;
          daemon_error: string | null;
          created_at: number;
          updated_at: number;
          finalized_at: number | null;
          frame_height: number | null;
          started_at_ms: number | null;
        },
        [string]
      >(
        `SELECT id, user_id, token_id, amount_minor, requested_amount_minor, fee_minor, target_entity_id, description, status, hashlock,
                route_json, command_id, command_sequence, daemon_error, created_at, updated_at, finalized_at, frame_height, started_at_ms
         FROM withdrawals WHERE id = ?1`,
      )
      .get(id);
    if (!row) return null;
    return {
      id: row.id,
      userId: row.user_id,
      tokenId: row.token_id,
      amountMinor: toBigInt(row.amount_minor),
      requestedAmountMinor: toBigInt(row.requested_amount_minor),
      feeMinor: toBigInt(row.fee_minor),
      targetEntityId: row.target_entity_id,
      description: row.description,
      status: row.status,
      hashlock: row.hashlock,
      routeJson: row.route_json,
      commandId: row.command_id || `custody:${row.id}`,
      commandSequence: row.command_sequence,
      daemonError: row.daemon_error,
      createdAt: row.created_at,
      updatedAt: row.updated_at,
      finalizedAt: row.finalized_at,
      frameHeight: row.frame_height,
      startedAtMs: row.started_at_ms,
    };
  }

  getWithdrawalByHashlock(hashlock: string): WithdrawalRecord | null {
    const row = this.db
      .query<{ id: string }, [string]>('SELECT id FROM withdrawals WHERE hashlock = ?1 LIMIT 1')
      .get(hashlock);
    return row ? this.getWithdrawalById(row.id) : null;
  }

  private deposits(userId: string, limit: number, after?: number) {
    return this.db
      .query<
        {
          rail: DepositRecord['rail'];
          credit_seq: number | null;
          event_key: string;
          user_id: string | null;
          token_id: number;
          amount_minor: string;
          description: string;
          from_entity_id: string;
          hashlock: string | null;
          frame_height: number;
          created_at: number;
          started_at_ms: number | null;
          credited: number;
        },
        [string, number, number | null]
      >(
        `SELECT event_key, user_id, token_id, amount_minor, description, from_entity_id, hashlock, frame_height, created_at, started_at_ms, credited, credit_seq,
           CASE WHEN hashlock IS NOT NULL THEN 'account' ELSE json_extract(reserve_transfer, '$.kind') END AS rail
         FROM deposits WHERE user_id = ?1 ${
           after === undefined
             ? 'AND ?3 IS NULL ORDER BY created_at DESC, event_key DESC LIMIT ?2'
             : 'AND credit_seq > ?3 ORDER BY credit_seq LIMIT ?2'
         }`,
      )
      .all(userId, limit, after ?? null)
      .map(row => ({
        kind: 'deposit' as const,
        rail: row.rail,
        creditSeq: row.credit_seq,
        eventKey: row.event_key,
        userId: row.user_id,
        tokenId: row.token_id,
        amountMinor: toBigInt(row.amount_minor),
        description: row.description,
        fromEntityId: row.from_entity_id,
        hashlock: row.hashlock,
        frameHeight: row.frame_height,
        createdAt: row.created_at,
        startedAtMs: row.started_at_ms,
        credited: row.credited === 1,
      }));
  }

  maxCreditSeq(userId: string): number {
    return this.db
      .query<{ seq: number }, [string]>(
        'SELECT coalesce(max(credit_seq), 0) AS seq FROM deposits WHERE user_id = ?',
      )
      .get(userId)!.seq;
  }

  incoming(userId: string, after: number) {
    if (!Number.isSafeInteger(after) || after < 0) throw new Error('INVALID_DEPOSIT_CURSOR');
    return this.deposits(userId, 64, after);
  }

  getRecentActivity(userId: string, limit = 20): ActivityRecord[] {
    const withdrawalRows = this.db
      .query<
        {
          id: string;
          user_id: string;
          token_id: number;
          amount_minor: string;
          requested_amount_minor: string;
          fee_minor: string;
          target_entity_id: string;
          description: string;
          status: WithdrawalStatus;
          hashlock: string | null;
          route_json: string | null;
          command_id: string | null;
          command_sequence: number | null;
          daemon_error: string | null;
          created_at: number;
          updated_at: number;
          finalized_at: number | null;
          frame_height: number | null;
          started_at_ms: number | null;
        },
        [string, number]
      >(
        `SELECT id, user_id, token_id, amount_minor, requested_amount_minor, fee_minor, target_entity_id, description, status, hashlock,
                route_json, command_id, command_sequence, daemon_error, created_at, updated_at, finalized_at, frame_height, started_at_ms
         FROM withdrawals WHERE user_id = ?1 ORDER BY created_at DESC LIMIT ?2`,
      )
      .all(userId, limit);

    const activity: ActivityRecord[] = [
      ...this.deposits(userId, limit),
      ...withdrawalRows.map(row => ({
        kind: 'withdrawal' as const,
        id: row.id,
        userId: row.user_id,
        tokenId: row.token_id,
        amountMinor: toBigInt(row.amount_minor),
        requestedAmountMinor: toBigInt(row.requested_amount_minor),
        feeMinor: toBigInt(row.fee_minor),
        targetEntityId: row.target_entity_id,
        description: row.description,
        status: row.status,
        hashlock: row.hashlock,
        routeJson: row.route_json,
        commandId: row.command_id || `custody:${row.id}`,
        commandSequence: row.command_sequence,
        daemonError: row.daemon_error,
        createdAt: row.created_at,
        updatedAt: row.updated_at,
        finalizedAt: row.finalized_at,
        frameHeight: row.frame_height,
        startedAtMs: row.started_at_ms,
      })),
    ];

    return activity
      .sort((left, right) => {
        const leftTs = left.kind === 'deposit' ? left.createdAt : left.updatedAt;
        const rightTs = right.kind === 'deposit' ? right.createdAt : right.updatedAt;
        return rightTs - leftTs;
      })
      .slice(0, limit);
  }

  getStateNumber(key: string, defaultValue = 0): number {
    const row = this.db.query<{ value: string }, [string]>('SELECT value FROM service_state WHERE key = ?1').get(key);
    if (!row) return defaultValue;
    const raw = row.value.trim();
    const parsed = /^\d+$/.test(raw) ? Number(raw) : Number.NaN;
    if (!Number.isSafeInteger(parsed) || parsed < 0) {
      throw new Error(`CUSTODY_STATE_NUMBER_CORRUPT:${key}`);
    }
    return parsed;
  }

  setStateNumber(key: string, value: number): void {
    this.db
      .query(
        `
        INSERT INTO service_state (key, value)
        VALUES (?1, ?2)
        ON CONFLICT(key)
        DO UPDATE SET value = excluded.value
      `,
      )
      .run(key, String(value));
  }
}

export function publicWithdrawalStatus(w: WithdrawalRecord) {
  return w.status === 'failed' && !w.hashlock && w.commandSequence !== null ? 'review' : w.status;
}
