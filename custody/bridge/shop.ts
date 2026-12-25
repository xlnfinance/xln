import type { CustodyStore } from '../store';
import { depositFloor } from './listing';
import { atoms, getAsset, units } from './markets';
import { requestId } from './rails';

const asset = getAsset('USDC');
const products = [
  { id: 'espresso', name: 'Espresso', description: 'A double shot with notes of cocoa and plum.', amount: '1' },
  { id: 'latte', name: 'Oat latte', description: 'Double espresso, steamed oat milk and a soft finish.', amount: '2' },
  { id: 'matcha', name: 'Iced matcha', description: 'Stone-ground matcha shaken with milk over ice.', amount: '3' },
  {
    id: 'croissant',
    name: 'Butter croissant',
    description: 'Golden, flaky layers baked fresh this morning.',
    amount: '1.5',
  },
];
type Row = {
  id: string;
  product: string;
  quantity: number;
  amount: string;
  merchant: string;
  label: string;
  created: number;
  expires: number;
};
type Context = { walletUrl: string; entity: string; jurisdiction: string; network: string; merchant: string };
export class Shop {
  constructor(
    private store: CustodyStore,
    private cfg: Context,
  ) {
    store.db.exec(`CREATE TABLE IF NOT EXISTS shop_orders (
      id TEXT PRIMARY KEY, request TEXT UNIQUE NOT NULL, product TEXT NOT NULL, quantity INTEGER NOT NULL,
      amount TEXT NOT NULL, merchant TEXT NOT NULL, label TEXT NOT NULL, created INTEGER NOT NULL, expires INTEGER NOT NULL);
      CREATE INDEX IF NOT EXISTS shop_receipt ON deposits(description) WHERE user_id IS NOT NULL`);
  }
  catalog(connected: boolean) {
    return {
      name: 'Daybreak Coffee',
      network: this.cfg.network,
      products,
      asset: asset.symbol,
      walletUrl: this.cfg.walletUrl,
      available: connected && !!this.cfg.merchant,
    };
  }
  checkout(body: Record<string, unknown>) {
    const product = products.find(p => p.id === body['productId']);
    const quantity = body['quantity'];
    if (!product || typeof quantity !== 'number' || !Number.isInteger(quantity) || quantity < 1 || quantity > 9)
      throw new Error('INVALID_CART');
    const merchant = this.cfg.merchant;
    if (!merchant) throw new Error('SHOP_OFFLINE');
    const key = requestId(merchant, body['clientId']);
    return this.store.db
      .transaction(() => {
        const db = this.store.db;
        const prior = db.query<Row, [string]>('SELECT * FROM shop_orders WHERE request=?').get(key);
        if (prior) {
          if (prior.product !== product.id || prior.quantity !== quantity) throw new Error('CHECKOUT_CONFLICT');
          return this.view(prior);
        }
        const amount = atoms(product.amount, asset) * BigInt(quantity);
        const floor = depositFloor(db, asset);
        // An invoice whose payment would only wait must not be issued.
        if (floor === null || amount < floor) throw new Error('DEPOSITS_PAUSED');
        const created = Date.now();
        // Bound shop_orders by pruning only unpaid expired rows so paid order receipts stay viewable.
        db.run(
          `DELETE FROM shop_orders
           WHERE expires < ?
             AND NOT EXISTS (
               SELECT 1 FROM deposits d
               WHERE d.description = shop_orders.label || ' · ' || shop_orders.id || ' | uid:' || shop_orders.merchant
                 AND d.user_id = shop_orders.merchant
                 AND d.token_id = ?
                 AND d.amount_minor = shop_orders.amount
                 AND d.credited = 1
             )`,
          [created - 86_400_000, asset.tokenId],
        );
        const row = {
          id: 'inv_' + crypto.randomUUID().replaceAll('-', ''),
          product: product.id,
          quantity,
          amount: String(amount),
          merchant,
          label: 'Daybreak Coffee · ' + quantity + ' × ' + product.name,
          created,
          expires: created + 600000,
        };
        db.run('INSERT INTO shop_orders VALUES(?,?,?,?,?,?,?,?,?)', [
          row.id,
          key,
          row.product,
          quantity,
          row.amount,
          merchant,
          row.label,
          created,
          row.expires,
        ]);
        return this.view(row);
      })
      .immediate();
  }
  order(id: string) {
    const row = this.store.db.query<Row, [string]>('SELECT * FROM shop_orders WHERE id=?').get(id);
    if (!row) throw new Error('ORDER_NOT_FOUND');
    return this.view(row);
  }
  private view(row: Row) {
    const { id, merchant, expires: expiresAt } = row;
    const desc = row.label + ' · ' + id;
    // The reference is unique to this order. Credited money settles it at any time, whatever the clocks say.
    const receipt = this.store.db
      .query(
        'SELECT 1 FROM deposits WHERE description=? AND user_id=? AND token_id=? AND amount_minor=? AND credited=1 LIMIT 1',
      )
      .get(desc + ' | uid:' + merchant, merchant, asset.tokenId, row.amount);
    const amount = units(BigInt(row.amount), asset);
    const params = new URLSearchParams({
      token: String(asset.tokenId),
      amount,
      u: merchant,
      desc,
      jId: this.cfg.jurisdiction,
    });
    const invoice = this.cfg.entity + '?' + params;
    const walletUrl = this.cfg.walletUrl + '#pay/' + encodeURIComponent(invoice);
    return {
      id,
      amount,
      asset: asset.symbol,
      invoice,
      walletUrl,
      expiresAt,
      status: receipt ? 'paid' : Date.now() >= expiresAt ? 'expired' : 'pending',
    };
  }
}
