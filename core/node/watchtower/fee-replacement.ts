/**
 * Bounded EIP-1559 fee replacement for stuck watchtower EVM transactions.
 * Reuses `suggestReplacementFees` and preserves `nonce`, `to`, `data`, `gasLimit`,
 * and `value` so a replacement can never execute twice. TRON has no EIP-1559 market.
 */
import { suggestReplacementFees } from '../../runtime/j-submit/evm/evm-fees';
import { withWatchtowerRpcTimeout } from './submission-support';
import type { LastResortTowerAppointment, StoredTowerActionReceipt } from './store';

const DEFAULT_WATCHTOWER_MAX_FEE_PER_GAS_WEI = 500_000_000_000n;
const WATCHTOWER_REPLACEMENT_BUMP_BPS = 1250;

export type WatchtowerFeeReplacementRpc = { send: (method: string, params: unknown[]) => Promise<unknown> };
export type WatchtowerPendingNonceEntry = {
  nonce: number;
  txHash: string;
  actionKind: 'counter_dispute_only' | 'payment_reveal';
  createdAt: number;
};
export type WatchtowerReplacementTxRequest = {
  to: string; data: string; nonce: number; gasLimit: bigint;
  value: bigint; maxFeePerGas: bigint; maxPriorityFeePerGas: bigint;
};
export type WatchtowerRepriceResult =
  | { status: 'replaced'; replacementTxHash: string; nonce: number; maxFeePerGas: bigint; maxPriorityFeePerGas: bigint }
  | { status: 'adequate' | 'skipped_tron' | 'not_pending' | 'already_mined' | 'exceeds_cap' | 'unsupported_tx' | 'fee_unavailable' };

type ParsedPendingEip1559 = Omit<WatchtowerReplacementTxRequest, never>;
type ChainReceiptCandidate = { appointment: LastResortTowerAppointment; entry: StoredTowerActionReceipt; txHash: string };

export const readMaxWatchtowerFeePerGasWei = (
  env: Readonly<Record<string, string | undefined>> = process.env,
): bigint => {
  const raw = String(env['XLN_WATCHTOWER_MAX_FEE_PER_GAS_WEI'] || '').trim();
  if (!raw) return DEFAULT_WATCHTOWER_MAX_FEE_PER_GAS_WEI;
  if (!/^[0-9]+$/.test(raw)) throw new Error(`WATCHTOWER_MAX_FEE_PER_GAS_INVALID:${raw}`);
  const value = BigInt(raw);
  if (value <= 0n) throw new Error(`WATCHTOWER_MAX_FEE_PER_GAS_INVALID:${raw}`);
  return value;
};

/** Select the lowest stuck nonce across counter-disputes and reveals (latest hash wins ties). */
export const selectLowestStuckNonceTx = (entries: readonly WatchtowerPendingNonceEntry[]): WatchtowerPendingNonceEntry | null => {
  let best: WatchtowerPendingNonceEntry | null = null;
  for (const entry of entries) {
    if (!best || entry.nonce < best.nonce || (entry.nonce === best.nonce && entry.createdAt >= best.createdAt)) best = entry;
  }
  return best;
};

const parseHexBigInt = (raw: unknown): bigint | null =>
  typeof raw === 'string' && /^0x[0-9a-fA-F]+$/.test(raw) ? BigInt(raw) : null;

const parsePendingEip1559 = (pending: Record<string, unknown>, signerAddress: string): ParsedPendingEip1559 | null => {
  if (typeof pending['from'] !== 'string' || pending['from'].toLowerCase() !== signerAddress.toLowerCase()) return null;
  const to = typeof pending['to'] === 'string' ? pending['to'] : null;
  const data = typeof pending['input'] === 'string' ? pending['input'] : typeof pending['data'] === 'string' ? pending['data'] : null;
  const nonceRaw = parseHexBigInt(pending['nonce']);
  const gasLimit = parseHexBigInt(pending['gas']) ?? parseHexBigInt(pending['gasLimit']);
  const maxFeePerGas = parseHexBigInt(pending['maxFeePerGas']);
  const maxPriorityFeePerGas = parseHexBigInt(pending['maxPriorityFeePerGas']);
  const value = parseHexBigInt(pending['value']) ?? 0n;
  if (!to || !data || nonceRaw === null || gasLimit === null || gasLimit <= 0n || maxFeePerGas === null || maxPriorityFeePerGas === null || Number(pending['type']) !== 2) {
    return null;
  }
  return { to, data, nonce: Number(nonceRaw), gasLimit, value, maxFeePerGas, maxPriorityFeePerGas };
};

