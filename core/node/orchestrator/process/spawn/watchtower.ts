import { spawn, type ChildProcess } from 'node:child_process';
import { join } from 'node:path';
import { isRecord } from '../../../../support/boundary-guards';
import { buildManagedRuntimeChildSecretEnv } from '../../../../support/process/child-secrets';
import { createStructuredLogger } from '../../../../support/logger';
import { sanitizeChildProcessEnv } from '../../../api/server/child-process-env';
import type { AttachedPlan } from '../../j-select/operator-pair';
import type { TowerState } from '../../orchestrator-types';
import { isPublicDevPrivateKey } from '../../support/anvil-dev-accounts';

const RESTART_DELAY_MS = 5_000;
const HEALTH_TIMEOUT_MS = 5_000;
const log = createStructuredLogger('mesh.watchtower');

type WatchtowerChildOptions = Readonly<{
  plan: AttachedPlan;
  dbRoot: string;
  /** Wallets name the public proxy as their RPC, so the tower must accept it next to the direct endpoints. */
  publicOrigin: string;
  stopProcess(proc: ChildProcess | null): Promise<void>;
}>;

export const buildWatchtowerEnv = (
  { plan, dbRoot, publicOrigin }: Omit<WatchtowerChildOptions, 'stopProcess'>,
  source: NodeJS.ProcessEnv = process.env,
): NodeJS.ProcessEnv => {
  const privateKey = source['XLN_WATCHTOWER_PRIVATE_KEY']?.trim() ?? '';
  if (!/^0x[0-9a-fA-F]{64}$/.test(privateKey)) throw new Error('ATTACHED_WATCHTOWER_KEY_REQUIRED');
  if (isPublicDevPrivateKey(privateKey)) throw new Error('ATTACHED_WATCHTOWER_DEV_KEY_FORBIDDEN');
  const port = source['XLN_WATCHTOWER_PORT']?.trim() ?? '';
  if (!/^[1-9][0-9]{0,4}$/.test(port)) throw new Error('ATTACHED_WATCHTOWER_PORT_REQUIRED');
  const { primary, native } = plan;
  return sanitizeChildProcessEnv({
    ...buildManagedRuntimeChildSecretEnv(source, false),
    ...plan.env,
    XLN_ORCHESTRATOR_PID: String(process.pid),
    XLN_WATCHTOWER_PRIVATE_KEY: privateKey,
    XLN_WATCHTOWER_HOST: '127.0.0.1',
    XLN_WATCHTOWER_PORT: port,
    XLN_WATCHTOWER_DB_PATH: join(dbRoot, 'watchtower'),
    XLN_WATCHTOWER_ENABLE_LAST_RESORT: '1',
    XLN_WATCHTOWER_ALLOWED_RPC_URLS: [primary.rpc, native.rpc, `${publicOrigin}/rpc`, `${publicOrigin}/rpc2`].join(','),
    XLN_WATCHTOWER_ALLOWED_DEPOSITORIES: [primary, native]
      .map(({ chainId, contracts }) => `${chainId}:${contracts.depository}`).join(','),
    XLN_WATCHTOWER_FEE_RPCS: [primary, native].map(({ chainId, rpc }) => `${chainId}=${rpc}`).join(','),
    XLN_WATCHTOWER_TRON_CHAIN_IDS: String(native.chainId),
    XLN_WATCHTOWER_TRON_FULL_HOST: native.tronFullHost,
    XLN_WATCHTOWER_TRON_SOLIDITY_HOST: native.tronSolidityHost,
  });
};

/** A red tower says why in the body of its 503, so the status alone decides nothing. */
const readTowerHealth = async (port: string): Promise<Pick<TowerState, 'ok' | 'fees'>> => {
  const response = await fetch(`http://127.0.0.1:${port}/healthz`, { signal: AbortSignal.timeout(HEALTH_TIMEOUT_MS) });
  const health: unknown = await response.json();
  if (!isRecord(health) || !Array.isArray(health['fees'])) throw new Error('WATCHTOWER_HEALTH_INVALID');
  return { ok: health['ok'] === true, fees: health['fees'] };
};

/** The tower answers disputes for absent users, so any exit that was not asked for starts it again. */
export const createWatchtowerChild = (options: WatchtowerChildOptions) => {
  const env = buildWatchtowerEnv(options);
  const state: TowerState = { ok: false, restartCount: 0, fees: [] };
  let child: ChildProcess | null = null;
  let restart: ReturnType<typeof setTimeout> | null = null;
  let polling: Promise<void> | null = null;
  const stop = async (): Promise<void> => {
    if (restart) clearTimeout(restart);
    restart = null;
    const proc = child;
    child = null;
    state.ok = false;
    await options.stopProcess(proc);
  };
  const start = (): void => {
    restart = null;
    const proc = spawn('bun', ['core/node/watchtower/standalone-server.ts'], { stdio: ['ignore', 'inherit', 'inherit'], env });
    child = proc;
    const restartUnlessStopped = (reason: string): void => {
      if (child !== proc) return;
      child = null;
      state.ok = false;
      state.restartCount += 1;
      log.error('child.exited', { reason, restartMs: RESTART_DELAY_MS });
      restart = setTimeout(start, RESTART_DELAY_MS);
    };
    proc.once('error', error => restartUnlessStopped(error.message));
    proc.once('exit', (code, signal) => restartUnlessStopped(`code=${String(code)} signal=${String(signal)}`));
  };
  const poll = (): Promise<void> => polling ??= (async () => {
    const proc = child;
    const health = await readTowerHealth(String(env['XLN_WATCHTOWER_PORT'])).catch(() => ({ ok: false }));
    // An answer of a process that has ended since says nothing about the next one.
    if (proc && child === proc) Object.assign(state, health);
  })().finally(() => { polling = null; });
  return { start, stop, poll, state: (): TowerState => ({ ...state }) };
};
