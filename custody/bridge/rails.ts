import { createHash } from 'node:crypto';
import type { BridgeConfig } from './bridge-config';
import { FEE_ACCOUNT } from '../exchange/exchange-model';
import { depositFloor, Listing } from './listing';
import { ASSETS, getAsset, atoms, atomsOrZero, units, type Asset } from './markets';
import type { Database } from 'bun:sqlite';
import { CustodyStore, readUnassignedDeposits } from '../store';

export function readUnmatched(db: Database): { id: string; reason: string; event: string; created: number }[] {
  return db
    .query<{ id: string; reason: string; event: string; created: number }, []>(
      'SELECT id,reason,event,created FROM bridge_unmatched ORDER BY created',
    )
    .all()
    .concat(readUnassignedDeposits(db));
}

const DAY = 86_400_000;
const FRESH = 30_000;

export function requestId(user: string, key: unknown) {
  if (typeof key !== 'string' || !/^[\w.-]{8,96}$/.test(key)) throw new Error('INVALID_CLIENT_ID');
  return createHash('sha256')
    .update(JSON.stringify([user, key]))
    .digest('hex')
    .slice(0, 32);
}

type Destination = { address: string; memo: string };
type Route = Destination & { confirmations: number };
type Transfer = Destination & {
  id: string;
  owner: string;
  symbol: string;
  /** What the recipient gets. A withdrawal debits this amount plus the fee. */
  amount: string;
  fee: string;
  direction: 'deposit' | 'withdrawal';
  /** A `held` deposit is final on its network but not credited: paused or below the minimum. */
  status: 'confirming' | 'held' | 'reserved' | 'sent' | 'finalized' | 'failed';
  txId: string;
  createdAt: number;
};
export type Deposit = Destination & {
  /** Who held this address and memo when the payment was made, by the gateway that hands them out. Empty: nobody. */
  owner: string;
  symbol: string;
  txId: string;
  index: number;
  amount: string;
  confirmations: number;
  finalized: boolean;
};
/** `offline` names the assets whose node cannot be trusted right now. The others keep working. */
export type Page = { cursor: number; networks: Record<string, string>; offline: string[]; events: Deposit[] };
type Result = { id: string; status: 'sent' | 'finalized' | 'rejected' | 'failed' | 'pending'; txId?: string };
export interface Network {
  destination?(symbol: string, address: string): Promise<{ valid: boolean; address?: string; network?: string }>;
  address(owner: string, symbol: string): Promise<Route>;
  poll(cursor: number): Promise<Page>;
  /** `release:false` only asks about an earlier payment. The signer must not broadcast a new one. */
  submit(transfer: Transfer & { release: boolean }): Promise<Result>;
}

// The signing service owns network-specific validation, finality and an idempotent
// payment outbox. Only the local operator can configure this Unix domain socket.
export class SocketNetwork implements Network {
  constructor(private readonly path: string) {}
  private async post<T>(method: string, data: object): Promise<T> {
    const response = await fetch('http://localhost/v1/' + method, {
      unix: this.path,
      method: 'POST',
      body: JSON.stringify(data),
      redirect: 'error',
      headers: { 'content-type': 'application/json' },
      // Longer than the gateway's own node (8 s) and approver (3 s) timeouts, so that its real answer arrives.
      signal: AbortSignal.timeout(12_000),
    });
    if (!response.ok) throw new Error('NETWORK_UNAVAILABLE');
    return (await response.json()) as T;
  }
  destination(symbol: string, address: string) {
    return this.post<{ valid: boolean; address?: string; network?: string }>('destination', { symbol, address });
  }
  address(owner: string, symbol: string) {
    return this.post<Route>('address', { owner, symbol });
  }
  poll(cursor: number) {
    return this.post<Page>('deposits', { cursor, limit: 100 });
  }
  submit(transfer: Transfer & { release: boolean }) {
    return this.post<Result>('withdrawal', transfer);
  }
}