const readMarketFees = async (
  provider: WatchtowerFeeReplacementRpc,
  priorTip: bigint,
  rpcTimeoutMs: number,
): Promise<{ baseFee: bigint; marketPriority: bigint } | null> => {
  const latestBlock = await withWatchtowerRpcTimeout(
    provider.send('eth_getBlockByNumber', ['latest', false]), 'WATCHTOWER_FEE_BLOCK_READ', rpcTimeoutMs,
  ) as { baseFeePerGas?: unknown } | null;
  const baseFee = parseHexBigInt(latestBlock?.baseFeePerGas);
  if (baseFee === null) return null;
  const tipRaw = await withWatchtowerRpcTimeout(
    provider.send('eth_maxPriorityFeePerGas', []), 'WATCHTOWER_PRIORITY_FEE_READ', rpcTimeoutMs,
  ).catch(() => null);
  return { baseFee, marketPriority: parseHexBigInt(tipRaw) ?? priorTip };
};

const sendReplacementIfUnderpriced = async (params: {
  provider: WatchtowerFeeReplacementRpc;
  parsed: ParsedPendingEip1559;
  maxFeePerGasWei: bigint;
  rpcTimeoutMs: number;
  sendReplacement: (tx: WatchtowerReplacementTxRequest) => Promise<{ hash?: string }>;
}): Promise<WatchtowerRepriceResult> => {
  const market = await readMarketFees(params.provider, params.parsed.maxPriorityFeePerGas, params.rpcTimeoutMs);
  if (!market) return { status: 'fee_unavailable' };
  if (params.parsed.maxFeePerGas >= market.baseFee) return { status: 'adequate' };
  const nextFees = suggestReplacementFees(
    { type: 2, maxFeePerGas: params.parsed.maxFeePerGas, maxPriorityFeePerGas: params.parsed.maxPriorityFeePerGas },
    { maxFeePerGas: market.baseFee + market.marketPriority, maxPriorityFeePerGas: market.marketPriority },
    WATCHTOWER_REPLACEMENT_BUMP_BPS,
  );
  if (nextFees.maxFeePerGas > params.maxFeePerGasWei) return { status: 'exceeds_cap' };
  const sent = await params.sendReplacement({ ...params.parsed, ...nextFees });
  return { status: 'replaced', replacementTxHash: String(sent.hash || ''), nonce: params.parsed.nonce, ...nextFees };
};

export const repriceStuckWatchtowerTx = async (params: {
  provider: WatchtowerFeeReplacementRpc;
  txHash: string;
  signerAddress: string;
  isTron: boolean;
  maxFeePerGasWei: bigint;
  rpcTimeoutMs: number;
  sendReplacement: (tx: WatchtowerReplacementTxRequest) => Promise<{ hash?: string }>;
}): Promise<WatchtowerRepriceResult> => {
  if (params.isTron) return { status: 'skipped_tron' };
  const receipt = await withWatchtowerRpcTimeout(
    params.provider.send('eth_getTransactionReceipt', [params.txHash]), 'WATCHTOWER_TX_RECEIPT_READ', params.rpcTimeoutMs,
  ) as { blockNumber?: string } | null;
  if (receipt?.blockNumber) return { status: 'already_mined' };
  const pending = await withWatchtowerRpcTimeout(
    params.provider.send('eth_getTransactionByHash', [params.txHash]), 'WATCHTOWER_TX_PENDING_READ', params.rpcTimeoutMs,
  ) as Record<string, unknown> | null;
  if (!pending) return { status: 'not_pending' };
  const parsed = parsePendingEip1559(pending, params.signerAddress);
  if (!parsed) return { status: 'unsupported_tx' };
  return sendReplacementIfUnderpriced({ provider: params.provider, parsed, maxFeePerGasWei: params.maxFeePerGasWei, rpcTimeoutMs: params.rpcTimeoutMs, sendReplacement: params.sendReplacement });
};

