import { connect, createServer, type Socket } from 'node:net';
import { randomBytes } from 'node:crypto';
import { chmod, mkdir, unlink, writeFile } from 'node:fs/promises';
import { dirname } from 'node:path';
import type { CliSession } from '../session';
import { runOperation } from '../actions/operations';
import {
  createFrameDecoder,
  encodeMessage,
  type DaemonRequest,
  type DaemonResponse,
} from './protocol';
import { daemonTokenPath } from './client';

const respond = (socket: Socket, response: DaemonResponse): void => {
  if (socket.destroyed || !socket.writable) return;
  let encoded: Buffer;
  try {
    encoded = encodeMessage(response);
  } catch (err) {
    encoded = encodeMessage({
      id: response.id,
      ok: false,
      error: err instanceof Error ? err.message : String(err),
    });
  }
  if (socket.destroyed || !socket.writable) return;
  try {
    socket.write(encoded);
  } catch {
    socket.destroy();
  }
};

const assertNoLiveDaemon = async (socketPath: string): Promise<void> => {
  await new Promise<void>((resolve, reject) => {
    const probe = connect(socketPath);
    let settled = false;
    const finish = (err?: Error): void => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      probe.destroy();
      if (err) reject(err);
      else resolve();
    };
    const timer = setTimeout(() => {
      finish(new Error(`DAEMON_SOCKET_PROBE_TIMEOUT:${socketPath}`));
    }, 1_000);
    probe.once('connect', () => {
      finish(new Error(`DAEMON_ALREADY_RUNNING:${socketPath}`));
    });
    probe.once('error', error => {
      const code = (error as NodeJS.ErrnoException).code;
      if (code === 'ENOENT' || code === 'ECONNREFUSED') finish();
      else finish(error);
    });
  });
};

const normalizedApiBase = (value: string): string => value.trim().replace(/\/$/, '');

const tokenEquals = (a: string, b: string): boolean => {
  const ab = Buffer.from(a);
  const bb = Buffer.from(b);
  if (ab.length !== bb.length) return false;
  let diff = 0;
  for (let i = 0; i < ab.length; i += 1) diff |= (ab[i] ?? 0) ^ (bb[i] ?? 0);
  return diff === 0;
};

const handleRequest = async (
  session: CliSession,
  req: DaemonRequest,
  authToken: string,
): Promise<DaemonResponse> => {
  try {
    if (!tokenEquals(req.authToken, authToken)) throw new Error('DAEMON_AUTH_INVALID');
    if (normalizedApiBase(req.expectedApiBase) !== normalizedApiBase(session.settings.apiBase)) {
      throw new Error(
        `DAEMON_CONTEXT_API_MISMATCH:expected=${req.expectedApiBase}:actual=${session.settings.apiBase}`,
      );
    }
    switch (req.op) {
      case 'ping':
        return { id: req.id, ok: true, result: { pong: true } };
      case 'shutdown':
        return { id: req.id, ok: true, result: { shutdown: true } };
      default:
        return { id: req.id, ok: true, result: await runOperation(session, req) };
    }
  } catch (err) {
    return {
      id: req.id,
      ok: false,
      error: err instanceof Error ? err.message : String(err),
    };
  }
};

export const startDaemonServer = async (
  session: CliSession,
): Promise<{ close: () => Promise<void>; closed: Promise<void> }> => {
  const parent = dirname(session.settings.socketPath);
  const tokenPath = daemonTokenPath(session.settings);
  await mkdir(parent, { recursive: true, mode: 0o700 });
  await chmod(parent, 0o700);
  await assertNoLiveDaemon(session.settings.socketPath);
  try {
    await unlink(session.settings.socketPath);
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error;
  }
  const authToken = randomBytes(32).toString('hex');
  await writeFile(tokenPath, authToken, { encoding: 'utf8', mode: 0o600 });
  await chmod(tokenPath, 0o600);
  let shuttingDown = false;
  let requestQueue = Promise.resolve();
  const sockets = new Set<Socket>();
  const endSocketsAfterQueueDrain = (): void => {
    queueMicrotask(() => {
      void requestQueue.finally(() => {
        for (const openSocket of sockets) openSocket.end();
      });
    });
  };

  const server = createServer(socket => {
    sockets.add(socket);
    socket.on('error', () => {
      sockets.delete(socket);
    });
    socket.once('close', () => sockets.delete(socket));
    const decoder = createFrameDecoder();
    let frameFailed = false;
    const failFrame = (id: string, error: string): void => {
      if (frameFailed) return;
      frameFailed = true;
      if (!socket.destroyed && socket.writable) {
        try {
          socket.end(encodeMessage({ id, ok: false, error } satisfies DaemonResponse));
        } catch {
          socket.destroy();
        }
      } else {
        socket.destroy();
      }
      socket.once('finish', () => socket.destroy());
    };
    socket.on('data', chunk => {
      if (frameFailed) {
        socket.destroy();
        return;
      }
      let messages: unknown[];
      try {
        messages = decoder.push(chunk);
      } catch (err) {
        failFrame('frame-error', err instanceof Error ? err.message : String(err));
        return;
      }
      for (const message of messages) {
        if (!message || typeof message !== 'object' || Array.isArray(message)) {
          failFrame('frame-error', 'DAEMON_FRAME_INVALID');
          return;
        }
        const candidate = message as Partial<DaemonRequest>;
        const id = typeof candidate.id === 'string' && candidate.id.length > 0 ? candidate.id : null;
        if (!id || typeof candidate.op !== 'string' || candidate.op.length === 0) {
          failFrame(id ?? 'frame-error', 'DAEMON_FRAME_INVALID');
          return;
        }
        const req = candidate as DaemonRequest;
        // One unlocked CliSession is one financial command lane. Socket data
        // callbacks may overlap across clients, so serialize at process scope;
        // per-socket ordering alone still permits pay/pay and pay/shutdown races.
        requestQueue = requestQueue
          .then(async () => {
            const response = shuttingDown
              ? { id: req.id, ok: false, error: 'DAEMON_SHUTTING_DOWN' }
              : await handleRequest(session, req, authToken);
            respond(socket, response);
            if (req.op === 'shutdown' && response.ok) {
              // Every command admitted before this shutdown has completed. Stop
              // new connections now; requests already decoded after shutdown are
              // rejected by the same queue instead of racing session teardown.
              shuttingDown = true;
              server.close();
              endSocketsAfterQueueDrain();
            }
          })
          .catch(() => {
            // Keep the serialized command lane alive even if a client socket broke mid-response.
            sockets.delete(socket);
          });
      }
    });
  });

  await new Promise<void>((resolve, reject) => {
    server.once('error', reject);
    server.listen(session.settings.socketPath, () => resolve());
  });
  await chmod(session.settings.socketPath, 0o600);

  const closed = new Promise<void>((resolve, reject) => {
    server.once('close', async () => {
      try {
        for (const path of [session.settings.socketPath, tokenPath]) {
          try {
            await unlink(path);
          } catch (error) {
            if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error;
          }
        }
        resolve();
      } catch (error) {
        reject(error);
      }
    });
  });

  console.log(`[xln daemon] listening on ${session.settings.socketPath}`);
  console.log(`[xln daemon] entity ${session.entityId}`);

  return {
    closed,
    close: async () => {
      shuttingDown = true;
      await requestQueue;
      for (const socket of sockets) socket.end();
      if (server.listening) server.close();
      await closed;
    },
  };
};
