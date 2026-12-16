export interface RebalancePolicySnapshot {
  policyVersion: number;
  baseFee: bigint;
  liquidityFeeBps: bigint;
  gasFee: bigint;
}

export type RebalanceMatchingStrategy = 'amount' | 'time' | 'fee';

const PREFIX = 'rebalance-policy:';

/** The hub writes its fee terms into the payment note; they are for machines, never a message to the person. */
export const isRebalancePolicyMemo = (note: string): boolean => note.startsWith(PREFIX);

export function normalizeRebalanceMatchingStrategy(
  strategy: unknown,
): RebalanceMatchingStrategy {
  return strategy === 'time' || strategy === 'fee' ? strategy : 'amount';
}

export function encodeRebalancePolicyMemo(reason: string, snapshot: RebalancePolicySnapshot): string {
  return (
    `${PREFIX}` +
    `reason=${reason};` +
    `v=${snapshot.policyVersion};` +
    `base=${snapshot.baseFee.toString()};` +
    `liq=${snapshot.liquidityFeeBps.toString()};` +
    `gas=${snapshot.gasFee.toString()}`
  );
}
