import type { GraphPaymentJob } from './graph3d-types';
import { parseTokenAmountInput } from '../../../components/Entity/assets/token-amount-input';
import type { GraphReplicaLike } from './graph3d-helpers';

export function parseGraphPaymentAmount(amount: string, decimals: number): bigint {
  return parseTokenAmountInput(amount, decimals);
}

export function buildGraphPaymentInput(
  job: GraphPaymentJob,
  signerId: string,
  route: string[],
  decimals: number,
  maxSenderDebit: bigint,
) {
  if (route.length < 2) throw new Error(`Invalid route: expected at least 2 entities, got ${route.length}`);
  if (route[0] !== job.from || route[route.length - 1] !== job.to) {
    throw new Error(`Route mismatch: expected ${job.from} → ${job.to}, got ${route[0]} → ${route[route.length - 1]}`);
  }
  return {
    entityId: job.from,
    signerId,
    entityTxs: [
      {
        type: 'htlcPayment' as const,
        data: {
          targetEntityId: job.to,
          tokenId: job.tokenId,
          amount: parseGraphPaymentAmount(job.amount, decimals),
          maxSenderDebit,
          route,
          deliveryMode: 'instant' as const,
          description: `Bird view payment: ${job.amount}`,
        },
      },
    ],
  };
}

export function collectGraphTokenIds(replicas: Map<string, GraphReplicaLike>): number[] {
  const tokenIds = new Set<number>([1]);
  for (const replica of replicas.values()) {
    const reserves = replica?.state?.reserves;
    if (!(reserves instanceof Map)) continue;
    for (const tokenIdValue of reserves.keys()) {
      const tokenId = Number(tokenIdValue);
      if (Number.isFinite(tokenId)) tokenIds.add(tokenId);
    }
  }
  return [...tokenIds].sort((left, right) => left - right);
}
