/**
 * Batched pure crypto on worker threads (hub only, optional).
 *
 * Three job kinds, all pure functions of their byte inputs:
 * - `recover`: [32 digest][64 compact sig][1 recovery] records → 20-byte addresses
 * - `sign`:    one private key + N×32 digests → N×65 recoverable signatures
 * - `onion`:   HTLC onion layers (ciphertext, keypair, context) → plaintexts
 *
 * Callers use results only to warm memo caches; the synchronous code path
 * remains the authority. Unexpected worker faults reject pending jobs and
 * poison the lane so later work cannot hide the fault. Shared core must not
 * touch node built-ins at load time.
 */
import { haltRuntimeFailure } from '../errors/failure-taxonomy';
import { keccak256Bytes } from './fast/fast-keccak';
import { decryptOpaqueHtlcBytes, type OpaqueHtlcCiphertext } from '../htlc/multi-recipient';

type BunGlobal = { isMainThread?: boolean };
const bunRuntime = (): BunGlobal | undefined => (globalThis as { Bun?: BunGlobal }).Bun;
type WorkerScope = {
  setOnMessage: (listener: (event: MessageEvent<Job>) => void) => void;
  postMessage: (value: unknown, transfer?: Transferable[]) => void;
};
const workerScope = (): WorkerScope | undefined => {
  if (typeof self === 'undefined' || bunRuntime()?.isMainThread !== false) return undefined;
  const target: unknown = Reflect.get(globalThis, 'self');
  if (target === null || typeof target !== 'object') return undefined;
  const postMessage: unknown = Reflect.get(target, 'postMessage');
  if (typeof postMessage !== 'function') return undefined;
  return {
    setOnMessage: listener => {
      Reflect.set(target, 'onmessage', listener);
    },
    postMessage: (value, transfer) => {
      Reflect.apply(postMessage, target, transfer ? [value, transfer] : [value]);
    },
  };
};

export const ECDSA_RECOVER_RECORD_BYTES = 97;
export const ECDSA_RECOVER_RESULT_BYTES = 20;
export const ECDSA_SIGNATURE_BYTES = 65;

type NativeSecp256k1 = {
  ecdsaRecover(signature: Uint8Array, recid: number, message: Uint8Array, compressed: boolean): Uint8Array;
  ecdsaSign(message: Uint8Array, privateKey: Uint8Array): { signature: Uint8Array; recid: number };
};

const loadNative = (): NativeSecp256k1 | null => {
  try {
    return typeof require !== 'undefined' ? (require('secp256k1/bindings') as NativeSecp256k1) : null;
  } catch {
    return null;
  }
};

const recoverBatchSync = (native: NativeSecp256k1, records: Uint8Array): Uint8Array => {
  const count = Math.floor(records.length / ECDSA_RECOVER_RECORD_BYTES);
  const out = new Uint8Array(count * ECDSA_RECOVER_RESULT_BYTES);
  for (let index = 0; index < count; index += 1) {
    const base = index * ECDSA_RECOVER_RECORD_BYTES;
    const recovery = records[base + 96];
    if (recovery !== 0 && recovery !== 1) continue;
    try {
      const publicKey = native.ecdsaRecover(
        records.subarray(base + 32, base + 96),
        recovery,
        records.subarray(base, base + 32),
        false,
      );
      out.set(keccak256Bytes(publicKey.subarray(1)).subarray(12), index * ECDSA_RECOVER_RESULT_BYTES);
    } catch {
      // zero-filled = unrecoverable; the synchronous verifier reports the error.
    }
  }
  return out;
};

const signBatchSync = (native: NativeSecp256k1, privateKey: Uint8Array, digests: Uint8Array): Uint8Array => {
  const count = Math.floor(digests.length / 32);
  const out = new Uint8Array(count * ECDSA_SIGNATURE_BYTES);
  for (let index = 0; index < count; index += 1) {
    const { signature, recid } = native.ecdsaSign(digests.subarray(index * 32, index * 32 + 32), privateKey);
    out.set(signature, index * ECDSA_SIGNATURE_BYTES);
    out[index * ECDSA_SIGNATURE_BYTES + 64] = recid;
  }
  return out;
};

export type OnionJobItem = Readonly<{
  ciphertext: OpaqueHtlcCiphertext;
  publicKey: string;
  privateKey: string;
  contextHash: string;
}>;
/** Plaintext, or null when the synchronous path would reject the layer. */
type OnionJobResult = Uint8Array | null;

const onionBatchSync = (items: readonly OnionJobItem[]): OnionJobResult[] =>
  items.map(item => {
    try {
      return decryptOpaqueHtlcBytes(item.ciphertext, item.publicKey, item.privateKey, item.contextHash);
    } catch {
      return null;
    }
  });

