import { createHash } from 'node:crypto';
import type { BridgeConfig } from './bridge-config';
import { getAsset, atoms, units, type Asset } from './markets';
import { CustodyStore } from '../store';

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
  amount: string;
  direction: 'deposit' | 'withdrawal';
  status: 'confirming' | 'reserved' | 'sent' | 'finalized' | 'failed';
  txId: string;
  createdAt: number;
};
export type Deposit = Destination & {
  symbol: string;
  txId: string;
  index: number;
  amount: string;
  confirmations: number;
  finalized: boolean;
};
type Page = { cursor: number; networks: Record<string, string>; events: Deposit[] };
type Result = { id: string; status: 'sent' | 'finalized' | 'rejected' | 'pending'; txId?: string };
export interface Network {
  destination?(symbol: string, address: string): Promise<{ valid: boolean; address?: string; network?: string }>;
  address(owner: string, symbol: string): Promise<Route>;
  poll(cursor: number): Promise<Page>;
  submit(transfer: Transfer): Promise<Result>;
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
      signal: AbortSignal.timeout(5000),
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
  submit(transfer: Transfer) {
    return this.post<Result>('withdrawal', transfer);
  }
}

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
  const { id, symbol, direction, status, amount, createdAt, txId, address, memo } = t;
  return { id, symbol, direction, status, amount, createdAt, txId, address, memo };
}

export class Rails {
  private lastPoll = 0;
  private networks: Record<string, string> = {};

  networkName(asset: Asset) {
    const id = this.networks[asset.symbol];
    if (!id) return asset.network;
    if (id === 'bitcoin-regtest') return 'Bitcoin regtest';
    if (id.startsWith('solana-')) return 'Solana test · ' + id.slice(7, 15);
    return id;
  }

