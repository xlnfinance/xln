/**
 * Dijkstra Pathfinding Implementation for Payment Routing
 * Finds optimal payment routes through the network
 */

import { getEdge, type NetworkGraph, type AccountEdge } from './graph';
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

export class PathFinder {
  constructor(private graph: NetworkGraph) {}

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
    firstHopMaxCapacity?: (nextHop: string) => bigint,
  ): PaymentRoute[] {
    const isSelfRoute = source === target;
    if (!this.graph.nodes.has(source) || !this.graph.nodes.has(target)) return [];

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
      firstHopMaxCapacity,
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
        const route = this.buildRoute(current.path, amount, tokenId);
        if (route && this.capacityFits(route, tokenId, Boolean(fundingAccountId), firstHopMaxCapacity)) {
          routes.push(route);
        }
        continue;
      }

      // Non-hub entities may originate or receive payments, never transit them.
      if (current.node !== source && current.node !== target && this.graph.nonHubNodes?.has(current.node)) continue;

      // Respect the HTLC hop ceiling so pathfinding never emits un-admittable >MAX_HOPS routes.
      if (current.path.length > HTLC.MAX_HOPS) continue;

      // Explore neighbors
      const edges = this.graph.edges.get(current.node) ?? []; // Explicit undefined handling
      for (const edge of edges) {
        // Funding is a read-only quote for one existing first Account. It never
        // grants credit or permits an alternative first hop to escape admission.
        if (current.node === source && fundingAccountId && edge.to !== fundingAccountId) continue;
        // Skip if wrong token, disabled, or cannot reach target
        if (edge.tokenId !== tokenId || edge.disabled) continue;
        const requiredAtNext = settledMinReq.get(edge.to) ?? frontierFloor;
        if (requiredAtNext === null) continue;
        // Skip non-hub transit intermediates before queueing so hub fanout cannot burn MAX_PATHFINDER_POPS.
        if (edge.to !== target && this.graph.nonHubNodes?.has(edge.to)) continue;

        // The HTLC envelope permits self-pay only with two or more unique
        // intermediates. Close that cycle once; never repeat an intermediate
        // or advertise a zero-hop / same-Account round trip as a payment.
        const closesSelfRoute = isSelfRoute && edge.to === target && current.path.length >= 3;
        if (current.path.includes(edge.to) && !closesSelfRoute) continue;

        // Prune prefixes that cannot carry even the minimum feasible downstream
        // inbound required at edge.to (computed by backward fee-aware Dijkstra).
        // On edge (u -> v), edge.feePPM/baseFee belong to u and are charged on
        // the incoming hop into u, so edge (u -> v) itself carries requiredAtNext.
        const firstHopCap = !fundingAccountId && current.node === source && firstHopMaxCapacity
          ? firstHopMaxCapacity(edge.to)
          : undefined;
        const effectiveCapacity = firstHopCap !== undefined && firstHopCap < edge.capacity
          ? firstHopCap
          : edge.capacity;
        if (!(current.node === source && fundingAccountId) && requiredAtNext > effectiveCapacity) continue;
        const nextPath = [...current.path, edge.to];
        const prefix = this.buildRoute(nextPath, requiredAtNext, tokenId);
        if (!prefix) continue;
        const newTotalFee = prefix.totalAmount - amount;
        const nextHops = nextPath.length - 1;
        const score = newTotalFee * HOP_TIE_BREAKER_SCALE + BigInt(nextHops);
        if (!this.capacityFits(prefix, tokenId, Boolean(fundingAccountId), firstHopMaxCapacity)) continue;
        if (edge.to === target && requiredAtNext === amount && nextPath.length > 1) {
          const targetKey = nextPath.join('\0');
          if (!seenTargetPaths.has(targetKey)) {
            seenTargetPaths.add(targetKey);
            discoveredTargetRoutes.push(prefix);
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
      const route = this.buildReverseRoute(source, target, nextHop, amount, tokenId);
      if (route && this.capacityFits(route, tokenId, Boolean(fundingAccountId), firstHopMaxCapacity)) {
        routes.push(route);
      }
    }

    // Sort routes by total fee, then fewer hops
    return routes.sort((a, b) => {
      if (a.totalFee < b.totalFee) return -1;
      if (a.totalFee > b.totalFee) return 1;
      return a.hops.length - b.hops.length;
    });
  }

  private buildReverseRoute(
    source: string,
    target: string,
    nextHop: ReadonlyMap<string, string>,
    amount: bigint,
    tokenId: number,
  ): PaymentRoute | null {
    const path = [source];
    let current = source;
    for (let hop = 0; hop < HTLC.MAX_HOPS; hop++) {
      const next = nextHop.get(current);
      if (!next || path.includes(next)) return null;
      path.push(next);
      if (next === target) return this.buildRoute(path, amount, tokenId);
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
    firstHopMaxCapacity?: (nextHop: string) => bigint,
  ): { settledMinReq: Map<string, bigint>; frontierFloor: bigint | null; nextHop: Map<string, string> } {
    const incoming = new Map<string, AccountEdge[]>();
    const edgeCapacity = (edge: AccountEdge): bigint => {
      if (edge.from === source && !fundingAccountId && firstHopMaxCapacity) {
        const cap = firstHopMaxCapacity(edge.to);
        return cap < edge.capacity ? cap : edge.capacity;
      }
      return edge.capacity;
    };
    for (const edges of this.graph.edges.values()) {
      for (const edge of edges) {
        if (edge.tokenId !== tokenId || edge.disabled) continue;
        if (!Number.isInteger(edge.feePPM) || edge.feePPM < 0 || edge.feePPM >= 1_000_000) continue;
        if (edge.to !== target && this.graph.nonHubNodes?.has(edge.to)) continue;
        if (edge.from === source) {
          if (fundingAccountId && edge.to !== fundingAccountId) continue;
          if (!fundingAccountId && amount > edgeCapacity(edge)) continue;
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
        } else if (current.req > edgeCapacity(edge)) {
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
    route: PaymentRoute,
    tokenId: number,
    fundingFirstAccount: boolean,
    firstHopMaxCapacity?: (nextHop: string) => bigint,
  ): boolean {
    let required = route.totalAmount;
    for (const [index, hop] of route.hops.entries()) {
      required -= hop.fee;
      const edge = getEdge(this.graph, hop.from, hop.to, tokenId);
      if (!edge) return false;
      if (index === 0 && fundingFirstAccount) continue;
      const effectiveCapacity = index === 0 && firstHopMaxCapacity
        ? (() => {
            const cap = firstHopMaxCapacity(hop.to);
            return cap < edge.capacity ? cap : edge.capacity;
          })()
        : edge.capacity;
      if (required > effectiveCapacity) return false;
    }
    return true;
  }

  private buildRoute(path: string[], amount: bigint, tokenId: number): PaymentRoute | null {
    if (path.length < 2) return null;
    const edges: AccountEdge[] = [];
    for (let i = 0; i < path.length - 1; i++) {
      const fromNode = path[i];
      const toNode = path[i + 1];
      if (!fromNode || !toNode) return null;
      const edge = getEdge(this.graph, fromNode, toNode, tokenId);
      if (!edge || !Number.isInteger(edge.feePPM) || edge.feePPM < 0 || edge.feePPM >= 1_000_000) return null;
      edges.push(edge);
    }
    const amounts = new Array<bigint>(edges.length).fill(amount);
    // Same fee inversion and intermediary ownership as quoteHtlcPaymentRoute.
    // The sender does not pay itself a routing fee; the last Account locks
    // exactly the recipient amount, with its hub's fee on the preceding Account.
    for (let i = edges.length - 1; i >= 1; i--) {
      const edge = edges[i];
      const desiredForward = amounts[i];
      if (!edge || desiredForward === undefined) return null;
      amounts[i - 1] = calculateRequiredInboundForDesiredForward(desiredForward, edge.feePPM, edge.baseFee);
    }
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
    const firstAmount = amounts[0] ?? amount;
    return {
      path,
      hops,
      totalFee: firstAmount - amount,
      totalAmount: firstAmount,
      probability: Math.max(0.01, Math.min(1, probability)),
    };
  }
}
