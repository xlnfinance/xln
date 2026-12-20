import { spawn, spawnSync } from 'node:child_process';
import { existsSync, mkdirSync, readFileSync, renameSync, writeFileSync } from 'node:fs';
import { createConnection } from 'node:net';
import { dirname, join } from 'node:path';
import { resolveTestEnv } from '../../../../../tools/stand/test-env';

/**
 * A load run whose hubs live on another machine of the caller's own test environment.
 *
 * The stack side starts the hubs and waits. The generator side keeps every address it already
 * uses: an SSH tunnel carries the stack's ports to the same numbers on 127.0.0.1, so a hub's
 * advertised endpoint, the relay and the RPC resolve unchanged and nothing new listens on the
 * stack machine. The stack's three small files are copied; its WAL is measured in place.
 */
const sleep = (ms: number): Promise<void> => new Promise(resolve => setTimeout(resolve, ms));

export const HLT_STACK_MACHINE_ENV = 'XLN_HLT_STACK_MACHINE';
/** Set by the generator for its own workload process; a caller names only the machine. */
export const HLT_STACK_DIR_ENV = 'XLN_HLT_STACK_DIR';
export const STACK_ROLE_ENV = 'XLN_LOCAL_PROD_SMOKE_LOAD_ROLE';
export const STACK_PORT_BASE_ENV = 'XLN_LOCAL_PROD_SMOKE_STACK_PORT_BASE';

export type RemoteStack = Readonly<{ ssh: string; checkout: string; toolPath: string; workDir: string }>;

const READY_FILE = 'external-load.ready';
const DONE_SUFFIX = '.external-load.done';
const STACK_FILES = [
  'secrets/mesh-root.seed',
  'prod-mesh/jurisdictions.json',
  'prod-mesh/runtime-import-manifest.json',
] as const;
// A remote path reaches a shell on the stack machine: absolute, plain characters, no parent step.
const REMOTE_PATH = /^\/[A-Za-z0-9._/-]{1,240}$/;

const requireRemotePath = (path: string): string => {
  if (!REMOTE_PATH.test(path) || path.split('/').includes('..')) throw new Error(`HLT_STACK_PATH_INVALID:${path}`);
  return path;
};

/**
 * The stack this process generates load for, or null when hubs and generator share a machine.
 * The generator names the run folder inside the stack machine's checkout: once per launch, so two
 * generators never share a folder or a verdict. Its workload processes inherit the exact path.
 */
export const remoteStackFromEnv = (
  env: NodeJS.ProcessEnv = process.env,
  runName?: string,
): RemoteStack | null => {
  const machineName = env[HLT_STACK_MACHINE_ENV];
  if (machineName === undefined || machineName === '') return null;
  const machine = resolveTestEnv(env).machines.find(candidate => candidate.name === machineName);
  if (!machine) throw new Error(`HLT_STACK_MACHINE_UNKNOWN:${machineName}`);
  if (machine.ssh === null) throw new Error(`HLT_STACK_MACHINE_IS_THIS_ONE:${machineName}`);
  if (machine.checkout === null) throw new Error(`HLT_STACK_MACHINE_HAS_NO_CHECKOUT:${machineName}`);
  // An inherited path never names a launch: only a workload process, which gets no run name, reads it.
  const workDir = runName === undefined
    ? String(env[HLT_STACK_DIR_ENV] ?? '')
    : /^[A-Za-z0-9][A-Za-z0-9._-]{0,80}$/.test(runName) ? `${machine.checkout}/db-tmp/remote-load/${runName}` : '';
  // Short enough that every file of the run still fits a remote path.
  if (workDir.length > 160 || !requireRemotePath(workDir).startsWith(`${machine.checkout}/`)) {
    throw new Error(`HLT_STACK_PATH_INVALID:${workDir}`);
  }
  return { ssh: machine.ssh, checkout: machine.checkout, toolPath: machine.toolPath ?? '', workDir };
};

const run = (stack: RemoteStack, script: string): string => {
  const result = spawnSync(
    'ssh',
    ['-o', 'BatchMode=yes', '-o', 'ConnectTimeout=10', '--', stack.ssh, script],
    { encoding: 'utf8', timeout: 60_000, maxBuffer: 64 * 1024 * 1024 },
  );
  if (result.status !== 0) {
    throw new Error(`HLT_STACK_COMMAND_FAILED:${String(result.status)}:${String(result.stderr).trim().slice(-300)}`);
  }
  return result.stdout;
};

const requireCount = (text: string, code: string): number => {
  const value = Number(text.trim());
  if (!Number.isSafeInteger(value) || value < 0) throw new Error(`${code}:${text.trim().slice(0, 80)}`);
  return value;
};