type Job =
  | { id: number; kind: 'recover'; records: Uint8Array }
  | { id: number; kind: 'sign'; privateKey: Uint8Array; digests: Uint8Array }
  | { id: number; kind: 'onion'; items: OnionJobItem[] };
type JobRequest = {
  job: Job extends infer Kind ? Kind extends Job ? Omit<Kind, 'id'> : never : never;
  transfer?: Transferable[];
};
type JobResult = { id: number; result: Uint8Array | OnionJobResult[] };

const scope = workerScope();
if (scope && process.env['XLN_CRYPTO_POOL_WORKER'] === '1') {
  const native = loadNative();
  scope.setOnMessage((event: MessageEvent<Job>) => {
    const job = event.data;
    if (job.kind === 'onion') {
      scope.postMessage({ id: job.id, result: onionBatchSync(job.items) } satisfies JobResult);
      return;
    }
    const result = !native
      ? new Uint8Array(0)
      : job.kind === 'recover'
        ? recoverBatchSync(native, job.records)
        : signBatchSync(native, job.privateKey, job.digests);
    scope.postMessage({ id: job.id, result } satisfies JobResult, [result.buffer as ArrayBuffer]);
  });
}

// The worker entry is this module, but shared core must not spell
// `import.meta` (Playwright loads core through a CJS transform). The Bun host
// that owns the pool hands the module URL in at startup; without it the pool
// is simply off and every caller takes the synchronous path.
let workerEntry: URL | null = null;
export const configureCryptoPoolEntry = (entry: URL): void => {
  workerEntry = entry;
};

const configuredSize = (name: string, defaultSize: number): number => {
  const raw = process.env[name];
  const configured = raw === undefined || raw === '' ? NaN : Number(raw);
  if (Number.isSafeInteger(configured) && configured >= 0) return configured;
  return defaultSize;
};

const cores = (): number => (typeof navigator !== 'undefined' ? navigator.hardwareConcurrency : 0) || 2;

type JobPart = { offset: number; result: JobResult['result'] };
type PendingJob = { resolve: (result: JobResult['result']) => void; reject: (error: unknown) => void };

/**
 * Two lanes of workers: bulk memo priming (recover, onion) streams in from
 * ingress all frame long, while manifest signing sits on the proposal's
 * critical path and must not queue behind it.
 */
class WorkerLane {
  #workers: Worker[] = [];
  #nextSlot = 0;
  #nextJobId = 0;
  #failure: Error | undefined;
  readonly #pending = new Map<number, PendingJob>();
  readonly #size: () => number;

  constructor(size: () => number) {
    this.#size = size;
  }

