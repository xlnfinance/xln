import { HeaderReadCancelled, requireLiveHeaderClient } from '../header-read-queue';
import type { Consumer } from './access';
import type { Block, Network } from './cache/store';
import { type Cache, type Version, PendingReceipts, report } from './pending';

type Result = { value: unknown; source: 'disk' | 'provider' };
type Flight = {
  key: string;
  version: Version;
  group: { controller: AbortController; users: number };
  reply: ReturnType<typeof Promise.withResolvers<Result>>;
};
type Fetch = (blocks: Block[], signal: AbortSignal, dispatched: () => void) => Promise<unknown[]>;

const load = async (cache: Cache, network: Network, fresh: Flight[], fetch: Fetch) => {
  const signal = fresh[0]!.group.controller.signal;
  try {
    const lookups = await Promise.all(fresh.map(f => cache.lookup(network, f.version.block)));
    requireLiveHeaderClient(signal);
    const missing = fresh.filter((f, index) => {
      const value = lookups[index];
      if (value == null) return f.version.readers > 0;
      f.reply.resolve({ value, source: 'disk' });
      return false;
    });
    if (!missing.length) return;
    const blocks = missing.map(f => f.version.block);
    const requests = missing.map(f => f.version.request);
    const results = await fetch(blocks, signal, () => report('upstream', { network, requests, blocks }));
    missing.forEach((f, index) => f.reply.resolve({ value: results[index], source: 'provider' }));
  } catch (error) {
    for (const f of fresh) f.reply.reject(error);
  }
};

export class SharedReads {
  private readonly pending: PendingReceipts;
  private readonly flights = new Map<string, Flight>();
  private request = 0;

  constructor(private readonly cache: Cache) {
    this.pending = new PendingReceipts(cache);
  }

  private leave(f: Flight) {
    if (--f.version.readers === 0) {
      this.flights.delete(f.key);
      this.pending.forget(f.version);
    }
    if (--f.group.users === 0) f.group.controller.abort();
  }

  private join(network: Network, owner: Consumer, blocks: Block[]) {
    const fresh: Flight[] = [];
    const group = { controller: new AbortController(), users: 0 };
    const entries = blocks.map(block => {
      const key = `${network}:${block.height}:${block.blockHash}`;
      let f = this.flights.get(key);
      if (!f) {
        const version = { network, block, request: ++this.request, readers: 0 };
        this.pending.begin(version);
        f = { key, version, group, reply: Promise.withResolvers<Result>() };
        this.flights.set(key, f);
        fresh.push(f);
      }
      f.version.readers++;
      f.group.users++;
      report(f.version.readers > 1 ? 'shared' : 'read', {
        network,
        ...block,
        request: f.version.request,
        role: owner.role,
      });
      return f;
    });
    return { fresh, entries };
  }

  async read(network: Network, owner: Consumer, blocks: Block[], signal: AbortSignal, fetch: Fetch) {
    requireLiveHeaderClient(signal);
    const { fresh, entries } = this.join(network, owner, blocks);
    const cancelled = Promise.withResolvers<never>();
    const cancel = () => cancelled.reject(new HeaderReadCancelled());
    signal.addEventListener('abort', cancel, { once: true });
    try {
      if (fresh.length) void load(this.cache, network, fresh, fetch);
      const results = await Promise.race([Promise.all(entries.map(f => f.reply.promise)), cancelled.promise]);
      requireLiveHeaderClient(signal);
      const ids = results.flatMap(({ source, value }, i) => {
        if (source === 'disk') return [];
        const id = this.pending.retain(entries[i]!.version, value, owner);
        return id ? [id] : [];
      });
      return [results.map(result => result.value), ids];
    } finally {
      signal.removeEventListener('abort', cancel);
      entries.forEach(f => this.leave(f));
    }
  }

  settle(network: Network, owner: Consumer, params: readonly unknown[]) {
    return this.pending.settle(network, owner, params);
  }

  close() {
    for (const f of this.flights.values()) f.group.controller.abort();
    return this.pending.close();
  }
}