// The gateway or the signer contradicted an earlier fact. Retrying cannot fix
// that, so the asset stops until an operator has looked at it.
class Contradiction extends Error {}
// A real payment that belongs to nobody yet, such as a wrong memo. Anyone can
// cause it, so it must never stop the network.
class Unmatched extends Error {}
const SWITCHED_OFF = 'NATIVE_NETWORK_DISABLED';

const reasonOf = (error: unknown) => (error instanceof Error ? error.message : 'NETWORK_FAILURE');
function field(value: unknown, optional = false): string {
  if (optional && (value === undefined || value === '')) return '';
  if (typeof value !== 'string' || !/^[!-~]{1,220}$/.test(value)) throw new Error('INVALID_NETWORK_REFERENCE');
  return value;
}
function integer(value: number) {
  if (!Number.isSafeInteger(value) || value < 0) throw new Error('INVALID_NETWORK_POSITION');
  return value;
}
function visible(t: Transfer) {
  const { id, symbol, direction, status, amount, fee, createdAt, txId, address, memo } = t;
  return { id, symbol, direction, status, amount, fee, createdAt, txId, address, memo };
}

export class Rails {
  /** Last time each asset's own node was healthy. One dead node never stops the other assets. */
  private readonly seen = new Map<string, number>();
  private networks: Record<string, string> = {};

  /** The simulated networks of our testnet say so in their id, for example `xlntest-btc`. */
  testNetwork(asset: Asset) {
    const id = this.networks[asset.symbol];
    return id?.startsWith('xlntest-') ? id : undefined;
  }

  networkName(asset: Asset) {
    const id = this.networks[asset.symbol];
    if (!id) return asset.network;
    if (this.testNetwork(asset)) return asset.name + ' test network';
    if (id === 'bitcoin-regtest') return 'Bitcoin regtest';
    if (id.startsWith('solana-')) return 'Solana test · ' + id.slice(7, 15);
    return id;
  }

  private checkNetworks(networks: Record<string, string>) {
    // The gateway may serve more. An asset switched off here waits without stopping the others.
    const keys = [...this.config.enabled].sort();
    if (!networks || !keys.every(k => Object.hasOwn(networks, k))) throw new Error('GATEWAY_ASSET_MISMATCH');
    // Each asset is bound to its chain once. A new asset may join later; none may move.
    for (const symbol of keys) this.store.bind('native_network:' + symbol, field(networks[symbol]));
  }
  private pending = false;
  private readonly db;
  constructor(
    private readonly store: CustodyStore,
    private readonly config: BridgeConfig,
    private readonly network?: Network,
    readonly listing = new Listing(store.db, config.mode === 'simulation'),
  ) {
    this.db = store.db;
    store.bindMode(config.mode);
    if (config.mode === 'simulation' && network) throw new Error('SIMULATION_MUST_BE_ISOLATED');
    this.db.exec(`
      CREATE TABLE IF NOT EXISTS bridge_addresses(
        owner TEXT NOT NULL, symbol TEXT NOT NULL, address TEXT NOT NULL, memo TEXT NOT NULL, confirmations INTEGER NOT NULL,
        PRIMARY KEY(owner,symbol), UNIQUE(symbol,address,memo)
      );
      CREATE TABLE IF NOT EXISTS bridge_transfers(
        id TEXT PRIMARY KEY, owner TEXT NOT NULL, symbol TEXT NOT NULL, direction TEXT NOT NULL,
        amount TEXT NOT NULL, fee TEXT NOT NULL, status TEXT NOT NULL, address TEXT NOT NULL, memo TEXT NOT NULL,
        txId TEXT NOT NULL, createdAt INTEGER NOT NULL, checked INTEGER NOT NULL DEFAULT 0,
        issue TEXT NOT NULL DEFAULT ''
      );
      CREATE INDEX IF NOT EXISTS bridge_history ON bridge_transfers(owner,createdAt);
      CREATE INDEX IF NOT EXISTS bridge_pending ON bridge_transfers(checked) WHERE status IN ('reserved','sent');
      CREATE INDEX IF NOT EXISTS bridge_held_amount ON bridge_transfers(symbol,instr(amount||'.','.'),amount) WHERE status='held';
      CREATE TABLE IF NOT EXISTS bridge_unmatched(
        id TEXT PRIMARY KEY, symbol TEXT NOT NULL, address TEXT NOT NULL, memo TEXT NOT NULL,
        reason TEXT NOT NULL, event TEXT NOT NULL, created INTEGER NOT NULL
      );
    `);
  }