  #setReferenced(referenced: boolean): void {
    for (const worker of this.#workers) {
      const method = Reflect.get(worker, referenced ? 'ref' : 'unref');
      if (typeof method === 'function') Reflect.apply(method, worker, []);
    }
  }

  #retire(cause: unknown): void {
    if (this.#failure) return;
    this.#failure = haltRuntimeFailure('CRYPTO_POOL_WORKER_FAILED', 'CRYPTO_POOL_WORKER_FAILED', cause);
    const pending = [...this.#pending.values()];
    this.#pending.clear();
    for (const { reject } of pending) reject(this.#failure);
    for (const worker of this.#workers) worker.terminate();
  }

  enabled(): boolean {
    if (this.#failure) throw this.#failure;
    return (
      this.#size() > 0 &&
      workerEntry !== null &&
      bunRuntime()?.isMainThread === true &&
      typeof Worker !== 'undefined'
    );
  }

  /** Pending Promises do not keep Bun alive: the lane is retained until its last job settles. */
  #settle(id: number): PendingJob | undefined {
    const pending = this.#pending.get(id);
    this.#pending.delete(id);
    if (this.#pending.size === 0) this.#setReferenced(false);
    return pending;
  }

  /** Grow only for actual concurrent jobs, up to the lane's cap. */
  #grow(entry: URL, jobs: number): void {
    const size = Math.min(this.#size(), this.#pending.size + jobs);
    while (this.#workers.length < size) {
      const worker = new Worker(entry, {
        env: { ...process.env, XLN_CRYPTO_POOL_WORKER: '1' },
      } as WorkerOptions);
      worker.onmessage = event => {
        const { id, result } = event.data as JobResult;
        this.#settle(id)?.resolve(result);
      };
      worker.onerror = event => this.#retire(event.error ?? event.message);
      worker.addEventListener('close', () => this.#retire(new Error('CRYPTO_POOL_WORKER_CLOSED')));
      this.#workers.push(worker);
    }
  }

  #submit({ job, transfer }: JobRequest): Promise<JobResult['result']> {
    return new Promise((resolve, reject) => {
      const worker = this.#workers[this.#nextSlot % this.#workers.length];
      this.#nextSlot += 1;
      if (!worker) throw new Error('CRYPTO_POOL_WORKER_SLOT_MISSING');
      const id = (this.#nextJobId += 1);
      this.#pending.set(id, { resolve, reject });
      try {
        worker.postMessage({ ...job, id }, transfer ?? []);
      } catch (error) {
        this.#settle(id);
        reject(error);
      }
    });
  }

  /**
   * Split `count` items into one job per worker. Resolves to each part with the
   * offset of its first item, or null when no pool is available. Availability
   * checks and empty batches must not boot idle worker VMs.
   */
  async run(count: number, request: (start: number, end: number) => JobRequest): Promise<JobPart[] | null> {
    if (!this.enabled() || !workerEntry) return null;
    if (count === 0) return [];
    this.#grow(workerEntry, count);
    const perWorker = Math.ceil(count / this.#workers.length);
    const parts: Promise<JobPart>[] = [];
    for (let start = 0; start < count; start += perWorker) {
      const end = Math.min(count, start + perWorker);
      parts.push(this.#submit(request(start, end)).then(result => ({ offset: start, result })));
    }
    // Replay can await crypto before the daemon opens HTTP; growing a busy lane must keep its new workers alive too.
    this.#setReferenced(this.#pending.size > 0);
    return Promise.all(parts);
  }
}

const bulkLane = new WorkerLane(() => configuredSize('XLN_CRYPTO_POOL_WORKERS', Math.max(0, Math.min(8, cores() - 2))));
const signLane = new WorkerLane(() => configuredSize('XLN_CRYPTO_SIGN_WORKERS', Math.max(0, Math.min(4, cores() - 2))));

export const cryptoPoolEnabled = (): boolean => bulkLane.enabled();

/**
 * Whether batched signing has workers of its own.
 *
 * The two lanes are configured independently, so asking `cryptoPoolEnabled()`
 * before signing tied the sign lane to the recover lane: with
 * `XLN_CRYPTO_POOL_WORKERS=0` and `XLN_CRYPTO_SIGN_WORKERS=4` every signature
 * silently fell back to the main thread.
 */
export const cryptoSignPoolEnabled = (): boolean => signLane.enabled();

/** Fixed-size results in input order, or null when no pool or no native library is available. */
const packResults = (parts: JobPart[] | null, count: number, resultBytes: number): Uint8Array | null => {
  if (!parts) return null;
  const out = new Uint8Array(count * resultBytes);
  for (const { offset, result } of parts) {
    if (!(result instanceof Uint8Array) || result.length === 0) return null;
    out.set(result, offset * resultBytes);
  }
  return out;
};

/**
 * Recover all records across the pool. Returns packed 20-byte addresses in
 * input order, or null when no pool is available (caller falls back to sync).
 */
export const recoverAddressesBatch = async (records: Uint8Array): Promise<Uint8Array | null> => {
  const count = Math.floor(records.length / ECDSA_RECOVER_RECORD_BYTES);
  const parts = await bulkLane.run(count, (start, end) => {
    // Own buffer per job so the transfer list detaches only this slice.
    const slice = records.slice(start * ECDSA_RECOVER_RECORD_BYTES, end * ECDSA_RECOVER_RECORD_BYTES);
    return { job: { kind: 'recover', records: slice }, transfer: [slice.buffer as ArrayBuffer] };
  });
  return packResults(parts, count, ECDSA_RECOVER_RESULT_BYTES);
};

/** Sign N digests with one key; 65-byte recoverable signatures in input order, or null. */
export const signDigestsBatchOnPool = async (
  privateKey: Uint8Array,
  digests: Uint8Array,
): Promise<Uint8Array | null> => {
  const count = Math.floor(digests.length / 32);
  const parts = await signLane.run(count, (start, end) => {
    const slice = digests.slice(start * 32, end * 32);
    return { job: { kind: 'sign', privateKey: privateKey.slice(), digests: slice }, transfer: [slice.buffer as ArrayBuffer] };
  });
  return packResults(parts, count, ECDSA_SIGNATURE_BYTES);
};

/** Decrypt onion layers across the pool; results in input order, or null. */
export const decryptOnionLayersBatch = async (items: readonly OnionJobItem[]): Promise<OnionJobResult[] | null> => {
  const parts = await bulkLane.run(items.length, (start, end) => ({ job: { kind: 'onion', items: items.slice(start, end) } }));
  return parts && parts.flatMap(({ result }) => {
    if (result instanceof Uint8Array) throw new Error('CRYPTO_POOL_ONION_RESULT_INVALID');
    return result;
  });
};
