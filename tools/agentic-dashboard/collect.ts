import { createHash } from 'node:crypto';
import { isDeepStrictEqual } from 'node:util';
import { buildMainnetPreflightSteps } from '../../core/scripts/release/run-mainnet-preflight-gate';
import { MAINNET_GATE } from '../../core/scripts/release/mainnet-gate-constants';
import { getMinDiskFreeBytes } from '../../core/support/storage-monitor';

const digest = (text: string) => createHash('sha256').update(text).digest('hex');
const seats = ['opus', 'grok', 'neon', 'astra'] as const;

function vote(text: string | undefined, sha: string, seat: string, now: number) {
  if (text === undefined) return 'missing';
  // A receipt is a dedicated four-line record. Never search a conversation for votes.
  const lines = text.trim().split(/\r?\n/);
  if (lines.length !== 4 || lines[0] !== `SHA: ${sha}` || lines[1] !== `SEAT: ${seat}`) return 'invalid';
  const time = Date.parse(lines[2]?.slice(4) ?? '');
  if (!(time <= now && now - time < 86400000) || lines[2] !== `AT: ${new Date(time).toISOString()}`) return 'invalid';
  return lines[3] === 'VERDICT: AGREE' ? 'agree' : lines[3] === 'VERDICT: AMEND' ? 'amend' : 'invalid';
}

function gate(text: string, sha: string, tree: string, now: number) {
  const report = JSON.parse(text);
  const layer = report.args?.layer;
  if (layer !== null && layer !== 'core') throw new Error('Expected a full or core receipt');
  const steps = buildMainnetPreflightSteps({ layer, gitHead: sha });
  const { regressionThresholdPct, soakMinutes, expectedHubs, expectedTowers } = MAINNET_GATE;
  const thresholds = {
    regressionThresholdPct,
    soakMinutes,
    expectedHubs,
    expectedTowers,
    minDiskFreeBytes: getMinDiskFreeBytes(),
  };
  if (
    report.gitHead !== sha ||
    report.gitTree !== tree ||
    report.dirty !== false ||
    report.gitStatus !== '' ||
    report.args.dryRun !== false ||
    !isDeepStrictEqual(report.steps, steps) ||
    !isDeepStrictEqual(report.thresholds, thresholds)
  )
    throw new Error('Gate source or configuration mismatch');
  const start = Date.parse(report.startedAt);
  const end = Date.parse(report.finishedAt);
  if (
    !(start <= end && end <= now && now - end < 86400000) ||
    report.startedAt !== new Date(start).toISOString() ||
    report.finishedAt !== new Date(end).toISOString() ||
    !Array.isArray(report.results) ||
    report.results.length > steps.length
  ) {
    throw new Error('Expected a completed, dated gate report');
  }
  const results = report.results.map((row: Record<string, unknown>, index: number) => {
    const { durationMs, status, code, ...step } = row;
    if (
      !isDeepStrictEqual(step, steps[index]) ||
      typeof durationMs !== 'number' ||
      !Number.isSafeInteger(durationMs) ||
      durationMs < 0 ||
      !(
        (status === 'pass' && code === 0) ||
        (status === 'fail' && (code === null || (Number.isSafeInteger(code) && code !== 0)))
      )
    ) {
      throw new Error('Invalid gate result');
    }
    return { name: steps[index]!.name, passed: status === 'pass', durationMs };
  });
  const passed = results.filter((row: { passed: boolean }) => row.passed).length;
  const failed = report.verdict === 'MAINNET_PREFLIGHT_FAIL';
  if (
    !failed &&
    (passed !== steps.length ||
      report.verdict !== (layer === null ? 'MAINNET_PREFLIGHT_PASS' : 'MAINNET_PREFLIGHT_PARTIAL'))
  )
    throw new Error('Invalid gate verdict');
  const next = steps.find((_, i) => !results[i]?.passed);
  return {
    scope: layer ?? 'full',
    total: steps.length,
    failed,
    results,
    next: next?.name ?? null,
    finishedAt: new Date(end).toISOString(),
    sha256: digest(text),
  };
}

export function collectEvidence(
  sha: string,
  tree: string,
  report: string | undefined,
  records: Partial<Record<(typeof seats)[number], string>>,
  now = Date.now(),
) {
  if (![sha, tree].every(value => /^[a-f0-9]{40}$/.test(value))) throw new Error('Full git identity required');
  const votes = seats.map(seat => {
    const text = records[seat];
    const status = vote(text, sha, seat, now);
    if (status === 'invalid') throw new Error('Invalid advisory receipt for ' + seat);
    const at = status === 'agree' || status === 'amend' ? text!.trim().split(/\r?\n/)[2]!.slice(4) : null;
    return { seat, status, at, sha256: text === undefined ? null : digest(text) };
  });
  return {
    schema: 1,
    sha,
    tree,
    generatedAt: new Date(now).toISOString(),
    gate: report === undefined ? null : gate(report, sha, tree, now),
    votes,
  };
}