/** The one `*-wal` folder of a hub Runtime on the stack machine. */
export const remoteWalPath = (stack: RemoteStack, hubLabel: string): string => {
  if (!/^[a-z0-9]{1,16}$/.test(hubLabel)) throw new Error(`HLT_STACK_HUB_LABEL_INVALID:${hubLabel}`);
  const matches = run(stack, `ls -d '${stack.workDir}/prod-mesh/${hubLabel}'/*-wal`).trim().split('\n');
  if (matches.length !== 1 || !matches[0]) throw new Error('PRODUCTION_SWAP_LOAD_WAL_PATH_NOT_UNIQUE');
  return requireRemotePath(matches[0]);
};

/** Sum of file sizes under a stack folder: what `directoryBytes` reads on a local one. */
export const remoteDirectoryBytes = (stack: RemoteStack, path: string): number => {
  if (!requireRemotePath(path).startsWith(`${stack.workDir}/`)) throw new Error(`HLT_STACK_PATH_OUTSIDE_STACK:${path}`);
  return requireCount(
    // `ls -ln` prints the size in column five on Linux and macOS alike; a listing that fails fails the run.
    run(stack, `sizes=$(find '${path}' -type f -exec ls -ln {} +) && printf '%s\\n' "$sizes" | awk '{ total += $5 } END { printf "%.0f\\n", total }'`),
    'HLT_STACK_DIRECTORY_BYTES_INVALID',
  );
};

// Only these reach the stack machine's command line, and only with plain values.
const FORWARDED_ENV = /^XLN_(HLT_[A-Z0-9_]+|LOCAL_PROD_SMOKE_SWAP_LOAD_[A-Z0-9_]+|LOCAL_PROD_SMOKE_EXTERNAL_LOAD_WAIT_MS|TS_ACCOUNT_WORKERS|STORAGE_WAL_SYNC|MM_CROSS_J)$/;
const NOT_FORWARDED = new Set([HLT_STACK_MACHINE_ENV, HLT_STACK_DIR_ENV, 'XLN_HLT_LANE_PORT_BASE', 'XLN_HLT_LANE_PORTS_PER_SLOT']);

export const remoteStackStartCommand = (stack: RemoteStack, portBase: number, env: NodeJS.ProcessEnv): string => {
  const forwarded = Object.entries(env).flatMap(([name, value]) => {
    if (!FORWARDED_ENV.test(name) || NOT_FORWARDED.has(name) || value === undefined) return [];
    if (!/^[A-Za-z0-9._:,-]{0,200}$/.test(value)) throw new Error(`HLT_STACK_ENV_VALUE_INVALID:${name}`);
    return [`${name}=${value}`];
  }).sort();
  const assignments = [
    `${STACK_ROLE_ENV}=stack`,
    `${STACK_PORT_BASE_ENV}=${portBase}`,
    `XLN_LOCAL_PROD_SMOKE_DIR=${stack.workDir}`,
    ...forwarded,
  ].join(' ');
  // The hubs of a load run yield to whatever else the machine serves. The subshell owns no
  // descriptor of this SSH session, so the session ends while the stack lives on.
  return [
    `cd '${stack.checkout}'`,
    `mkdir -p '${dirname(stack.workDir)}'`,
    `test ! -e '${stack.workDir}' && test ! -e '${stack.workDir}.pid'`,
    // An empty entry would put the checkout itself on the search path.
    ...(stack.toolPath === '' ? [] : [`export PATH='${stack.toolPath}':"$PATH"`]),
    'ulimit -n 65536',
    `(env ${assignments} nohup nice -n 10 bun core/scripts/operations/production/local-prod-smoke.ts ` +
      `> '${stack.workDir}.log' 2>&1 < /dev/null & echo $! > '${stack.workDir}.pid') > /dev/null 2>&1 < /dev/null`,
  ].join(' && ');
};

/** Starts the stack on its machine at exactly this commit and on exactly this port lane. */
export const startRemoteStack = (stack: RemoteStack, portBase: number, commit: string, env: NodeJS.ProcessEnv): void => {
  const [there, ...changed] = run(
    stack,
    `cd '${stack.checkout}' && git rev-parse HEAD && git status --porcelain --untracked-files=no`,
  ).trim().split('\n');
  if (there !== commit) throw new Error(`HLT_STACK_COMMIT_MISMATCH:here=${commit}:there=${String(there)}`);
  if (changed.length > 0) throw new Error(`HLT_STACK_CHECKOUT_DIRTY:${changed.length}`);
  run(stack, remoteStackStartCommand(stack, portBase, env));
};

