import { ASSETS, units } from '../bridge/markets';
import type { CustodyStore } from '../store';

// Synthetic receipts stand in for the daemon and the node in isolated unit
// fixtures. Seed the journal and its corresponding balance in the same commit.
export function fundLedger(store: CustodyStore, owner: string, tokenId: number, value: bigint) {
  const asset = ASSETS.find(a => a.tokenId === tokenId);
  if (!asset || value <= 0n) throw Error('INVALID_TEST_DEPOSIT');
  const id = crypto.randomUUID();
  const now = Date.now();
  store.db
    .transaction(() => {
      if (asset.network === 'XLN') {
        store.db.run(
          `INSERT INTO deposits
        (event_key,user_id,token_id,amount_minor,description,from_entity_id,hashlock,frame_height,created_at,credited)
        VALUES (?,?,?,?,'fixture','fixture',?,1,?,1)`,
          [id, owner, tokenId, String(value), id, now],
        );
      } else {
        store.db.run(
          `INSERT INTO bridge_transfers
        (id,owner,symbol,direction,amount,fee,status,address,memo,txId,createdAt)
        VALUES (?,?,?,'deposit',?,'0','finalized','fixture','',?,?)`,
          [id, owner, asset.symbol, units(value, asset), id, now],
        );
      }
      store.moveAvailable(owner, tokenId, value);
    })
    .immediate();
}

/** Stands in for the owner's wallet, which signs each withdrawal address once. */
export const allow = (store: CustodyStore, user: string, network: string, address: string, memo = ''): void =>
  store.approveDestination(user, { network, address, memo }, 'fixture');
