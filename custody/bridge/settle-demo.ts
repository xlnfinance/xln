import { existsSync } from 'node:fs';
import { CustodyStore } from '../store';
import { settleDemo } from './delivery';

const [path, id, provider, reference, amount] = Bun.argv.slice(2);
if (!path || !existsSync(path) || !id || !provider || !reference || !amount)
  throw new Error('Expected DB path, delivery ID, provider user ID, test reference and exact USD amount');
const store = new CustodyStore(path);
try {
  if (!store.db.query("SELECT 1 FROM service_state WHERE key='bridge_mode' AND value='custody'").get())
    throw new Error('INVALID_DEMO_DATABASE');
  console.log(settleDemo(store, id, provider, reference, amount));
} finally {
  store.close();
}
