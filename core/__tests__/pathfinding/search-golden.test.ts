import { expect, test } from 'bun:test';
import { createHash } from 'node:crypto';

import type { AccountEdge, NetworkGraph } from '../../pathfinding/graph';
import { PathFinder } from '../../pathfinding/pathfinding';
import { safeStringify } from '../../protocol/serialization';

const seeded = (seed: number) => () => {
  seed = (Math.imul(seed, 1_664_525) + 1_013_904_223) >>> 0;
  return seed / 2 ** 32;
};

/** Hubs that link to each other, each with customers; fees, limits and gaps are drawn. */
const drawGraph = (random: () => number, hubs: number, customers: number): NetworkGraph => {
  const below = (n: number) => Math.floor(random() * n);
  const hubIds = Array.from({ length: hubs }, (_, i) => `hub-${i}`);
  const customerIds = Array.from({ length: customers }, (_, i) => `customer-${i}`);
  const edges = new Map<string, AccountEdge[]>();
  const link = (from: string, to: string) => {
    const list = edges.get(from) ?? [];
    edges.set(from, list);
    list.push({
      from, to, tokenId: random() < 0.95 ? 1 : 2, capacity: BigInt(200 + below(5_000)),
      baseFee: BigInt(below(3)), feePPM: below(4) * below(9_000), disabled: random() < 0.03,
    });
  };
  for (const from of hubIds) for (const to of hubIds) if (from !== to && random() < 0.8) link(from, to);
  for (const customer of customerIds) {
    for (let account = 0; account < 2; account += 1) {
      const hub = hubIds[below(hubs)]!;
      link(customer, hub);
      link(hub, customer);
    }
  }
  return {
    nodes: new Set([...hubIds, ...customerIds]), nonHubNodes: new Set(customerIds), edges, accountCapacities: new Map(),
  };
};

test('the search returns the routes of the reference search, in its order', () => {
  // The digest was taken from the search that looked up every hop in the full list of a hub. It also covers
  // a payment to oneself, a funded first Account and known own capacity. Paths, fees and amounts count exactly.
  // The probability is an estimate from Math.exp, whose last bit differs between macOS and Linux.
  const digest = createHash('sha256');
  let found = 0;
  for (let index = 0; index < 120; index += 1) {
    const random = seeded(index + 1);
    const finder = new PathFinder(drawGraph(random, index % 40 === 0 ? 30 : 2 + (index % 7), 12));
    for (const [source, target] of [['customer-0', 'customer-1'], ['customer-2', 'customer-2'], ['hub-0', 'customer-3']] as const) {
      for (const [maxRoutes, funded, own] of [
        [50, undefined, undefined], [1, undefined, undefined], [50, 'hub-1', undefined], [50, undefined, () => 900n],
      ] as const) {
        const routes = finder.findRoutes(source, target, 150n, 1, maxRoutes, funded, own);
        found += routes.length;
        digest.update(safeStringify(routes.map(route => ({
          ...route, probability: route.probability.toPrecision(6),
        }))));
      }
    }
  }
  expect({ found, digest: digest.digest('hex') }).toEqual({
    found: 18990,
    digest: '31af3e9c7b7da9fd4fc45c677c78c6609c4b1bea1f6a33a67120c33fcad17952',
  });
}, 30_000);
