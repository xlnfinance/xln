import { describe, expect, test } from 'bun:test';
import { MAX_ROUTING_BASE_FEE } from '../../pathfinding/fees';
import type { AccountEdge, NetworkGraph } from '../../pathfinding/graph';
import { PathFinder } from '../../pathfinding/pathfinding';

const addEdge = (edges: Map<string, AccountEdge[]>, edge: AccountEdge) => {
  const list = edges.get(edge.from) ?? [];
  list.push(edge);
  edges.set(edge.from, list);
};

describe('PathFinder adversarial hardening (A04-02)', () => {
  test('dense zero-fee clique stays bounded in time and returns valid routes', () => {
    const count = 80;
    const nodes = new Set<string>();
    const edges = new Map<string, AccountEdge[]>();
    for (let i = 0; i < count; i += 1) nodes.add(`h-${i}`);
    for (let i = 0; i < count; i += 1) {
      for (let j = 0; j < count; j += 1) {
        if (i === j) continue;
        addEdge(edges, {
          from: `h-${i}`,
          to: `h-${j}`,
          tokenId: 1,
          capacity: 10_000n,
          baseFee: 0n,
          feePPM: 0,
          disabled: false,
        });
      }
    }
    const graph: NetworkGraph = { nodes, edges, accountCapacities: new Map() };
    const start = performance.now();
    const routes = new PathFinder(graph).findRoutes('h-0', `h-${count - 1}`, 100n, 1, 20);
    const elapsedMs = performance.now() - start;
    expect(routes.length).toBeGreaterThan(0);
    expect(routes.length).toBeLessThanOrEqual(20);
    expect(elapsedMs).toBeLessThan(2_000);
    for (const route of routes) {
      expect(Number.isFinite(route.probability)).toBe(true);
      expect(route.probability).toBeGreaterThanOrEqual(0.01);
      expect(route.probability).toBeLessThanOrEqual(1);
    }
  });

  test('ignores edges with baseFee above MAX_ROUTING_BASE_FEE and routes around them', () => {
    const nodes = new Set(['s', 'evil', 'good', 't']);
    const edges = new Map<string, AccountEdge[]>();
    const hugeBase = 10n ** 500n;
    expect(hugeBase > MAX_ROUTING_BASE_FEE).toBe(true);
    for (const edge of [
      { from: 's', to: 'evil', tokenId: 1, capacity: 10n ** 600n, baseFee: 0n, feePPM: 0, disabled: false },
      { from: 'evil', to: 't', tokenId: 1, capacity: 10n ** 600n, baseFee: hugeBase, feePPM: 0, disabled: false },
      { from: 's', to: 'good', tokenId: 1, capacity: 1_000n, baseFee: 0n, feePPM: 0, disabled: false },
      { from: 'good', to: 't', tokenId: 1, capacity: 1_000n, baseFee: 1n, feePPM: 0, disabled: false },
    ]) addEdge(edges, edge);
    const routes = new PathFinder({ nodes, edges, accountCapacities: new Map() }).findRoutes('s', 't', 10n, 1);
    expect(routes).toHaveLength(1);
    expect(routes[0]!.path).toEqual(['s', 'good', 't']);
    expect(routes[0]!.totalAmount).toBe(11n);
  });

  test('high-fee 999_999 ppm chain terminates without BigInt blowup or NaN probability', () => {
    const nodes = new Set<string>();
    const edges = new Map<string, AccountEdge[]>();
    const hops = 60;
    const giantCap = 10n ** 400n;
    for (let i = 0; i <= hops; i += 1) nodes.add(`n-${i}`);
    for (let i = 0; i < hops; i += 1) {
      addEdge(edges, {
        from: `n-${i}`,
        to: `n-${i + 1}`,
        tokenId: 1,
        capacity: giantCap,
        baseFee: 0n,
        feePPM: 999_999,
        disabled: false,
      });
    }
    const start = performance.now();
    const routes = new PathFinder({ nodes, edges, accountCapacities: new Map() }).findRoutes('n-0', `n-${hops}`, 10n, 1);
    expect(performance.now() - start).toBeLessThan(1_000);
    // 10 * 10^(6*59) exceeds uint256 MAX_QUOTE_AMOUNT, so it fails closed cleanly.
    expect(routes).toEqual([]);
  });

  test('probability stays finite in [0.01, 1] when capacity exceeds Number.MAX_VALUE and maxRoutes is unbounded', () => {
    const giant = 10n ** 400n;
    const nodes = new Set(['s', 'h', 't']);
    const edges = new Map<string, AccountEdge[]>();
    addEdge(edges, { from: 's', to: 'h', tokenId: 1, capacity: giant, baseFee: 0n, feePPM: 0, disabled: false });
    addEdge(edges, { from: 'h', to: 't', tokenId: 1, capacity: giant, baseFee: 0n, feePPM: 0, disabled: false });
    const finder = new PathFinder({ nodes, edges, accountCapacities: new Map() });
    expect(finder.findRoutes('s', 't', 100n, 1, 0)).toEqual([]);
    expect(finder.findRoutes('s', 't', 100n, 1, -5)).toEqual([]);
    expect(finder.findRoutes('s', 't', 100n, 1, Number.NaN)).toEqual([]);
    const routes = finder.findRoutes('s', 't', 1n << 255n, 1, Number.POSITIVE_INFINITY);
    expect(routes).toEqual([]);
    const overMax = finder.findRoutes('s', 't', 1n << 256n, 1, 5);
    expect(overMax).toEqual([]);
    const valid = finder.findRoutes('s', 't', 1n << 255n, 1, 5);
    expect(valid).toHaveLength(1);
    expect(valid[0]!.probability).toBe(1);
    // Exact double-precision overflow case where both carried and capacity are finite BigInts >= Number.MAX_VALUE
    const nearMax = 1n << 255n;
    const midEdges = new Map<string, AccountEdge[]>();
    addEdge(midEdges, { from: 's', to: 'h', tokenId: 1, capacity: nearMax, baseFee: 0n, feePPM: 0, disabled: false });
    addEdge(midEdges, { from: 'h', to: 't', tokenId: 1, capacity: nearMax, baseFee: 0n, feePPM: 0, disabled: false });
    const exact = new PathFinder({ nodes, edges: midEdges, accountCapacities: new Map() }).findRoutes('s', 't', nearMax, 1, 5);
    expect(exact).toHaveLength(1);
    expect(Number.isFinite(exact[0]!.probability)).toBe(true);
    expect(exact[0]!.probability).toBeGreaterThanOrEqual(0.01);
    expect(exact[0]!.probability).toBeLessThanOrEqual(1);
    // Waived first hop with capacity far below carried amount also stays finite.
    const smallFirst = new Map<string, AccountEdge[]>();
    addEdge(smallFirst, { from: 's', to: 'h', tokenId: 1, capacity: 1n, baseFee: 0n, feePPM: 0, disabled: false });
    addEdge(smallFirst, { from: 'h', to: 't', tokenId: 1, capacity: nearMax, baseFee: 0n, feePPM: 0, disabled: false });
    const waived = new PathFinder({ nodes, edges: smallFirst, accountCapacities: new Map() }).findRoutes('s', 't', nearMax, 1, 5, 'h');
    expect(waived).toHaveLength(1);
    expect(Number.isFinite(waived[0]!.probability)).toBe(true);
    expect(waived[0]!.probability).toBe(0.01);
  });
});
