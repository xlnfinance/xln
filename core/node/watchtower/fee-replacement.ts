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
export type WatchtowerReplacementTxRequest = {
  to: string; data: string; nonce: number; gasLimit: bigint;
  value: bigint; maxFeePerGas: bigint; maxPriorityFeePerGas: bigint;
};
type WatchtowerRepriceResult =
  | { status: 'replaced'; replacementTxHash: string; nonce: number; maxFeePerGas: bigint; maxPriorityFeePerGas: bigint }
  | { status: 'adequate' | 'exceeds_cap' | 'fee_unavailable' };

type ParsedPendingEip1559 = WatchtowerReplacementTxRequest;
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

const parseHexBigInt = (raw: unknown): bigint | null =>
  typeof raw === 'string' && /^0x[0-9a-fA-F]+$/.test(raw) ? BigInt(raw) : null;

const parsePendingEip1559 = (pending: Record<string, unknown>, signerAddress: string): ParsedPendingEip1559 | null => {
  if (pending['blockNumber'] !== undefined && pending['blockNumber'] !== null) return null;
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
  parsed: ParsedPendingEip1559;
  market: { baseFee: bigint; marketPriority: bigint };
  maxFeePerGasWei: bigint;
  sendReplacement: (tx: WatchtowerReplacementTxRequest) => Promise<{ hash?: string }>;
}): Promise<WatchtowerRepriceResult> => {
  const { parsed, market } = params;
  const feeHeadroom = parsed.maxFeePerGas - market.baseFee;
  const effectiveTip = feeHeadroom <= 0n
    ? 0n
    : feeHeadroom < parsed.maxPriorityFeePerGas ? feeHeadroom : parsed.maxPriorityFeePerGas;
  if (
    feeHeadroom > 0n
    && parsed.maxFeePerGas >= market.baseFee + market.marketPriority
    && effectiveTip >= market.marketPriority
  ) return { status: 'adequate' };
  const prior = { type: 2 as const, maxFeePerGas: parsed.maxFeePerGas, maxPriorityFeePerGas: parsed.maxPriorityFeePerGas };
  const desired = suggestReplacementFees(
    prior,
    { maxFeePerGas: market.baseFee * 2n + market.marketPriority, maxPriorityFeePerGas: market.marketPriority },
    WATCHTOWER_REPLACEMENT_BUMP_BPS,
  );
  let nextFees = desired;
  if (desired.maxFeePerGas > params.maxFeePerGasWei) {
    const minViable = suggestReplacementFees(
      prior,
      { maxFeePerGas: market.baseFee + market.marketPriority, maxPriorityFeePerGas: market.marketPriority },
      WATCHTOWER_REPLACEMENT_BUMP_BPS,
    );
    if (minViable.maxFeePerGas > params.maxFeePerGasWei) return { status: 'exceeds_cap' };
    nextFees = {
      maxFeePerGas: params.maxFeePerGasWei,
      maxPriorityFeePerGas: desired.maxPriorityFeePerGas <= params.maxFeePerGasWei
        ? desired.maxPriorityFeePerGas
        : params.maxFeePerGasWei,
    };
  }
  const sent = await params.sendReplacement({ ...parsed, ...nextFees });
  return { status: 'replaced', replacementTxHash: String(sent.hash || ''), nonce: parsed.nonce, ...nextFees };
};

