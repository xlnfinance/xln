import { readPositiveIntegerEnv } from '../../../../../core/config/environment';
import { safeStringify } from '../../../../../core/protocol/serialization';
import type { Consumer } from './access';
import type { Block, Network } from './cache/store';
import type { startReceiptCache } from './cache/supervisor';

export type Cache = ReturnType<typeof startReceiptCache>;
export type Version = {
  network: Network;
  block: Block;
  request: number;
  readers: number;
  retained?: { bytes: Buffer; consumers: number; roles: Set<Consumer['role']>; deadline: number };
  submitted?: true;
};
type Ticket = Consumer & { version: Version; deadline: number };
const coordinate = ({ network, block }: Pick<Version, 'network' | 'block'>) => `${network}:${block.height}`;
export const report = (event: string, fields: Record<string, unknown>) =>
  process.stderr.write(
    `USDC_RECEIPT_CACHE:${safeStringify({ event, atMs: Math.round(performance.now()), ...fields })}\n`,
  );

export class PendingReceipts {
  private readonly byteLimit = readPositiveIntegerEnv('POC_RECEIPT_PENDING_BYTES', 64 * 1024 * 1024);
  private readonly maxIds = readPositiveIntegerEnv('POC_RECEIPT_PENDING_IDS', 4096);
  private readonly maxWrites = readPositiveIntegerEnv('POC_RECEIPT_WRITE_LIMIT', 96);
  private readonly ttl = readPositiveIntegerEnv('POC_RECEIPT_PENDING_MS', 180_000);
  private readonly latest = new Map<string, Version>();
  private readonly pending = new Map<string, Ticket>();
  private readonly timer: ReturnType<typeof setInterval>;
  private bytes = 0;
  private writes = 0;
  private closed = false;

  constructor(private readonly cache: Cache) {
    if (this.maxIds > 4096) throw new Error('USDC_RECEIPT_PENDING_IDS_INVALID');
    this.timer = setInterval(() => this.expire(), Math.min(1_000, this.ttl));
    this.timer.unref();
  }

  // Reserve before any await. A slow old fork can never become current
  // again, even after the newer response has been released.
  begin(v: Version) {
    this.latest.set(coordinate(v), v);
  }

  private usage = () => ({ bytes: this.bytes, writes: this.writes, identifiers: this.pending.size });
  private trace = (event: string, version: Version, reason?: string) =>
    report(event, { network: version.network, ...version.block, request: version.request, reason, ...this.usage() });
  private current(v: Version) {
    return this.latest.get(coordinate(v)) === v;
  }

  forget(v: Version) {
    // A longer batch can still be waiting for Y after another watcher
    // cancels its ID for X. Keep X current until both readers have left.
    if (!v.readers && !v.retained && this.current(v)) this.latest.delete(coordinate(v));
  }

  private release(v: Version) {
    const held = v.retained!;
    if (--held.consumers > 0) return;
    this.bytes -= held.bytes.length;
    delete v.retained;
    this.forget(v);
  }

  private skip(v: Version, reason: string) {
    this.trace('skipped', v, reason);
    return undefined;
  }

  // Only another watcher may borrow the exact untrusted reply. Retrying a
  // role's own failed read must still fetch a new generation. A borrowed
  // ticket cannot extend the lifetime of the bytes or confirm a later fork.
  reuse(network: Network, block: Block, owner: Consumer) {
    const v = this.latest.get(coordinate({ network, block }));
    if (!v || v.block.blockHash !== block.blockHash || v.submitted || !v.retained) return;
    const held = v.retained;
    if (this.closed || !this.cache.ready() || held.roles.has(owner.role) || held.deadline <= performance.now()) return;
    const value: unknown[] = JSON.parse(held.bytes.toString());
    const id = this.retain(v, value, owner);
    report('pendingHit', { network, ...block, request: v.request, role: owner.role });
    return { source: 'pending' as const, value, id };
  }

  retain(v: Version, result: unknown, owner: Consumer) {
    if (this.closed || !this.cache.ready()) return this.skip(v, 'unavailable');
    if (!this.current(v) || v.submitted) return this.skip(v, 'superseded');
    if (!Array.isArray(result)) return this.skip(v, 'absent');
    if (this.pending.size >= this.maxIds) return this.skip(v, 'identifiers');
    if (!v.retained) {
      const json = safeStringify(result);
      if (Buffer.byteLength(json) > this.byteLimit - this.bytes) return this.skip(v, 'bytes');
      v.retained = { bytes: Buffer.from(json), consumers: 0, roles: new Set(), deadline: performance.now() + this.ttl };
      this.bytes += v.retained.bytes.length;
    }
    v.retained.consumers++;
    v.retained.roles.add(owner.role);
    const id = crypto.randomUUID();
    this.pending.set(id, { ...owner, version: v, deadline: v.retained.deadline });
    this.trace('retained', v);
    return id;
  }

  // The byte reservation lives through completion, including the IPC queue.
  // Submission is synchronous with the generation check. Child mutations are FIFO.
  private async submit(v: Version) {
    v.submitted = true;
    this.writes++;
    this.trace('accepted', v);
    try {
      const stored = await this.cache.put(v.network, v.block, JSON.parse(v.retained!.bytes.toString()));
      if (stored) this.trace('completed', v);
      else this.skip(v, 'capacity');
    } catch (error) {
      this.trace('writeFailed', v, error instanceof Error ? error.message : 'unknown');
    } finally {
      this.writes--;
      this.release(v);
    }
  }

  private consume(id: string, ticket: Ticket, confirm: boolean) {
    this.pending.delete(id);
    const v = ticket.version;
    const reason = !confirm
      ? 'cancelled'
      : ticket.deadline <= performance.now()
        ? 'expired'
        : !this.current(v) || v.submitted
          ? 'superseded'
          : !this.cache.ready()
            ? 'unavailable'
            : this.writes >= this.maxWrites
              ? 'queue'
              : null;
    if (reason) {
      this.release(v);
      this.skip(v, reason);
      return false;
    }
    void this.submit(v);
    return true;
  }

  private expire() {
    const now = performance.now();
    for (const [id, ticket] of this.pending) if (ticket.deadline <= now) this.consume(id, ticket, true);
  }

  settle(network: Network, owner: Consumer, params: readonly unknown[]) {
    const [action, ids] = params;
    if (
      params.length !== 2 ||
      (action !== 'confirm' && action !== 'cancel') ||
      !Array.isArray(ids) ||
      !ids.length ||
      ids.length > 4096 ||
      ids.some(id => typeof id !== 'string' || id.length !== 36)
    )
      throw new Error('USDC_RECEIPT_SETTLEMENT_INVALID');
    for (const id of ids) {
      const ticket = this.pending.get(id);
      if (ticket && (ticket.scope !== owner.scope || ticket.role !== owner.role || ticket.version.network !== network))
        throw new Error('USDC_RECEIPT_SETTLEMENT_DENIED');
    }
    let accepted = 0;
    for (const id of ids) {
      const ticket = this.pending.get(id);
      if (ticket && this.consume(id, ticket, action === 'confirm')) accepted++;
    }
    report(action, { network, role: owner.role, accepted, skipped: ids.length - accepted, ...this.usage() });
    return [accepted, ids.length - accepted];
  }

  async close() {
    this.closed = true;
    clearInterval(this.timer);
    for (const [id, ticket] of this.pending) this.consume(id, ticket, false);
    this.latest.clear();
    await this.cache.close();
    report('shutdown', { ...this.usage(), peakRssBytes: process.resourceUsage().maxRSS * 1024 });
  }
}
