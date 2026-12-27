import { safeStringify } from '../../../core/protocol/serialization';

// Chain-receipt evidence for the native TVM watchtower drill. Reads only the solidified view of the
// native java-tron node, so an accepted receipt cannot be a reorgable unconfirmed block.

export type TronTransactionInfo = Readonly<{
  id?: unknown;
  blockNumber?: unknown;
  result?: unknown;
  resMessage?: unknown;
  receipt?: Readonly<{ result?: unknown; energy_usage_total?: unknown }>;
}>;

export type VerifiedTronTransaction = Readonly<{
  txid: string;
  blockNumber: number;
  result: 'SUCCESS';
  energyUsageTotal: number;
}>;

type FetchLike = (url: string, init: { method: string; headers: Record<string, string>; body: string; signal: AbortSignal }) => Promise<{
  ok: boolean;
  status: number;
  json: () => Promise<unknown>;
}>;

export const normalizeTronTxid = (hash: string): string => {
  const txid = hash.replace(/^0x/i, '').toLowerCase();
  if (!/^[0-9a-f]{64}$/.test(txid)) throw new Error(`NATIVE_WATCHTOWER_TXID_INVALID:${hash}`);
  return txid;
};

/** A receipt counts only when the exact txid executed with SUCCESS inside a block. */
export const verifyTronTransactionInfo = (info: TronTransactionInfo, hash: string): VerifiedTronTransaction => {
  const txid = normalizeTronTxid(hash);
  if (info.id !== txid) throw new Error(`NATIVE_WATCHTOWER_RECEIPT_MISSING:${txid}`);
  if (info.result === 'FAILED') throw new Error(`NATIVE_WATCHTOWER_RECEIPT_FAILED:${txid}:${String(info.resMessage ?? '')}`);
  if (info.receipt?.result !== 'SUCCESS') {
    throw new Error(`NATIVE_WATCHTOWER_RECEIPT_NOT_SUCCESS:${txid}:${String(info.receipt?.result ?? 'none')}`);
  }
  const { blockNumber } = info;
  if (typeof blockNumber !== 'number' || !Number.isSafeInteger(blockNumber) || blockNumber <= 0) {
    throw new Error(`NATIVE_WATCHTOWER_RECEIPT_BLOCK_MISSING:${txid}`);
  }
  const energy = info.receipt.energy_usage_total;
  return {
    txid,
    blockNumber,
    result: 'SUCCESS',
    energyUsageTotal: typeof energy === 'number' && Number.isSafeInteger(energy) ? energy : 0,
  };
};

const postJson = async (fetchImpl: FetchLike, url: string, body: unknown): Promise<unknown> => {
  const response = await fetchImpl(url, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: safeStringify(body),
    signal: AbortSignal.timeout(5_000),
  });
  if (!response.ok) throw new Error(`NATIVE_WATCHTOWER_NODE_HTTP:${response.status}:${url}`);
  return response.json();
};

const defaultFetch: FetchLike = (url, init) => fetch(url, init);

export const readSolidifiedTransaction = async (
  solidityHost: string,
  hash: string,
  fetchImpl: FetchLike = defaultFetch,
): Promise<VerifiedTronTransaction> => {
  const txid = normalizeTronTxid(hash);
  const info = (await postJson(fetchImpl, `${solidityHost}/walletsolidity/gettransactioninfobyid`, { value: txid })) as TronTransactionInfo;
  return verifyTronTransactionInfo(info, txid);
};

/** The offline wallet must never have been activated or charged: its TVM account does not exist. */
export const assertAccountNeverActivated = async (
  solidityHost: string,
  addressHex41: string,
  fetchImpl: FetchLike = defaultFetch,
): Promise<void> => {
  if (!/^41[0-9a-f]{40}$/.test(addressHex41)) throw new Error(`NATIVE_WATCHTOWER_ADDRESS_INVALID:${addressHex41}`);
  const account = (await postJson(fetchImpl, `${solidityHost}/walletsolidity/getaccount`, { address: addressHex41 })) as Record<string, unknown>;
  if (Object.keys(account).length !== 0) throw new Error(`NATIVE_WATCHTOWER_OFFLINE_OWNER_ACTIVATED:${addressHex41}`);
};

/** java-tron reports block time either in seconds (JSON-RPC) or milliseconds (HTTP); EVM time is seconds. */
export const chainSeconds = (raw: string | number | bigint): bigint => {
  const value = BigInt(raw);
  return value > 10_000_000_000n ? value / 1000n : value;
};
