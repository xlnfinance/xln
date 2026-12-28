#!/usr/bin/env bun

import { readFileSync, realpathSync } from 'node:fs';
import { basename, join, resolve } from 'node:path';
import { isDeepStrictEqual, parseArgs } from 'node:util';
import { safeParse } from '../../core/protocol/serialization';
import { readGateSource } from '../../core/scripts/release/gate-child-process';
import { MAINNET_GATE } from '../../core/scripts/release/mainnet-gate-constants';
import { verifyNativeTronEvidence } from '../../core/scripts/release/native-tron-evidence';
import { assertNativeWatchtowerEvidence } from '../../core/scripts/release/native-watchtower-evidence';
import {
  buildMainnetPreflightSteps, completedMainnetPreflightVerdict, GATE_LAYERS,
  layerBudgetsMs, nativeTronManifestPath,
} from '../../core/scripts/release/run-mainnet-preflight-gate';
import { isRecord, record } from '../../core/support/boundary-guards';
import { latestGreenPush } from './require-green-ci';

type Files = Partial<Record<'report' | 'tip' | 'runs' | 'db' | 'since', string | undefined>>;
type Source = ReturnType<typeof readGateSource>;

function load(file: string | undefined) {
  if (!file) throw new Error('MISSING');
  const raw = readFileSync(file, 'utf8');
  try {
    return record(safeParse(raw), 'INVALID_JSON');
  } catch {
    throw new Error('INVALID_JSON');
  }
}

function utc(value: unknown, now: number): number {
  if (typeof value !== 'string') throw new Error('INVALID_TIME');
  const time = Date.parse(value);
  if (!Number.isFinite(time)) throw new Error('INVALID_TIME');
  const iso = new Date(time).toISOString();
  if (value !== iso && value !== iso.replace('.000Z', 'Z')) throw new Error('INVALID_TIME');
  if (time > now) throw new Error('FUTURE_TIME');
  return time;
}

function reason(error: unknown): string {
  if (error instanceof SyntaxError) return 'INVALID_JSON';
  if (isRecord(error) && error['code'] === 'ENOENT') return 'MISSING';
  // Never echo paths, response text or arbitrary fields from failed receipts.
  return error instanceof Error ? error.message.match(/^[A-Z][A-Z_]+(?=[: ]|$)/)?.[0] ?? 'UNREADABLE' : 'UNREADABLE';
}

