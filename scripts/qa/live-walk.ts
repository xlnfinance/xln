#!/usr/bin/env bun
/**
 * One walk of a new person through the wallet at an address (ui/tests/e2e-live-walk.spec.ts). Its result,
 * pictures and video replace the last walk, which /qa and /status show. On the server the timer
 * scripts/operations/xln-live-walk.timer starts it every hour.
 *
 *   QA_EVIDENCE_ROOT=<directory> bun run qa:walk <address of the wallet>
 */
import { closeSync, mkdirSync, openSync, readdirSync, readFileSync, renameSync, rmSync } from 'node:fs';
import { join, resolve } from 'node:path';
import { keepLog, readTests, writeJson } from '../../core/qa/flow/control';
import type { FlowRun } from '../../core/qa/flow/evidence';
import { lockUntilExit } from '../../tools/stand/metadata';
import { git } from '../verification/git';
import { runBoundedCommand, type CommandResult } from '../verification/process';

/** The whole walk with the start and the end of the browser. The spec stops itself earlier. */
const LIMIT_MS = 10 * 60_000;

type Ending = Readonly<{ exitCode: number; log: string }>;

/** The recorder saved every step as it began, so a walk that was cut off still names the step it was in. */
export const walkRecord = (
  directory: string, source: Pick<FlowRun, 'commit' | 'dirty' | 'startedAt'>, { exitCode, log }: Ending,
): FlowRun => {
  const tests = readTests(directory, true);
  const passed = exitCode === 0 && tests.length > 0 && tests.every(test => test.status === 'passed');
  const stopped = tests.flatMap(test => test.steps).findLast(step => step.status !== 'passed')?.title;
  return {
    ...source, id: `walk-${source.startedAt}`, flow: 'live-walk', wallet: 'react', status: passed ? 'passed' : 'failed',
    durationMs: Date.now() - source.startedAt, tests, log: keepLog(log),
    step: passed ? '' : stopped ?? (tests.length > 0 ? 'Close the browser.' : 'Open the browser.'),
  };
};

/** walk.json is replaced last and at once, so it never names a file that is not there yet. */
export const publishWalk = (root: string, directory: string, run: FlowRun): void => {
  const runs = join(root, 'runs');
  mkdirSync(runs, { recursive: true });
  writeJson(join(directory, 'run.json'), run);
  renameSync(directory, join(runs, run.id));
  writeJson(join(root, 'walk.json'), run);
  for (const old of readdirSync(runs)) if (old.startsWith('walk-') && old !== run.id) rmSync(join(runs, old), { recursive: true });
};

const browse = async (repo: string, address: string, work: string, directory: string): Promise<Ending> => {
  const path = join(work, 'browser.log');
  const logFd = openSync(path, 'w');
  let ended: Pick<CommandResult, 'exitCode' | 'timedOut' | 'interrupted' | 'error'>;
  try {
    ended = await runBoundedCommand([
      'env', `XLN_FLOW_DIR=${directory}`, `XLN_FLOW_REPO=${repo}`, `UI_E2E_BASE_URL=${address}`, 'PW_SKIP_WEBSERVER=1',
      // The runner that the spec itself imports: the server installs only the packages of the root.
      process.execPath, Bun.resolveSync('@playwright/test/cli', join(repo, 'ui')), 'test',
      '--config', 'ui/playwright.config.ts', '--project=chromium', '--reporter=list', '--trace=off',
      '--output', join(work, 'browser'), 'ui/tests/e2e-live-walk.spec.ts',
    ], repo, logFd, LIMIT_MS);
  } catch (error) {
    // A browser that cannot start or stop is a failed walk too, and its record says why.
    ended = { exitCode: 1, timedOut: false, interrupted: null, error: String(error) };
  } finally {
    closeSync(logFd);
  }
  // Somebody stopped it. That says nothing about the wallet, so the last record stays.
  if (ended.interrupted) throw new Error(`LIVE_WALK_INTERRUPTED:${ended.interrupted}`);
  const reasons = [ended.error, ended.timedOut && `The walk was stopped after ${LIMIT_MS / 60_000} minutes.`];
  return { exitCode: ended.exitCode, log: [readFileSync(path, 'utf8').trim(), ...reasons].filter(Boolean).join('\n') };
};

const walk = async (repo: string, evidence: string, address: string): Promise<FlowRun> => {
  const root = resolve(evidence, 'qa/flows');
  // Beside the evidence, because anyone may read what lies inside, and on the same disk, so that a rename moves it.
  const work = `${root}-walk`;
  mkdirSync(root, { recursive: true });
  if (!lockUntilExit(`${work}.lock`)) throw new Error('LIVE_WALK_ALREADY_RUNNING');
  rmSync(work, { recursive: true, force: true });
  const directory = join(work, 'record');
  mkdirSync(directory, { recursive: true });
  const source = {
    commit: git(repo, ['rev-parse', 'HEAD']).trim(),
    dirty: git(repo, ['status', '--porcelain', '--untracked-files=no']) !== '',
    startedAt: Date.now(),
  };
  const run = walkRecord(directory, source, await browse(repo, address, work, directory));
  publishWalk(root, directory, run);
  return run;
};

if (import.meta.main) {
  const [address, ...rest] = process.argv.slice(2);
  const evidence = process.env['QA_EVIDENCE_ROOT'];
  if (!address || rest.length > 0 || !evidence) {
    throw new Error('Usage: QA_EVIDENCE_ROOT=<directory> bun run qa:walk <address of the wallet>');
  }
  const { protocol, origin, pathname } = new URL(address);
  if (protocol !== 'https:' && protocol !== 'http:') throw new Error(`LIVE_WALK_ADDRESS_INVALID:${protocol}`);
  // The spec opens "./", which stays inside the wallet only below an address that ends with a slash.
  const run = await walk(process.cwd(), evidence, origin + pathname.replace(/\/?$/, '/'));
  console.log(`${run.status} ${run.id} ${Math.round(run.durationMs / 1_000)} s ${run.step}`);
  if (run.status !== 'passed') process.exitCode = 1;
}