  /** Listed here at all. Says nothing about whether its node answers right now. */
  enabled(asset: Asset) {
    return asset.network === 'XLN' || this.config.enabled.includes(asset.symbol);
  }

  available(asset: Asset) {
    if (!this.enabled(asset)) return false;
    if (asset.network === 'XLN' || this.config.mode === 'simulation') return true;
    const age = Date.now() - (this.seen.get(asset.symbol) ?? 0);
    return age >= 0 && age < FRESH;
  }
  private native(symbol: string) {
    const asset = getAsset(symbol);
    if (asset.network === 'XLN' || !this.enabled(asset)) throw new Error(SWITCHED_OFF);
    return asset;
  }
  private requireExternalAddress(symbol: string, address: string) {
    const owned = this.db.query('SELECT 1 FROM bridge_addresses WHERE symbol=? AND address=? LIMIT 1');
    if (owned.get(symbol, address)) throw new Error('INVALID_DESTINATION');
  }
  async checkDestination(symbol: string, address: string) {
    const asset = this.native(symbol);
    if (!this.network?.destination || !this.available(asset)) throw new Error('NATIVE_NETWORK_DISABLED');
    this.requireExternalAddress(symbol, field(address));
    const result = await this.network.destination(symbol, address);
    if (result.valid !== true || result.address !== address) throw new Error('INVALID_DESTINATION');
    if (!this.available(asset) || !result.network || result.network !== this.networks[symbol])
      throw new Error('NATIVE_NETWORK_CHANGED');
    return this.networkName(asset);
  }
  list(user: string) {
    return this.db
      .query<Transfer, [string]>(
        'SELECT * FROM bridge_transfers WHERE owner=? ORDER BY createdAt DESC,rowid DESC LIMIT 100',
      )
      .all(user)
      .map(visible);
  }
  async address(user: string, symbol: string): Promise<Route> {
    const asset = this.native(symbol);
    if (!this.network || !this.available(asset)) throw new Error('NATIVE_NETWORK_DISABLED');
    if (depositFloor(this.db, asset) === null) throw new Error('DEPOSITS_PAUSED');
    const existing = this.db.query<Route, [string, string]>(
      'SELECT address,memo,confirmations FROM bridge_addresses WHERE owner=? AND symbol=?',
    );
    const found = existing.get(user, symbol);
    if (found) return found;
    const route = await this.network.address(user, symbol);
    const address = field(route.address),
      memo = field(route.memo, true),
      confirmations = integer(route.confirmations);
    if (!confirmations) throw new Error('INVALID_FINALITY');
    this.db
      .transaction(() => {
        this.db.run('INSERT INTO bridge_addresses VALUES(?,?,?,?,?) ON CONFLICT(owner,symbol) DO NOTHING', [
          user,
          symbol,
          address,
          memo,
          confirmations,
        ]);
        this.matchEarlier(symbol, address, memo);
      })
      .immediate();
    return existing.get(user, symbol)!;
  }

