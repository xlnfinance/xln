import type { GateCommand, GateStepResult } from './gate-child-process';

export type GateShard = Readonly<{ index: number; total: number }>;

export const parseGateShard = (raw: string): GateShard => {
  const match = /^([1-9]\d*)\/([1-9]\d*)$/.exec(raw);
  const index = Number(match?.[1]);
  const total = Number(match?.[2]);
  if (!match || index > total) throw new Error(`RELEASE_GATE_SHARD_INVALID:${raw}`);
  return { index, total };
};

/**
 * A unit is a run of steps that needs one machine in order, such as a build and
 * the stand that serves it. Units go heaviest first to the lightest shard, by
 * the time budgets the steps declare (the gate records no durations). Every
 * unit lands in exactly one shard, and a shard keeps the profile order.
 */
export const shardGateUnits = <S extends GateCommand>(units: readonly (readonly S[])[], shard: GateShard): S[] => {
  const budgets = units.map(unit => unit.reduce((sum, step) => sum + step.timeoutMs, 0));
  const loads = Array.from({ length: shard.total }, () => 0);
  const owners = new Map<number, number>();
  const heaviestFirst = units.map((_, unit) => unit).sort((a, b) => budgets[b]! - budgets[a]! || a - b);
  for (const unit of heaviestFirst) {
    const lightest = loads.indexOf(Math.min(...loads));
    loads[lightest]! += budgets[unit]!;
    owners.set(unit, lightest);
  }
  return units.flatMap((unit, index) => (owners.get(index) === shard.index - 1 ? unit : []));
};

const TEST_LOCATION = /((?:[\w.-]+\/)*[\w.-]+\.(?:spec|test)\.[cm]?[jt]sx?):(\d+)/;
const ERROR_LINE = /^(?:\w*[Ee]rror): \S/;
const FAILURE_CHARS = 300;

/**
 * `<spec>:<line> <first assertion line>` from the output a failed step printed:
 * the wallet stand's `<spec>:<line>:<title> :: <error>`, a Bun test failure or a
 * Playwright list report. Keep service startup errors ahead of generic script exit lines.
 */
export const describeGateFailure = (output: string, root = process.cwd()): string => {
  const lines = Bun.stripANSI(output)
    .replaceAll(`${root}/`, '')
    .split('\n')
    .map(line => line.trim())
    .filter(Boolean);
  // Bun prints `(fail) <name>` after the failing test's error; earlier error lines belong to passing tests.
  const failedAt = lines.findIndex(line => line.startsWith('(fail) '));
  const errorAt =
    failedAt === -1
      ? lines.findIndex(line => ERROR_LINE.test(line))
      : lines.findLastIndex((line, index) => index < failedAt && ERROR_LINE.test(line));
  const after = lines.findIndex((line, index) => index >= errorAt && TEST_LOCATION.test(line));
  const locatedAt = after === -1 ? lines.findLastIndex(line => TEST_LOCATION.test(line)) : after;
  const location = TEST_LOCATION.exec(lines[locatedAt] ?? '');
  if (!location) {
    const failure = lines.find(line => /^(?:[Ee]rror: )?WALLET_GATE_(?:SERVICE_|PROCESS_FAILED:.* :: )/.test(line));
    return failure ? failure.slice(0, FAILURE_CHARS) : lines.slice(-3).join(' | ').slice(-FAILURE_CHARS);
  }
  const sameLine = lines[locatedAt]!.slice(location.index + location[0].length).split(' :: ')[1];
  const assertion = sameLine ?? lines[errorAt] ?? lines[locatedAt]!;
  return `${location[1]}:${location[2]} ${assertion}`.slice(0, FAILURE_CHARS);
};

const escapeData = (value: string): string =>
  value.replaceAll('%', '%25').replaceAll('\r', '%0D').replaceAll('\n', '%0A');

/** One GitHub annotation for a red step; GitHub reads workflow commands from stdout. */
export const gateFailureAnnotation = (name: string, output: string): string =>
  `::error title=${escapeData(name).replaceAll(':', '%3A').replaceAll(',', '%2C')}::${escapeData(describeGateFailure(output))}`;

/** Per-step durations as a Markdown table for `$GITHUB_STEP_SUMMARY`. */
export const gateDurationTable = (title: string, results: readonly GateStepResult<GateCommand>[]): string =>
  [
    `### ${title}`,
    '',
    '| Step | Result | Duration |',
    '|---|---|---:|',
    ...results.map(result => `| ${result.name} | ${result.status} | ${(result.durationMs / 1000).toFixed(1)}s |`),
    '',
    '',
  ].join('\n');
