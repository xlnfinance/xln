import { Database } from 'bun:sqlite';
import { getAsset, atoms, units } from '../bridge/markets';
import type { Deposit, Page } from '../bridge/rails';
import { base58, chain, field, hash, object, position, type Chain } from './rpc';
import type { Checkpoint, Receipt, Scanner } from './scanners';

/** `since` is the newest block or slot when the owner got this address. An older payment is not the owner's. */
type Route = Checkpoint & { symbol: Chain; address: string; owner: string; since: number };
type Assignment = { address: string; memo: string; confirmations: number };
type JournalRow = { serial: number; event: string };
type Intent = {
  id: string;
  symbol: Chain;
  network: string;
  owner: string;
  direction: 'withdrawal';
  address: string;
  memo: string;
  amount: string;
};
/** `release:false` asks only about an earlier payment: the approver must not broadcast a new one. */
export type Approve = (intent: Intent, release: boolean) => Promise<unknown>;
export type Nodes = Partial<Record<Chain, { scanner: Scanner; pool: string[] }>>;
const owner = (value: unknown) => field(value, /^[\w.-]{1,96}$/);
const networks: Chain[] = ['BTC', 'SOL'];
/** Raised with every table change. Deposits published in an older format are never read as new ones. */
const SCHEMA_VERSION = 1;
const reason = (error: unknown) => (error instanceof Error ? error.message : 'UNKNOWN_FAILURE');

export class NodeGateway {
  /** Last complete scan of each network. One dead node never hides the deposits of another. */
  private readonly healthy = new Map<Chain, number>();
  private readonly checkedPools = new Set<Chain>();
  private readonly active = new Set<string>();
  constructor(
    private readonly db: Database,
    private readonly nodes: Nodes,
    private readonly approve: Approve,
  ) {
    const version = db.query<{ user_version: number }, []>('PRAGMA user_version').get()!.user_version;
    const used = db.query("SELECT 1 FROM sqlite_master WHERE type='table' LIMIT 1").get();
    if (used && version !== SCHEMA_VERSION) throw Error(`GATEWAY_SCHEMA_CHANGED:${version}->${SCHEMA_VERSION}`);
    db.exec(`
      PRAGMA journal_mode=WAL;
      PRAGMA synchronous=FULL;
      PRAGMA busy_timeout=5000;
      CREATE TABLE IF NOT EXISTS identity(symbol TEXT PRIMARY KEY, network TEXT NOT NULL);
      CREATE TABLE IF NOT EXISTS routes(
        symbol TEXT, address TEXT, owner TEXT, height INTEGER, anchor TEXT, ceiling INTEGER, before TEXT, since INTEGER,
        PRIMARY KEY(symbol,address), UNIQUE(symbol,owner)
      );
      CREATE TABLE IF NOT EXISTS journal(
        serial INTEGER PRIMARY KEY AUTOINCREMENT, symbol TEXT, tx TEXT, idx INTEGER, event TEXT NOT NULL,
        UNIQUE(symbol,tx,idx)
      );
      CREATE TABLE IF NOT EXISTS outbox(id TEXT PRIMARY KEY, intent TEXT NOT NULL, receipt TEXT);
      PRAGMA user_version=${SCHEMA_VERSION};
    `);
    const enabled = networks.filter(symbol => nodes[symbol]);
    if (!enabled.length) throw Error('NETWORKS_REQUIRED');
    // Each asset is bound to its chain once. A new asset may join later; none may move.
    for (const symbol of enabled) {
      const { network } = nodes[symbol]!.scanner;
      db.run('INSERT OR IGNORE INTO identity VALUES(?,?)', [symbol, network]);
      const bound = db.query<{ network: string }, [string]>('SELECT network FROM identity WHERE symbol=?').get(symbol);
      if (bound?.network !== network) throw Error('NETWORKS_CHANGED');
    }
    for (const route of this.routes()) {
      const node = this.nodes[route.symbol];
      if (node && !node.pool.includes(route.address)) throw Error('ASSIGNED_ADDRESS_REMOVED');
    }
  }

  private routes(): Route[] {
    return this.db.query<Route, []>('SELECT * FROM routes ORDER BY rowid').all();
  }

  private scanner(symbol: Chain) {
    const node = this.nodes[symbol];
    if (!node) throw Error('NETWORK_DISABLED');
    return node.scanner;
  }

  private online(symbol: Chain) {
    return Date.now() - (this.healthy.get(symbol) ?? 0) <= 25_000;
  }
  private ready(symbol: Chain) {
    if (!this.online(symbol)) throw Error('NODE_OFFLINE');
  }

