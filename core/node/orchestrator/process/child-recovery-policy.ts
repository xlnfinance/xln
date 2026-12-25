import { createHash } from 'node:crypto';

const MAX_IDENTICAL_CHILD_FAILURES = 3;
// A crash loop repeats within minutes (startup plus at most 10 s backoff).
// Identical crashes further apart each ended in recovered service and must not
// accumulate into a fail-stop of the whole production orchestrator.
const IDENTICAL_CHILD_FAILURE_WINDOW_MS = 60 * 60_000;
// The market maker is a customer of the Hubs, not a part of them. Without it the
// exchange has no quotes, but payments go on, so no failure of it may stop the
// orchestrator. It is always started again, after this pause once it repeats.
const MARKET_MAKER_REPEATED_FAILURE_PAUSE_MS = 60_000;

/** Whether a failure at `at` can still add up with later ones to a fail-stop. */
export const isInsideFailureWindow = (at: number, nowMs: number): boolean =>
  nowMs - at < IDENTICAL_CHILD_FAILURE_WINDOW_MS;

/** Failure times (ms) inside the window, per failure fingerprint. */
export type ChildFailureHistory = Readonly<Record<string, readonly number[]>>;

export type ChildFailureObservation = {
  role: 'hub' | 'market-maker' | 'orchestrator' | 'custody';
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
  const [firstCode] = codes ?? [];
  if (firstCode) return firstCode;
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
): boolean => isCurrentProcess && !controlledStop && !orchestratorShuttingDown;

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
  const lastNonNoise = (lines: readonly string[]): string | undefined =>
    [...lines].reverse().find(line => line.trim().length > 0 && !isNoise(line));
  // Ordinary stdout describes progress, not why a process exited. Keep its
  // explicit failure evidence above, but otherwise report the actual exit.
  return (
    [...recentStderr].reverse().find(isMeaningful) ??
    [...recentStdout].reverse().find(isMeaningful) ??
    lastNonNoise(recentStderr) ??
    defaultValue
  );
};

const recentFailureHistory = (history: ChildFailureHistory, nowMs: number): Record<string, number[]> =>
  Object.fromEntries(
    Object.entries(history)
      .map(
        ([fingerprint, times]) =>
          [fingerprint, times.filter(at => isInsideFailureWindow(at, nowMs))] as const,
      )
      .filter(([, times]) => times.length > 0),
  );

export const decideChildFailure = (
  counts: ChildFailureHistory,
  observation: ChildFailureObservation,
  nowMs: number = Date.now(),
): ChildFailureDecision => {
  const reasonCode = stableReasonCode(observation.reason);
  const identity = [
    observation.role,
    observation.name,
    `code=${String(observation.code)}`,
    `signal=${String(observation.signal)}`,
    `reason=${reasonCode}`,
  ].join(':');
  const fingerprint = createHash('sha256').update(identity).digest('hex');
  const recent = recentFailureHistory(counts, nowMs);
  const failureTimes = [...(recent[fingerprint] ?? []), nowMs];
  const count = failureTimes.length;
  const marketMaker = observation.role === 'market-maker';
  const repeated = count >= MAX_IDENTICAL_CHILD_FAILURES;
  const terminalBootstrapFailure = !marketMaker && isTerminalBootstrapFailureReasonCode(reasonCode);
  const runtimeLoopFatal = isRuntimeLoopFatalReason(observation.reason);
  return {
    // A Runtime fatal must exit the broken child, but the first occurrence is
    // not evidence that the durable checkpoint is poisoned. Recover it
    // immediately; only an identical crash loop inside the window exhausts
    // the bounded budget of a Hub.
    action: !marketMaker && (terminalBootstrapFailure || repeated) ? 'fail-stop' : 'recover',
    backoffMs: marketMaker && repeated
      ? MARKET_MAKER_REPEATED_FAILURE_PAUSE_MS
      : terminalBootstrapFailure || runtimeLoopFatal ? 0 : Math.min(10_000, count * 2_000),
    count,
    fingerprint,
    reasonCode,
    counts: { ...recent, [fingerprint]: failureTimes },
  };
};
