import { spawn, type ChildProcess } from 'node:child_process';
import { existsSync, readFileSync, renameSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { scheduler } from 'node:timers/promises';
import { requireBoundaryRecord } from '../../../protocol/boundary-validation';
import { safeStringify } from '../../../protocol/serialization';
import { stopProcessGroup } from '../../e2e/runners/process-group';
import {
  assertRustReconnectReport, decodeRustReconnectMarker,
} from '../hlt/rust/rust-h1-reconnect';

type RestartWorker = Readonly<{
  args: string[];
  cwd: string;
  env: NodeJS.ProcessEnv;
  workDir: string;
  users: number;
  track: (child: ChildProcess) => () => void;
  restart: () => Promise<void>;
}>;

const readEvidence = (file: string): unknown => JSON.parse(readFileSync(file, 'utf8'));

/** Preserve the actual clients, including their keys, ledgers and committed
 * account state, while the supervisor replaces only the hub processes. */
export const runNativeRestartWorker = async (options: RestartWorker): Promise<void> => {
  const { workDir, users } = options;
  const detached = join(workDir, 'hlt-rust-users-detached.json');
  const restored = join(workDir, 'hlt-rust-hub-restored.json');
  const reconnected = join(workDir, 'hlt-rust-reconnected.json');
  for (const file of [detached, restored, reconnected, join(workDir, 'hlt-rust-restart-head.json')]) {
    if (existsSync(file)) throw new Error(`HLT_RESTART_STALE_MARKER:${file}`);
  }
  const child = spawn(process.execPath, options.args, {
    cwd: options.cwd, env: options.env, stdio: 'inherit', detached: true,
  });
  const untrack = options.track(child);
  const exited = new Promise<Error | null>(resolve => {
    child.once('error', resolve);
    child.once('exit', (code, signal) => resolve(code === 0 ? null :
      new Error(`HLT_RESTART_WORKER_EXIT:${String(code)}:${String(signal)}`)));
  });
  try {
    // The stand lease bounds the complete workload, including the cold restart.
    while (!existsSync(detached)) {
      const result = await Promise.race([exited, scheduler.wait(50)]);
      if (result !== undefined) throw result ?? new Error('HLT_RESTART_WORKER_EXIT_BEFORE_DETACH');
    }
    const live = requireBoundaryRecord(readEvidence(join(workDir, 'hlt-rust-h1-live.json')), 'HLT_RESTART_LIVE');
    const heads = requireBoundaryRecord(live['bilateralHeads'], 'HLT_RESTART_LIVE_HEADS');
    const expected = decodeRustReconnectMarker(readEvidence(detached), users);
    if (live['users'] !== users || heads['headsHash'] !== expected.headsHash || heads['accounts'] !== users) {
      throw new Error('HLT_RESTART_DETACHED_MISMATCH');
    }
    await options.restart();
    writeFileSync(`${restored}.tmp`, safeStringify(expected), { mode: 0o600, flag: 'wx' });
    renameSync(`${restored}.tmp`, restored);
    const error = await exited;
    if (error) throw error;
    assertRustReconnectReport(readEvidence(reconnected), expected);
  } finally {
    if (child.pid) {
      await stopProcessGroup({
        pid: child.pid, termTimeoutMs: 2_000, killTimeoutMs: 2_000,
        timeoutError: 'HLT_RESTART_WORKER_STOP_TIMEOUT',
      });
    }
    untrack();
  }
};
