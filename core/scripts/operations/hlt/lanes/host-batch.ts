/** Local load generator control only. Every Runtime still owns its P2P socket. */
import { lstatSync, mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { isAbsolute, join } from 'node:path';
import { LIMITS } from '../../../../config/constants';
import {
  requireBoundaryInteger, requireBoundaryRecord, requireExactBoundaryKeys,
} from '../../../../protocol/boundary-validation';
import { deserializeTaggedJson, safeStringify, serializeTaggedJson } from '../../../../protocol/serialization';
import type { RuntimeInput } from '../../../../runtime/types';

export type LaneRuntimeHostIngress = Readonly<{
  authKey: string;
  baseUrl: string;
  batch: Readonly<{ unix: string; stopped: AbortSignal }>;
  id: string;
  sequence: { nextWave: number };
}>;

const prefix = '/api/hlt/';
const methods = {
  'runtime-input-batch': 'POST',
  'bounded-same': 'POST',
  'bounded-same-complete': 'POST',
  'readiness': 'POST',
  'population-configure': 'POST',
  'population-p2p-stop': 'POST',
  'route-readiness': 'POST',
  'local-profiles': 'POST',
  'diagnostics': 'GET',
  'op-counters/reset': 'POST',
  'op-counters': 'GET',
  'payment-ledger': 'GET',
  'financial-readiness': 'POST',
  'quiescence': 'POST',
  'account-heads': 'POST',
  'jurisdiction-watcher-start': 'POST',
} as const;

export type HostControlRoute = keyof typeof methods;
type EmptyRoute = 'op-counters/reset' | { [K in HostControlRoute]: typeof methods[K] extends 'GET' ? K : never }[HostControlRoute];
type HostControlRequest = Readonly<(
  { route: EmptyRoute } | { route: Exclude<HostControlRoute, EmptyRoute>; body: string }
) & { signal?: AbortSignal }>;
type HostControlHandler = (request: Request, route: HostControlRoute) => Response | Promise<Response>;
const isRoute = (value: string): value is HostControlRoute => Object.hasOwn(methods, value);

/** TCP and Unix expose the same HLT methods to the same authenticated handlers. */
export const dispatchHostControl = (request: Request, handle: HostControlHandler): Response | Promise<Response> => {
  const url = new URL(request.url);
  const route = url.pathname.slice(prefix.length);
  if (!url.pathname.startsWith(prefix) || url.search || !isRoute(route) || request.method !== methods[route]) {
    return new Response(null, { status: 404 });
  }
  return handle(request, route);
};

const socketPath = (directory: string, port: number): string => {
  if (!isAbsolute(directory) || !Number.isSafeInteger(port) || port < 1 || port > 65_535) {
    throw new Error('HLT_HOST_BATCH_ENDPOINT_INVALID');
  }
  const path = join(directory, String(port));
  // Darwin sockaddr_un.sun_path has 104 bytes including the NUL.
  if (Buffer.byteLength(path) > 103) throw new Error('HLT_HOST_BATCH_SOCKET_PATH_TOO_LONG');
  return path;
};

/** One private directory per managed process, one endpoint per shard worker. */
export class HostBatchSockets {
  readonly directory = mkdtempSync(join(tmpdir(), 'xln-hlt-'));
  readonly #stop = new AbortController();

  createIngress({ id, authKey, port }: Readonly<{ id: string; authKey: string; port: number }>): LaneRuntimeHostIngress {
    if (!id || !authKey || this.#stop.signal.aborted) {
      throw new Error('HLT_HOST_BATCH_BIND_INVALID');
    }
    return {
      id, authKey, baseUrl: 'http://127.0.0.1:' + port, sequence: { nextWave: 0 },
      batch: { unix: socketPath(this.directory, port), stopped: this.#stop.signal },
    };
  }

  close(): void {
    if (this.#stop.signal.aborted) return;
    this.#stop.abort(new Error('HLT_HOST_RUNTIME_INPUT_BATCH_CLOSED'));
    rmSync(this.directory, { recursive: true, force: true });
  }
}

export const serveHostControl = (
  directory: string, port: number, handle: HostControlHandler,
) => {
  const unix = socketPath(directory, port);
  const stat = lstatSync(directory);
  if (!stat.isDirectory() || (stat.mode & 0o077) !== 0 || stat.uid !== process.getuid?.()) {
    throw new Error('HLT_HOST_BATCH_DIRECTORY_NOT_PRIVATE');
  }
  return Bun.serve({
    unix,
    maxRequestBodySize: LIMITS.MAX_HLT_HOST_BATCH_BODY_BYTES,
    fetch: request => dispatchHostControl(request, handle),
  });
};

export const fetchHostControl = async (
  host: LaneRuntimeHostIngress, request: HostControlRequest,
): Promise<Response> => {
  const { unix, stopped } = host.batch;
  if (!unix || stopped.aborted) throw new Error('HLT_HOST_RUNTIME_INPUT_BATCH_CLOSED');
  return fetch(host.baseUrl + prefix + request.route, {
    method: methods[request.route],
    unix,
    keepalive: false,
    redirect: 'error',
    headers: {
      authorization: 'Bearer ' + host.authKey,
      ...('body' in request ? { 'content-type': 'application/json' } : {}),
    },
    ...('body' in request ? { body: request.body } : {}),
    signal: request.signal ? AbortSignal.any([stopped, request.signal]) : stopped,
  });
};

// Do not borrow ephemeral TCP ports or reuse a stale connection for a POST.
// Each wave remains independently in flight, including while earlier ACKs
// are pending. The worker's existing ordered queue is the sole sequencer.
export const postHostRuntimeInputBatch = async (
  host: LaneRuntimeHostIngress,
  wave: number,
  entries: ReadonlyArray<Readonly<{ runtimeId: string; input: RuntimeInput }>>,
  waitForCommit: boolean,
  cancel?: AbortSignal,
): Promise<void> => {
  const payload = { wave, entries, waitForCommit };
  const body = serializeTaggedJson(payload);
  const controller = new AbortController();
  // An open-loop command submitted near second 20 may receive its process-local
  // queue ACK during the separately authorized drain. Thirty seconds is still
  // the global hard ceiling; committed Account completion remains the result.
  const timeout = 30_000;
  const deadline = performance.now() + timeout;
  const timer = setTimeout(() => controller.abort(new Error('HLT_HOST_BATCH_TIMEOUT')), timeout);
  try {
    const signal = cancel ? AbortSignal.any([controller.signal, cancel]) : controller.signal;
    const response = await fetchHostControl(host, { route: 'runtime-input-batch', body, signal });
    const raw = await response.text();
    host.batch.stopped.throwIfAborted();
    signal.throwIfAborted();
    if (performance.now() >= deadline) throw new Error('HLT_HOST_BATCH_TIMEOUT');
    const decoded = requireBoundaryRecord(
      raw.trim() ? deserializeTaggedJson(raw) : {},
      'HLT_HOST_RUNTIME_INPUT_BATCH_RESPONSE_INVALID',
    );
    if (!response.ok) {
      throw new Error(
        `HLT_HOST_RUNTIME_INPUT_BATCH_REJECTED:status=${response.status}:body=${safeStringify(decoded)}`,
      );
    }
    requireExactBoundaryKeys(
      decoded,
      ['ok', 'wave', 'accepted'],
      [],
      'HLT_HOST_RUNTIME_INPUT_BATCH_RESPONSE_FIELDS_INVALID',
    );
    const accepted = requireBoundaryInteger(
      decoded['accepted'],
      'HLT_HOST_RUNTIME_INPUT_BATCH_RESPONSE_ACCEPTED_INVALID',
    );
    const acceptedWave = requireBoundaryInteger(
      decoded['wave'],
      'HLT_HOST_RUNTIME_INPUT_BATCH_RESPONSE_WAVE_INVALID',
    );
    if (decoded['ok'] !== true || acceptedWave !== wave || accepted !== entries.length) {
      throw new Error(
        `HLT_HOST_RUNTIME_INPUT_BATCH_RESPONSE_MISMATCH:${safeStringify(decoded)}`,
      );
    }
  } catch (error) {
    // Never retry an ambiguous queue admission. The HLT stops with the exact
    // host and wave; a fresh run starts from a fresh Runtime/WAL. Dumping the
    // complete population payload hid the actual cause behind megabytes of
    // diagnostics and could itself exhaust the parent control channel.
    const cause = error instanceof Error ? error.message : String(error);
    throw new Error(
      `HLT_HOST_RUNTIME_INPUT_BATCH_TRANSPORT_FAILED:host=${host.id}:wave=${wave}:` +
      `entries=${entries.length}:bytes=${Buffer.byteLength(body)}:` +
      `cause=${cause.replaceAll(host.authKey, '[redacted]')}`,
    );
  } finally {
    clearTimeout(timer);
  }
};

/** One FIFO per sovereign shard. An admission finishes synchronously for the
 * open loop. Only setup can hold the active wave across a commit await. */
type Admission = Readonly<{
  admit: () => void | Promise<void>;
  resolve: () => void;
  reject: (reason: Error) => void;
}>;

export class HostAdmissionQueue {
  readonly #pending = new Map<number, Admission>();
  #next = 0;
  #failure?: Error;

  get nextWave(): number { return this.#next; }
  get busy(): boolean { return this.#pending.size > 0 || this.#failure !== undefined; }

  fail(cause: unknown): Error {
    if (this.#failure) return this.#failure;
    const failure = cause instanceof Error ? cause : new Error(String(cause));
    this.#failure = failure;
    for (const item of this.#pending.values()) item.reject(failure);
    this.#pending.clear();
    return failure;
  }

  submit(wave: number, admit: Admission['admit'], signal?: AbortSignal): Promise<void> {
    if (this.#failure) return Promise.reject(this.#failure);
    if (wave < this.#next || this.#pending.has(wave)) {
      return Promise.reject(new Error(`HLT_HOST_RUNTIME_INPUT_BATCH_WAVE_REPLAY:wave=${wave}:next=${this.#next}`));
    }
    const abort = () => this.fail(new Error(`HLT_HOST_BATCH_WAVE_ABORTED:${wave}`));
    if (signal?.aborted) return Promise.reject(abort());
    const cancel = (): void => {
      if (this.#pending.has(wave)) abort();
    };
    const result = new Promise<void>((resolve, reject) => {
      signal?.addEventListener('abort', cancel, { once: true });
      this.#pending.set(wave, { admit, resolve, reject });
      // A duplicate cannot start a second drain while setup is awaiting commit.
      if (wave === this.#next) void this.#drain();
    });
    return signal ? result.finally(() => signal.removeEventListener('abort', cancel)) : result;
  }

  async #drain(): Promise<void> {
    try {
      while (!this.#failure) {
        const item = this.#pending.get(this.#next);
        if (!item) return;
        const committed = item.admit();
        if (committed) await committed;
        if (this.#failure) return;
        this.#pending.delete(this.#next++);
        item.resolve();
      }
    } catch (cause) {
      this.fail(cause);
    }
  }
}

/** Record send latency without serializing independent waves. An ambiguous
 * admission ends the run. Abort the other HTTP waits without any retry. */
export class HostWaveTracker {
  readonly #cancel = new AbortController();
  readonly #pending: Promise<number>[] = [];

  get signal(): AbortSignal { return this.#cancel.signal; }

  track(request: Promise<void>, startedAt: number): void {
    const measured = request.then(() => Math.max(0, Math.ceil(performance.now() - startedAt)));
    // Attach now. A failure can arrive before the next dispatch or finish().
    void measured.catch((cause: unknown) => {
      this.#cancel.abort(cause instanceof Error ? cause : new Error(String(cause)));
    });
    this.#pending.push(measured);
  }

  async finish(): Promise<number> {
    this.signal.throwIfAborted();
    const elapsed = await Promise.all(this.#pending);
    return elapsed.reduce((max, ms) => Math.max(max, ms), 0);
  }
}
