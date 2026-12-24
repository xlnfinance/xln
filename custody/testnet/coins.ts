import type { Database } from 'bun:sqlite';
import { randomBytes } from 'node:crypto';
import { atoms, getAsset, NATIVE_ASSETS } from '../bridge/markets';
import type { Deposit, Page } from '../bridge/rails';
import { field, object, position } from '../node-gateway/rpc';

const BLOCK_MS = 5_000;
const CONFIRMATIONS = 3;
/** After this long the exchange knows about a payment: it asks every 2.5 seconds. */
export const FIRST_PAYMENT_WAIT = CONFIRMATIONS * BLOCK_MS * 2;

/** What a new address receives: about 20 dollars, enough to try a trade and a withdrawal. */
const FIRST_PAYMENT: Record<string, string> = {
  BTC: '0.0005',
  SOL: '0.3',
  XRP: '25',
  ZEC: '0.03',
  DOGE: '500',
  XMR: '0.05',
  ADA: '150',
  XLM: '150',
  BCH: '0.1',
  NEAR: '8',
  LTC: '0.5',
  TRX: '60',
};

type Payment = { tx: string; symbol: string; address: string; amount: string; born: number };
type Event = Payment & { seq: number; owner: string; final: number };

const networkId = (symbol: string) => 'xlntest-' + symbol.toLowerCase();
/** No real network knows this form, so nobody can send real coins here or expect them from here. */
const belongs = (symbol: string, address: unknown): address is string =>
  typeof address === 'string' && new RegExp(`^${networkId(symbol)}-[a-z0-9]{4,64}$`).test(address);

function coin(value: unknown) {
  const asset = getAsset(String(value));
  if (asset.network === 'XLN') throw new Error('UNSUPPORTED_NETWORK');
  return asset;
}

/**
 * The simulated coin networks of our own testnet. They speak the protocol of `node-gateway`, so the exchange runs
 * the same code as with real nodes. Payments are final after three simulated blocks, and time alone moves the
 * chain: a restart neither loses nor repeats a payment.
 */
export class TestCoins {
  /** Every deposit born before this is reported as final. A start looks at all of them once. */
  private reportedUntil = 0;

  constructor(
    private readonly db: Database,
    private readonly now: () => number = Date.now,
  ) {
    db.exec(`
      PRAGMA journal_mode=WAL; PRAGMA synchronous=FULL;
      CREATE TABLE IF NOT EXISTS addresses(
        owner TEXT NOT NULL, symbol TEXT NOT NULL, address TEXT NOT NULL UNIQUE, PRIMARY KEY(owner,symbol)
      ) STRICT;
      -- transfer: the withdrawal that this payment settles. Empty for a payment to one of our addresses.
      CREATE TABLE IF NOT EXISTS payments(
        tx TEXT PRIMARY KEY, symbol TEXT NOT NULL, address TEXT NOT NULL, amount TEXT NOT NULL, born INTEGER NOT NULL,
        transfer TEXT UNIQUE
      ) STRICT;
      -- The exchange hears about a deposit twice: when it appears and when it is final.
      CREATE TABLE IF NOT EXISTS events(
        seq INTEGER PRIMARY KEY, tx TEXT NOT NULL, final INTEGER NOT NULL, UNIQUE(tx,final)
      ) STRICT;
      CREATE INDEX IF NOT EXISTS payments_received ON payments(born) WHERE transfer IS NULL;
    `);
  }

  private record(symbol: string, address: string, amount: string, transfer: string | null): Payment {
    atoms(amount, getAsset(symbol));
    const payment = { tx: randomBytes(32).toString('hex'), symbol, address, amount, born: this.now() };
    // The clock may have been set back since the last poll.
    this.reportedUntil = Math.min(this.reportedUntil, payment.born);
    this.db.run('INSERT INTO payments VALUES(?,?,?,?,?,?)', [
      payment.tx,
      symbol,
      address,
      amount,
      payment.born,
      transfer,
    ]);
    return payment;
  }
  private final(payment: Payment) {
    return this.now() - payment.born >= CONFIRMATIONS * BLOCK_MS;
  }

  /** Pays an address that was given out here. Only the operator of the socket can ask for it. */
  pay(symbol: string, address: string, amount: string): string {
    return this.db
      .transaction(() => {
        if (!this.db.query('SELECT 1 FROM addresses WHERE symbol=? AND address=?').get(symbol, address))
          throw new Error('UNKNOWN_ADDRESS');
        const { tx } = this.record(symbol, address, amount, null);
        this.db.run('INSERT INTO events(tx,final) VALUES(?,0)', [tx]);
        return tx;
      })
      .immediate();
  }

