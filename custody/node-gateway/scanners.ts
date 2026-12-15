import { formatUnits } from 'ethers';
import type { Deposit } from '../bridge/rails';
import { base58, field, hash, list, MAINNET, object, position, type Rpc } from './rpc';

export type Checkpoint = { height: number; anchor: string; ceiling: number; before: string };
/** `height` is the block or slot of the payment. The gateway turns it into the owner of the route at that moment. */
export type Receipt = Omit<Deposit, 'owner'> & { height: number };
export type Batch = { next: Checkpoint; events: Receipt[] };
export type Scanner = {
  network: string;
  confirmations: number;
  /** The last final block or slot. A route starts here, so a reorg at the tip cannot strand it. */
  head(): Promise<Checkpoint>;
  /** The newest block or slot, final or not. What it contains was paid before this call. */
  tip(): Promise<number>;
  validate(address: string): Promise<void>;
  scan(address: string, cursor: Checkpoint, head: Checkpoint): Promise<Batch>;
  /** Throws unless every reached checkpoint and the head itself still lie on one chain. */
  confirm(head: Checkpoint, reached: Checkpoint[]): Promise<void>;
};
const point = (height: number, anchor = ''): Checkpoint => ({ height, anchor, ceiling: 0, before: '' });
const depth = 6;

function satoshis(value: unknown): bigint {
  const text = field(value, /^\d{1,16}(?:\.\d{1,16})?(?:[Ee][+-]?\d{1,2})?$/);
  const [base, exponent] = text.toLowerCase().split('e');
  const [whole, fraction = ''] = base!.split('.');
  const scale = 8 + Number(exponent ?? 0) - fraction.length;
  const digits = BigInt(whole! + fraction);
  const divisor = 10n ** BigInt(Math.max(-scale, 0));
  if (digits % divisor !== 0n) throw Error('INVALID_SATOSHIS');
  const amount = (digits / divisor) * 10n ** BigInt(Math.max(scale, 0));
  if (amount > 21_000_000n * 100_000_000n) throw Error('INVALID_SATOSHIS');
  return amount;
}

function outputs(block: Record<string, unknown>, address: string, height: number, confirmations: number): Receipt[] {
  const events: Receipt[] = [];
  for (const tx of list(block['tx']).map(object)) {
    const txId = hash(tx['txid']);
    if ('coinbase' in object(list(tx['vin'])[0])) continue;
    for (const [index, output] of list(tx['vout']).map(object).entries()) {
      if (position(output['n']) !== index) throw Error('BTC_OUTPUT_INDEX');
      if (object(output['scriptPubKey'])['address'] !== address) continue;
      const value = satoshis(output['value']);
      if (!value) continue;
      events.push({
        symbol: 'BTC',
        txId,
        index,
        address,
        memo: '',
        amount: formatUnits(value, 8),
        confirmations,
        finalized: true,
        height,
      });
    }
  }
  return events;
}

export function bitcoin(rpc: Rpc): Scanner {
  const blockHash = async (height: number) => hash(await rpc('getblockhash', [height]));
  const tip = async () => {
    const info = object(await rpc('getblockchaininfo'));
    if (info['chain'] !== 'regtest' || info['initialblockdownload'] !== false) throw Error('BTC_REGTEST_REQUIRED');
    return position(info['blocks']);
  };
  return {
    network: 'bitcoin-regtest',
    confirmations: depth,
    tip,
    async head() {
      const height = Math.max(0, (await tip()) - depth + 1);
      return point(height, await blockHash(height));
    },
    async validate(address) {
      field(address, /^bcrt1[a-z0-9]{10,80}$/);
      const result = object(await rpc('validateaddress', [address]));
      if (result['isvalid'] !== true || result['address'] !== address) throw Error('INVALID_BTC_ADDRESS');
    },
    async scan(address, cursor, head) {
      if (cursor.height > head.height || (await blockHash(cursor.height)) !== cursor.anchor)
        throw Error('BTC_CHECKPOINT_CHANGED');
      let next = cursor;
      const events: Receipt[] = [];
      const end = Math.min(head.height, cursor.height + 64);
      for (let height = cursor.height + 1; height <= end; height++) {
        const key = await blockHash(height);
        const block = object(await rpc('getblock', [key, 2]));
        const count = position(block['confirmations']);
        if (
          block['hash'] !== key ||
          block['height'] !== height ||
          block['previousblockhash'] !== next.anchor ||
          count < depth
        ) {
          throw Error('BTC_CHAIN_CHANGED');
        }
        events.push(...outputs(block, address, height, count));
        next = point(height, key);
      }
      if (next !== cursor && (await blockHash(next.height)) !== next.anchor) throw Error('BTC_CHAIN_CHANGED');
      return { next, events };
    },
    async confirm(head, reached) {
      // Addresses are read one after another. A reorganization in between leaves them on different chains.
      for (const { height, anchor } of reached)
        if ((height === head.height ? head.anchor : await blockHash(height)) !== anchor)
          throw Error('BTC_CHAIN_CHANGED');
      if ((await blockHash(head.height)) !== head.anchor) throw Error('BTC_CHAIN_CHANGED');
    },
  };
}

