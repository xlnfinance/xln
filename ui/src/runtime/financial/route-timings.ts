import { id as digest } from 'ethers';
import type { PaymentRouteQuote } from '@xln/core/node/api/payments/command';
import type { PaymentTerminalEvent } from '@xln/frontend/lib/stores/network/paymentTerminalMonitor';

const TTL_MS = 24 * 60 * 60 * 1000;
const MAX_OBSERVATION_MS = 60_000;
const MAX_PER_ROUTE = 7;
const MAX_SAMPLES = 256;
const MAX_PENDING = 64;
export const ROUTE_TIMINGS_KEY = 'xln.wallet.settlement-times.v1';

export const routeKey = (route: Pick<PaymentRouteQuote, 'path'>) => route.path.join(',').toLowerCase();
export type RouteTiming = { ms: number; samples: number; expiresAt: number };
type Sample = { key: string; at: number; ms: number };
type Scope = { runtimeId: string; network: string; tokenId: number };
type Submission = Scope & {
  height: number;
  route: PaymentRouteQuote;
  description: string;
};
type Pending = {
  runtime: string;
  sender: string;
  firstHop: string;
  key: string;
  intent: string;
  afterHeight: number;
  started: number;
  hashlock?: string;
  initiationHeight?: number;
  ambiguous?: boolean;
};

const normalized = (value: unknown) => String(value ?? '').trim().toLowerCase();
const routeDigest = (scope: Scope, path: string) =>
  digest(JSON.stringify([normalized(scope.runtimeId), normalized(scope.network), scope.tokenId, path]));
const intentKey = (path: string, token: number, amount: string, description: string) =>
  digest(JSON.stringify([path, token, amount, description.trim()]));

function compact(samples: Sample[], now: number): Sample[] {
  const counts = new Map<string, number>();
  return samples.filter(sample => {
    if (!sample || !/^0x[0-9a-f]{64}$/.test(sample.key) ||
        !Number.isSafeInteger(sample.ms) || sample.ms <= 0 || sample.ms > MAX_OBSERVATION_MS ||
        !Number.isSafeInteger(sample.at) || sample.at > now || sample.at <= now - TTL_MS) return false;
    const count = counts.get(sample.key) ?? 0;
    counts.set(sample.key, count + 1);
    return count < MAX_PER_ROUTE;
  }).slice(0, MAX_SAMPLES);
}

function median(values: number[]): number {
  const sorted = values.sort((a, b) => a - b);
  const mid = Math.floor(sorted.length / 2);
  const upper = sorted[mid];
  if (upper === undefined) throw new Error('EMPTY_TIMING_SERIES');
  const lower = sorted[mid - 1] ?? upper;
  return sorted.length % 2 ? upper : Math.round((lower + upper) / 2);
}

/**
 * Only initiated, outgoing instant HTLCs can contribute. The runtime creates
 * the hashlock after submit, so join the committed initiation to the local
 * draft first, then require the matching sender-side finalization.
 * Only successful durations and opaque route digests survive a reload.
 */
export class RouteTimings {
  private pending = new Set<Pending>();
  private memory: Sample[] = [];
  private listeners = new Set<() => void>();

  constructor(
    private storage: () => Pick<Storage, 'getItem' | 'setItem'> = () => window.localStorage,
    private wallNow = () => Date.now(),
    private monotonicNow = () => performance.now(),
  ) {}

  subscribe = (listener: () => void) => {
    this.listeners.add(listener);
    return () => { this.listeners.delete(listener); };
  };

  private read(): Sample[] {
    let values: Sample[] = this.memory;
    try {
      const parsed: unknown = JSON.parse(this.storage().getItem(ROUTE_TIMINGS_KEY) ?? '[]');
      if (Array.isArray(parsed)) values = parsed.slice(0, MAX_SAMPLES);
    } catch { /* Storage can be disabled or contain stale data. */ }
    return compact(values, this.wallNow());
  }

