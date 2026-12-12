import { describe, expect, test } from 'bun:test';
import { HTLC } from '../../config/constants';
import type { NetworkGraph } from '../../pathfinding/graph';
import { PathFinder } from '../../pathfinding/pathfinding';

const buildLinearGraph = (hops: number): NetworkGraph => {
  const nodes = new Set<string>();
  const edges = new Map<string, Array<{
    from: string;
    to: string;
    tokenId: number;
    capacity: bigint;
    baseFee: bigint;
    feePPM: number;
    disabled: boolean;
  }>>();
  const accountCapacities = new Map<string, { outbound: bigint; inbound: bigint }>();
  const amount = 10_000n;
  for (let i = 0; i <= hops; i++) {
    const id = `0x${(i + 1).toString(16).padStart(64, '0')}`;
    nodes.add(id);
    accountCapacities.set(id, { outbound: amount, inbound: amount });
  }
  const ids = [...nodes];
  for (let i = 0; i < hops; i++) {
    edges.set(ids[i]!, [{
      from: ids[i]!,
      to: ids[i + 1]!,
      tokenId: 1,
      capacity: amount,
      baseFee: 0n,
      feePPM: 0,
      disabled: false,
    }]);
  }
  return { nodes, edges, accountCapacities };
};

describe('PathFinder hop ceiling', () => {
  test('accepts a route at exact HTLC.MAX_HOPS and refuses any route exceeding it', () => {
    const maxGraph = buildLinearGraph(HTLC.MAX_HOPS);
    const maxNodes = [...maxGraph.nodes];
    const okRoutes = new PathFinder(maxGraph).findRoutes(maxNodes[0]!, maxNodes.at(-1)!, 1_000n, 1);
    expect(okRoutes).toHaveLength(1);
    expect(okRoutes[0]!.hops).toHaveLength(HTLC.MAX_HOPS);

    const overGraph = buildLinearGraph(HTLC.MAX_HOPS + 1);
    const overNodes = [...overGraph.nodes];
    expect(new PathFinder(overGraph).findRoutes(overNodes[0]!, overNodes.at(-1)!, 1_000n, 1)).toEqual([]);
  });
});
