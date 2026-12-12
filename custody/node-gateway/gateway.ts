import { Database } from 'bun:sqlite';
import { getAsset, atoms, units } from '../bridge/markets';
import type { Deposit } from '../bridge/rails';
import { base58, chain, field, hash, object, position, type Chain } from './rpc';
import type { Checkpoint, Scanner } from './scanners';

type Route = Checkpoint & { symbol: Chain; address: string; owner: string };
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
export type Approve = (intent: Intent) => Promise<unknown>;
export type Nodes = Partial<Record<Chain, { scanner: Scanner; pool: string[] }>>;
const owner = (value: unknown) => field(value, /^[\w.-]{1,96}$/);
const networks: Chain[] = ['BTC', 'SOL'];

export class NodeGateway {
  private healthy = 0;
  private readonly active = new Set<string>();
  constructor(
    private readonly db: Database,
    private readonly nodes: Nodes,
    private readonly approve: Approve,
  ) {
    db.exec(`
      PRAGMA journal_mode=WAL;
      PRAGMA synchronous=FULL;
      CREATE TABLE IF NOT EXISTS identity(networks TEXT PRIMARY KEY);
      CREATE TABLE IF NOT EXISTS routes(
        symbol TEXT, address TEXT, owner TEXT, height INTEGER, anchor TEXT, ceiling INTEGER, before TEXT,
        PRIMARY KEY(symbol,address), UNIQUE(symbol,owner)
      );
      CREATE TABLE IF NOT EXISTS journal(
        serial INTEGER PRIMARY KEY AUTOINCREMENT, symbol TEXT, tx TEXT, idx INTEGER, event TEXT NOT NULL,
        UNIQUE(symbol,tx,idx)
      );
      CREATE TABLE IF NOT EXISTS outbox(id TEXT PRIMARY KEY, intent TEXT NOT NULL, receipt TEXT);
    `);
    const identity = networks
      .filter(s => nodes[s])
      .map(s => nodes[s]!.scanner.network)
      .join(',');
    if (!identity) throw Error('NETWORKS_REQUIRED');
    const prior = db.query<{ networks: string }, []>('SELECT networks FROM identity').get();
    if (prior && identity !== prior.networks) throw Error('NETWORKS_CHANGED');
    if (!prior) db.run('INSERT INTO identity VALUES(?)', [identity]);
    for (const route of this.routes()) {
      if (!this.nodes[route.symbol]?.pool.includes(route.address)) throw Error('ASSIGNED_ADDRESS_REMOVED');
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

  private ready() {
    if (!this.healthy || Date.now() - this.healthy > 25_000) throw Error('NODES_OFFLINE');
  }

  async prepare() {
    for (const symbol of networks) {
      const node = this.nodes[symbol];
      if (!node) continue;
      await node.scanner.head();
      if (!node.pool.length || new Set(node.pool).size !== node.pool.length) throw Error('INVALID_POOL');
      for (const address of node.pool) await node.scanner.validate(address);
    }
    await this.sync();
  }

  async address(user: string, symbol: Chain): Promise<Assignment> {
    this.ready();
    const scanner = this.scanner(symbol);
    const assigned = () =>
      this.db
        .query<{ address: string }, [string, string]>('SELECT address FROM routes WHERE symbol=? AND owner=?')
        .get(symbol, user)?.address;
    const route = (address: string) => ({ address, memo: '', confirmations: scanner.confirmations });
    const found = assigned();
    if (found) return route(found);
    const start = await scanner.head();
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
        this.db.run('INSERT INTO routes VALUES (?,?,?,?,?,0,?)', [
          symbol,
          address,
          user,
          start.height,
          start.anchor,
          '',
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

  // The server schedules one sync at a time. Journal writes and each page's
  // resume point share a commit. Errors leave the in-flight page retryable.
  async sync() {
    try {
      for (const symbol of networks) {
        const node = this.nodes[symbol];
        if (!node) continue;
        const routes = this.routes().filter(row => row.symbol === symbol);
        const head = await node.scanner.head();
        for (const row of routes) {
          const { next, events } = await node.scanner.scan(row.address, row, head);
          this.db
            .transaction(() => {
              for (const event of events) this.append(event);
              this.db.run('UPDATE routes SET height=?,anchor=?,ceiling=?,before=? WHERE symbol=? AND address=?', [
                next.height,
                next.anchor,
                next.ceiling,
                next.before,
                row.symbol,
                row.address,
              ]);
            })
            .immediate();
        }
      }
      this.healthy = Date.now();
    } catch (error) {
      this.healthy = 0;
      throw error;
    }
  }

  page(cursor: number, limit: number) {
    this.ready();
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
      cursor: rows.at(-1)?.serial ?? cursor,
      events: rows.map(row => JSON.parse(row.event) as Deposit),
    };
  }

  private async withdrawal(body: Record<string, unknown>) {
    const id = field(body['id'], /^tr_[0-9a-f]{32}$/);
    const pending = { id, status: 'pending' };
    if (this.active.has(id)) return pending;
    this.active.add(id);
    try {
      this.ready();
      const symbol = chain(body['symbol']);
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
      const reply = object(await this.approve(intent));
      if (reply['id'] !== id) return pending;
      const status = reply['status'];
      const txId = reply['txId'];
      let receipt;
      if (status === 'rejected' && !last && !sent && !txId && !body['txId']) receipt = { id, status };
      else if (status === 'sent' || status === 'finalized') {
        if (last && txId !== last['txId']) return pending;
        receipt = { id, status, txId: symbol === 'BTC' ? hash(txId) : base58(txId, 64) };
      } else return pending;
      this.db.run('UPDATE outbox SET receipt=? WHERE id=?', [JSON.stringify(receipt), id]);
      return receipt;
    } catch {
      return pending;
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
          this.ready();
          const symbol = chain(body['symbol']);
          const scanner = this.scanner(symbol);
          const address = field(body['address'], /^[!-~]{1,220}$/);
          const pool = this.nodes[symbol]!.pool;
          const assigned = this.db.query('SELECT 1 FROM routes WHERE symbol=? AND address=?').get(symbol, address);
          if (assigned || pool.includes(address)) return Response.json({ valid: false });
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
    } catch {
      return Response.json({ error: 'GATEWAY_UNAVAILABLE' }, { status: 503 });
    }
  }
}