  /** A crash between the gateway assigning a route and this commit leaves its first deposits unmatched. */
  private matchEarlier(symbol: string, address: string, memo: string) {
    const rows = this.db
      .query<{ event: string }, [string, string, string]>(
        'DELETE FROM bridge_unmatched WHERE symbol=? AND address=? AND memo=? RETURNING event',
      )
      .all(symbol, address, memo);
    for (const { event } of rows) this.accept(JSON.parse(event) as Deposit);
  }
  /** Deposits that arrived while their asset was switched off here. */
  private matchReturned() {
    const rows = this.db
      .query<{ event: string }, [string, string]>(
        'DELETE FROM bridge_unmatched WHERE reason=? AND symbol IN (SELECT value FROM json_each(?)) RETURNING event',
      )
      .all(SWITCHED_OFF, JSON.stringify(this.config.enabled));
    for (const { event } of rows) this.accept(JSON.parse(event) as Deposit);
  }
  private get(id: string) {
    return this.db.query<Transfer, [string]>('SELECT * FROM bridge_transfers WHERE id=?').get(id);
  }
  private insert(t: Transfer) {
    this.db.run(
      'INSERT INTO bridge_transfers(id,owner,symbol,direction,amount,fee,status,address,memo,txId,createdAt) VALUES(?,?,?,?,?,?,?,?,?,?,?)',
      [t.id, t.owner, t.symbol, t.direction, t.amount, t.fee, t.status, t.address, t.memo, t.txId, t.createdAt],
    );
  }
  private debit(t: Transfer) {
    const asset = getAsset(t.symbol);
    return atoms(t.amount, asset) + atomsOrZero(t.fee, asset);
  }
  private spentToday(owner: string, asset: Asset) {
    return this.db
      .query<Transfer, [string, string, number]>(
        "SELECT * FROM bridge_transfers WHERE owner=? AND symbol=? AND createdAt>? AND direction='withdrawal' AND status<>'failed'",
      )
      .all(owner, asset.symbol, Date.now() - DAY)
      .reduce((sum, row) => sum + this.debit(row), 0n);
  }
  /** Moves the debit out of custody: the recipient's part leaves, the fee stays with the exchange. */
  private collectFee(t: Transfer) {
    const asset = getAsset(t.symbol);
    const fee = atomsOrZero(t.fee, asset);
    if (fee) this.store.moveAvailable(FEE_ACCOUNT, asset.tokenId, fee);
  }
  async withdraw(owner: string, input: Record<string, unknown>) {
    // Return a persisted result on retry even while the external node is offline.
    if (this.config.mode !== 'simulation' && !this.get('tr_' + requestId(owner, input['clientId']))) {
      await this.checkDestination(field(input['symbol']), field(input['address']));
    }
    return this.request(owner, 'withdrawal', input);
  }
  /** The exact fee and net amount that `request` will accept right now. */
  quote(owner: string, asset: Asset, gross: bigint) {
    return this.listing.withdrawal(asset, gross, this.spentToday(owner, asset));
  }
  request(owner: string, direction: Transfer['direction'], input: Record<string, unknown>) {
    const simulation = this.config.mode === 'simulation';
    if (!simulation && direction === 'deposit') throw new Error('SIMULATION_DISABLED');
    const symbol = String(input['symbol']);
    const asset = simulation ? getAsset(symbol) : this.native(symbol);
    const amount = atoms(input['amount'], asset);
    const id = 'tr_' + requestId(owner, input['clientId']);
    const address = direction === 'withdrawal' ? field(input['address']) : 'test:deposit';
    const memo = field(input['memo'], true);
    if (simulation && !/^test:[\w.-]{1,80}$/.test(address)) throw new Error('TEST_DESTINATION_REQUIRED');
    if (!simulation && address.startsWith('test:')) throw new Error('INVALID_DESTINATION');
    return this.db
      .transaction(() => {
        const prior = this.get(id);
        if (prior) {
          if (
            prior.owner !== owner ||
            this.debit(prior) !== amount ||
            prior.symbol !== symbol ||
            prior.direction !== direction ||
            prior.address !== address ||
            prior.memo !== memo
          )
            throw new Error('TRANSFER_ID_CONFLICT');
          return visible(prior);
        }
        if (!this.available(asset)) throw new Error('NATIVE_NETWORK_DISABLED');
        if (direction === 'withdrawal' && !this.store.destinationApproved(owner, { network: symbol, address, memo }))
          throw new Error('WITHDRAWAL_ADDRESS_NOT_APPROVED');
        // A quote or a network lookup may predate a newly allocated deposit address.
        if (!simulation) this.requireExternalAddress(symbol, address);
        const { fee, net } = direction === 'deposit' ? { fee: 0n, net: amount } : this.quote(owner, asset, amount);
        // The user approved one exact fee. A changed fee needs a new review.
        if (direction === 'withdrawal' && input['fee'] !== units(fee, asset))
          throw new Error('FEE_CHANGED_REVIEW_AGAIN');
        const transfer: Transfer = {
          id,
          owner,
          direction,
          address,
          memo,
          symbol,
          amount: units(net, asset),
          fee: units(fee, asset),
          createdAt: Date.now(),
          status: simulation ? 'finalized' : 'reserved',
          txId: simulation ? 'sim_' + id : '',
        };
        this.store.moveAvailable(owner, asset.tokenId, direction === 'deposit' ? amount : -amount);
        this.insert(transfer);
        if (simulation) this.collectFee(transfer);
        return visible(transfer);
      })
      .immediate();
  }

