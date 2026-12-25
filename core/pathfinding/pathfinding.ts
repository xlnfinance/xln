/**
 * Dijkstra Pathfinding Implementation for Payment Routing
 * Finds optimal payment routes through the network
 */

import type { NetworkGraph, AccountEdge } from './graph';
import { HTLC } from '../config/constants';
import { calculateRequiredInboundForDesiredForward } from '../protocol/htlc/utils';

export interface PaymentRoute {
  path: string[]; // Array of entity IDs from source to target
  hops: Array<{
    from: string;
    to: string;
    fee: bigint;
    feePPM: number;
  }>;
  totalFee: bigint;
  totalAmount: bigint; // Amount including fees
  probability: number; // Success probability estimate (0-1)
}

/**
 * Priority queue entry for Dijkstra
 */
interface QueueEntry {
  cost: bigint;
  node: string;
  path: string[];
  totalFee: bigint;
}

interface MinHeapItem<T> {
  key: bigint;
  seq: number;
  value: T;
}

class DeterministicMinHeap<T> {
  private readonly items: Array<MinHeapItem<T>> = [];
  private nextSeq = 0;

  get size(): number {
    return this.items.length;
  }

  private isLess(a: MinHeapItem<T>, b: MinHeapItem<T>): boolean {
    if (a.key < b.key) return true;
    if (a.key > b.key) return false;
    return a.seq < b.seq;
  }

  push(key: bigint, value: T): void {
    const item: MinHeapItem<T> = { key, seq: this.nextSeq++, value };
    this.items.push(item);
    let idx = this.items.length - 1;
    while (idx > 0) {
      const parent = (idx - 1) >> 1;
      const parentItem = this.items[parent];
      const curItem = this.items[idx];
      if (!parentItem || !curItem || !this.isLess(curItem, parentItem)) break;
      this.items[parent] = curItem;
      this.items[idx] = parentItem;
      idx = parent;
    }
  }

  pop(): T | undefined {
    const first = this.items[0];
    if (!first) return undefined;
    const last = this.items.pop();
    if (this.items.length > 0 && last) {
      this.items[0] = last;
      let idx = 0;
      const len = this.items.length;
      while (true) {
        const left = (idx << 1) + 1;
        const right = left + 1;
        let smallest = idx;
        const leftItem = this.items[left];
        const smallestItem = this.items[smallest];
        if (left < len && leftItem && smallestItem && this.isLess(leftItem, smallestItem)) smallest = left;
        const rightItem = this.items[right];
        const nextSmallest = this.items[smallest];
        if (right < len && rightItem && nextSmallest && this.isLess(rightItem, nextSmallest)) smallest = right;
        if (smallest === idx) break;
        const cur = this.items[idx];
        const chosen = this.items[smallest];
        if (!cur || !chosen) break;
        this.items[idx] = chosen;
        this.items[smallest] = cur;
        idx = smallest;
      }
    }
    return first.value;
  }
}

/**
 * A wallet knows the free capacity of its own Accounts exactly. Its published edge is rounded down to hide the
 * balance, so as a limit it would keep up to a tenth of the balance from being paid.
 */
const edgeCapacity = (edge: AccountEdge, source: string, firstHopCapacity?: (nextHop: string) => bigint): bigint =>
  edge.from === source && firstHopCapacity ? firstHopCapacity(edge.to) : edge.capacity;

/** The edges of one node that a route to one target may take, in the order of the graph. */
type RouteEdges = { inOrder: AccountEdge[]; byPeer: Map<string, AccountEdge> };

type PathQuote = { edges: AccountEdge[]; amounts: bigint[]; totalAmount: bigint };

export class PathFinder {
  /** Of the running search. A hub has thousands of customers: they are passed over once, not at every step. */
  private routeEdges = new Map<string, RouteEdges>();
  private target = '';
  /** Paths that all searches of this finder have quoted: what they cost, by a count that is equal on every machine. */
  steps = 0;

  constructor(private graph: NetworkGraph) {}