  private checkNetworks(networks: Record<string, string>) {
    const keys = [...this.config.enabled].sort();
    if (!networks || Object.keys(networks).length !== keys.length || !keys.every(k => Object.hasOwn(networks, k)))
      throw new Error('GATEWAY_ASSET_MISMATCH');
    const signature = JSON.stringify(keys.map(k => [k, field(networks[k])]));
    this.db.run("INSERT OR IGNORE INTO service_state(key,value) VALUES('native_networks',?)", [signature]);
    const row = this.db
      .query<{ value: string }, []>("SELECT value FROM service_state WHERE key='native_networks'")
      .get();
    if (row?.value !== signature) throw new Error('GATEWAY_NETWORK_CHANGED');
  }
  private pending = false;
  private readonly db;
  constructor(
    private readonly store: CustodyStore,
    private readonly config: BridgeConfig,
    private readonly network?: Network,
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
        amount TEXT NOT NULL, status TEXT NOT NULL, address TEXT NOT NULL, memo TEXT NOT NULL,
        txId TEXT NOT NULL, createdAt INTEGER NOT NULL, checked INTEGER NOT NULL DEFAULT 0
      );
      CREATE INDEX IF NOT EXISTS bridge_history ON bridge_transfers(owner,createdAt);
      CREATE INDEX IF NOT EXISTS bridge_pending ON bridge_transfers(checked) WHERE status IN ('reserved','sent');
    `);
  }

  available(asset: Asset) {
    return (
      asset.network === 'XLN' ||
      (this.config.enabled.includes(asset.symbol) &&
        (this.config.mode === 'simulation' ||
          (this.lastPoll > 0 && Date.now() >= this.lastPoll && Date.now() - this.lastPoll < 30_000)))
    );
  }
  private native(symbol: string) {
    const asset = getAsset(symbol);
    if (asset.network === 'XLN' || !this.config.enabled.includes(symbol)) throw new Error('NATIVE_NETWORK_DISABLED');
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
    if (!this.network || !this.available(this.native(symbol))) throw new Error('NATIVE_NETWORK_DISABLED');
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
    this.db.run('INSERT INTO bridge_addresses VALUES(?,?,?,?,?) ON CONFLICT(owner,symbol) DO NOTHING', [
      user,
      symbol,
      address,
      memo,
      confirmations,
    ]);
    return existing.get(user, symbol)!;
  }
  private get(id: string) {
    return this.db.query<Transfer, [string]>('SELECT * FROM bridge_transfers WHERE id=?').get(id);
  }
  private insert(t: Transfer) {
    this.db.run(
      'INSERT INTO bridge_transfers(id,owner,symbol,direction,amount,status,address,memo,txId,createdAt) VALUES(?,?,?,?,?,?,?,?,?,?)',
      [t.id, t.owner, t.symbol, t.direction, t.amount, t.status, t.address, t.memo, t.txId, t.createdAt],
    );
  }
  async withdraw(owner: string, input: Record<string, unknown>) {
    // Return a persisted result on retry even while the external node is offline.
    if (this.config.mode !== 'simulation' && !this.get('tr_' + requestId(owner, input['clientId']))) {
      await this.checkDestination(field(input['symbol']), field(input['address']));
    }
    return this.request(owner, 'withdrawal', input);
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
            prior.amount !== units(amount, asset) ||
            prior.symbol !== symbol ||
            prior.direction !== direction ||
            prior.address !== address ||
            prior.memo !== memo
          )
            throw new Error('TRANSFER_ID_CONFLICT');
          return visible(prior);
        }
        if (!this.available(asset)) throw new Error('NATIVE_NETWORK_DISABLED');
        // A quote or a network lookup may predate a newly allocated deposit address.
        if (!simulation) this.requireExternalAddress(symbol, address);
        const transfer: Transfer = {
          id,
          owner,
          direction,
          address,
          memo,
          symbol,
          amount: units(amount, asset),
          createdAt: Date.now(),
          status: simulation ? 'finalized' : 'reserved',
          txId: simulation ? 'sim_' + id : '',
        };
        this.store.moveAvailable(owner, asset.tokenId, direction === 'deposit' ? amount : -amount);
        this.insert(transfer);
        return visible(transfer);
      })
      .immediate();
  }

  private ingest(event: Deposit) {
    const asset = this.native(event.symbol);
    const txId = field(event.txId);
    const id = JSON.stringify([asset.symbol, txId, integer(event.index)]);
    const address = field(event.address),
      memo = field(event.memo, true);
    const route = this.db
      .query<{ owner: string; confirmations: number }, [string, string, string]>(
        'SELECT owner,confirmations FROM bridge_addresses WHERE symbol=? AND address=? AND memo=?',
      )
      .get(asset.symbol, address, memo);
    if (!route) throw new Error('DEPOSIT_ROUTE_MISSING');
    const value = atoms(event.amount, asset),
      amount = units(value, asset);
    const previous = this.get(id);
    const final = integer(event.confirmations) >= route.confirmations && event.finalized === true;
    if (previous) {
      if (previous.owner !== route.owner || previous.amount !== amount) throw new Error('DEPOSIT_CONFLICT');
      if (previous.status === 'finalized' || !final) return;
      this.db.run("UPDATE bridge_transfers SET status='finalized' WHERE id=?", [id]);
    } else {
      this.insert({
        id,
        owner: route.owner,
        symbol: asset.symbol,
        txId,
        address,
        memo,
        direction: 'deposit',
        amount,
        createdAt: Date.now(),
        status: final ? 'finalized' : 'confirming',
      });
    }
    if (final) this.store.moveAvailable(route.owner, asset.tokenId, value);
  }

  private settle(transfer: Transfer, result: Result) {
    if (result.id !== transfer.id) throw new Error('TRANSFER_ID_CONFLICT');
    const current = this.get(transfer.id);
    if (!current || !['reserved', 'sent'].includes(current.status) || result.status === 'pending') return;
    const asset = this.native(current.symbol);
    if (result.status === 'rejected') {
      // Rejected means the signer durably refused the request BEFORE broadcast.
      if (current.status !== 'reserved' || current.txId || result.txId) throw new Error('INCONSISTENT_REJECTION');
      this.store.moveAvailable(current.owner, asset.tokenId, atoms(current.amount, asset));
      this.db.run("UPDATE bridge_transfers SET status='failed' WHERE id=?", [current.id]);
    } else {
      const txId = field(result.txId);
      if (!['sent', 'finalized'].includes(result.status) || (current.txId && current.txId !== txId))
        throw new Error('INCONSISTENT_RECEIPT');
      this.db.run('UPDATE bridge_transfers SET status=?,txId=? WHERE id=?', [result.status, txId, current.id]);
    }
  }

  async sync() {
    if (!this.network || this.pending) return;
    this.pending = true;
    try {
      const key = 'native_deposits_cursor';
      const cursor = this.store.getStateNumber(key, 0);
      const page = await this.network.poll(cursor);
      if (
        !Array.isArray(page.events) ||
        page.events.length > 100 ||
        integer(page.cursor) < cursor ||
        (page.events.length > 0 && page.cursor === cursor)
      )
        throw new Error('INVALID_NETWORK_PAGE');
      this.db
        .transaction(() => {
          if (this.store.getStateNumber(key, 0) !== cursor) throw new Error('NETWORK_CURSOR_CHANGED');
          this.checkNetworks(page.networks);
          for (const event of page.events) this.ingest(event);
          this.store.setStateNumber(key, page.cursor);
        })
        .immediate();
      this.networks = page.networks;
      this.lastPoll = Date.now();
      this.store.setStateNumber('native_last_poll', this.lastPoll);
      const queue = this.db
        .query<Transfer, []>(
          "SELECT * FROM bridge_transfers WHERE status IN ('reserved','sent') ORDER BY checked,rowid LIMIT 16",
        )
        .all();
      for (const transfer of queue) {
        this.native(transfer.symbol);
        this.db.run('UPDATE bridge_transfers SET checked=? WHERE id=?', [Date.now(), transfer.id]);
        const result = await this.network.submit(transfer);
        this.db.transaction(() => this.settle(transfer, result)).immediate();
      }
    } catch (error) {
      this.lastPoll = 0;
      this.store.setStateNumber('native_last_poll', 0);
      throw error;
    } finally {
      this.pending = false;
    }
  }
}
