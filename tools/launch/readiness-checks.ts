import { runLiveReadinessChecks } from './readiness-live.ts';
import { runLocalReadinessChecks } from './readiness-local.ts';

export {
  DEFAULT_TIMEOUT_MS,
  MAX_RESPONSE_BYTES,
  MAX_TIMEOUT_MS,
  MIN_TIMEOUT_MS,
  normalizeBaseHttpUrl,
} from './readiness-http.ts';
export {
  CORE_CONTRACTS,
  EIP170_MAX_BYTECODE_BYTES,
  canonicalJson,
  computeDeployedBytecodeBytes,
} from './readiness-local.ts';
export { runLiveReadinessChecks, runLocalReadinessChecks };

type CheckStatus = 'pass' | 'warn' | 'fail';

export type ReadinessCheckResult = {
  id: string;
  scope: 'live' | 'local';
  status: CheckStatus;
  summary: string;
  details?: Record<string, unknown>;
};

export type ReadinessReport = {
  purpose: 'diagnostic';
  scope: Record<'local' | 'live' | 'watchtower', 'checked' | 'skipped'>;
  releaseDecision: 'not-evaluated';
  failOnWarn: boolean;
  /** Covers the selected checks and warning policy only. */
  ok: boolean;
  checkedAt: string;
  passCount: number;
  warnCount: number;
  failCount: number;
  checks: ReadinessCheckResult[];
};

export type FetchLike = (input: string, init?: RequestInit) => Promise<Response>;

export type LiveReadinessOptions = {
  siteUrl: string;
  topupUrl: string;
  watchtowerUrl?: string;
  timeoutMs?: number;
  fetchFn?: FetchLike;
};

export type LocalReadinessOptions = {
  repoRoot: string;
};

export type LaunchReadinessOptions = {
  live?: LiveReadinessOptions;
  local?: LocalReadinessOptions;
  failOnWarn?: boolean;
};

export async function runGlobalLaunchReadiness(options: LaunchReadinessOptions): Promise<ReadinessReport> {
  if (!options.local && !options.live) {
    throw new Error('LAUNCH_READINESS_NO_SCOPE_SELECTED');
  }
  const checks: ReadinessCheckResult[] = [];
  if (options.local) checks.push(...runLocalReadinessChecks(options.local));
  if (options.live) checks.push(...await runLiveReadinessChecks(options.live));
  const passCount = checks.filter(c => c.status === 'pass').length;
  const warnCount = checks.filter(c => c.status === 'warn').length;
  const failCount = checks.filter(c => c.status === 'fail').length;
  const ok = options.failOnWarn ? failCount === 0 && warnCount === 0 : failCount === 0;
  return {
    purpose: 'diagnostic',
    scope: {
      local: options.local ? 'checked' : 'skipped',
      live: options.live ? 'checked' : 'skipped',
      watchtower: options.live?.watchtowerUrl ? 'checked' : 'skipped',
    },
    releaseDecision: 'not-evaluated',
    failOnWarn: options.failOnWarn ?? false,
    ok,
    checkedAt: new Date().toISOString(),
    passCount,
    warnCount,
    failCount,
    checks,
  };
}
