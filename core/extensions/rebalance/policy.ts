export interface RebalancePolicySnapshot {
  policyVersion: number;
  baseFee: bigint;
  liquidityFeeBps: bigint;
  gasFee: bigint;
}

export type RebalanceMatchingStrategy = 'amount' | 'time' | 'fee';

const PREFIX = 'rebalance-policy:';
const FORBIDDEN_REASON_CHARS = /[;=\x00-\x1f\x7f]/;

const requireValidReason = (reason: unknown): string => {
  if (
    typeof reason !== 'string' ||
    reason.trim().length === 0 ||
    FORBIDDEN_REASON_CHARS.test(reason)
  ) {
    throw new Error('REBALANCE_POLICY_REASON_INVALID');
  }
  return reason;
};

const requireNonNegativeBigInt = (value: unknown, field: string): bigint => {
  if (typeof value !== 'bigint' || value < 0n) {
    throw new Error(`REBALANCE_POLICY_FEE_INVALID: ${field}`);
  }
  return value;
};

export function normalizeRebalanceMatchingStrategy(
  strategy: unknown,
): RebalanceMatchingStrategy {
  return strategy === 'time' || strategy === 'fee' ? strategy : 'amount';
}

export function encodeRebalancePolicyMemo(reason: string, snapshot: RebalancePolicySnapshot): string {
  const safeReason = requireValidReason(reason);
  if (!snapshot || typeof snapshot !== 'object' || Array.isArray(snapshot)) {
    throw new Error('REBALANCE_POLICY_SNAPSHOT_INVALID');
  }
  const { policyVersion, baseFee, liquidityFeeBps, gasFee } = snapshot;
  if (!Number.isSafeInteger(policyVersion) || policyVersion < 0) {
    throw new Error('REBALANCE_POLICY_VERSION_INVALID');
  }
  const safeBaseFee = requireNonNegativeBigInt(baseFee, 'baseFee');
  const safeLiquidityFeeBps = requireNonNegativeBigInt(liquidityFeeBps, 'liquidityFeeBps');
  const safeGasFee = requireNonNegativeBigInt(gasFee, 'gasFee');
  return (
    `${PREFIX}` +
    `reason=${safeReason};` +
    `v=${policyVersion};` +
    `base=${safeBaseFee.toString()};` +
    `liq=${safeLiquidityFeeBps.toString()};` +
    `gas=${safeGasFee.toString()}`
  );
}