  /** No payment to this address in the last `ms`. */
  quiet(symbol: string, address: string, ms: number): boolean {
    const { last } = this.db
      .query<{ last: number | null }, [string, string]>(
        'SELECT MAX(born) AS last FROM payments WHERE symbol=? AND address=? AND transfer IS NULL',
      )
      .get(symbol, address)!;
    return last === null || this.now() - last >= ms;
  }

  address(owner: string, symbol: string) {
    const address = this.db
      .transaction(() => {
        const known = this.db
          .query<{ address: string }, [string, string]>('SELECT address FROM addresses WHERE owner=? AND symbol=?')
          .get(owner, symbol);
        if (known) return known.address;
        const fresh = networkId(symbol) + '-' + randomBytes(16).toString('hex');
        this.db.run('INSERT INTO addresses VALUES(?,?,?)', [owner, symbol, fresh]);
        this.pay(symbol, fresh, FIRST_PAYMENT[symbol]!);
        return fresh;
      })
      .immediate();
    return { address, memo: '', confirmations: CONFIRMATIONS };
  }

  deposits(cursor: number): Page {
    const until = this.now() - CONFIRMATIONS * BLOCK_MS;
    this.db.run(
      `INSERT INTO events(tx,final) SELECT tx,1 FROM payments p WHERE transfer IS NULL AND born BETWEEN ? AND ?
        AND NOT EXISTS (SELECT 1 FROM events WHERE tx=p.tx AND final=1) ORDER BY born,rowid`,
      [this.reportedUntil, until],
    );
    this.reportedUntil = Math.max(this.reportedUntil, until);
    const last = this.db.query<{ seq: number }, []>('SELECT COALESCE(MAX(seq),0) AS seq FROM events').get()!.seq;
    // The exchange has seen more than this file knows: the file was lost, and new deposits would be skipped.
    if (cursor > last) throw new Error('CURSOR_AHEAD');
    const events = this.db
      .query<Event, [number]>(
        `SELECT seq,final,owner,payments.* FROM events JOIN payments USING(tx) JOIN addresses USING(symbol,address)
          WHERE seq>? ORDER BY seq LIMIT 100`,
      )
      .all(cursor);
    return {
      cursor: events.at(-1)?.seq ?? cursor,
      networks: Object.fromEntries(NATIVE_ASSETS.map(({ symbol }) => [symbol, networkId(symbol)])),
      offline: [],
      events: events.map(({ owner, symbol, address, tx, amount, final }): Deposit => ({
        owner,
        symbol,
        address,
        memo: '',
        txId: tx,
        index: 0,
        amount,
        confirmations: final ? CONFIRMATIONS : 0,
        finalized: final === 1,
      })),
    };
  }

  withdrawal(body: Record<string, unknown>) {
    const id = field(body['id'], /^tr_[0-9a-f]{32}$/);
    const { symbol } = coin(body['symbol']);
    const { address, amount } = body;
    return this.db
      .transaction(() => {
        const paid = this.db.query<Payment, [string]>('SELECT * FROM payments WHERE transfer=?').get(id);
        if (paid && (paid.symbol !== symbol || paid.address !== address || paid.amount !== amount))
          throw new Error('TRANSFER_ID_CONFLICT');
        if (!paid && body['release'] !== true) return { id, status: 'pending' };
        if (!belongs(symbol, address)) return { id, status: 'rejected' };
        const payment = paid ?? this.record(symbol, address, String(amount), id);
        return { id, status: this.final(payment) ? 'finalized' : 'sent', txId: payment.tx };
      })
      .immediate();
  }

  private answer(path: string, body: Record<string, unknown>) {
    switch (path) {
      case '/v1/destination': {
        const { symbol } = coin(body['symbol']);
        const { address } = body;
        return belongs(symbol, address) ? { valid: true, address, network: networkId(symbol) } : { valid: false };
      }
      case '/v1/address':
        return this.address(field(body['owner'], /^[!-~]{1,220}$/), coin(body['symbol']).symbol);
      case '/v1/deposits':
        return this.deposits(position(body['cursor']));
      case '/v1/withdrawal':
        return this.withdrawal(body);
      case '/test/pay':
        return { txId: this.pay(coin(body['symbol']).symbol, String(body['address']), String(body['amount'])) };
      default:
        throw new Error('UNKNOWN_METHOD');
    }
  }

  async handle(request: Request): Promise<Response> {
    try {
      return Response.json(this.answer(new URL(request.url).pathname, object(await request.json())));
    } catch (error) {
      return Response.json({ error: error instanceof Error ? error.message : 'REQUEST_FAILED' }, { status: 400 });
    }
  }
}