/** Waits until the stack announces this port base. A stack that died reports the end of its log. */
export const awaitRemoteStackReady = async (stack: RemoteStack, portBase: number, waitMs: number): Promise<void> => {
  const deadline = Date.now() + waitMs;
  for (;;) {
    const state = run(
      stack,
      `if ! kill -0 "$(cat '${stack.workDir}.pid')" 2>/dev/null; then echo dead; tail -c 600 '${stack.workDir}.log'; ` +
        `elif test -f '${stack.workDir}/${READY_FILE}'; then cat '${stack.workDir}/${READY_FILE}'; ` +
        `else echo starting; fi`,
    ).trim();
    if (state === String(portBase)) return;
    if (state !== 'starting') throw new Error(`HLT_STACK_NOT_READY:${state.slice(0, 700)}`);
    if (Date.now() > deadline) throw new Error(`HLT_STACK_READY_TIMEOUT:${waitMs}`);
    await sleep(2_000);
  }
};

export const copyRemoteStackFiles = (stack: RemoteStack, localWorkDir: string): void => {
  for (const file of STACK_FILES) {
    const target = join(localWorkDir, file);
    mkdirSync(dirname(target), { recursive: true });
    writeFileSync(target, run(stack, `cat '${stack.workDir}/${file}'`), { mode: 0o600 });
  }
};

/** The verdict lies beside the run folder: that place exists before the stack has made its folder. */
export const reportRemoteLoadDone = (stack: RemoteStack, passed: boolean): void => {
  const done = `${stack.workDir}${DONE_SUFFIX}`;
  run(stack, `printf '%s\\n' '${passed ? 'passed' : 'failed'}' > '${done}.tmp' && mv '${done}.tmp' '${done}'`);
};

const accepts = (port: number): Promise<boolean> =>
  new Promise(resolveOpen => {
    const socket = createConnection({ host: '127.0.0.1', port });
    socket.once('connect', () => { socket.destroy(); resolveOpen(true); });
    socket.once('error', () => resolveOpen(false));
  });

/**
 * Carries each stack port to the same number here. The caller closes it before releasing its port
 * lease. The client lives on a pipe from this process: when the generator dies, however it dies,
 * the remote `cat` reads end of input and the forwards go with it.
 */
export const openRemoteStackTunnel = async (
  stack: RemoteStack,
  ports: readonly number[],
): Promise<{ close: () => Promise<void> }> => {
  const child = spawn('ssh', [
    // `-S none`: a shared SSH connection would own the forwards and keep them after this client is gone.
    '-S', 'none', '-o', 'ForkAfterAuthentication=no', '-o', 'BatchMode=yes', '-o', 'ExitOnForwardFailure=yes',
    '-o', 'ServerAliveInterval=15',
    ...ports.flatMap(port => ['-L', `127.0.0.1:${port}:127.0.0.1:${port}`]),
    '--', stack.ssh, 'cat > /dev/null',
  ], { stdio: ['pipe', 'ignore', 'inherit'] });
  // A client that could not be spawned ends with `error` and no `exit`.
  let ended: string | null = null;
  const exited = new Promise<void>(resolveExit => {
    child.once('exit', code => { ended = `exit=${String(code)}`; resolveExit(); });
    child.once('error', cause => { ended = `spawn=${cause.message}`; resolveExit(); });
  });
  const close = async (): Promise<void> => {
    child.stdin.end();
    if (ended === null) child.kill('SIGTERM');
    await exited;
  };
  const deadline = Date.now() + 20_000;
  for (;;) {
    if (ended !== null) throw new Error(`HLT_STACK_TUNNEL_EXITED:${ended}`);
    if ((await Promise.all(ports.map(accepts))).every(Boolean)) return { close };
    if (Date.now() > deadline) {
      await close();
      throw new Error('HLT_STACK_TUNNEL_NOT_READY');
    }
    await sleep(200);
  }
};

/**
 * Stack side: announce the port base, then wait for the generator's verdict. A generator that
 * never reports is a failed run, not a hung stack.
 */
export const awaitExternalLoad = async (workDir: string, portBase: number, waitMs: number): Promise<void> => {
  const ready = join(workDir, READY_FILE);
  const done = `${workDir}${DONE_SUFFIX}`;
  writeFileSync(`${ready}.tmp`, `${portBase}\n`, { mode: 0o600 });
  renameSync(`${ready}.tmp`, ready);
  console.log(`[local-prod-smoke] stack ready for an external generator portBase=${portBase} workDir=${workDir}`);
  const deadline = Date.now() + waitMs;
  while (!existsSync(done)) {
    if (Date.now() > deadline) throw new Error(`LOCAL_PROD_SMOKE_EXTERNAL_LOAD_TIMEOUT:${waitMs}`);
    await sleep(250);
  }
  const verdict = readFileSync(done, 'utf8').trim();
  if (verdict !== 'passed') throw new Error(`LOCAL_PROD_SMOKE_EXTERNAL_LOAD_FAILED:${verdict.slice(0, 40)}`);
};
