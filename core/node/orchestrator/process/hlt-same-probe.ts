import { MAX_PROBE_USERS, PROBE_ORDERS_PER_SECOND, PROBE_USERS_PER_PROCESS } from '../../../qa/hlt/probe';

/** Probe the actual bounded workload without entering the release or restart paths. */
export function assertRustSameProbe(
  env: Readonly<Record<string, string | undefined>>, workload: string,
  users: number, rate: number, seconds: number,
): void {
  if (workload !== 'same' || !Number.isSafeInteger(users) ||
      users < 1_000 || users > MAX_PROBE_USERS || users % PROBE_USERS_PER_PROCESS !== 0 ||
      rate !== PROBE_ORDERS_PER_SECOND || (seconds !== 2 && seconds !== 4)) {
    throw new Error('HLT_RUST_SAME_PROBE_INVALID');
  }
  const authority = [env['XLN_LOCAL_PROD_SMOKE_AUTHORITY_RESTART'], env['XLN_HLT_AUTHORITY_EVIDENCE']];
  if (env['XLN_HLT_MIN_SETTLED_SWAP_TPS'] !== undefined || authority.some(flag => flag && flag !== '0') ||
      env['XLN_HLT_ECONOMIC_GATE_DIR'] || env['XLN_HLT_PARITY_RECORDING']) {
    throw new Error('HLT_RUST_SAME_PROBE_DIAGNOSTIC_ONLY');
  }
}