  /** Stores one network event. A deposit becomes spendable only in `creditHeld`. */
  private ingest(event: Deposit, owner?: string) {
    const asset = getAsset(event.symbol);
    if (asset.network === 'XLN' || !this.enabled(asset)) throw new Unmatched(SWITCHED_OFF);
    const txId = field(event.txId);
    const id = JSON.stringify([asset.symbol, txId, integer(event.index)]);
    const address = field(event.address);
    // The payer writes the memo and picks the amount. Any text is valid here: it only fails to match a route.
    const memo = String(event.memo ?? '');
    if (/^0(\.0+)?$/.test(event.amount)) return;
    const amount = units(atoms(event.amount, asset), asset);
    const confirmations = integer(event.confirmations);
    const route = this.db
      .query<{ owner: string; confirmations: number }, [string, string, string]>(
        'SELECT owner,confirmations FROM bridge_addresses WHERE symbol=? AND address=? AND memo=?',
      )
      .get(asset.symbol, address, memo);
    const user = owner ?? route?.owner;
    if (!user) throw new Unmatched('DEPOSIT_ROUTE_MISSING');
    // A route given out after the payment proves nothing: the money belongs to whoever sent it.
    if (owner === undefined && event.owner !== user) throw new Unmatched('DEPOSIT_BEFORE_ROUTE');
    // `assign` has already checked the finality of a payment whose owner an operator names.
    const final =
      event.finalized === true && (owner !== undefined || confirmations >= (route?.confirmations ?? Infinity));
    const previous = this.get(id);
    if (!previous) {
      const status = final ? 'held' : 'confirming';
      const transfer = { id, owner: user, symbol: asset.symbol, txId, address, memo, amount, fee: '0' };
      return this.insert({ ...transfer, direction: 'deposit', createdAt: Date.now(), status });
    }
    if (previous.owner !== user || previous.amount !== amount) throw new Contradiction('DEPOSIT_CONFLICT');
    if (previous.status === 'confirming' && final)
      this.db.run("UPDATE bridge_transfers SET status='held' WHERE id=?", [id]);
  }

  /** One bad event must never block the cursor: the deposits behind it belong to other users. */
  private accept(event: Deposit) {
    try {
      this.ingest(event);
    } catch (error) {
      const { symbol, txId, index, address, memo } = event ?? {};
      const raw = JSON.stringify(event ?? null);
      const id = JSON.stringify([symbol, txId, index]);
      this.db.run(
        `INSERT INTO bridge_unmatched VALUES(?,?,?,?,?,?,?)
          ON CONFLICT(id) DO UPDATE SET reason=excluded.reason,event=excluded.event`,
        [id, String(symbol), String(address), String(memo ?? ''), reasonOf(error), raw, Date.now()],
      );
      if (!(error instanceof Unmatched)) this.pause(String(symbol), id + ' ' + reasonOf(error));
    }
  }

  /** Stops both directions of one asset after a contradiction. Trading and other assets continue. */
  private pause(symbol: string, note: string) {
    const asset = ASSETS.find(item => item.symbol === symbol);
    if (!asset) return;
    const { deposits, withdrawals } = this.listing.asset(asset);
    if (deposits || withdrawals)
      this.listing.change(symbol, { deposits: false, withdrawals: false }, { actor: 'rails', note });
  }

