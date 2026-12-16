// Run inside stand:run. Read the synthetic root seed only from stdin.
import { realpathSync } from 'node:fs';
import { parseArgs } from 'node:util';
import { safeStringify } from '../../../../../protocol/serialization';
import { inheritedStandLock } from '../../../../../../tools/stand-lock';

const progress = { phase: 'setup', height: 0 };

try {
  if (!inheritedStandLock()) throw new Error('NATIVE_WAL_STAND_LEASE_REQUIRED');
  if (process.env['XLN_MESH_ROOT_SEED']) throw new Error('NATIVE_WAL_STDIN_ONLY');
  const args = process.argv.slice(2);
  const mode = args[0] === '--probe' ? 'probe' : 'restart';
  const { values } = parseArgs({
    args: mode === 'probe' ? args.slice(1) : args,
    options: { 'work-dir': { type: 'string', multiple: true }, workers: { type: 'string', multiple: true } },
    strict: true,
    allowPositionals: false,
  });
  const paths = values['work-dir'];
  const workers = values.workers?.[0];
  if (paths?.length !== 1 || !paths[0] || values.workers?.length !== 1 ||
      (workers !== '1' && workers !== '4' && workers !== '8')) {
    throw new Error('NATIVE_WAL_WORK_DIR_AND_WORKERS_REQUIRED');
  }
  process.umask(0o077);
  process.env['XLN_LOG_SCOPES'] = 'reverse-only';
  process.env['XLN_TS_ACCOUNT_WORKERS'] = workers;
  delete process.env['XLN_STORAGE_DEBUG_REPLICA_META_HEIGHT'];
  const { replayNativeWal } = await import('./verify');
  const result = await replayNativeWal(realpathSync(paths[0]), Number(workers), progress, mode);
  process.stdout.write(safeStringify(result) + '\n');
} catch (error) {
  // Recovery errors may embed entire input transactions. Never print the payload.
  const code = error instanceof Error ? error.message.match(/^[A-Z][A-Z0-9_]{2,120}(?=[: ]|$)/)?.[0] : undefined;
  process.stderr.write(safeStringify({ ok: false, ...progress, code: code ?? 'NATIVE_WAL_REPLAY_FAILED' }) + '\n');
  process.exitCode = 1;
}