/** Probes unmined receipts on one `(chainId, rpcUrl)` lane and reprices ascending by nonce (lowest first). */
export const repriceChainStuckWatchtowerTxs = async (params: {
  provider: WatchtowerFeeReplacementRpc;
  signerAddress: string;
  isTron: boolean;
  maxFeePerGasWei: bigint;
  rpcTimeoutMs: number;
  candidates: readonly ChainReceiptCandidate[];
  recordMined: (candidate: ChainReceiptCandidate, blockNumber: number, status: number) => Promise<void>;
  recordReplacement: (candidate: ChainReceiptCandidate, replacementTxHash: string) => Promise<void>;
  sendReplacement: (tx: WatchtowerReplacementTxRequest) => Promise<{ hash?: string }>;
}): Promise<number> => {
  if (params.isTron || params.candidates.length === 0) return 0;
  // Probe EIP-1559 base fee first so non-1559 lanes never burn receipt probes on a backlog.
  if (!(await readMarketFees(params.provider, 0n, Math.min(params.rpcTimeoutMs, 1_000)).catch(() => null))) return 0;
  const minedNonces = new Set<number>();
  const pendingByNonce = new Map<number, { candidate: ChainReceiptCandidate; parsed: ParsedPendingEip1559 }>();
  for (const candidate of params.candidates) {
    const receipt = await withWatchtowerRpcTimeout(
      params.provider.send('eth_getTransactionReceipt', [candidate.txHash]), 'WATCHTOWER_TX_RECEIPT_READ', params.rpcTimeoutMs,
    ) as { blockNumber?: string; status?: string } | null;
    if (receipt?.blockNumber) {
      const block = Number(receipt.blockNumber), status = Number(receipt.status);
      if (Number.isSafeInteger(block) && block > 0 && (status === 0 || status === 1)) await params.recordMined(candidate, block, status);
      const minedTx = await withWatchtowerRpcTimeout(
        params.provider.send('eth_getTransactionByHash', [candidate.txHash]), 'WATCHTOWER_TX_PENDING_READ', params.rpcTimeoutMs,
      ).catch(() => null) as Record<string, unknown> | null;
      const nonce = minedTx ? parseHexBigInt(minedTx['nonce']) : null;
      if (nonce !== null) minedNonces.add(Number(nonce));
      continue;
    }
    const pending = await withWatchtowerRpcTimeout(
      params.provider.send('eth_getTransactionByHash', [candidate.txHash]), 'WATCHTOWER_TX_PENDING_READ', params.rpcTimeoutMs,
    ) as Record<string, unknown> | null;
    const parsed = pending ? parsePendingEip1559(pending, params.signerAddress) : null;
    if (!parsed) continue;
    const existing = pendingByNonce.get(parsed.nonce);
    if (!existing || parsed.maxFeePerGas > existing.parsed.maxFeePerGas || (parsed.maxFeePerGas === existing.parsed.maxFeePerGas && candidate.entry.createdAt >= existing.candidate.entry.createdAt)) {
      pendingByNonce.set(parsed.nonce, { candidate, parsed });
    }
  }
  let replacedCount = 0;
  for (const nonce of [...pendingByNonce.keys()].sort((a, b) => a - b)) {
    const best = pendingByNonce.get(nonce);
    if (minedNonces.has(nonce) || !best) continue;
    const result = await sendReplacementIfUnderpriced({
      provider: params.provider, parsed: best.parsed, maxFeePerGasWei: params.maxFeePerGasWei, rpcTimeoutMs: params.rpcTimeoutMs, sendReplacement: params.sendReplacement,
    });
    if (result.status === 'replaced' && result.replacementTxHash) {
      await params.recordReplacement(best.candidate, result.replacementTxHash);
      replacedCount += 1;
    }
  }
  return replacedCount;
};