  /**
   * Credits final deposits of open assets. What is below the minimum is neither read nor written, so dust costs nothing
   * and holds back no later deposit. Amounts are plain decimals: with the point at the same place the text orders them.
   * An asset whose gateway is in doubt, for example after a chain reorganization, credits nothing until it is healthy.
   */
  private creditHeld(offline: readonly string[]) {
    for (const symbol of this.config.enabled.filter(name => !offline.includes(name))) {
      const asset = this.native(symbol);
      const floor = depositFloor(this.db, asset);
      if (floor === null) continue;
      const least = units(floor, asset);
      const rows = this.db
        .query<{ owner: string; amount: string }, [string, string, string]>(
          `UPDATE bridge_transfers SET status='finalized' WHERE status='held' AND symbol=?
            AND (instr(amount||'.','.'),amount) >= (instr(?||'.','.'),?) RETURNING owner,amount`,
        )
        .all(symbol, least, least);
      for (const row of rows) this.store.moveAvailable(row.owner, asset.tokenId, atoms(row.amount, asset));
    }
  }

  /** Payments of both rails that wait for an operator to name their owner. */
  unmatched() {
    return readUnmatched(this.db);
  }

  /** How much waits for an operator, on both rails: the numbers his alarm watches. */
  waiting() {
    return this.db
      .query<{ unassignedReceipts: number; heldDeposits: number; withdrawalsInReview: number }, []>(
        `SELECT
          (SELECT COUNT(*) FROM bridge_unmatched)
            + (SELECT COUNT(*) FROM deposits WHERE credited=0 AND user_id IS NULL) AS unassignedReceipts,
          (SELECT COUNT(*) FROM bridge_transfers WHERE status='held')
            + (SELECT COUNT(*) FROM deposits WHERE credited=0 AND user_id IS NOT NULL) AS heldDeposits,
          (SELECT COUNT(*) FROM withdrawals WHERE status='failed' AND hashlock IS NULL
            AND command_sequence IS NOT NULL) AS withdrawalsInReview`,
      )
      .get()!;
  }

  /** Operator decision for a final payment without an owner, for example a missing memo or reference. */
  assign(id: string, owner: string) {
    // A native id is a JSON list. Every other id names a deposit of the XLN journal.
    if (!id.startsWith('[')) return this.store.assignDeposit(id, owner);
    if (!this.store.userExists(owner)) throw new Error('UNKNOWN_OWNER');
    return this.db
      .transaction(() => {
        const row = this.db
          .query<{ event: string }, [string]>('DELETE FROM bridge_unmatched WHERE id=? RETURNING event')
          .get(id);
        if (!row) throw new Error('UNKNOWN_DEPOSIT');
        const event = JSON.parse(row.event) as Deposit;
        // The operator names an unknown payer. He cannot overrule the gateway, shorten finality or credit a payment
        // to a foreign address.
        if (event.owner && event.owner !== owner) throw new Error('DEPOSIT_HAS_OWNER');
        const { required } = this.db
          .query<{ required: number | null }, [string, string]>(
            'SELECT MAX(confirmations) AS required FROM bridge_addresses WHERE symbol=? AND address=?',
          )
          .get(event.symbol, event.address)!;
        if (required === null) throw new Error('DEPOSIT_ADDRESS_UNKNOWN');
        if (event.finalized !== true || event.confirmations < required) throw new Error('DEPOSIT_NOT_FINAL');
        this.ingest(event, owner);
      })
      .immediate();
  }

