import type { Profile as GossipProfile } from '@xln/core/node/api/public/runtime-module';
import type { PaymentRouteQuote } from '@xln/core/node/api/payments/command';
import { calculateRequiredInboundForDesiredForward } from '@xln/core/protocol/htlc/utils';
import {
  quoteHop,
  type DeriveDeltaFn,
  type LocalReplicaLike,
} from '../../payment-routing';

export type { PaymentRouteQuote };

export const quoteRequiredInboundForForward = (
  desiredForward: bigint,
  feePPM: number,
  baseFee: bigint,
): bigint => calculateRequiredInboundForDesiredForward(desiredForward, feePPM, baseFee);

export const quotePaymentCandidateRoutes = (input: Readonly<{
  paths: readonly string[][];
  canonicalIds: ReadonlyMap<string, string>;
  replicaMap: ReadonlyMap<string, LocalReplicaLike>;
  profiles: readonly GossipProfile[];
  deriveDelta: DeriveDeltaFn;
  tokenId: number;
  recipientAmount: bigint;
  defaultUnknownHopFeePPM: number;
}>): PaymentRouteQuote[] => {
  const quotedRoutes: PaymentRouteQuote[] = [];
  for (const normalizedPath of input.paths) {
    const path = normalizedPath.map(id => input.canonicalIds.get(id) || id);
    const intermediaries = path.slice(1, -1);
    let downstreamAmount = input.recipientAmount;
    const intermediaryFeeByEntity = new Map<string, { fee: bigint; feePPM: number }>();
    let hasCapacity = true;
    for (let index = intermediaries.length - 1; index >= 0; index -= 1) {
      const intermediary = intermediaries[index]!;
      const nextHop = path[index + 2]!;
      const quote = quoteHop(
        input.replicaMap,
        input.profiles,
        input.deriveDelta,
        intermediary,
        nextHop,
        input.tokenId,
        downstreamAmount,
        input.defaultUnknownHopFeePPM,
      );
      if (!quote || quote.outCap < downstreamAmount) {
        hasCapacity = false;
        break;
      }
      const requiredInbound = quoteRequiredInboundForForward(
        downstreamAmount,
        quote.feePPM,
        quote.baseFee,
      );
      intermediaryFeeByEntity.set(intermediary, {
        fee: requiredInbound - downstreamAmount,
        feePPM: quote.feePPM,
      });
      downstreamAmount = requiredInbound;
    }
    if (!hasCapacity) continue;

    if (path.length > 1) {
      const senderQuote = quoteHop(
        input.replicaMap,
        input.profiles,
        input.deriveDelta,
        path[0]!,
        path[1]!,
        input.tokenId,
        downstreamAmount,
        input.defaultUnknownHopFeePPM,
      );
      if (!senderQuote || senderQuote.outCap < downstreamAmount) continue;
    }

    const senderAmount = downstreamAmount;
    const hops = path.slice(0, -1).map((from, index) => {
      const feeInfo = intermediaryFeeByEntity.get(from) || { fee: 0n, feePPM: 0 };
      return {
        from,
        to: path[index + 1]!,
        fee: feeInfo.fee,
        feePPM: feeInfo.feePPM,
      };
    });
    quotedRoutes.push({
      path,
      hops,
      totalFee: senderAmount - input.recipientAmount,
      senderAmount,
      recipientAmount: input.recipientAmount,
    });
  }
  return quotedRoutes;
};