  /** Our own deposit address. Paying it would only move coins between our pockets. */
  private ours(symbol: Chain, address: string) {
    return (
      this.nodes[symbol]!.pool.includes(address) ||
      this.db.query('SELECT 1 FROM routes WHERE symbol=? AND address=?').get(symbol, address) !== null
    );
  }

  private async checkPool(symbol: Chain, scanner: Scanner, pool: string[]) {
    if (this.checkedPools.has(symbol)) return;
    if (!pool.length || new Set(pool).size !== pool.length) throw Error('INVALID_POOL');
    for (const address of pool) await scanner.validate(address);
    this.checkedPools.add(symbol);
  }

  async address(user: string, symbol: Chain): Promise<Assignment> {
    this.ready(symbol);
    const scanner = this.scanner(symbol);
    const assigned = () =>
      this.db
        .query<{ address: string }, [string, string]>('SELECT address FROM routes WHERE symbol=? AND owner=?')
        .get(symbol, user)?.address;
    const route = (address: string) => ({ address, memo: '', confirmations: scanner.confirmations });
    const found = assigned();
    if (found) return route(found);
    const start = await scanner.head();
    const since = await scanner.tip();
    return this.db
      .transaction(() => {
        const prior = assigned();
        if (prior) return route(prior);
        const used = new Set(
          this.routes()
            .filter(item => item.symbol === symbol)
            .map(item => item.address),
        );
        const address = this.nodes[symbol]!.pool.find(item => !used.has(item));
        if (!address) throw Error('POOL_EMPTY');
        this.db.run("INSERT INTO routes VALUES (?,?,?,?,?,0,'',?)", [
          symbol,
          address,
          user,
          start.height,
          start.anchor,
          since,
        ]);
        return route(address);
      })
      .immediate();
  }

  private append(event: Deposit) {
    const key: [string, string, number] = [event.symbol, event.txId, event.index];
    const row = this.db
      .query<{ event: string }, typeof key>('SELECT event FROM journal WHERE symbol=? AND tx=? AND idx=?')
      .get(...key);
    if (row) {
      const prior = JSON.parse(row.event) as Deposit;
      if (prior.amount !== event.amount || prior.address !== event.address) throw Error('RECEIPT_CHANGED');
      return;
    }
    this.db.run('INSERT INTO journal(symbol,tx,idx,event) VALUES(?,?,?,?)', [...key, JSON.stringify(event)]);
  }

  // The server schedules one sync at a time. A pass over all addresses of an asset is published whole, and only
  // after its head is proven to be on the chain still. Any error leaves the pass unpublished and retryable.
  private async scan(symbol: Chain) {
    const { scanner, pool } = this.nodes[symbol]!;
    const head = await scanner.head();
    await this.checkPool(symbol, scanner, pool);
    const pass: { row: Route; next: Checkpoint; events: Receipt[] }[] = [];
    for (const row of this.routes().filter(route => route.symbol === symbol))
      pass.push({ row, ...(await scanner.scan(row.address, row, head)) });
    await scanner.confirm(
      head,
      pass.map(({ next }) => next),
    );
    this.db
      .transaction(() => {
        for (const { row, next, events } of pass) {
          for (const { height, ...event } of events)
            this.append({ ...event, owner: height > row.since ? row.owner : '' });
          this.db.run('UPDATE routes SET height=?,anchor=?,ceiling=?,before=? WHERE symbol=? AND address=?', [
            next.height,
            next.anchor,
            next.ceiling,
            next.before,
            row.symbol,
            row.address,
          ]);
        }
      })
      .immediate();
    this.healthy.set(symbol, Date.now());
  }

  /** Scans every network and returns the ones that failed, with the reason. */
  async sync(): Promise<Partial<Record<Chain, string>>> {
    const failed: Partial<Record<Chain, string>> = {};
    const scan = async (symbol: Chain) => {
      try {
        await this.scan(symbol);
      } catch (error) {
        this.healthy.delete(symbol);
        failed[symbol] = reason(error);
      }
    };
    await Promise.all(networks.filter(symbol => this.nodes[symbol]).map(scan));
    return failed;
  }

