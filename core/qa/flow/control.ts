/**
 * Runs the browser tests of user flows one after another and keeps their evidence.
 * Only a local process may hold it: the QA page server on loopback, or this file as a command.
 *
 *   bun core/qa/flow/control.ts <flow | group | all> [--wallet=react|svelte] [--watch]
 */
import { spawn, execFileSync, type ChildProcess } from 'node:child_process';
import { existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, renameSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { redactQaSecretText } from '../redact';
import { safeStringify } from '../../protocol/serialization';
import { FLOWS, FLOW_GROUPS, WALLETS, type Wallet } from './catalog';
import { decodeFlowIndex, decodeFlowTest, type FlowRun, type FlowSummary, type FlowTest } from './evidence';

export type FlowOrder = Readonly<{ flow: string; wallet: Wallet }>;
type Command = Readonly<{ argv: readonly string[]; env: Readonly<Record<string, string>>; minutes: number }>;

const LOG_CHARS = 20_000;
/** A release check may hold the machine for hours; the queue is patient and Stop always works. */
const WAIT_FOR_MACHINE_MS = 6 * 60 * 60_000;

/** These two prove a finished build, so it is made first. The second keeps its diagnostics. */
const ARTIFACT_SPECS: Readonly<Record<string, Readonly<Record<string, string>>>> = {
  'e2e-production-wallet.spec.ts': {},
  'e2e-hub-outage-exit.spec.ts': { XLN_UI_DIAGNOSTICS: '1' },
};

/** `work` is a private directory of this run: stands, builds and screenshots of the tests themselves. */
export const flowCommands = (order: FlowOrder, work: string, watch: boolean): Command[] => {
  const flow = FLOWS.find(item => item.id === order.flow);
  const specs = flow?.[order.wallet] ?? [];
  if (specs.length === 0) throw new Error(`FLOW_NOT_COVERED:${order.flow}:${order.wallet}`);
  const gate = (name: string, tests: readonly string[], env: Record<string, string> = {}): Command => ({
    argv: ['core/scripts/operations/production/local-prod-smoke.ts'],
    env: {
      XLN_LOCAL_PROD_SMOKE_WALLET_UI: order.wallet, XLN_LOCAL_PROD_SMOKE_WALLET_TESTS: tests.join(','),
      XLN_LOCAL_PROD_SMOKE_DIR: join(work, name), XLN_SWAP_E2E_DIR: join(work, `${name}-swap`),
      ...(watch ? { HEADED: 'true' } : {}), ...env,
    },
    minutes: 4 * tests.length,
  });
  const wallet = specs.filter(spec => spec.startsWith('ui/tests/')).map(spec => spec.slice('ui/tests/'.length));
  const isolated = specs.filter(spec => spec.startsWith('tests/'));
  const whole = wallet.filter(spec => !spec.includes('::') && !Object.hasOwn(ARTIFACT_SPECS, spec));
  const commands: Command[] = whole.length > 0 ? [gate('wallet', whole)] : [];
  for (const [index, spec] of wallet.filter(item => item.includes('::')).entries()) {
    const [file = '', title = ''] = spec.split('::');
    commands.push(gate(`exact-${index}`, [file], { XLN_LOCAL_PROD_SMOKE_WALLET_EXACT: title }));
  }
  for (const spec of wallet.filter(item => Object.hasOwn(ARTIFACT_SPECS, item))) {
    const build = join(work, 'build');
    commands.push({
      argv: ['run', '--cwd', 'ui', 'build'],
      env: { NODE_ENV: 'production', XLN_UI_BASE: '/', XLN_UI_STACK_ORIGIN: '', XLN_UI_BUILD_DIR: build, ...ARTIFACT_SPECS[spec] },
      minutes: 4,
    }, gate('artifact', [spec], { XLN_LOCAL_PROD_SMOKE_WALLET_ARTIFACT_DIR: build }));
  }
  if (isolated.length > 0) commands.push({
    argv: ['core/scripts/e2e/runners/run-e2e-parallel-isolated.ts', '--strict-browser-health', '--shards=1',
      '--workers-per-shard=1', '--pw-project=chromium', '--video=on', '--trace=off', '--screenshot=only-on-failure',
      `--pw-files=${safeStringify(isolated)}`],
    env: watch ? { XLN_FLOW_WATCH: '1' } : {},
    minutes: 10 * isolated.length,
  });
  return commands;
};

/** A flow, a group or everything, in the order of the catalogue. */
export const flowOrders = (target: string, wallet?: Wallet): FlowOrder[] => {
  const flows = target === 'all' ? FLOWS
    : FLOW_GROUPS.find(group => group.id === target)?.flows ?? FLOWS.filter(flow => flow.id === target);
  const orders = flows.flatMap(flow => WALLETS
    .filter(item => (wallet === undefined || item === wallet) && flow[item].length > 0)
    .map(item => ({ flow: flow.id, wallet: item })));
  if (orders.length === 0) throw new Error(`FLOW_NOT_COVERED:${target}`);
  return orders;
};

const writeJson = (path: string, value: unknown): void => {
  writeFileSync(`${path}.tmp`, safeStringify(value));
  renameSync(`${path}.tmp`, path);
};
const readJson = (path: string): unknown => JSON.parse(readFileSync(path, 'utf8'));

const alive = (pid: number): boolean => {
  try {
    process.kill(pid, 0);
    return true;
  } catch (error) {
    if (error instanceof Error && 'code' in error && error.code === 'ESRCH') return false;
    throw error;
  }
};

const testDirectories = (directory: string): string[] => readdirSync(directory)
  .filter(name => name.startsWith('test-') && existsSync(join(directory, name, 'test.json')));

/**
 * Recordings that show anything of a test whose spec switched its video off. The spec itself is read
 * again here, so a mistake of the recorder cannot declare its own pictures harmless.
 */
export const exposedTests = (repo: string, directory: string): string[] => testDirectories(directory).filter(name => {
  const test = decodeFlowTest(readJson(join(directory, name, 'test.json')));
  const off = /\bvideo:\s*(?:\{\s*mode:\s*)?['"]off['"]/.test(readFileSync(join(repo, test.file), 'utf8'));
  return (test.hidden || off) && (test.videos.length > 0
    || readdirSync(join(directory, name)).some(file => !file.startsWith('test.json'))
    || test.steps.some(step => step.pictures.length + step.machines.length + step.consoleErrors.length > 0));
});

export const flowEvidenceRoot = (repo: string): string => resolve(repo, '.logs/qa/flows');

export class FlowControl {
  private runs: FlowSummary[];
  private readonly queue: { run: FlowRun; watch: boolean }[] = [];
  private child: ChildProcess | null = null;
  private stopping = false;
  private worker: Promise<void> | null = null;

  constructor(private readonly repo: string, private readonly root = flowEvidenceRoot(repo)) {
    mkdirSync(join(root, 'runs'), { recursive: true });
    // Beside the evidence, because everything inside it may be published.
    const owner = `${root}-owner.json`;
    const pid = existsSync(owner) ? Number(readJson(owner)) : 0;
    if (pid > 0 && pid !== process.pid && alive(pid)) throw new Error(`FLOW_CONTROL_ALREADY_RUNNING:${pid}`);
    writeJson(owner, process.pid);
    const index = join(root, 'index.json');
    this.runs = (existsSync(index) ? decodeFlowIndex(readJson(index)) : [])
      .filter(run => run.status === 'passed' || run.status === 'failed');
    // What an interrupted server left behind is not evidence.
    for (const id of readdirSync(join(root, 'runs'))) if (!this.runs.some(run => run.id === id)) this.discard(id);
    this.saveIndex();
    process.once('exit', () => { this.child?.kill('SIGTERM'); });
  }

  private directory(id: string): string { return join(this.root, 'runs', id); }
  private discard(id: string): void {
    this.runs = this.runs.filter(run => run.id !== id);
    rmSync(this.directory(id), { recursive: true, force: true });
  }
  private saveIndex(): void { writeJson(join(this.root, 'index.json'), { runs: this.runs }); }
  private save(run: FlowRun): void {
    const { tests: _tests, log: _log, ...summary } = run;
    writeJson(join(this.directory(run.id), 'run.json'), run);
    this.runs = [...this.runs.filter(item => item.id !== run.id), summary];
    this.saveIndex();
  }

  enqueue(orders: readonly FlowOrder[], watch: boolean): void {
    if (this.stopping) throw new Error('FLOW_CONTROL_STOPPING');
    // The whole request is good or nothing of it is queued.
    for (const order of orders) flowCommands(order, '', watch);
    const git = (...args: string[]): string => execFileSync('git', args, { cwd: this.repo, encoding: 'utf8' }).trim();
    const commit = git('rev-parse', 'HEAD');
    const dirty = git('status', '--porcelain', '--untracked-files=no') !== '';
    for (const order of orders) {
      const busy = this.runs.some(run => run.flow === order.flow && run.wallet === order.wallet
        && (run.status === 'waiting' || run.status === 'running'));
      if (busy) continue;
      const startedAt = Date.now();
      const run: FlowRun = {
        id: `${order.flow}-${order.wallet}-${startedAt}`, ...order, status: 'waiting', startedAt,
        durationMs: 0, commit, dirty, step: '', tests: [], log: '',
      };
      mkdirSync(this.directory(run.id));
      this.save(run);
      this.queue.push({ run, watch });
    }
    this.worker ??= this.work().finally(() => { this.worker = null; });
  }

  /** Ends the current run and forgets the waiting ones. The evidence recorded before them stays. */
  async stop(): Promise<void> {
    if (!this.worker) return;
    this.stopping = true;
    this.child?.kill('SIGTERM');
    await this.worker;
    this.stopping = false;
  }

  async idle(): Promise<readonly FlowSummary[]> {
    await this.worker;
    return this.runs;
  }

  private async work(): Promise<void> {
    for (let next = this.queue.shift(); next; next = this.queue.shift()) {
      if (!this.stopping) await this.execute(next.run, next.watch);
      if (this.stopping) {
        this.discard(next.run.id);
        this.saveIndex();
      }
    }
  }

  private readTests(run: FlowRun, ended: boolean): FlowTest[] {
    const directory = this.directory(run.id);
    return testDirectories(directory)
      .map(name => decodeFlowTest(readJson(join(directory, name, 'test.json'))))
      .sort((left, right) => left.startedAt - right.startedAt)
      .map(test => ended && test.status === 'running' ? {
        ...test, status: 'failed', steps: test.steps.map(step => step.status === 'running'
          ? { ...step, status: 'failed', error: 'The browser test ended before this step did.' } : step),
      } : test);
  }

  private async execute(run: FlowRun, watch: boolean): Promise<void> {
    run.startedAt = Date.now();
    run.status = 'running';
    const work = mkdtempSync(join(tmpdir(), 'xln-flow-'));
    let log = '';
    let exposed = false;
    const show = (ended: boolean): void => {
      if (!exposed && exposedTests(this.repo, this.directory(run.id)).length > 0) {
        exposed = true;
        this.child?.kill('SIGTERM');
      }
      run.tests = exposed ? [] : this.readTests(run, ended);
      // The output of a hidden test quotes its errors, and an error quotes the screen.
      run.log = exposed || run.tests.some(test => test.hidden)
        ? 'The output is not kept, because a test of this flow switched its video off.' : log;
      run.durationMs = Date.now() - run.startedAt;
      const step = run.tests.flatMap(test => test.steps).findLast(item => item.status !== 'passed');
      run.step = step?.title ?? (/\[stand-lock\] waiting[^\n]*\n$/.test(log)
        ? 'Waiting for another job on this machine' : 'Starting the test network');
      this.save(run);
    };
    let passed = true;
    for (const command of flowCommands(run, work, watch)) {
      const timer = setInterval(() => { show(false); }, 1_000);
      passed = await this.start(run, command, work, text => { log = redactQaSecretText(log + text).slice(-LOG_CHARS); })
        .finally(() => { clearInterval(timer); });
      if (!passed || exposed || this.stopping) break;
    }
    if (this.stopping) return;
    show(true);
    run.status = passed && run.tests.length > 0 && run.tests.every(test => test.status === 'passed') ? 'passed' : 'failed';
    if (exposed) {
      rmSync(this.directory(run.id), { recursive: true });
      mkdirSync(this.directory(run.id));
      run.status = 'failed';
      run.step = 'A test that switched its video off was recorded. The recording is deleted.';
    } else if (run.status === 'passed') run.step = '';
    else if (run.tests.every(test => test.status === 'passed')) run.step = 'The test network failed. Read the log.';
    this.save(run);
    for (const old of this.runs.filter(item => item.flow === run.flow && item.wallet === run.wallet && item.id !== run.id)) {
      this.discard(old.id);
    }
    this.saveIndex();
    if (run.status === 'passed') rmSync(work, { recursive: true });
    else console.error(`[qa-flow] ${run.id} failed, its working files stay in ${work}`);
  }

  private start(run: FlowRun, command: Command, work: string, output: (text: string) => void): Promise<boolean> {
    // The tests must not inherit the settings of the page server or of the caller.
    const inherited = Object.entries(process.env)
      .filter(([key]) => !/^(XLN_(?!STAND_LOCK_)|BRIDGE_|UI_E2E_|VITE_|PW_|NODE_ENV$|HEADED$)/.test(key));
    const child = spawn('bun', [
      '--no-env-file', 'tools/stand-lock.ts', 'run', `--reason=qa-flow-${run.flow}-${run.wallet}`, `--wait-ms=${WAIT_FOR_MACHINE_MS}`,
      `--timeout-ms=${command.minutes * 60_000}`, '--', 'bun', '--no-env-file', ...command.argv,
    ], {
      cwd: this.repo, stdio: ['ignore', 'pipe', 'pipe'],
      env: {
        ...Object.fromEntries(inherited), XLN_STAND_AGENT: 'qa-panel', XLN_FLOW_DIR: this.directory(run.id),
        XLN_FLOW_REPO: this.repo, XLN_FLOW_RERUN_LEDGER: join(work, 'selective-reruns.json'), ...command.env,
      },
    });
    this.child = child;
    child.stdout.on('data', chunk => { output(String(chunk)); });
    child.stderr.on('data', chunk => { output(String(chunk)); });
    return new Promise((done, fail) => {
      child.once('error', fail);
      child.once('close', code => {
        this.child = null;
        done(code === 0);
      });
    });
  }
}

if (import.meta.main) {
  const [target, ...flags] = process.argv.slice(2);
  const wallet = WALLETS.find(item => flags.includes(`--wallet=${item}`));
  if (!target || flags.some(flag => flag !== '--watch' && flag !== `--wallet=${wallet}`)) {
    throw new Error('Usage: bun run qa:flow <flow | group | all> [--wallet=react|svelte] [--watch]');
  }
  const control = new FlowControl(process.cwd());
  const orders = flowOrders(target, wallet);
  for (const signal of ['SIGINT', 'SIGTERM'] as const) process.once(signal, () => {
    void control.stop().then(() => process.exit(130));
  });
  control.enqueue(orders, flags.includes('--watch'));
  const runs = (await control.idle()).filter(run => orders.some(order => order.flow === run.flow && order.wallet === run.wallet));
  for (const run of runs) console.log(`${run.status.padEnd(7)} ${run.flow} (${run.wallet}) ${Math.round(run.durationMs / 1_000)} s ${run.step}`);
  if (runs.some(run => run.status !== 'passed')) process.exitCode = 1;
}
