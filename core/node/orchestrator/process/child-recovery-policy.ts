import { createHash } from 'node:crypto';

const MAX_IDENTICAL_CHILD_FAILURES = 3;
// A crash loop repeats within minutes (startup plus at most 10 s backoff).
// Identical crashes further apart each ended in recovered service and must not
// accumulate into a fail-stop of the whole production orchestrator.
const IDENTICAL_CHILD_FAILURE_WINDOW_MS = 60 * 60_000;

/** Failure times (ms) inside the window, per failure fingerprint. */
export type ChildFailureHistory = Readonly<Record<string, readonly number[]>>;

export type ChildFailureObservation = {
  role: 'hub' | 'market-maker' | 'orchestrator';
  name: string;
  code: number | null;
  signal: NodeJS.Signals | null;
  reason: string;
};

export type ChildFailureDecision = {
  action: 'recover' | 'fail-stop';
  backoffMs: number;
  count: number;
  fingerprint: string;
  reasonCode: string;
  counts: ChildFailureHistory;
};

const stableReasonCode = (reason: string): string => {
  const clean = reason.replaceAll(/\x1B\[[0-?]*[ -/]*[@-~]/g, '').trim();
  if (/Unexpected end of JSON input/i.test(clean)) return 'RPC_RESPONSE_JSON_TRUNCATED';
  const codes = clean.match(/\b(?:[A-Z][A-Z0-9]*_)+[A-Z0-9]+\b/g);
  // Parent failures include full nested health JSON for diagnosis. The first
  // stable code is the thrown top-level cause; later codes describe children
  // and must never reclassify the receipt or its fail-stop policy.
  if (codes?.length) return codes[0]!;
  return clean.slice(-512) || 'UNREPORTED_CHILD_FAILURE';
};

const isTerminalBootstrapFailureReasonCode = (reasonCode: string): boolean =>
  /(?:BOOTSTRAP_STALLED|WATCHER_DRAIN_STALLED)$/.test(reasonCode);

const isRuntimeLoopFatalReason = (reason: string): boolean =>
  /\[ERROR\]\[runtime\]\s+loop\.error\b/.test(reason) || /\bRUNTIME_LOOP_(?:ERROR|HALTED)\b/.test(reason);

export const shouldCaptureUnexpectedChildExit = (
  controlledStop: boolean,
  orchestratorShuttingDown: boolean,
  isCurrentProcess: boolean,
): boolean =>
  isCurrentProcess === true &&
  controlledStop === false &&
  orchestratorShuttingDown === false;

export const selectChildFailureReason = (
  recentStderr: readonly string[],
  recentStdout: readonly string[],
  defaultValue: string,
  signal: NodeJS.Signals | null,
): string => {
  // SIGKILL cannot be handled by the child. A preceding warning/error does
  // not establish why it was killed. Keep those tails in the durable receipt;
  // separately reported fatal IPC incidents retain their original root.
  if (signal === 'SIGKILL') return defaultValue;
  const hasStableCode = (line: string): boolean => /\b(?:[A-Z][A-Z0-9]*_)+[A-Z0-9]+\b/.test(line);
  const hasCriticalMessage = (line: string): boolean =>
    /fatal watcher error|Unexpected end of JSON input|SyntaxError|ECONNRESET|ETIMEDOUT/i.test(line);
  // Bootstrap WARN/INFO tails (e.g. mesh.direct_peers.grace_expired) are not
  // crash evidence. Preferring them after SIGKILL misclassifies the incident as
  // `_WARN__MESH_HUB_` instead of `${name}_UNEXPECTED_EXIT`.
  const isNoise = (line: string): boolean => /^\[(?:WARN|INFO|DEBUG)\]/i.test(line.trim());
  const isMeaningful = (line: string): boolean => !isNoise(line) && (hasStableCode(line) || hasCriticalMessage(line));
  const toStringLines = (lines: readonly string[]): string[] => {
    if (!Array.isArray(lines)) return [];
    const out: string[] = [];
    for (let i = 0; i < lines.length; i += 1) {
      if (i in lines && typeof lines[i] === 'string') out.push(lines[i]!);
    }
    return out;
  };
  const stderrLines = toStringLines(recentStderr);
  const stdoutLines = toStringLines(recentStdout);
  const lastNonNoise = (lines: readonly string[]): string | undefined =>
    [...lines].reverse().find(line => line.trim().length > 0 && !isNoise(line));
  // Ordinary stdout describes progress, not why a process exited. Keep its
  // explicit failure evidence above, but otherwise report the actual exit.
  return (
    [...stderrLines].reverse().find(isMeaningful) ??
    [...stdoutLines].reverse().find(isMeaningful) ??
    lastNonNoise(stderrLines) ??
    defaultValue
  );
};

const recentFailureHistory = (history: ChildFailureHistory, nowMs: number): Record<string, number[]> => {
  const safeHistory = history && typeof history === 'object' && !Array.isArray(history) ? history : {};
  const result: Record<string, number[]> = Object.create(null);
  for (const [fingerprint, rawTimes] of Object.entries(safeHistory)) {
    if (!Array.isArray(rawTimes)) continue;
    const kept: number[] = [];
    for (let i = 0; i < rawTimes.length; i += 1) {
      if (!(i in rawTimes)) continue;
      const at = rawTimes[i];
      if (
        typeof at === 'number' &&
        Number.isFinite(at) &&
        at <= nowMs &&
        nowMs - at < IDENTICAL_CHILD_FAILURE_WINDOW_MS
      ) {
        kept.push(at);
      }
    }
    if (kept.length > 0) result[fingerprint] = kept;
  }
  return result;
};

export const decideChildFailure = (
  counts: ChildFailureHistory,
  observation: ChildFailureObservation,
  nowMs: number = Date.now(),
): ChildFailureDecision => {
  if (typeof nowMs !== 'number' || !Number.isFinite(nowMs) || nowMs < 0) {
    throw new Error('CHILD_RECOVERY_INVALID_NOW_MS');
  }
  const safeReason = typeof observation?.reason === 'string' ? observation.reason : '';
  const reasonCode = stableReasonCode(safeReason);
  const safeCode = typeof observation?.code === 'number' && Number.isFinite(observation.code) ? String(observation.code) : 'null';
  const safeSignal = typeof observation?.signal === 'string' ? observation.signal : 'null';
  const identity = [
    typeof observation?.role === 'string' ? observation.role : 'unknown',
    typeof observation?.name === 'string' ? observation.name : 'unknown',
    `code=${safeCode}`,
    `signal=${safeSignal}`,
    `reason=${reasonCode}`,
  ].join(':');
  const fingerprint = createHash('sha256').update(identity).digest('hex');
  const recent = recentFailureHistory(counts, nowMs);
  const prior = Object.prototype.hasOwnProperty.call(recent, fingerprint) ? recent[fingerprint]! : [];
  const failureTimes = [...prior, nowMs];
  const count = failureTimes.length;
  const terminalBootstrapFailure = isTerminalBootstrapFailureReasonCode(reasonCode);
  const runtimeLoopFatal = isRuntimeLoopFatalReason(safeReason);
  return {
    // A Runtime fatal must exit the broken child, but the first occurrence is
    // not evidence that the durable checkpoint is poisoned. Recover it
    // immediately; only an identical crash loop inside the window exhausts
    // the bounded budget.
    action: terminalBootstrapFailure || count >= MAX_IDENTICAL_CHILD_FAILURES ? 'fail-stop' : 'recover',
    backoffMs: terminalBootstrapFailure || runtimeLoopFatal ? 0 : Math.min(10_000, count * 2_000),
    count,
    fingerprint,
    reasonCode,
    counts: { ...recent, [fingerprint]: failureTimes },
  };
};