  private store(samples: Sample[]) {
    this.memory = compact(samples, this.wallNow());
    try {
      this.storage().setItem(ROUTE_TIMINGS_KEY, JSON.stringify(this.memory));
    } catch { /* Optional timing history must never affect payment outcome. */ }
    for (const notify of this.listeners) notify();
  }

  timings(scope: Scope, routes: readonly PaymentRouteQuote[]): Map<string, RouteTiming> {
    const timings = new Map<string, RouteTiming>();
    if (!scope.runtimeId || !scope.network || !routes.length) return timings;
    const samples = this.read();
    if (!samples.length) return timings;
    for (const route of routes) {
      const path = routeKey(route);
      const key = routeDigest(scope, path);
      const matches = samples.filter(sample => sample.key === key);
      if (!matches.length) continue;
      timings.set(path, {
        ms: median(matches.map(sample => sample.ms)),
        samples: matches.length,
        expiresAt: Math.min(...matches.map(sample => sample.at)) + TTL_MS,
      });
    }
    return timings;
  }

  private prune() {
    const now = this.monotonicNow();
    for (const item of this.pending) {
      if (now - item.started > MAX_OBSERVATION_MS) this.pending.delete(item);
    }
  }

  /** Call immediately before dispatch. The returned callback only drops tracking on rejection. */
  begin(input: Submission): () => void {
    const { route, tokenId, description, height } = input;
    const runtime = normalized(input.runtimeId);
    if (!runtime || !input.network || route.path.length < 2) return () => {};
    this.prune();
    const path = routeKey(route);
    const item: Pending = {
      runtime, sender: normalized(route.path[0]), firstHop: normalized(route.path[1]),
      key: routeDigest(input, path),
      intent: intentKey(path, tokenId, String(route.recipientAmount), description),
      afterHeight: height,
      started: this.monotonicNow(),
    };
    // An unbound pair of identical submissions cannot be attributed reliably.
    for (const other of this.pending) {
      if (other.runtime === runtime && other.intent === item.intent && !other.hashlock) {
        other.ambiguous = item.ambiguous = true;
      }
    }
    if (this.pending.size >= MAX_PENDING) return () => {};
    this.pending.add(item);
    return () => { this.pending.delete(item); };
  }

  initiated(runtimeId: string, height: number, data: Record<string, unknown>) {
    if (!this.pending.size || !Array.isArray(data['route'])) return;
    this.prune();
    const path = data['route'].map(normalized);
    const hashlock = normalized(data['hashlock']);
    if (!hashlock || path.length < 2 || path[0] !== normalized(data['fromEntity']) ||
        path.at(-1) !== normalized(data['toEntity'])) return;
    const intent = intentKey(path.join(','), Number(data['tokenId']), String(data['amount']), String(data['description'] ?? ''));
    for (const item of this.pending) {
      if (item.runtime !== normalized(runtimeId) || height <= item.afterHeight || item.intent !== intent) continue;
      if (item.hashlock && item.hashlock !== hashlock) item.ambiguous = true;
      item.hashlock = hashlock;
      item.initiationHeight = height;
    }
  }

  terminal(event: PaymentTerminalEvent) {
    if (event.name === 'HtlcReceived' || !this.pending.size) return;
    const end = this.monotonicNow();
    const data = event.data;
    const hashlock = normalized(data['hashlock']);
    if (!hashlock) return;
    for (const item of this.pending) {
      if (item.runtime !== normalized(event.runtimeId) || item.hashlock !== hashlock ||
          item.sender !== normalized(data['entityId'] ?? data['fromEntity']) ||
          event.height < (item.initiationHeight ?? Infinity)) continue;
      this.pending.delete(item);
      const ms = Math.round(end - item.started);
      if (item.ambiguous || event.name !== 'HtlcFinalized' || item.firstHop !== normalized(data['toEntity']) ||
          !Number.isSafeInteger(ms) || ms <= 0 || ms > MAX_OBSERVATION_MS) continue;
      this.store([{ key: item.key, ms, at: this.wallNow() }, ...this.read()]);
    }
  }
}

export const routeTimings = new RouteTimings();