  private edgesFrom(node: string, tokenId: number): RouteEdges {
    const known = this.routeEdges.get(node);
    if (known) return known;
    const found: RouteEdges = { inOrder: [], byPeer: new Map() };
    for (const edge of this.graph.edges.get(node) ?? []) {
      // Non-hub entities may originate or receive payments, never transit them.
      if (edge.tokenId !== tokenId || (edge.to !== this.target && this.graph.nonHubNodes?.has(edge.to))) continue;
      found.inOrder.push(edge);
      if (!found.byPeer.has(edge.to)) found.byPeer.set(edge.to, edge);
    }
    this.routeEdges.set(node, found);
    return found;
  }

  /**
   * Find payment routes using modified Dijkstra algorithm
   * Returns up to maxRoutes sorted by total fees
   */
  findRoutes(
    source: string,
    target: string,
    amount: bigint,
    tokenId: number,
    maxRoutes: number = 100,
    fundingAccountId?: string,
    firstHopCapacity?: (nextHop: string) => bigint,
  ): PaymentRoute[] {
    const isSelfRoute = source === target;
    if (!this.graph.nodes.has(source) || !this.graph.nodes.has(target)) return [];
    this.routeEdges = new Map();
    this.target = target;

    const routes: PaymentRoute[] = [];
    const discoveredTargetRoutes: PaymentRoute[] = [];
    const seenTargetPaths = new Set<string>();
    // Prune dead-end subgraphs exactly via reverse fee-aware min-inbound Dijkstra;
    // keep the global MAX_PATHFINDER_POPS bound without per-node caps that can
    // drop valid routes when many cheaper prefixes traverse the same hub.
    const MAX_PATHFINDER_POPS = 4_096;
    const HOP_TIE_BREAKER_SCALE = 1_024n;
    const { settledMinReq, frontierFloor, nextHop } = this.buildTargetMinInbound(
      source,
      target,
      amount,
      tokenId,
      fundingAccountId,
      firstHopCapacity,
    );
    if (!isSelfRoute && frontierFloor === null && !settledMinReq.has(source)) return [];
    let pops = 0;

    // Priority queue: (cost, FIFO seq) deterministic binary min-heap.
    const queue = new DeterministicMinHeap<QueueEntry>();
    queue.push(0n, {
      cost: 0n,
      node: source,
      path: [source],
      totalFee: 0n,
    });

    while (queue.size > 0 && routes.length < maxRoutes) {
      pops += 1;
      if (pops > MAX_PATHFINDER_POPS) break;
      const current = queue.pop();
      if (!current) break;

      // Found target - build route
      if (current.node === target && current.path.length > 1) {
        const quote = this.quotePath(current.path, amount, tokenId);
        if (quote && this.capacityFits(quote, Boolean(fundingAccountId), firstHopCapacity)) {
          routes.push(this.buildRoute(current.path, quote, amount));
        }
        continue;
      }

      // Non-hub entities may originate or receive payments, never transit them.
      if (current.node !== source && current.node !== target && this.graph.nonHubNodes?.has(current.node)) continue;

      // Respect the HTLC hop ceiling so pathfinding never emits un-admittable >MAX_HOPS routes.
      if (current.path.length > HTLC.MAX_HOPS) continue;

      // Explore neighbors
      for (const edge of this.edgesFrom(current.node, tokenId).inOrder) {
        // Funding is a read-only quote for one existing first Account. It never
        // grants credit or permits an alternative first hop to escape admission.
        if (current.node === source && fundingAccountId && edge.to !== fundingAccountId) continue;
        // Skip if disabled or cannot reach target
        if (edge.disabled) continue;
        const requiredAtNext = settledMinReq.get(edge.to) ?? frontierFloor;
        if (requiredAtNext === null) continue;

        // The HTLC envelope permits self-pay only with two or more unique
        // intermediates. Close that cycle once; never repeat an intermediate
        // or advertise a zero-hop / same-Account round trip as a payment.
        const closesSelfRoute = isSelfRoute && edge.to === target && current.path.length >= 3;
        if (current.path.includes(edge.to) && !closesSelfRoute) continue;

        // Prune prefixes that cannot carry even the minimum feasible downstream
        // inbound required at edge.to (computed by backward fee-aware Dijkstra).
        // On edge (u -> v), edge.feePPM/baseFee belong to u and are charged on
        // the incoming hop into u, so edge (u -> v) itself carries requiredAtNext.
        if (!(current.node === source && fundingAccountId)
          && requiredAtNext > edgeCapacity(edge, source, firstHopCapacity)) continue;
        const nextPath = [...current.path, edge.to];
        this.steps += 1;
        const prefix = this.quotePath(nextPath, requiredAtNext, tokenId);
        if (!prefix) continue;
        const newTotalFee = prefix.totalAmount - amount;
        const nextHops = nextPath.length - 1;
        const score = newTotalFee * HOP_TIE_BREAKER_SCALE + BigInt(nextHops);
        if (!this.capacityFits(prefix, Boolean(fundingAccountId), firstHopCapacity)) continue;
        if (edge.to === target && requiredAtNext === amount && nextPath.length > 1) {
          const targetKey = nextPath.join('\0');
          if (!seenTargetPaths.has(targetKey)) {
            seenTargetPaths.add(targetKey);
            discoveredTargetRoutes.push(this.buildRoute(nextPath, prefix, amount));
          }
        }

        // Add to queue with updated cost (micro hop tie-breaker favors fewer hops)
        queue.push(score, {
          cost: score,
          node: edge.to,
          path: nextPath,
          totalFee: newTotalFee,
        });
      }
    }

    if (routes.length < maxRoutes && discoveredTargetRoutes.length > 0) {
      const includedPaths = new Set(routes.map(route => route.path.join('\0')));
      const sortedDiscovered = discoveredTargetRoutes.sort((a, b) => {
        if (a.totalFee < b.totalFee) return -1;
        if (a.totalFee > b.totalFee) return 1;
        return a.hops.length - b.hops.length;
      });
      for (const route of sortedDiscovered) {
        if (routes.length >= maxRoutes) break;
        const key = route.path.join('\0');
        if (includedPaths.has(key)) continue;
        includedPaths.add(key);
        routes.push(route);
      }
    }

    // Equal-cost prefixes can consume the forward budget before reaching a target.
    if (routes.length === 0 && maxRoutes > 0 && !isSelfRoute) {
      const path = this.reversePath(source, target, nextHop);
      const quote = path && this.quotePath(path, amount, tokenId);
      if (quote && this.capacityFits(quote, Boolean(fundingAccountId), firstHopCapacity)) {
        routes.push(this.buildRoute(path, quote, amount));
      }
    }

    // Sort routes by total fee, then fewer hops
    return routes.sort((a, b) => {
      if (a.totalFee < b.totalFee) return -1;
      if (a.totalFee > b.totalFee) return 1;
      return a.hops.length - b.hops.length;
    });
  }