  private settle(transfer: Transfer, result: Result) {
    if (result.id !== transfer.id) throw new Contradiction('TRANSFER_ID_CONFLICT');
    const current = this.get(transfer.id);
    if (!current || !['reserved', 'sent'].includes(current.status) || result.status === 'pending') return;
    const asset = this.native(current.symbol);
    if (result.status === 'rejected' || result.status === 'failed') {
      // Rejected: the signer durably refused BEFORE broadcast. Failed: it broadcast this transaction and has
      // proof that it can never execute any more. Nothing else may release a reservation.
      const refused = result.status === 'rejected' && current.status === 'reserved' && !current.txId && !result.txId;
      const dead = result.status === 'failed' && field(result.txId) === (current.txId || result.txId);
      if (!refused && !dead) throw new Contradiction('INCONSISTENT_REJECTION');
      this.store.moveAvailable(current.owner, asset.tokenId, this.debit(current));
      this.db.run("UPDATE bridge_transfers SET status='failed',txId=? WHERE id=?", [result.txId ?? '', current.id]);
    } else {
      const txId = field(result.txId);
      if (!['sent', 'finalized'].includes(result.status) || (current.txId && current.txId !== txId))
        throw new Contradiction('INCONSISTENT_RECEIPT');
      this.db.run("UPDATE bridge_transfers SET status=?,txId=?,issue='' WHERE id=?", [result.status, txId, current.id]);
      if (result.status === 'finalized') this.collectFee(current);
    }
  }

  /** One withdrawal. Its failure is recorded on its own row and never reaches another transfer. */
  private async push(network: Network, transfer: Transfer) {
    this.db.run('UPDATE bridge_transfers SET checked=? WHERE id=?', [Date.now(), transfer.id]);
    try {
      const release = this.listing.asset(getAsset(transfer.symbol)).withdrawals;
      const result = await network.submit({ ...transfer, release });
      this.db.transaction(() => this.settle(transfer, result)).immediate();
    } catch (error) {
      this.db.run('UPDATE bridge_transfers SET issue=? WHERE id=?', [reasonOf(error), transfer.id]);
      if (error instanceof Contradiction) this.pause(transfer.symbol, transfer.id + ' ' + error.message);
    }
  }

  /** A paused asset still asks about every payment that may have left, because a reply can be lost. */
  private payable() {
    const online = this.config.enabled.map(getAsset).filter(asset => this.available(asset));
    const releasing = online.filter(asset => this.listing.asset(asset).withdrawals);
    const names = (assets: Asset[]) => JSON.stringify(assets.map(asset => asset.symbol));
    return this.db
      .query<Transfer, [string, string]>(
        `SELECT * FROM bridge_transfers WHERE status IN ('reserved','sent') AND symbol IN
          (SELECT value FROM json_each(CASE WHEN checked THEN ? ELSE ? END)) ORDER BY checked,rowid LIMIT 16`,
      )
      .all(names(online), names(releasing));
  }

  private checkPage(page: Page, cursor: number) {
    if (
      !Array.isArray(page.events) ||
      page.events.length > 100 ||
      !Array.isArray(page.offline) ||
      integer(page.cursor) < cursor ||
      (page.events.length > 0 && page.cursor === cursor)
    )
      throw new Error('INVALID_NETWORK_PAGE');
  }

  private record(page: Page, cursor: number) {
    const key = 'native_deposits_cursor';
    this.db
      .transaction(() => {
        if (this.store.getStateNumber(key, 0) !== cursor) throw new Error('NETWORK_CURSOR_CHANGED');
        this.checkNetworks(page.networks);
        this.matchReturned();
        for (const event of page.events) this.accept(event);
        this.creditHeld(page.offline);
        this.store.setStateNumber(key, page.cursor);
        this.store.setStateNumber('native_last_poll', Date.now());
      })
      .immediate();
  }

  async sync() {
    if (!this.network || this.pending) return;
    this.pending = true;
    try {
      const cursor = this.store.getStateNumber('native_deposits_cursor', 0);
      const page = await this.network.poll(cursor);
      try {
        this.checkPage(page, cursor);
        this.record(page, cursor);
      } catch (error) {
        // The gateway answered, but not as the one this ledger belongs to.
        this.seen.clear();
        throw error;
      }
      this.networks = page.networks;
      // An asset reported offline stops now. The freshness window only bridges a missing page.
      for (const symbol of this.config.enabled)
        if (page.offline.includes(symbol)) this.seen.delete(symbol);
        else this.seen.set(symbol, Date.now());
      await Promise.all(this.payable().map(transfer => this.push(this.network!, transfer)));
    } finally {
      this.pending = false;
    }
  }
}
