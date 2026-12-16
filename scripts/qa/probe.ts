/** Short, local only. Never join a non-test mesh or reuse another run's database. */
import { createHash } from 'node:crypto';
import { mkdtempSync, readFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { inheritedStandLock } from '../../tools/stand-lock';
import { PROBE_ORDERS_PER_SECOND, PROBE_USERS_PER_PROCESS } from '../../core/qa/hlt/probe';

const parity = Bun.argv[2] === '--parity';
const [seconds = '2', preset, ...extra] = Bun.argv.slice(parity ? 3 : 2);
const throughput = preset === '--throughput';
if (extra.length || (seconds !== '2' && seconds !== '4') ||
    (preset !== undefined && (!throughput || seconds !== '4'))) {
  throw new Error('Usage: bun run qa:probe[:parity] [2|4 [--throughput]]');
}
if (!inheritedStandLock()) throw new Error('HLT_PROBE_STAND_REQUIRED');
if (process.env['XLN_MESH_ROOT_SEED'] || process.env['XLN_MESH_ROOT_SEED_FILE']) {
  throw new Error('HLT_PROBE_REQUIRES_FRESH_MESH');
}
process.umask(0o077);
const workDir = mkdtempSync(join(tmpdir(), 'xln-hlt-probe-'));
const binary = resolve('rscore/target/release/xlnrs');
const binaryHash = () => '0x' + createHash('sha256').update(readFileSync(binary)).digest('hex');
const before = parity ? binaryHash() : undefined;
console.log('HLT_PROBE_WORK_DIR', workDir);
const child = Bun.spawn([
  process.execPath, '--no-env-file', 'core/scripts/operations/hlt/build-chains.ts',
], {
  stdin: 'ignore', stdout: 'inherit', stderr: 'inherit',
  env: {
    ...process.env,
    XLN_RSCORE_BINARY: binary,
    XLN_RSCORE_AUTHORITY_WORKERS: '8',
    XLN_HLT_ENGINE: 'rust',
    XLN_HLT_USERS: throughput ? '2000' : '1200',
    XLN_HLT_RUNTIMES_PER_PROCESS: String(PROBE_USERS_PER_PROCESS),
    XLN_HLT_RUNTIMES_PER_WORKER: throughput ? '100' : '67',
    XLN_HLT_RATE_PER_USER: String(PROBE_ORDERS_PER_SECOND),
    XLN_HLT_DURATION_S: seconds,
    XLN_HLT_BOUNDED_SAME: 'probe',
    XLN_HLT_OFFER_BATCH_MS: throughput ? '850' : '450',
    XLN_HLT_MIX: '1:0',
    XLN_HLT_HUBS: 'H1',
    XLN_HLT_BASE_TOKEN: '2',
    XLN_HLT_QUOTE_TOKEN: '1',
    XLN_MM_CROSS_J: '0',
    XLN_LOCAL_PROD_SMOKE_SWAP_LOAD_SMOKE: '1',
    XLN_LOCAL_PROD_SMOKE_SWAP_LOAD_MODE: 'same',
    XLN_LOCAL_PROD_SMOKE_DIR: workDir,
  },
});
const code = await child.exited;
if (code !== 0) {
  process.exitCode = code;
} else if (before !== undefined) {
  const { verifyProbe } = await import('./probe-parity');
  verifyProbe(workDir, binary, before, binaryHash);
}