  private reversePath(source: string, target: string, nextHop: ReadonlyMap<string, string>): string[] | null {
    const path = [source];
    let current = source;
    for (let hop = 0; hop < HTLC.MAX_HOPS; hop++) {
      const next = nextHop.get(current);
      if (!next || path.includes(next)) return null;
      path.push(next);
      if (next === target) return path;
      current = next;
    }
    return null;
  }

  private buildTargetMinInbound(
    source: string,
    target: string,
    amount: bigint,
    tokenId: number,
    fundingAccountId?: string,
    firstHopCapacity?: (nextHop: string) => bigint,
  ): { settledMinReq: Map<string, bigint>; frontierFloor: bigint | null; nextHop: Map<string, string> } {
    const incoming = new Map<string, AccountEdge[]>();
    for (const edges of this.graph.edges.values()) {
      for (const edge of edges) {
        if (edge.tokenId !== tokenId || edge.disabled) continue;
        if (!Number.isInteger(edge.feePPM) || edge.feePPM < 0 || edge.feePPM >= 1_000_000) continue;
        if (edge.to !== target && this.graph.nonHubNodes?.has(edge.to)) continue;
        if (edge.from === source) {
          if (fundingAccountId && edge.to !== fundingAccountId) continue;
          if (!fundingAccountId && amount > edgeCapacity(edge, source, firstHopCapacity)) continue;
        } else {
          if (this.graph.nonHubNodes?.has(edge.from)) continue;
          if (amount > edge.capacity) continue;
        }
        const list = incoming.get(edge.to);
        if (list) list.push(edge);
        else incoming.set(edge.to, [edge]);
      }
    }
    const MAX_REVERSE_POPS = 16_384;
    const minReq = new Map<string, bigint>([[target, amount]]);
    const settledMinReq = new Map<string, bigint>();
    const nextHop = new Map<string, string>();
    const queue = new DeterministicMinHeap<{ node: string; req: bigint }>();
    queue.push(amount, { node: target, req: amount });
    let reversePops = 0;
    let frontierFloor: bigint | null = null;
    while (queue.size > 0) {
      const current = queue.pop();
      if (!current) break;
      const best = minReq.get(current.node);
      if (best === undefined || current.req > best) continue;
      reversePops += 1;
      if (reversePops > MAX_REVERSE_POPS) {
        frontierFloor = current.req;
        break;
      }
      settledMinReq.set(current.node, current.req);
      const prevEdges = incoming.get(current.node);
      if (!prevEdges) continue;
      for (const edge of prevEdges) {
        if (edge.from === source && fundingAccountId) {
          // Funding overrides first-hop capacity check.
        } else if (current.req > edgeCapacity(edge, source, firstHopCapacity)) {
          continue;
        }
        const upstreamReq = edge.from === source
          ? current.req
          : calculateRequiredInboundForDesiredForward(current.req, edge.feePPM, edge.baseFee);
        const known = minReq.get(edge.from);
        if (known === undefined || upstreamReq < known) {
          minReq.set(edge.from, upstreamReq);
          nextHop.set(edge.from, current.node);
          queue.push(upstreamReq, { node: edge.from, req: upstreamReq });
        }
      }
    }
    return { settledMinReq, frontierFloor, nextHop };
  }