/** Probes unmined receipts on one `(chainId, rpcUrl)` lane and reprices ascending by nonce (lowest first). */
export const repriceChainStuckWatchtowerTxs = async (params: {
  provider: WatchtowerFeeReplacementRpc;
  signerAddress: string;
  isTron: boolean;
  maxFeePerGasWei: bigint;
  rpcTimeoutMs: number;
  totalBudgetMs?: number;
  candidates: readonly ChainReceiptCandidate[];
  recordMined: (candidate: ChainReceiptCandidate, blockNumber: number, status: number) => Promise<void>;
  recordReplacement: (candidate: ChainReceiptCandidate, replacementTxHash: string) => Promise<void>;
  sendReplacement: (tx: WatchtowerReplacementTxRequest) => Promise<{ hash?: string }>;
  onCandidateError?: (target: string, error: unknown) => void;
}): Promise<number> => {
  if (params.isTron || params.candidates.length === 0) return 0;
  const deadline = Date.now() + Math.max(1, params.totalBudgetMs ?? Math.max(params.rpcTimeoutMs * 2, 10_000));
  const remainingTimeout = (): number => Math.min(params.rpcTimeoutMs, Math.max(0, deadline - Date.now()));
  // Probe EIP-1559 base fee first so non-1559 lanes never burn receipt probes on a backlog.
  const firstBudget = remainingTimeout();
  if (firstBudget <= 0) return 0;
  const market = await readMarketFees(params.provider, 0n, Math.min(firstBudget, 1_000)).catch(() => null);
  if (!market) return 0;
  const minedNonces = new Set<number>();
  const pendingByNonce = new Map<number, { candidate: ChainReceiptCandidate; parsed: ParsedPendingEip1559 }>();
  for (const candidate of params.candidates) {
    const budget = remainingTimeout();
    if (budget <= 0) break;
    try {
      const receipt = await withWatchtowerRpcTimeout(
        params.provider.send('eth_getTransactionReceipt', [candidate.txHash]), 'WATCHTOWER_TX_RECEIPT_READ', budget,
      ) as { blockNumber?: string; status?: string } | null;
      if (receipt?.blockNumber) {
        const block = Number(receipt.blockNumber), status = Number(receipt.status);
        if (Number.isSafeInteger(block) && block > 0 && (status === 0 || status === 1)) await params.recordMined(candidate, block, status);
        const nonceBudget = remainingTimeout();
        if (nonceBudget > 0) {
          const minedTx = await withWatchtowerRpcTimeout(
            params.provider.send('eth_getTransactionByHash', [candidate.txHash]), 'WATCHTOWER_TX_PENDING_READ', nonceBudget,
          ).catch(() => null) as Record<string, unknown> | null;
          const nonce = minedTx ? parseHexBigInt(minedTx['nonce']) : null;
          if (nonce !== null) minedNonces.add(Number(nonce));
        }
        continue;
      }
      const txBudget = remainingTimeout();
      if (txBudget <= 0) break;
      const pending = await withWatchtowerRpcTimeout(
        params.provider.send('eth_getTransactionByHash', [candidate.txHash]), 'WATCHTOWER_TX_PENDING_READ', txBudget,
      ) as Record<string, unknown> | null;
      const parsed = pending ? parsePendingEip1559(pending, params.signerAddress) : null;
      if (!parsed) continue;
      const existing = pendingByNonce.get(parsed.nonce);
      if (!existing || parsed.maxFeePerGas > existing.parsed.maxFeePerGas || (parsed.maxFeePerGas === existing.parsed.maxFeePerGas && candidate.entry.createdAt >= existing.candidate.entry.createdAt)) {
        pendingByNonce.set(parsed.nonce, { candidate, parsed });
      }
    } catch (error) {
      params.onCandidateError?.(candidate.txHash, error);
    }
  }
  let replacedCount = 0;
  for (const nonce of [...pendingByNonce.keys()].sort((a, b) => a - b)) {
    if (remainingTimeout() <= 0) break;
    const best = pendingByNonce.get(nonce);
    if (minedNonces.has(nonce) || !best) continue;
    try {
      const effectiveMarket = market.marketPriority > 0n ? market : { baseFee: market.baseFee, marketPriority: best.parsed.maxPriorityFeePerGas };
      const result = await sendReplacementIfUnderpriced({
        parsed: best.parsed,
        market: effectiveMarket,
        maxFeePerGasWei: params.maxFeePerGasWei,
        sendReplacement: params.sendReplacement,
      });
      if (result.status === 'replaced' && result.replacementTxHash) {
        await params.recordReplacement(best.candidate, result.replacementTxHash);
        replacedCount += 1;
      }
    } catch (error) {
      params.onCandidateError?.(`nonce:${nonce}`, error);
    }
  }
  return replacedCount;
};
