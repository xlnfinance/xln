import { spawn, spawnSync, type ChildProcess } from 'node:child_process';
import { isAbsolute, relative, resolve, sep } from 'node:path';
import { stopProcessGroup } from '../e2e/runners/process-group';
import { XLN_RELEASE_PATHS } from '../../../tools/release-snapshot/scope';

/**
 * Gate commands run through a shell and may spawn browsers, RPC nodes and test
 * workers. Killing only the shell leaks those descendants into the next gate.
 * POSIX detached mode gives each step its own process group; timeout cleanup
 * then terminates the whole group before the gate reports completion.
 */
export const GATE_CHILD_PROCESS_DETACHED = process.platform !== 'win32';

const waitForChildExit = async (
  child: ChildProcess,
  timeoutMs: number,
): Promise<boolean> => {
  const deadline = Date.now() + timeoutMs;
  while (child.exitCode === null && child.signalCode === null) {
    if (Date.now() >= deadline) return false;
    await new Promise<void>(resolve => setTimeout(resolve, 50));
  }
  return true;
};

/** Terminate and verify the entire gate process tree, even if its shell exits first. */
export const terminateGateProcessGroup = async (
  child: ChildProcess,
  graceMs = 5_000,
  signal: NodeJS.Signals = 'SIGTERM',
): Promise<void> => {
  if (child.pid && GATE_CHILD_PROCESS_DETACHED) {
    return stopProcessGroup({
      pid: child.pid,
      signal,
      termTimeoutMs: graceMs,
      killTimeoutMs: graceMs,
      timeoutError: `GATE_PROCESS_GROUP_TERMINATION_FAILED:${child.pid}`,
    });
  }
  child.kill(signal);
  if (await waitForChildExit(child, graceMs)) return;
  child.kill('SIGKILL');
  if (!await waitForChildExit(child, graceMs)) {
    throw new Error(`GATE_PROCESS_GROUP_TERMINATION_FAILED:${String(child.pid)}`);
  }
};

export type GateCommand = Readonly<{ name: string; command: string; timeoutMs: number }>;
export type GateStepResult<S extends GateCommand> = S & { status: 'pass' | 'fail'; code: number | null; durationMs: number };

/** One gate step in its own process group: prefixed live output, verified timeout kill. */
export const runGateStep = async <S extends GateCommand>(
  step: S, label: string, env: NodeJS.ProcessEnv, onOutput?: (text: string) => void,
): Promise<GateStepResult<S>> => {
  const startedAt = Date.now();
  const proc = spawn('sh', ['-lc', step.command], {
    cwd: process.cwd(), env, detached: GATE_CHILD_PROCESS_DETACHED, stdio: ['ignore', 'pipe', 'pipe'],
  });
  const forward = (stream: NodeJS.WriteStream) => (chunk: Buffer): void => {
    const text = chunk.toString();
    stream.write(`[${label}] ${text}`);
    onOutput?.(text);
  };
  proc.stdout?.on('data', forward(process.stdout));
  proc.stderr?.on('data', forward(process.stderr));
  let termination: Promise<void> | null = null;
  const stopGroup = () => {
    if (!termination) termination = terminateGateProcessGroup(proc);
    return termination;
  };
  const onSignal = (signal: NodeJS.Signals) => {
    void stopGroup().finally(() => {
      process.exit(signal === 'SIGINT' ? 130 : 143);
    });
  };
  process.once('SIGTERM', onSignal);
  process.once('SIGINT', onSignal);
  const timer = setTimeout(() => { void stopGroup(); }, step.timeoutMs);
  timer.unref();
  let code: number | null;
  try {
    code = await new Promise<number | null>((resolve, reject) => {
      proc.once('error', reject);
      proc.once('exit', resolve);
    });
    if (termination) await termination;
  } finally {
    clearTimeout(timer);
    process.off('SIGTERM', onSignal);
    process.off('SIGINT', onSignal);
  }
  const resultCode = termination !== null ? 124 : code;
  return { ...step, status: resultCode === 0 ? 'pass' : 'fail', code: resultCode, durationMs: Date.now() - startedAt };
};

/**
 * Sequence shared by every release gate: a red stage stops the run. With `group`, the other
 * stages of the red stage's group still run, so one run reports every red stage in it.
 */
export const runGateSteps = async <S extends GateCommand>(steps: readonly S[], options: Readonly<{
  label: (step: S) => string;
  env: () => NodeJS.ProcessEnv;
  group?: (step: S) => string;
  runStep?: (step: S, label: string, env: NodeJS.ProcessEnv, onOutput?: (text: string) => void) => Promise<GateStepResult<S>>;
  beforeStep?: (step: S) => void;
  afterStep?: (results: readonly GateStepResult<S>[]) => void;
  onOutput?: (text: string) => void;
}>): Promise<{ results: GateStepResult<S>[]; firstRed: GateStepResult<S> | null }> => {
  const { group, runStep = runGateStep } = options;
  const results: GateStepResult<S>[] = [];
  let firstRed: GateStepResult<S> | null = null;
  for (const step of steps) {
    if (firstRed && (!group || group(step) !== group(firstRed))) break;
    options.beforeStep?.(step);
    const result = await runStep(step, options.label(step), options.env(), options.onOutput);
    results.push(result);
    options.afterStep?.(results);
    if (result.code !== 0) firstRed ??= result;
  }
  return { results, firstRed };
};

const git = (args: string[]): string => {
  const result = spawnSync('git', args, { cwd: process.cwd(), encoding: 'utf8' });
  if (result.status !== 0) throw new Error(`GATE_GIT_UNAVAILABLE:${args.join(' ')}:${String(result.stderr).trim()}`);
  return String(result.stdout).trimEnd();
};

/** The committed SHA under test and any uncommitted release-path source. */
export const readGateSource = (generatedOutputs: readonly string[] = []): { head: string; tree: string; dirty: string } => {
  const head = git(['rev-parse', 'HEAD']);
  // Only the exact newly generated report files are exempt from the next source check.
  const outputPaths = generatedOutputs.map(path => relative(process.cwd(), resolve(path)))
    .filter(path => path && !isAbsolute(path) && path !== '..' && !path.startsWith('..' + sep))
    .map(path => ':(top,exclude,literal)' + path.split(sep).join('/'));
  return {
    head,
    tree: git(['rev-parse', head + '^{tree}']),
    dirty: git(['status', '--short', '--untracked-files=all', '--', ...XLN_RELEASE_PATHS, ...outputPaths]),
  };
};
