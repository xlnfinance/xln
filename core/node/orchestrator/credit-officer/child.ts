import { safeStringify } from '../../../protocol/serialization';
import { proxyCreditOfficer } from './proxy';
import { spawn, type ChildProcess } from 'node:child_process';
import { join } from 'node:path';
import type { HubChild } from '../orchestrator-types';
import { deriveRuntimeAdapterCapabilityToken } from '../../api/runtime-adapter/security/auth';
import { buildManagedRuntimeChildSecretEnv, writeInheritedChildSecrets } from '../../../support/process/child-secrets';

const TOKEN_MS = 86_400_000;
/** The Hubs refuse the token when it ends, so the officer is started with a new one an hour before that. */
const RENEW_MS = TOKEN_MS - 3_600_000;
const RESTART_DELAY_MS = 5_000;

/** One optional officer owns the hub set. Losing it disables auto-approval until
 * it is started again a moment later, as often as it takes; it never changes hub
 * admission or supplies an unauthenticated command path. */
export function createCreditOfficerChild(dbRoot: string, port: number) {
  const enabled = process.env['XLN_CREDIT_OFFICER_TESTNET'] === '1';
  let child: ChildProcess | null = null;
  let nextStart: ReturnType<typeof setTimeout> | null = null;
  // Counts stops: a start that waits for the old process gives way to a stop that came in the meantime.
  let stops = 0;
  const stop = async (): Promise<void> => {
    stops += 1;
    if (nextStart) clearTimeout(nextStart);
    nextStart = null;
    const proc = child;
    child = null;
    if (!proc?.pid || proc.exitCode !== null || proc.signalCode !== null) return;
    await new Promise<void>(resolve => {
      const finish = (): void => {
        clearTimeout(force);
        clearTimeout(deadline);
        proc.off('exit', finish);
        resolve();
      };
      const force = setTimeout(() => proc.kill('SIGKILL'), 1_000);
      const deadline = setTimeout(() => {
        console.error('CREDIT_OFFICER_CLEANUP_TIMEOUT', { pid: proc.pid });
        finish();
      }, 2_000);
      proc.once('exit', finish);
      proc.kill('SIGTERM');
    });
  };
  const startAgainIn = (delayMs: number, hubs: readonly HubChild[]): void => {
    if (nextStart) clearTimeout(nextStart);
    nextStart = setTimeout(() => void start(hubs), delayMs);
  };
  const start = async (hubs: readonly HubChild[]): Promise<void> => {
    if (!enabled) return;
    if (hubs.some(hub => hub.engine !== 'typescript')) {
      // A native Hub has no officer interface, and starting again would not change that.
      console.error('CREDIT_OFFICER_HUB_ENGINE_UNSUPPORTED');
      return;
    }
    const stopping = stop();
    const startedAfter = stops;
    try {
      await stopping;
      if (stops !== startedAfter) return;
      const connections = hubs.map(hub => {
        const runtimeId = hub.lastInfo?.runtimeId;
        const entityIds = hub.lastInfo?.hubEntities?.map(row => row.entityId).filter((id): id is string => Boolean(id));
        if (!runtimeId || !entityIds?.length) throw new Error('CREDIT_OFFICER_HUB_NOT_READY');
        return {
          wsUrl: `ws://127.0.0.1:${hub.apiPort}/rpc`,
          runtimeId,
          entityIds,
          authKey: deriveRuntimeAdapterCapabilityToken(hub.authSeed, 'full', Date.now() + TOKEN_MS, {
            audience: runtimeId,
            keyId: hub.name.toLowerCase(),
            tokenId: `credit-${crypto.randomUUID()}`,
          }),
        };
      });
      const proc = spawn('bun', ['core/scripts/operations/credit-officer/main.ts'], {
        stdio: ['pipe', 'inherit', 'inherit'],
        env: {
          ...buildManagedRuntimeChildSecretEnv(process.env),
          XLN_CREDIT_OFFICER_PORT: String(port),
          XLN_CREDIT_OFFICER_DB: join(dbRoot, 'credit-officer.sqlite'),
        },
      });
      child = proc;
      proc.on('error', error => console.error('CREDIT_OFFICER_PROCESS_ERROR', error));
      proc.on('exit', (code, signal) => {
        console.error(`CREDIT_OFFICER_EXIT code=${code} signal=${signal}`);
        if (child !== proc) return;
        child = null;
        startAgainIn(RESTART_DELAY_MS, hubs);
      });
      startAgainIn(RENEW_MS, hubs);
      await writeInheritedChildSecrets(proc, { connections: safeStringify(connections) });
    } catch (error) {
      // Optional auto-approval must never reject hub reset/startup. No hub
      // process is touched; a failed officer remains unavailable to the proxy.
      console.error('CREDIT_OFFICER_START_FAILED', error);
      if (stops !== startedAfter) return;
      try {
        const cleanup = stop();
        startAgainIn(RESTART_DELAY_MS, hubs);
        await cleanup;
      } catch (cleanupError) {
        console.error('CREDIT_OFFICER_CLEANUP_FAILED', cleanupError);
      }
    }
  };
  const proxy = async (request: Request): Promise<Response | null> => {
    const url = new URL(request.url);
    if (!url.pathname.startsWith('/api/credit-officer/')) return null;
    if (!enabled) return Response.json({ success: true, enabled: false, error: 'CREDIT_OFFICER_DISABLED' });
    if (!child || child.exitCode !== null || child.signalCode !== null) {
      return Response.json({ success: false, error: 'CREDIT_OFFICER_UNAVAILABLE' }, { status: 503 });
    }
    return proxyCreditOfficer(request, port);
  };
  return { start, stop, proxy };
}
