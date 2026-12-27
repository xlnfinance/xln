import { JURISDICTION } from '../../../config/constants';
import type { JPrefixAttestation, JPrefixClaim } from '../../../types/jurisdiction-events';

export const heartbeat = JURISDICTION.JBLOCK_LIVENESS_INTERVAL;

const positions = (claim: JPrefixClaim) => ({
  firstHash: claim.baseHeight + 1,
  successorHash: (claim.blocks.at(-1)?.blockNumber ?? claim.baseHeight) + 1,
  heartbeatHash: claim.baseHeight + heartbeat,
  checkpointHash: claim.scannedThroughHeight - (claim.scannedThroughHeight % heartbeat),
});

type Anchors = Partial<Record<keyof ReturnType<typeof positions>, string>>;

export const prefixAnchors = (
  claim: JPrefixClaim,
  source: (key: keyof Anchors, height: number) => string | undefined,
): Anchors => {
  const result: Anchors = {};
  const heights = positions(claim);
  const seen = new Set(claim.blocks.map(block => block.blockNumber));
  for (const key of Object.keys(heights) as (keyof Anchors)[]) {
    const height = heights[key];
    const valid = height > claim.baseHeight && height < claim.scannedThroughHeight && !seen.has(height);
    const hash = source(key, height);
    if (valid && hash !== undefined) {
      result[key] = hash;
      seen.add(height);
    }
  }
  return result;
};

export function* signedJAnchors(head: JPrefixAttestation) {
  yield { jHeight: head.scannedThroughHeight, jBlockHash: head.tipBlockHash };
  for (const block of head.blocks) yield { jHeight: block.blockNumber, jBlockHash: block.blockHash };
  const heights = positions(head);
  for (const key of Object.keys(heights) as (keyof Anchors)[]) {
    const hash = head[key];
    if (hash) yield { jHeight: heights[key], jBlockHash: hash };
  }
}