const finality = { commitment: 'finalized' };
const pageSize = 64;
function lamports(value: unknown): bigint {
  const amount = typeof value === 'string' ? BigInt(field(value, /^\d{1,20}$/)) : BigInt(position(value));
  if (amount > 0xffffffffffffffffn) throw Error('INVALID_LAMPORTS');
  return amount;
}

async function receipt(rpc: Rpc, address: string, txId: string, slot: number): Promise<Receipt | null> {
  const row = object(
    await rpc('getTransaction', [txId, { ...finality, encoding: 'jsonParsed', maxSupportedTransactionVersion: 0 }]),
  );
  const transaction = object(row['transaction']);
  const meta = object(row['meta']);
  if (row['slot'] !== slot || list(transaction['signatures'])[0] !== txId || meta['err'] !== null)
    throw Error('SOL_RECEIPT_MISMATCH');
  const keys = list(object(transaction['message'])['accountKeys']).map(object);
  const index = keys.findIndex(key => key['pubkey'] === address);
  const pre = list(meta['preBalances']);
  const post = list(meta['postBalances']);
  if (index < 0 || pre.length !== keys.length || post.length !== keys.length) throw Error('SOL_BALANCES_MISSING');
  const delta = lamports(post[index]) - lamports(pre[index]);
  if (delta <= 0n) return null;
  if (keys[index]!['writable'] !== true) throw Error('SOL_BALANCE_CONFLICT');
  return {
    symbol: 'SOL',
    txId,
    index,
    address,
    memo: '',
    amount: formatUnits(delta, 9),
    confirmations: 1,
    finalized: true,
    height: slot,
  };
}

export function solana(rpc: Rpc, genesis: string): Scanner {
  if (base58(genesis, 32) === MAINNET) throw Error('SOL_MAINNET_FORBIDDEN');
  return {
    network: 'solana-' + genesis,
    confirmations: 1,
    async head() {
      if ((await rpc('getGenesisHash')) !== genesis) throw Error('SOL_GENESIS_CHANGED');
      return point(position(await rpc('getSlot', [finality])));
    },
    async tip() {
      return position(await rpc('getSlot', [{ commitment: 'processed' }]));
    },
    async validate(address) {
      base58(address, 32);
      if (address === '1'.repeat(32)) throw Error('INVALID_SOL_ADDRESS');
    },
    async scan(address, cursor, head) {
      const ceiling = cursor.ceiling || head.height;
      if (ceiling > head.height || cursor.height > ceiling) throw Error('SOL_SLOT_REGRESSION');
      if (position(await rpc('getFirstAvailableBlock')) > cursor.height + 1) throw Error('SOL_HISTORY_PRUNED');
      const params = {
        ...finality,
        minContextSlot: ceiling,
        limit: pageSize,
        ...(cursor.before ? { before: cursor.before } : {}),
      };
      const rows = list(await rpc('getSignaturesForAddress', [address, params])).map(object);
      const events: Receipt[] = [];
      let last = Number.MAX_SAFE_INTEGER;
      let before = '';
      for (const row of rows) {
        const slot = position(row['slot']);
        if (slot > last || row['confirmationStatus'] !== 'finalized') throw Error('SOL_PAGE_INCONSISTENT');
        if (slot <= cursor.height) return { next: point(ceiling), events };
        last = slot;
        before = base58(row['signature'], 64);
        if (before === cursor.before || row['err'] === undefined) throw Error('SOL_PAGE_STALLED');
        if (slot > ceiling || row['err'] !== null) continue;
        const deposit = await receipt(rpc, address, before, slot);
        if (deposit) events.push(deposit);
      }
      // Never move the high-water mark on a partial page. Only the previous
      // boundary or a subsequent empty page completes the pinned slot range.
      return { next: before ? { ...cursor, ceiling, before } : point(ceiling), events };
    },
    // A finalized slot is never replaced, so every address was read from the same history.
    async confirm() {},
  };
}