  page(cursor: number, limit: number): Page {
    if (position(limit) < 1 || limit > 100) throw Error('INVALID_LIMIT');
    if (position(cursor) > 0 && !this.db.query('SELECT 1 FROM journal WHERE serial=?').get(cursor))
      throw Error('UNKNOWN_CURSOR');
    const rows = this.db
      .query<JournalRow, [number, number]>('SELECT serial,event FROM journal WHERE serial>? ORDER BY serial LIMIT ?')
      .all(cursor, limit);
    const supported = Object.fromEntries(
      networks.filter(s => this.nodes[s]).map(s => [s, this.nodes[s]!.scanner.network]),
    );
    return {
      networks: supported,
      offline: networks.filter(symbol => this.nodes[symbol] && !this.online(symbol)),
      cursor: rows.at(-1)?.serial ?? cursor,
      events: rows.map(row => JSON.parse(row.event) as Deposit),
    };
  }

  /** No reply proves nothing: the approver may have signed. The same intent is asked again later. */
  private async ask(intent: Intent, release: boolean): Promise<Record<string, unknown> | null> {
    try {
      return object(await this.approve(intent, release));
    } catch (error) {
      console.error('node-gateway approver gave no answer', intent.id, reason(error));
      return null;
    }
  }

  private async withdrawal(body: Record<string, unknown>) {
    const id = field(body['id'], /^tr_[0-9a-f]{32}$/);
    const pending = { id, status: 'pending' };
    if (this.active.has(id)) return pending;
    this.active.add(id);
    try {
      const symbol = chain(body['symbol']);
      this.ready(symbol);
      const scanner = this.scanner(symbol);
      const asset = getAsset(symbol);
      if (body['direction'] !== 'withdrawal' || !['reserved', 'sent'].includes(String(body['status']))) return pending;
      const intent: Intent = {
        id,
        symbol,
        network: scanner.network,
        owner: owner(body['owner']),
        direction: 'withdrawal',
        amount: units(atoms(body['amount'], asset), asset),
        address: field(body['address'], /^[!-~]{1,220}$/),
        memo: body['memo'] === '' ? '' : field(body['memo'], /^[!-~]{1,220}$/),
      };
      const canonical = JSON.stringify(intent);
      this.db.run('INSERT OR IGNORE INTO outbox VALUES(?,?,NULL)', [id, canonical]);
      const stored = this.db
        .query<{ intent: string; receipt: string | null }, [string]>('SELECT * FROM outbox WHERE id=?')
        .get(id)!;
      if (stored.intent !== canonical) return pending;
      const last = stored.receipt ? object(JSON.parse(stored.receipt)) : null;
      const sent = body['status'] === 'sent';
      if (sent && (!body['txId'] || last?.['txId'] !== body['txId'])) return pending;
      if (last && last['status'] !== 'sent') return last;
      const reply = this.ours(symbol, intent.address)
        ? { id, status: 'rejected' }
        : await this.ask(intent, body['release'] === true);
      if (reply?.['id'] !== id) return pending;
      const status = reply['status'];
      const txId = reply['txId'];
      let receipt;
      if (status === 'rejected' && !last && !sent && !txId && !body['txId']) receipt = { id, status };
      else if (status === 'sent' || status === 'finalized' || status === 'failed') {
        if (last && txId !== last['txId']) return pending;
        receipt = { id, status, txId: symbol === 'BTC' ? hash(txId) : base58(txId, 64) };
      } else return pending;
      this.db.run('UPDATE outbox SET receipt=? WHERE id=?', [JSON.stringify(receipt), id]);
      return receipt;
    } finally {
      this.active.delete(id);
    }
  }

  async handle(request: Request): Promise<Response> {
    if (request.method !== 'POST') return new Response(null, { status: 405 });
    try {
      const body = object(await request.json());
      switch (new URL(request.url).pathname) {
        case '/v1/destination': {
          const symbol = chain(body['symbol']);
          this.ready(symbol);
          const scanner = this.scanner(symbol);
          const address = field(body['address'], /^[!-~]{1,220}$/);
          if (this.ours(symbol, address)) return Response.json({ valid: false });
          try {
            await scanner.validate(address);
          } catch {
            return Response.json({ valid: false });
          }
          return Response.json({ valid: true, address, network: scanner.network });
        }
        case '/v1/address':
          return Response.json(await this.address(owner(body['owner']), chain(body['symbol'])));
        case '/v1/deposits':
          return Response.json(this.page(position(body['cursor']), position(body['limit'])));
        case '/v1/withdrawal':
          return Response.json(await this.withdrawal(body));
        default:
          return new Response(null, { status: 404 });
      }
    } catch (error) {
      console.error('node-gateway request failed', new URL(request.url).pathname, reason(error));
      return Response.json({ error: 'GATEWAY_UNAVAILABLE' }, { status: 503 });
    }
  }
}