  private capacityFits(
    { edges, amounts }: PathQuote,
    fundingFirstAccount: boolean,
    firstHopCapacity?: (nextHop: string) => bigint,
  ): boolean {
    return edges.every((edge, index) => {
      if (index === 0 && fundingFirstAccount) return true;
      const carried = amounts[index];
      return carried !== undefined
        && carried <= edgeCapacity(edge, edge.from, index === 0 ? firstHopCapacity : undefined);
    });
  }

  /** What every Account of the path must carry for the last one to carry `amount`. Runs at every step of the search. */
  private quotePath(path: readonly string[], amount: bigint, tokenId: number): PathQuote | null {
    const edges: AccountEdge[] = [];
    let from: string | undefined;
    for (const node of path) {
      const last = from;
      from = node;
      if (last === undefined) continue;
      const edge = this.edgesFrom(last, tokenId).byPeer.get(node);
      if (!edge || !Number.isInteger(edge.feePPM) || edge.feePPM < 0 || edge.feePPM >= 1_000_000) return null;
      edges.push(edge);
    }
    const amounts = new Array<bigint>(edges.length).fill(amount);
    // Same fee inversion and intermediary ownership as quoteHtlcPaymentRoute.
    // The sender does not pay itself a routing fee; the last Account locks
    // exactly the recipient amount, with its hub's fee on the preceding Account.
    let carried = amount;
    for (let i = edges.length - 1; i >= 1; i--) {
      const edge = edges[i];
      if (!edge) return null;
      carried = calculateRequiredInboundForDesiredForward(carried, edge.feePPM, edge.baseFee);
      amounts[i - 1] = carried;
    }
    return { edges, amounts, totalAmount: carried };
  }

  private buildRoute(path: string[], { edges, amounts, totalAmount }: PathQuote, amount: bigint): PaymentRoute {
    const hops = edges.map((edge, i) => ({
      from: edge.from,
      to: edge.to,
      fee: i === 0 ? 0n : (amounts[i - 1] ?? 0n) - (amounts[i] ?? 0n),
      feePPM: edge.feePPM,
    }));
    const probability = edges.reduce(
      (value, edge, i) =>
        edge.capacity > 0n ? value * Math.exp((-2 * Number(amounts[i] ?? 0n)) / Number(edge.capacity)) : value,
      1,
    );
    return {
      path,
      hops,
      totalFee: totalAmount - amount,
      totalAmount,
      probability: Math.max(0.01, Math.min(1, probability)),
    };
  }
}
