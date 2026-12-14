import { spawn, type ChildProcess } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { safeStringify } from '../../../../../../core/protocol/serialization';
import { decodeReply, type Reply, type Request } from './ipc';
import { CacheIntegrityError } from './rows';
import type { Block, Network } from './store';

const entry = fileURLToPath(new URL('./child.ts', import.meta.url));
const restartDelays = [100, 200, 400];
const ipcMs = 3_000;
const openMs = 15_000;
const maxInFlight = 512;
const log = (event: string, fields: object) =>
  process.stderr.write(`USDC_RECEIPT_CACHE_IPC:${safeStringify({ event, ...fields })}\n`);

type Result = unknown[] | null | boolean | undefined;
type Pending = {
  method: Request['method'];
  target: Block & { id: number; network: Network };
  started: number;
  timer: ReturnType<typeof setTimeout>;
  finish: (result: Result) => void;
  reject: (error: Error) => void;
};

class ReceiptCache {
  private child: ChildProcess | undefined;
  private closing = false;
  private online = false;
  private integrity?: Error;
  private attempt = 0;
  private id = 0;
  private pending = new Map<number, Pending>();
  private opening = Promise.withResolvers<void>();
  private startup: ReturnType<typeof setTimeout> | undefined;
  private restart?: ReturnType<typeof setTimeout>;
  private exited = Promise.withResolvers<void>();

  constructor(private readonly directory: string) {
    this.launch();
  }

  pid() {
    return this.child?.pid;
  }
  ready() {
    return this.online && !this.closing;
  }

  private launch() {
    this.exited = Promise.withResolvers<void>();
    try {
      // Never forward the Gateway environment or let Bun discover a local .env.
      const child = spawn(process.execPath, ['--no-env-file', entry, String(process.pid), this.directory], {
        env: {},
        stdio: ['ignore', 'ignore', 'inherit', 'ipc'],
      });
      this.child = child;
      this.startup = setTimeout(() => this.fault(child, 'open-timeout'), openMs);
      child.on('message', raw => this.receive(child, raw));
      child.once('exit', (code, signal) => this.end(child, `exit:${code}:${signal}`));
      child.on('error', () => (child.pid ? this.fault(child, 'child-error') : this.end(child, 'spawn-error')));
      child.once('disconnect', () => {
        if (!this.closing) this.fault(child, 'disconnect');
      });
    } catch {
      this.outage('spawn-error');
      this.schedule();
    }
  }

  private schedule() {
    this.exited.resolve();
    if (this.closing || this.integrity) return;
    const delay = restartDelays[this.attempt];
    if (delay === undefined) {
      log('exhausted', { attempts: this.attempt });
      return;
    }
    this.restart = setTimeout(() => {
      if (this.closing) return;
      log('restart', { attempt: ++this.attempt, delay });
      this.launch();
    }, delay);
  }

  private end(child: ChildProcess, reason: string) {
    if (child !== this.child) return;
    if (this.online || this.startup) this.outage(reason);
    this.child = undefined;
    this.schedule();
  }

  private fault(child: ChildProcess, reason: string, integrity = false) {
    if (child !== this.child || (!this.online && !this.startup)) return;
    if (integrity) this.integrity = new CacheIntegrityError(`USDC_RECEIPT_CACHE_INTEGRITY:${reason}`);
    this.outage(reason);
    // Retire this generation before killing it. Only an observed exit may
    // schedule another owner of the same LevelDB directory.
    child.kill('SIGKILL');
  }

  private outage(reason: string) {
    this.online = false;
    clearTimeout(this.startup);
    this.startup = undefined;
    this.opening.resolve();
    if (!this.closing || this.pending.size)
      log(this.integrity ? 'integrity' : 'outage', {
        pid: this.pid(),
        attempt: this.attempt,
        reason,
        interrupted: this.pending.size,
      });
    for (const waiter of this.pending.values()) {
      clearTimeout(waiter.timer);
      if (this.integrity) waiter.reject(this.integrity);
      else if (waiter.method === 'put') waiter.reject(new Error(`USDC_RECEIPT_CACHE_WRITE_FAILED:${reason}`));
      else waiter.finish(undefined);
    }
    this.pending.clear();
  }