/** Inspect the saved inputs together. No gate commands, GitHub requests or approval markers. */
export function inspectLaunchEvidence(source: Source, files: Files, now = Date.now()) {
  const since = files.since === undefined ? -Infinity : utc(files.since, now);
  const rows: { name: string; status: string; detail?: string }[] = [];
  function check<T>(name: string, inspect: () => T): T | undefined {
    try {
      const value = inspect();
      rows.push({ name, status: 'MATCH', ...(typeof value === 'string' && { detail: value }) });
      return value;
    } catch (error) {
      rows.push({ name, status: reason(error) });
      return undefined;
    }
  }

  check('checkout', () => {
    if (source.dirty) throw new Error('DIRTY_RELEASE_PATHS');
  });
  const tip = check('main tip', () => {
    const data = load(files.tip);
    if (data['sha'] !== source.head) throw new Error('WRONG_REVISION');
    return data;
  });
  check('main push', () => {
    const runs = load(files.runs);
    if (!tip) throw new Error('UNVERIFIED_TIP');
    const latest = latestGreenPush(source.head, tip, runs);
    if (utc(latest.updatedAt, now) < since) throw new Error('STALE');
    return `${latest.label} updated ${latest.updatedAt}`;
  });

  const report = check('report source', () => {
    const data = load(files.report);
    if (data['gitHead'] !== source.head) throw new Error('WRONG_REVISION');
    if (data['gitTree'] !== source.tree) throw new Error('WRONG_TREE');
    if (data['dirty'] !== false || data['gitStatus'] !== '') throw new Error('UNCLEAN_REPORT');
    return data;
  });
  if (!report || !files.report) return rows;

  const options = { layer: null, gitHead: source.head };
  const results = report['results'];
  check('full preflight', () => {
    const args = record(report['args'], 'INVALID_ARGS');
    if (args['dryRun'] !== false) throw new Error('DRY_RUN');
    if (args['tsFirst'] !== false) throw new Error('TS_FIRST');
    if (args['layer'] !== null) throw new Error('PARTIAL');
    if (report['verdict'] !== 'MAINNET_PREFLIGHT_PASS') throw new Error('FAILED_OR_INCOMPLETE');
    const started = utc(report['startedAt'], now);
    if (utc(report['finishedAt'], now) < started) throw new Error('INVALID_TIME');
    if (started < since) throw new Error('STALE');
    const plan = buildMainnetPreflightSteps(options);
    const thresholds = record(report['thresholds'], 'INVALID_THRESHOLDS');
    if (!isDeepStrictEqual(report['steps'], plan) || !isDeepStrictEqual(report['layerBudgetsMs'], layerBudgetsMs(plan)) ||
        thresholds['expectedHubs'] !== MAINNET_GATE.expectedHubs || thresholds['expectedTowers'] !== MAINNET_GATE.expectedTowers ||
        thresholds['regressionThresholdPct'] !== MAINNET_GATE.regressionThresholdPct) throw new Error('STALE_PLAN');
    if (!Array.isArray(results)) throw new Error('MISSING_RESULTS');
    if (completedMainnetPreflightVerdict(false, options, results) !== report['verdict']) throw new Error('INVALID_VERDICT');
    return `${report['startedAt']} to ${report['finishedAt']}`;
  });
  for (const layer of GATE_LAYERS) {
    check(layer, () => {
      if (!Array.isArray(results)) throw new Error('MISSING_RESULTS');
      completedMainnetPreflightVerdict(false, { ...options, layer }, results.filter(step => step?.layer === layer));
    });
  }

  const reportFile = files.report;
  check('native TRON and watchtower', () => {
    const evidence = record(report['nativeEvidence'], 'MISSING');
    const manifest = evidence['manifest'];
    const sha256 = evidence['sha256'];
    // Resolve a run name only, relative to the two directories selected by the operator.
    const run = typeof manifest === 'string' && /^(native-tron-preflight-[A-Za-z0-9_-]+)\.manifest\.json$/.exec(basename(manifest))?.[1];
    if (!run || typeof sha256 !== 'string') throw new Error('INVALID_MANIFEST');
    const stand = join(files.db ?? 'db', run);
    verifyNativeTronEvidence(stand, { manifest: nativeTronManifestPath(reportFile, stand), sha256 }, source);
    assertNativeWatchtowerEvidence(stand, source.head);
  });
  return rows;
}

const usage = 'bun --no-env-file scripts/verification/launch-evidence.ts --report=FILE --tip=FILE --runs=FILE [--db=DIR] [--since=UTC]';

if (import.meta.main) {
  try {
    const { values } = parseArgs({ options: {
      report: { type: 'string' }, tip: { type: 'string' }, runs: { type: 'string' },
      db: { type: 'string' }, since: { type: 'string' }, help: { type: 'boolean' },
    } });
    if (values.help) {
      console.log(usage);
    } else {
      if (realpathSync(process.cwd()) !== resolve(import.meta.dir, '../..')) throw new Error('RUN_FROM_REPO_ROOT');
      process.env['GIT_OPTIONAL_LOCKS'] = '0';
      process.env['GIT_NO_LAZY_FETCH'] = '1';
      const source = readGateSource();
      const rows = inspectLaunchEvidence(source, values);
      console.log(`Offline inventory for ${source.head} tree ${source.tree}`);
      for (const row of rows) console.log(`${row.name.padEnd(28)} ${row.status}${row.detail ? ' ' + row.detail : ''}`);
      console.log('Separate evidence required for live tip and health, ten green main pushes, reviews, XLNC, real-clock exits,');
      console.log('browser/F12, organization and custody recovery, operations and rollback. Only the owner can authorize launch.');
      process.exitCode = rows.every(row => row.status === 'MATCH') ? 0 : 1;
    }
  } catch (error) {
    console.error(reason(error), usage);
    process.exitCode = 2;
  }
}