  private receive(child: ChildProcess, raw: unknown) {
    if (child !== this.child || (!this.online && !this.startup)) return;
    try {
      const reply = decodeReply(raw);
      const meta = { pid: child.pid, attempt: this.attempt };
      if (reply.kind === 'ready') {
        if (!this.startup) throw new Error('DUPLICATE_READY');
        clearTimeout(this.startup);
        this.startup = undefined;
        this.online = true;
        this.opening.resolve();
        log('ready', { ...meta, openMs: reply.openMs, envKeys: reply.envKeys, ...reply.usage });
      } else if (reply.kind === 'stopped') {
        log('stopped', { ...meta, ...reply.usage });
      } else if (reply.kind === 'lookup' || reply.kind === 'put') {
        this.complete(reply);
      } else {
        this.fault(child, reply.reason, reply.kind === 'integrity');
      }
    } catch {
      this.fault(child, 'invalid-reply', true);
    }
  }

  private complete(reply: Extract<Reply, { kind: 'lookup' | 'put' }>) {
    const waiter = this.pending.get(reply.id);
    if (!waiter || waiter.method !== reply.kind) throw new Error('USDC_RECEIPT_CACHE_REPLY_MISMATCH');
    this.pending.delete(reply.id);
    clearTimeout(waiter.timer);
    const meta = {
      ...waiter.target,
      pid: this.pid(),
      attempt: this.attempt,
      ...reply.usage,
      ms: Math.round((performance.now() - waiter.started) * 100) / 100,
    };
    if (reply.kind === 'lookup') {
      log('lookup', { ...meta, outcome: reply.receipts === null ? 'miss' : 'hit' });
      waiter.finish(reply.receipts);
    } else {
      log('put', { ...meta, outcome: reply.stored ? 'stored' : 'skipped', evictions: reply.evictions });
      waiter.finish(reply.stored);
    }
  }

  private request(request: Request): Promise<Result> {
    if (this.integrity) throw this.integrity;
    const child = this.child;
    const { method, id, network, height, blockHash } = request;
    const target = { id, network, height, blockHash };
    if (!this.ready() || !child || this.pending.size >= maxInFlight) {
      log('unavailable', { ...target, method, attempt: this.attempt });
      if (method === 'put') throw new Error('USDC_RECEIPT_CACHE_WRITE_UNAVAILABLE');
      return Promise.resolve(undefined);
    }
    return new Promise((finish, reject) => {
      const timer = setTimeout(() => this.fault(child, `${method}-timeout`), ipcMs);
      this.pending.set(id, { method, target, started: performance.now(), timer, finish, reject });
      try {
        child.send(request, error => {
          if (error) this.fault(child, 'send-error');
        });
        log('dispatch', { ...target, method, pid: child.pid, attempt: this.attempt });
      } catch {
        this.fault(child, 'send-error');
      }
    });
  }

  async lookup(network: Network, block: Block) {
    if (!this.online && !this.attempt && this.startup) await this.opening.promise;
    const value = await this.request({
      method: 'lookup',
      id: ++this.id,
      network,
      height: block.height,
      blockHash: block.blockHash,
    });
    if (typeof value === 'boolean') throw new Error('USDC_RECEIPT_CACHE_LOOKUP_INVALID');
    return value;
  }

  async put(network: Network, block: Block, receipts: unknown[]) {
    const value = await this.request({
      method: 'put',
      id: ++this.id,
      network,
      height: block.height,
      blockHash: block.blockHash,
      receipts,
    });
    if (typeof value !== 'boolean') throw new Error('USDC_RECEIPT_CACHE_PUT_INVALID');
    return value;
  }

  async close() {
    this.closing = true;
    clearTimeout(this.restart);
    this.opening.resolve();
    const child = this.child;
    if (!child) return;
    child.kill('SIGTERM');
    const kill = setTimeout(() => child.kill('SIGKILL'), 1_500);
    const deadline = Promise.withResolvers<void>();
    const timeout = setTimeout(deadline.resolve, 2_500);
    try {
      await Promise.race([this.exited.promise, deadline.promise]);
      log('close', { pid: child.pid, attempt: this.attempt, exited: child !== this.child });
    } finally {
      clearTimeout(kill);
      clearTimeout(timeout);
    }
  }
}

export const startReceiptCache = (directory: string) => new ReceiptCache(directory);
