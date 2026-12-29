import { afterEach, expect, test } from 'bun:test';
import { chmodSync, copyFileSync, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, statSync, symlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';

import { custodySeedPin } from '../../../node/orchestrator/bootstrap/custody-bootstrap';
import { resolveMeshRuntimeSeed } from '../../../node/orchestrator/mesh/mesh-seeds';
import { safeStringify } from '../../../protocol/serialization';

const repoRoot = resolve(import.meta.dir, '../../../..');
const deploy = readFileSync(join(repoRoot, 'scripts/deployment/deploy-platform.sh'), 'utf8');
const scripts = JSON.parse(readFileSync(join(repoRoot, 'package.json'), 'utf8')).scripts as Record<string, string>;
const cleanups: Array<() => void> = [];

afterEach(() => {
  for (const cleanup of cleanups.splice(0).reverse()) cleanup();
});

const tempDir = (): string => {
  const dir = mkdtempSync(join(tmpdir(), 'xln-rollout-safety-'));
  cleanups.push(() => rmSync(dir, { recursive: true, force: true }));
  return dir;
};

const stub = (dir: string, name: string, body: string): void => {
  writeFileSync(join(dir, name), `#!/bin/sh\n${body}\n`);
  chmodSync(join(dir, name), 0o755);
};

/** The named functions of the deploy script in a file a test shell sources; the script itself would run a rollout. */
const deployFunctions = (...names: string[]): string => {
  const path = join(tempDir(), 'deploy-functions.sh');
  writeFileSync(path, names.map(name => {
    const body = new RegExp(`^${name}\\(\\) \\{\\n[\\s\\S]*?\\n\\}$`, 'm').exec(deploy);
    if (!body) throw new Error(`DEPLOY_FUNCTION_MISSING:${name}`);
    return body[0];
  }).join('\n'));
  return path;
};

const bash = (script: string, env: Record<string, string>) => {
  const result = Bun.spawnSync({ cmd: ['/bin/bash', '-c', script], cwd: repoRoot, env, stdout: 'pipe', stderr: 'pipe' });
  return { code: result.exitCode, stdout: result.stdout.toString(), stderr: result.stderr.toString() };
};

/** A checkout that holds only the deploy script: every command it runs is recorded and none reaches a host. */
const runDeploy = (args: string[], env: Record<string, string> = {}) => {
  const dir = tempDir();
  const root = join(dir, 'repo');
  const bin = join(dir, 'bin');
  const calls = join(dir, 'calls');
  for (const path of [bin, join(root, 'scripts/lib'), join(root, 'scripts/deployment'), join(root, 'core'), join(root, 'frontend'), join(root, 'ui')]) {
    mkdirSync(path, { recursive: true });
  }
  for (const file of ['package.json', 'scripts/lib/start-common.sh', 'scripts/deployment/deploy-platform.sh', 'scripts/deployment/prepare-remote-main.sh']) {
    copyFileSync(join(repoRoot, file), join(root, file));
  }
  for (const file of ['scripts/sync-contract-artifacts.sh', 'scripts/build-runtime.sh', 'scripts/deployment/web-artifacts.sh']) {
    writeFileSync(join(root, file), '#!/bin/sh\n', { mode: 0o755 });
  }
  stub(bin, 'recorded', `name="\${0##*/}"
case "$name:$1" in
  bun:-p|bun:--version) exec "$TEST_BUN" "$@" ;;
  git:rev-parse) case "$*" in *verify*) echo ${'a1'.repeat(20)} ;; *) echo main ;; esac; exit 0 ;;
esac
printf '%s\\0' "$name $*" >> "$CALLS"
if [ "$name $1" = "bun scripts/verification/require-green-ci.ts" ]; then exit "\${FAIL_CI:-0}"; fi
if [ "$name" = bun ] && [ "\${FAIL_CLEAN:-0}" = 1 ]; then exit 42; fi
if [ "$name $1" = "pm2 jlist" ]; then echo '[]'; fi`);
  for (const name of ['bun', 'git', 'ssh', 'scp', 'pm2']) symlinkSync(join(bin, 'recorded'), join(bin, name));
  for (const name of ['bash', 'date', 'dirname', 'basename', 'cat', 'grep', 'jq', 'df', 'awk', 'lsof', 'mktemp', 'rm', 'sh', 'ps', 'tr', 'sleep']) symlinkSync(Bun.which(name)!, join(bin, name));
  writeFileSync(calls, '');
  const result = Bun.spawnSync({
    cmd: ['/bin/bash', join(root, 'scripts/deployment/deploy-platform.sh'), ...args],
    cwd: dir, stdout: 'pipe', stderr: 'pipe',
    env: { PATH: bin, TMPDIR: dir, TEST_BUN: process.execPath, CALLS: calls, ...env },
  });
  return { code: result.exitCode, err: result.stderr.toString(), calls: readFileSync(calls, 'utf8').split('\0').filter(Boolean) };
};

const packageScriptArgs = (name: string): string[] => {
  const [entry, ...args] = scripts[name]!.split(' ');
  expect(entry).toBe('./scripts/deployment/deploy-platform.sh');
  return args;
};

test('I5: only the script named after the reset deletes chains and stores; the production rollouts keep them', () => {
  expect(Object.keys(scripts).filter(name => scripts[name]!.includes('--reset-mesh'))).toEqual(['deploy:prod:reset-mesh']);
  expect(Object.keys(scripts).filter(name => /--production\b/.test(scripts[name]!) && scripts[name]!.includes('--fresh')))
    .toEqual(['deploy:prod:reset-mesh']);

  // What the host is told to run, not what the script text says.
  for (const [name, keeps] of [['deploy:prod:runtime', true], ['deploy:prod:reset-mesh', false]] as const) {
    const rollout = runDeploy([...packageScriptArgs(name).filter(arg => arg !== '--frontend'), '--runtime-only']);
    expect(rollout.code, rollout.err).toBe(0);
    const host = rollout.calls.find(call => call.startsWith('ssh root@xln.finance '))!;
    expect(host.includes('--production --code-only')).toBe(keeps);
    expect(host.includes('--reset-mesh')).toBe(!keeps);
    expect(host.includes('KEEP_CHAINS=1')).toBe(keeps);
  }
  expect(packageScriptArgs('deploy:prod')).toEqual(['--remote', 'root@xln.finance', '--frontend', '--production']);
});

test('a refused CI or dirty source stops every remote mode before host contact', () => {
  for (const name of ['deploy:prod', 'deploy:prod:frontend', 'deploy:prod:runtime', 'deploy:prod:reset-mesh']) {
    for (const [env, code] of [[{ FAIL_CI: '41' }, 41], [{ FAIL_CLEAN: '1' }, 42]] as const) {
      const result = runDeploy(packageScriptArgs(name), env);
      expect(result.code, result.err).toBe(code);
      expect(result.calls.filter(call => /^(ssh|scp|git push|pm2) /.test(call))).toEqual([]);
    }
  }
  expect(runDeploy(['--remote', 'test@host', '--push']).err).toContain('DEPLOY_PUSH_SEPARATE');
}, 30_000);

test('backend rollout checks CI before ssh and health after ssh', () => {
  const { calls, code, err } = runDeploy(packageScriptArgs('deploy:prod:runtime'));
  expect(code, err).toBe(0);
  const check = calls.indexOf(`bun scripts/verification/require-green-ci.ts ${'a1'.repeat(20)}`);
  const rollout = calls.findIndex(call => call.startsWith('ssh '));
  expect(check).toBeGreaterThan(-1);
  expect(rollout).toBeGreaterThan(check);
  expect(calls.indexOf('bun run prod:health:capped-testnet')).toBeGreaterThan(rollout);
  expect(calls.some(call => call.startsWith('git push'))).toBe(false);
});

test('frontend remote rollout checks CI once per SHA and propagates explicit ancestor rollback', () => {
  const full = runDeploy(packageScriptArgs('deploy:prod'));
  expect(full.code, full.err).toBe(0);
  const ciCalls = full.calls.filter(call => call.startsWith('bun scripts/verification/require-green-ci.ts '));
  expect(ciCalls).toEqual([`bun scripts/verification/require-green-ci.ts ${'a1'.repeat(20)}`]);

  const rollback = runDeploy([...packageScriptArgs('deploy:prod:runtime'), '--allow-ancestor-rollback']);
  expect(rollback.code, rollback.err).toBe(0);
  expect(rollback.calls.filter(call => call.startsWith('bun scripts/verification/require-green-ci.ts ')))
    .toEqual([`bun scripts/verification/require-green-ci.ts --allow-ancestor ${'a1'.repeat(20)}`]);
  const host = rollback.calls.find(call => call.startsWith('ssh root@xln.finance '))!;
  expect(host).toContain('grep -q -- --allow-ancestor-rollback scripts/deployment/deploy-platform.sh');
  expect(host).toContain("ALLOW_ANCESTOR_ROLLBACK='1'");

  const frontRollback = runDeploy([...packageScriptArgs('deploy:prod:frontend'), '--allow-ancestor-rollback']);
  expect(frontRollback.code, frontRollback.err).toBe(0);
  expect(frontRollback.calls.find(call => call.startsWith('ssh root@xln.finance '))!)
    .toContain('--rpc-proxy-only --production ${EXTRA_ROLLBACK_ARG:+"$EXTRA_ROLLBACK_ARG"}');

  const proxyRollback = runDeploy(['--remote', 'root@xln.finance', '--rpc-proxy-only', '--production', '--allow-ancestor-rollback']);
  expect(proxyRollback.code, proxyRollback.err).toBe(0);
  expect(proxyRollback.calls.find(call => call.startsWith('ssh root@xln.finance '))!)
    .toContain('--rpc-proxy-only --production ${EXTRA_ROLLBACK_ARG:+"$EXTRA_ROLLBACK_ARG"}');

  const mainnetRollback = runDeploy(['--remote', 'root@xln.finance', '--mainnet', '--origin', 'https://xln.finance', '--allow-ancestor-rollback']);
  expect(mainnetRollback.code).not.toBe(0);
  expect(mainnetRollback.err).toContain('DEPLOY_MAINNET_ROLLBACK_UNSUPPORTED');
});

test('prepare-remote-main refuses backward move by default and allows clean ancestor rollback when flagged', () => {
  const dir = tempDir();
  const origin = join(dir, 'origin.git');
  const work = join(dir, 'work');
  const host = join(dir, 'host');
  const script = join(repoRoot, 'scripts/deployment/prepare-remote-main.sh');
  const git = (cwd: string, ...args: string[]) => {
    const res = Bun.spawnSync(['git', ...args], { cwd, stdout: 'pipe', stderr: 'pipe' });
    expect(res.exitCode, res.stderr.toString()).toBe(0);
    return res.stdout.toString().trim();
  };
  git(dir, 'init', '--bare', '-b', 'main', origin);
  git(dir, 'clone', origin, work);
  git(work, 'config', 'user.email', 'test@example.com');
  git(work, 'config', 'user.name', 'Test');
  writeFileSync(join(work, 'a.txt'), 'v1\n');
  git(work, 'add', 'a.txt');
  git(work, 'commit', '-m', 'v1');
  const v1 = git(work, 'rev-parse', 'HEAD');
  git(work, 'push', 'origin', 'main');
  git(dir, 'clone', origin, host);
  writeFileSync(join(work, 'a.txt'), 'v2\n');
  git(work, 'add', 'a.txt');
  git(work, 'commit', '-m', 'v2');
  git(work, 'push', 'origin', 'main');
  git(host, 'pull', '--ff-only', 'origin', 'main');

  const runPrepare = (env: Record<string, string>) =>
    Bun.spawnSync(['/bin/bash', script], { cwd: host, stdout: 'pipe', stderr: 'pipe', env: { PATH: process.env.PATH ?? '', ...env } });

  const denied = runPrepare({ EXPECTED_DEPLOY_SHA: v1 });
  expect(denied.exitCode).not.toBe(0);
  expect(denied.stderr.toString()).toContain('REMOTE_DEPLOY_NOT_MAIN_TIP');

  // Counterexample: stale tip on host cannot fast-forward unflagged to an older published commit even if it is ahead of host HEAD.
  git(host, 'reset', '--hard', v1);
  writeFileSync(join(work, 'a.txt'), 'v3\n');
  git(work, 'add', 'a.txt');
  git(work, 'commit', '-m', 'v3');
  const v2 = git(work, 'rev-parse', 'HEAD~1');
  git(work, 'push', 'origin', 'main');
  const staleTip = runPrepare({ EXPECTED_DEPLOY_SHA: v2 });
  expect(staleTip.exitCode).not.toBe(0);
  expect(staleTip.stderr.toString()).toContain('REMOTE_DEPLOY_NOT_MAIN_TIP');
  git(host, 'pull', '--ff-only', 'origin', 'main');
  git(host, 'reset', '--hard', v2);

  // v2 passed its health waits and was refused by the proof from outside. The script of v1 knows no markers.
  const healthy = join(dir, 'xln-releases/healthy');
  mkdirSync(join(dir, 'xln-releases'));
  writeFileSync(healthy, `${v2}\n`);
  const rolled = runPrepare({ EXPECTED_DEPLOY_SHA: v1, ALLOW_ANCESTOR_ROLLBACK: '1', HOME: dir });
  expect(rolled.exitCode, rolled.stderr.toString()).toBe(0);
  expect(existsSync(healthy)).toBe(false);
  expect(git(host, 'rev-parse', 'HEAD')).toBe(v1);
  expect(git(host, 'symbolic-ref', '--short', 'HEAD')).toBe('main');

  // Counterexample: ignored file `config` colliding with ancestor tracked `config/default.json` must abort rollback.
  git(host, 'pull', '--ff-only', 'origin', 'main');
  mkdirSync(join(work, 'config'), { recursive: true });
  writeFileSync(join(work, 'config/default.json'), '{}\n');
  git(work, 'add', 'config/default.json');
  git(work, 'commit', '-m', 'add-config-dir');
  const v3 = git(work, 'rev-parse', 'HEAD');
  git(work, 'rm', '-rf', 'config');
  writeFileSync(join(work, '.gitignore'), 'config\n');
  git(work, 'add', '.gitignore');
  git(work, 'commit', '-m', 'ignore-config');
  git(work, 'push', 'origin', 'main');
  git(host, 'pull', '--ff-only', 'origin', 'main');
  writeFileSync(join(host, 'config'), 'keep-me\n');
  writeFileSync(healthy, `${v1}\n`);
  const collision = runPrepare({ EXPECTED_DEPLOY_SHA: v3, ALLOW_ANCESTOR_ROLLBACK: '1' });
  expect(collision.exitCode).not.toBe(0);
  expect(collision.stderr.toString()).toContain('REMOTE_DEPLOY_IGNORED_COLLISION');
  expect(readFileSync(join(host, 'config'), 'utf8')).toBe('keep-me\n');

  // Counterexample: quoted/non-ASCII path (`unicode/café.json`) must still be detected as colliding with ignored `unicode`.
  rmSync(join(host, 'config'));
  expect(runPrepare({ EXPECTED_DEPLOY_SHA: v3, ALLOW_ANCESTOR_ROLLBACK: '1', HOME: dir }).exitCode).toBe(0);
  expect(readFileSync(healthy, 'utf8')).toBe(`${v1}\n`);
  mkdirSync(join(work, 'unicode'), { recursive: true });
  writeFileSync(join(work, 'unicode/café.json'), '{}\n');
  git(work, 'add', 'unicode/café.json');
  git(work, 'commit', '-m', 'add-unicode-dir');
  const v4 = git(work, 'rev-parse', 'HEAD');
  git(work, 'rm', '-rf', 'unicode');
  writeFileSync(join(work, '.gitignore'), 'unicode\n');
  git(work, 'add', '.gitignore');
  git(work, 'commit', '-m', 'ignore-unicode');
  git(work, 'push', 'origin', 'main');
  git(host, 'pull', '--ff-only', 'origin', 'main');
  writeFileSync(join(host, 'unicode'), 'keep-unicode\n');
  const unicodeCollision = runPrepare({ EXPECTED_DEPLOY_SHA: v4, ALLOW_ANCESTOR_ROLLBACK: '1' });
  expect(unicodeCollision.exitCode).not.toBe(0);
  expect(unicodeCollision.stderr.toString()).toContain('REMOTE_DEPLOY_IGNORED_COLLISION');
  expect(readFileSync(join(host, 'unicode'), 'utf8')).toBe('keep-unicode\n');
}, 30_000);

test('I4: PM2 backs off a failing server and a failing watchtower on every start the rollout makes', () => {
  const local = runDeploy(['--runtime-only']);
  expect(local.code, local.err).toBe(0);
  const serverStart = local.calls.filter(call => call.startsWith('pm2 start '));
  expect(serverStart).toHaveLength(1);
  expect(serverStart[0]).toContain('scripts/operations/start-server.sh --name xln-server');
  expect(serverStart[0]).toContain('--exp-backoff-restart-delay 1000');
  expect(serverStart[0]).toContain('--no-treekill --kill-timeout 60000');

  const dir = tempDir();
  const calls = join(dir, 'calls');
  stub(dir, 'pm2', 'echo "$*" >> "$CALLS"');
  const started = bash('source "$FUNCTIONS"; start_xln_server; start_xln_watchtower', {
    FUNCTIONS: deployFunctions('run_or_fail_deploy', 'start_xln_server', 'start_xln_watchtower'), CALLS: calls, PATH: `${dir}:/usr/bin:/bin`,
  });
  expect(started.code, started.stderr).toBe(0);
  const starts = readFileSync(calls, 'utf8').trim().split('\n');
  expect(starts.map(call => call.split(' ').slice(0, 4).join(' '))).toEqual([
    'start scripts/operations/start-server.sh --name xln-server',
    'start scripts/operations/start-watchtower.sh --name xln-watchtower',
  ]);
  for (const call of starts) expect(call).toContain('--exp-backoff-restart-delay 1000');

  // No start of either program bypasses the two functions that carry the delay.
  for (const program of ['start-server.sh', 'start-watchtower.sh']) {
    expect(deploy.split('\n').filter(line => line.includes(`pm2 start scripts/operations/${program}`))).toHaveLength(1);
  }
});

test('I6: the debug snapshot of a failed rollout prints no process environment', () => {
  const dir = tempDir();
  const sentinel = `sentinel-${'ef'.repeat(28)}`;
  const jlist = join(dir, 'jlist.json');
  writeFileSync(jlist, safeStringify(['xln-server', 'xln-watchtower', 'anvil', 'anvil2', 'unrelated'].map((name, index) => ({
    name, pid: 4000 + index,
    pm2_env: {
      status: 'online', restart_time: 3, unstable_restarts: 0, exit_code: 1, pm_uptime: 1, max_memory_restart: 0,
      pm_exec_path: `/root/xln/scripts/${name}.sh`, SECRET: sentinel, env: { SECRET: sentinel },
    },
  }))));
  // Of everything PM2 can say about a process only `ls` and `logs` leave its environment out.
  stub(dir, 'pm2', 'case "$1" in ls|logs) echo "table $*" ;; *) cat "$PM2_JLIST" ;; esac');
  for (const name of ['curl', 'lsof', 'nginx', 'systemctl', 'bun']) stub(dir, name, 'exit 0');
  const dump = bash('source "$FUNCTIONS"; dump_production_debug_snapshot 2>&1', {
    FUNCTIONS: deployFunctions('pretty_print_json', 'debug_dump_http_json', 'debug_dump_http_head', 'debug_dump_ports',
      'debug_dump_pm2', 'debug_dump_runtime_logs', 'debug_dump_nginx', 'dump_production_debug_snapshot'),
    PM2_JLIST: jlist, PATH: `${dir}:/usr/bin:/bin:${resolve(Bun.which('jq')!, '..')}`,
  });
  expect(dump.code, dump.stderr).toBe(0);
  expect(dump.stdout).toContain('xln-server status=online pid=4000 restarts=3');
  expect(dump.stdout).toContain('anvil2 status=online pid=4003');
  expect(dump.stdout).not.toContain('unrelated');
  expect(dump.stdout).not.toContain(sentinel);

  // A process list of another shape fails without quoting it: jq names the offending value in its error.
  writeFileSync(jlist, safeStringify([{ name: 'xln-server', pm2_env: sentinel }]));
  const broken = bash('source "$FUNCTIONS"; debug_dump_pm2 2>&1', {
    FUNCTIONS: deployFunctions('debug_dump_pm2'), PM2_JLIST: jlist, PATH: `${dir}:/usr/bin:/bin:${resolve(Bun.which('jq')!, '..')}`,
  });
  expect(broken.stdout).not.toContain(sentinel);

  // No operator script prints an environment or traces its own commands.
  const printsEnvironment = /pm2 (describe|show|info|env|prettylist|report)\b|\bset -[a-wyz]*x\b|\bset -o xtrace\b|\b(ba)?sh -[a-wyz]*x\b|^\s*(env|printenv|export -p|declare -p|declare -x)\s*($|[|>])|\/proc\/[^\s/]+\/environ/m;
  for (const path of new Bun.Glob('scripts/**/*.sh').scanSync({ cwd: repoRoot })) {
    const code = readFileSync(join(repoRoot, path), 'utf8').replace(/^\s*#.*$/gm, '');
    expect({ path, prints: code.match(printsEnvironment)?.[0] }).toEqual({ path, prints: undefined });
  }
});

const startLibrary = (script: string, env: Record<string, string>) =>
  bash(`source scripts/lib/start-common.sh; ${script}`, { PATH: process.env['PATH']!, ...env });

/** Another stand on the same host: it listens on a port and runs a program with the stack's own name and store path. */
const startStand = async (dir: string) => {
  const program = join(dir, 'core/node/orchestrator/hub-node.ts');
  mkdirSync(join(dir, 'core/node/orchestrator'), { recursive: true });
  writeFileSync(program, 'const server = Bun.listen({ hostname: "127.0.0.1", port: 0, socket: { data() {} } });\nconsole.log(server.port);\n');
  const stand = Bun.spawn([process.execPath, program, '--db-path', '/var/lib/xln/rdb/core/prod-mesh/h1'], { stdout: 'pipe', stderr: 'ignore' });
  cleanups.push(() => stand.kill('SIGKILL'));
  const reader = stand.stdout.getReader();
  const port = Number(new TextDecoder().decode((await reader.read()).value).trim());
  reader.releaseLock();
  expect(port).toBeGreaterThan(0);
  return { pid: stand.pid, port: String(port), running: () => stand.exitCode === null && stand.signalCode === null };
};

test('I3: a port another process holds fails the start with its pid and program, and that process keeps running', async () => {
  const stand = await startStand(tempDir());
  const waited = startLibrary('xln_wait_ports_released rollout 1 "$PORT"', { PORT: stand.port });
  expect(waited.code).not.toBe(0);
  expect(waited.stderr).toMatch(new RegExp(`XLN_START_PORT_BUSY:port=${stand.port}:holders=${stand.pid}\\([^)]*bun\\)`));
  // The command line names the store and could carry a secret; only the program is printed.
  expect(waited.stderr).not.toContain('prod-mesh');
  await Bun.sleep(1_200);
  expect(stand.running()).toBeTrue();
  expect(startLibrary('xln_wait_ports_released rollout 1 1', {}).code).toBe(0);

  // Nothing in a rollout or a managed start can end a process by its name, its command line or its port.
  const endsByNameOrPort = /\b(pkill|killall|pgrep|fuser)\b|xargs[^\n|]*\bkill\b|\bkill\s+-(?!0\b)\S+|\bkill\s+[^-\s]/;
  for (const path of new Bun.Glob('scripts/{deployment,operations,lib}/**/*.sh').scanSync({ cwd: repoRoot })) {
    const code = readFileSync(join(repoRoot, path), 'utf8').replace(/^\s*#.*$/gm, '');
    expect({ path, ends: code.match(endsByNameOrPort)?.[0] }).toEqual({ path, ends: undefined });
  }
});

test('I3: a rollout ends its PM2 processes, proves PM2 let go of each and leaves every other process alone', async () => {
  const dir = tempDir();
  const stand = await startStand(dir);
  const calls = join(dir, 'calls');
  const jlist = join(dir, 'jlist.json');
  stub(dir, 'pm2', 'echo "$*" >> "$CALLS"\ncase "$1" in jlist) cat "$PM2_JLIST" ;; delete) exit "${PM2_DELETE_EXIT:-0}" ;; esac');
  const env = { CALLS: calls, PM2_JLIST: jlist, PATH: `${dir}:${process.env['PATH']}` };
  const functions = deployFunctions('end_pm2_process', 'end_production_services');
  const end = (script: string, extra: Record<string, string> = {}) => {
    writeFileSync(calls, '');
    return startLibrary(`source "$FUNCTIONS"; ${script}`, { ...env, FUNCTIONS: functions, ...extra });
  };

  // PM2 answers a failed delete and a name it never had the same way; only its own list tells them apart.
  writeFileSync(jlist, safeStringify([{ name: 'anvil' }]));
  expect(end('end_pm2_process xln-server', { PM2_DELETE_EXIT: '1' }).code).toBe(0);
  writeFileSync(jlist, safeStringify([{ name: 'anvil' }, { name: 'xln-server' }]));
  const kept = end('end_pm2_process xln-server', { PM2_DELETE_EXIT: '1' });
  expect(kept.code).not.toBe(0);
  expect(kept.stderr).toContain('ROLLOUT_PM2_STILL_SUPERVISES:xln-server');
  writeFileSync(jlist, 'PM2 daemon banner, not a list');
  expect(end('end_pm2_process xln-server').stderr).toContain('ROLLOUT_PM2_LIST_UNREADABLE');

  writeFileSync(jlist, '[]');
  const ended = end('PRODUCTION_SERVICE_PORTS=(1); end_production_services 30');
  expect(ended.code, ended.stderr).toBe(0);
  expect(readFileSync(calls, 'utf8').split('\n').filter(call => call.startsWith('delete '))).toEqual(
    ['delete xln-server', 'delete xln-watchtower', 'delete xln-custody', 'delete xln-test-coins'],
  );
  expect(stand.running()).toBeTrue();

  const held = end('PRODUCTION_SERVICE_PORTS=("$PORT"); end_production_services 1', { PORT: stand.port });
  expect(held.code).not.toBe(0);
  expect(held.stderr).toContain(`XLN_START_PORT_BUSY:port=${stand.port}:holders=${stand.pid}(`);
  expect(stand.running()).toBeTrue();
});

test('I1: a rollout whose seed files do not make the entity the ledger holds stops before it asks PM2 for anything', () => {
  const dir = tempDir();
  const calls = join(dir, 'calls');
  stub(dir, 'pm2', 'echo "$*" >> "$CALLS"\nif [ "$1" = jlist ]; then echo "[]"; fi');
  const seedA = 'a1'.repeat(32);
  const seedB = 'b2'.repeat(32);
  const meshRoot = 'd4'.repeat(32);
  const pinOf = (seed: string) => custodySeedPin({ jurisdictionId: 'testnet', profileName: 'Custody', seed, signerLabel: 'custody-mesh-1' });
  // A host: the ledger the claim program itself made for `seed`, and the two seed files as the test leaves them.
  const host = (name: string, ledgerSeed: string | null, custodySeed: string | null, mode = 0o600) => {
    const rdb = join(dir, name);
    const ledgerPath = join(rdb, 'core/prod-mesh/custody/custody.sqlite');
    mkdirSync(join(rdb, 'secrets'), { recursive: true });
    writeFileSync(join(rdb, 'secrets/mesh-root.seed'), `${meshRoot}\n`, { mode: 0o600 });
    if (custodySeed !== null) {
      writeFileSync(join(rdb, 'secrets/custody.seed'), `${custodySeed}\n`);
      chmodSync(join(rdb, 'secrets/custody.seed'), mode);
    }
    if (ledgerSeed !== null) {
      const claim = Bun.spawnSync([process.execPath, 'custody/identity/claim.ts', ledgerPath, pinOf(ledgerSeed)], { cwd: repoRoot });
      expect(claim.exitCode, claim.stderr.toString()).toBe(0);
    }
    return { rdb, ledgerPath };
  };
  const functions = deployFunctions('prove_custody_identity', 'end_pm2_process', 'end_production_services', 'name_reset_state',
    'require_free_disk_after_reset', 'end_production_stack');
  const rollout = (rdb: string, reset = '0') => {
    writeFileSync(calls, '');
    // Traced, so the proof covers what xtrace would print as well as the messages.
    const result = startLibrary('set -x; source "$FUNCTIONS"; PRODUCTION_SERVICE_PORTS=(1); end_production_stack 30', {
      FUNCTIONS: functions, CALLS: calls, PATH: `${dir}:${process.env['PATH']}`, XLN_START_BUN: process.execPath,
      XLN_RDB_ROOT: rdb, RESET_PRODUCTION_MESH: reset,
    });
    expect(result.stdout + result.stderr).not.toContain(seedA);
    expect(result.stdout + result.stderr).not.toContain(seedB);
    expect(result.stdout + result.stderr).not.toContain(meshRoot);
    return { ...result, pm2: readFileSync(calls, 'utf8').split('\n').filter(Boolean) };
  };
  const refused = (name: string, ledgerSeed: string, custodySeed: string | null, code: string, mode = 0o600) => {
    const { rdb, ledgerPath } = host(name, ledgerSeed, custodySeed, mode);
    const before = `${statSync(ledgerPath, { bigint: true }).mtimeNs} ${Bun.hash(readFileSync(ledgerPath))}`;
    const result = rollout(rdb);
    expect(result.code).not.toBe(0);
    expect(result.stderr).toContain(`ROLLOUT_CUSTODY_IDENTITY_UNPROVEN:${code}`);
    // The old stack still serves: PM2 was asked nothing, and the comparison wrote nothing into the ledger.
    expect(result.pm2).toEqual([]);
    expect(`${statSync(ledgerPath, { bigint: true }).mtimeNs} ${Bun.hash(readFileSync(ledgerPath))}`).toBe(before);
    return rdb;
  };
  const derived = resolveMeshRuntimeSeed(meshRoot, {}, 'CUSTODY');

  const wrong = refused('wrong', seedA, seedB, `CUSTODY_IDENTITY_MISMATCH:ledger=${pinOf(seedA)}:seed=${pinOf(seedB)}`);
  // The file was forgotten: the start would derive Custody from the mesh root, another entity.
  refused('forgotten', seedA, null, `CUSTODY_IDENTITY_MISMATCH:ledger=${pinOf(seedA)}:seed=${pinOf(derived)}`);
  refused('malformed', seedA, seedA.slice(2), 'CUSTODY_SEED_FILE_INVALID:');
  refused('readable', seedA, seedA, 'CUSTODY_SEED_FILE_UNSAFE:', 0o644);

  const ends = ['delete xln-server', 'jlist', 'delete xln-watchtower', 'jlist', 'delete xln-custody', 'jlist', 'delete xln-test-coins', 'jlist'];
  const proceeds = (rdb: string, reset = '0') => {
    const result = rollout(rdb, reset);
    expect(result.code, result.stderr).toBe(0);
    expect(result.pm2).toEqual(ends);
  };
  proceeds(host('right', seedA, seedA).rdb);
  // No dedicated file and a ledger made from the mesh root: the same derivation the start makes.
  proceeds(host('derived', derived, null).rdb);
  // The first ever start: there is no ledger to disagree with.
  proceeds(host('first', null, seedB).rdb);
  // Even then a seed file the start would refuse stops the rollout while the old stack serves.
  const unreadable = rollout(host('first-malformed', null, 'not a seed').rdb);
  expect(unreadable.stderr).toContain('ROLLOUT_CUSTODY_IDENTITY_UNPROVEN:CUSTODY_SEED_FILE_INVALID:');
  expect(unreadable.pm2).toEqual([]);
  // A reset deletes the ledger it would compare with.
  proceeds(wrong, '1');
}, 120_000);

test('a rollout asks for the disk space of the next start before the host changes and before it ends anything', () => {
  const dir = tempDir();
  const calls = join(dir, 'calls');
  writeFileSync(calls, '');
  stub(dir, 'pm2', 'echo "$*" >> "$CALLS"\nif [ "$1" = jlist ]; then echo "[]"; fi');
  // The store volume is the short one; the system volume has space.
  stub(dir, 'df', 'echo Filesystem; echo "$*" | grep -q "$XLN_RDB_ROOT" && echo "/dev/b 9 9 $STORE_FREE 9% /b"; echo "/dev/a 9 9 9999999 9% /"');
  // The mesh stores take 3 GiB and the watchtower 1 GiB. The chain states lie on the other volume and free nothing here.
  stub(dir, 'du', 'total=0; for path in "$@"; do case "$path" in */prod-mesh) total=$((total + 3145728)) ;; */push-main) total=$((total + 1048576)) ;; *.json) total=$((total + 9999999)) ;; esac; done; echo "$total total"');
  for (const store of ['rdb/core/prod-mesh', 'rdb/watchtower/push-main', 'jdb']) mkdirSync(join(dir, store), { recursive: true });
  writeFileSync(join(dir, 'jdb/anvil-state.json'), '{}');
  const functions = deployFunctions('prove_custody_identity', 'end_pm2_process', 'end_production_services', 'name_reset_state',
    'require_free_disk_after_reset', 'end_production_stack');
  const end = (free: number, reset = '0') => startLibrary('IFS=$\'\\n\\t\'; source "$FUNCTIONS"; PRODUCTION_SERVICE_PORTS=(1); end_production_stack 30', {
    FUNCTIONS: functions, CALLS: calls, PATH: `${dir}:${process.env['PATH']}`, XLN_START_BUN: process.execPath,
    XLN_RDB_ROOT: join(dir, 'rdb'), XLN_JDB_ROOT: join(dir, 'jdb'), RESET_PRODUCTION_MESH: reset, STORE_FREE: String(free),
  });
  const low = end(5 * 1024 * 1024 - 1);
  expect(low.code).not.toBe(0);
  expect(low.stderr).toContain('INSUFFICIENT_DISK_FREE available_kb=5242879 required_kb=5242880');
  expect(readFileSync(calls, 'utf8')).toBe('');
  const enough = end(5 * 1024 * 1024);
  expect(enough.code, enough.stderr).toBe(0);
  expect(readFileSync(calls, 'utf8')).toStartWith('delete xln-server\n');
  // The stores that a reset deletes can be what fills the disk: their space counts, and nothing ends when it is not enough.
  writeFileSync(calls, '');
  const short = end(1024 * 1024 - 1, '1');
  expect(short.code).not.toBe(0);
  expect(short.stderr).toContain('available_kb=1048575 freed_by_reset_kb=4194304 required_kb=5242880');
  expect(readFileSync(calls, 'utf8')).toBe('');
  const reset = end(1024 * 1024, '1');
  expect(reset.code, reset.stderr).toBe(0);
  expect(readFileSync(calls, 'utf8')).toStartWith('delete xln-server\n');

  // Web files and the checkout change before the host runs its own script, so the first question comes earlier.
  for (const [name, asks] of [['deploy:prod', true], ['deploy:prod:runtime', true], ['deploy:prod:reset-mesh', false], ['deploy:prod:frontend', false]] as const) {
    const host = runDeploy(packageScriptArgs(name)).calls.find(call => call.startsWith('ssh root@xln.finance '))!;
    const question = host.indexOf('\nxln_require_free_disk deploy /\n');
    expect(question > 0, name).toBe(asks);
    expect(question, name).toBeLessThan(host.indexOf('git fetch --no-tags origin main'));
  }
}, 30_000);

test('a reset that finds the disk full after the deletion leaves new chain keys and the reset marker to the next rollout', () => {
  const dir = tempDir();
  const rdb = join(dir, 'rdb');
  const jdb = join(dir, 'jdb');
  const keys = join(rdb, 'secrets/chain.mnemonic');
  for (const path of ['rdb/core/prod-mesh/h1', 'rdb/secrets', 'rdb/hub-evidence', 'jdb']) mkdirSync(join(dir, path), { recursive: true });
  writeFileSync(keys, 'old keys\n');
  writeFileSync(join(jdb, 'anvil-state.json'), '{}');
  stub(dir, 'df', 'echo Filesystem; echo "/dev/a 9 9 1 9% /"');
  stub(dir, 'pm2', 'if [ "$1" = jlist ]; then echo "[]"; else echo "$*" >> "$CALLS"; fi');
  writeFileSync(join(dir, 'calls'), '');
  // The steps of the reset as the rollout runs them, from the end of the services to the end of its branch.
  const steps = /echo "\[deploy\] resetting production anvil[^\n]*\n([\s\S]*?)\n      else\n/.exec(deploy)![1]!;
  const result = startLibrary(`source "$FUNCTIONS"; fail_deploy_with_debug() { echo "$1" >&2; exit 1; }; PRODUCTION_CHAIN_PORTS=(1)\n${steps}`, {
    FUNCTIONS: deployFunctions('run_or_fail_deploy', 'end_pm2_process', 'create_production_chain_mnemonic', 'start_production_anvil',
      ...(deploy.includes('name_reset_state()') ? ['name_reset_state'] : [])),
    CALLS: join(dir, 'calls'), PATH: `${dir}:${process.env['PATH']}`, XLN_RDB_ROOT: rdb, XLN_JDB_ROOT: jdb, XLN_CHAIN_MNEMONIC_FILE: keys,
  });
  expect(result.code).not.toBe(0);
  expect(result.stderr).toContain('the disk is too full to start again, even without the old stores');
  expect(readFileSync(join(dir, 'calls'), 'utf8')).not.toContain('start ');
  expect(['rdb/core/prod-mesh', 'jdb/anvil-state.json', 'rdb/hub-evidence'].map(path => existsSync(join(dir, path)))).toEqual([false, false, true]);
  expect(readFileSync(keys, 'utf8')).not.toBe('old keys\n');
  expect(existsSync(join(rdb, 'core/.mesh-reset-once'))).toBe(true);
}, 30_000);

test('a healthy testnet rollout keeps the files and the closed state of two releases and touches nothing it did not record', () => {
  const home = tempDir();
  const releases = join(home, 'xln-releases');
  const state = join(home, 'state');
  const functions = deployFunctions('keep_two_testnet_releases');
  const sha = (name: string): string => name.repeat(40);
  const kept = (name: string) => [join(releases, sha(name)), join(state, `.switch-${sha(name)}`)].map(existsSync);
  const marker = (name: string) => existsSync(join(releases, name)) ? readFileSync(join(releases, name), 'utf8') : null;
  const place = (name: string): void => {
    for (const folder of [join(releases, sha(name)), join(state, `.switch-${sha(name)}`)]) {
      mkdirSync(folder, { recursive: true });
      writeFileSync(join(folder, 'evidence'), name);
    }
  };
  const rollout = (name: string, rollback = '0') => {
    place(name);
    const result = bash('set -euo pipefail; source "$FUNCTIONS"; keep_two_testnet_releases', {
      FUNCTIONS: functions, PATH: process.env['PATH']!, HOME: home, XLN_RDB_ROOT: join(state, 'rdb'),
      EXPECTED_DEPLOY_SHA: sha(name), ALLOW_ANCESTOR_ROLLBACK: rollback,
    });
    expect(result.code, result.stderr).toBe(0);
    return result.stderr;
  };
  // A release from before the markers existed: its folder is reported and stays for a person to decide.
  place('0');
  for (const name of ['a', 'b']) expect(rollout(name)).toContain(`DEPLOY_TESTNET_FOLDER_LEFT:${join(releases, sha('0'))}`);
  rollout('b');
  expect(['0', 'a', 'b'].map(kept)).toEqual([[true, true], [true, true], [true, true]]);
  rollout('c');
  expect(['0', 'a', 'b', 'c'].map(kept)).toEqual([[true, true], [false, false], [true, true], [true, true]]);
  expect([marker('healthy'), marker('previous')]).toEqual([`${sha('c')}\n`, `${sha('b')}\n`]);

  // Back to b: c was refused, so it stays as evidence even if its folder mtime is old (grace starts on retirement).
  const backdateC = bash('touch -t 202001010000 "$RELEASE" "$SWITCH"', {
    PATH: process.env['PATH']!,
    RELEASE: join(releases, sha('c')),
    SWITCH: join(state, `.switch-${sha('c')}`),
  });
  expect(backdateC.code, backdateC.stderr).toBe(0);
  expect(rollout('b', '1')).toContain(`DEPLOY_TESTNET_FOLDER_LEFT:${join(releases, sha('c'))}`);
  expect([marker('healthy'), marker('previous')]).toEqual([`${sha('b')}\n`, null]);
  expect(existsSync(join(releases, `.stale-since-${sha('c')}`))).toBe(true);
  expect(kept('c')).toEqual([true, true]);
  rollout('d');
  expect(['b', 'c', 'd'].map(kept)).toEqual([[true, true], [true, true], [true, true]]);

  // A damaged marker must never become a path.
  writeFileSync(join(releases, 'previous'), '../state\n');
  expect(rollout('e')).toContain('DEPLOY_TESTNET_RELEASE_MARKER_INVALID:../state');
  expect(existsSync(state)).toBe(true);
  expect([marker('healthy'), marker('previous')]).toEqual([`${sha('e')}\n`, `${sha('d')}\n`]);

  // Only a rollout that has passed every health check may drop the older way back.
  const steps = ['if ! wait_for_public_production_stack; then', '\n      keep_two_testnet_releases\n'].map(step => deploy.lastIndexOf(step));
  expect(steps[0]).toBeGreaterThan(0);
  expect(steps[1]).toBeGreaterThan(steps[0]!);

  // An untracked SHA-named folder is pruned only once BOTH its retirement marker (.stale-since-) AND
  // its .switch- directory are older than the grace window; leading-zero hours (08) never trigger bash octal errors.
  const stale = join(releases, sha('9'));
  const staleSwitch = join(state, `.switch-${sha('9')}`);
  const staleMarker = join(releases, `.stale-since-${sha('9')}`);
  const freshSwitchRelease = join(releases, sha('8'));
  const freshSwitchDir = join(state, `.switch-${sha('8')}`);
  const freshSwitchMarker = join(releases, `.stale-since-${sha('8')}`);
  const manual = join(releases, 'manual-notes');
  place('9');
  place('8');
  writeFileSync(staleMarker, '');
  writeFileSync(freshSwitchMarker, '');
  mkdirSync(manual, { recursive: true });
  writeFileSync(join(manual, 'note'), 'keep');
  const staleResult = bash(
    'set -euo pipefail; touch -t 202001010000 "$STALE" "$STALE_SWITCH" "$STALE_MARKER" "$FRESH_REL" "$FRESH_MARKER" "$MANUAL"; source "$FUNCTIONS"; keep_two_testnet_releases',
    {
      FUNCTIONS: functions, PATH: process.env['PATH']!, HOME: home, XLN_RDB_ROOT: join(state, 'rdb'),
      EXPECTED_DEPLOY_SHA: sha('e'), ALLOW_ANCESTOR_ROLLBACK: '0', XLN_TESTNET_STALE_RELEASE_HOURS: '08',
      STALE: stale, STALE_SWITCH: staleSwitch, STALE_MARKER: staleMarker,
      FRESH_REL: freshSwitchRelease, FRESH_MARKER: freshSwitchMarker, MANUAL: manual,
    },
  );
  expect(staleResult.code, staleResult.stderr).toBe(0);
  expect(staleResult.stderr).toContain(`DEPLOY_TESTNET_STALE_FOLDER_PRUNED:${stale}`);
  expect(staleResult.stderr).toContain(`DEPLOY_TESTNET_FOLDER_LEFT:${freshSwitchRelease}`);
  expect(staleResult.stderr).toContain(`DEPLOY_TESTNET_FOLDER_LEFT:${manual}`);
  expect(existsSync(stale)).toBe(false);
  expect(existsSync(staleSwitch)).toBe(false);
  expect(existsSync(staleMarker)).toBe(false);
  expect(existsSync(freshSwitchRelease)).toBe(true);
  expect(existsSync(freshSwitchDir)).toBe(true);
  expect(existsSync(manual)).toBe(true);

  // An unreadable healthy or previous marker must abort before mutating markers or pruning any folder.
  if (typeof process.getuid === 'function' && process.getuid() !== 0) {
    for (const markerName of ['healthy', 'previous'] as const) {
      const markerPath = join(releases, markerName);
      const beforeHealthy = readFileSync(join(releases, 'healthy'), 'utf8');
      const beforePrevious = existsSync(join(releases, 'previous')) ? readFileSync(join(releases, 'previous'), 'utf8') : null;
      const beforeMode = statSync(markerPath).mode;
      chmodSync(markerPath, 0o000);
      try {
        const unreadableResult = bash(
          'set -euo pipefail; source "$FUNCTIONS"; keep_two_testnet_releases',
          {
            FUNCTIONS: functions, PATH: process.env['PATH']!, HOME: home, XLN_RDB_ROOT: join(state, 'rdb'),
            EXPECTED_DEPLOY_SHA: sha('f'), ALLOW_ANCESTOR_ROLLBACK: '0', XLN_TESTNET_STALE_RELEASE_HOURS: '1',
          },
        );
        expect(unreadableResult.code, unreadableResult.stderr).toBe(0);
        expect(unreadableResult.stderr).toContain('DEPLOY_TESTNET_RELEASE_MARKER_UNREADABLE');
      } finally {
        chmodSync(markerPath, beforeMode);
      }
      expect(readFileSync(join(releases, 'healthy'), 'utf8')).toBe(beforeHealthy);
      expect(existsSync(join(releases, 'previous')) ? readFileSync(join(releases, 'previous'), 'utf8') : null).toBe(beforePrevious);
      expect(existsSync(freshSwitchRelease)).toBe(true);
      expect(existsSync(manual)).toBe(true);
    }
  }
}, 30_000);

test('I2: no shell holds the Custody seed: the managed start passes a path and a rollout refuses seeds in its environment', () => {
  const sentinel = `sentinel-${'ab'.repeat(28)}`;
  const functions = deployFunctions('refuse_runtime_seeds_in_environment');
  // Traced, so the proof covers what xtrace would print as well as the message.
  const guard = (env: Record<string, string>) => bash('set -x; source "$FUNCTIONS"; refuse_runtime_seeds_in_environment', { FUNCTIONS: functions, PATH: '/usr/bin:/bin', ...env });
  expect(guard({}).code).toBe(0);
  const carried = guard({ XLN_MESH_RUNTIME_SEEDS_JSON: `{"CUSTODY":"${sentinel}"}` });
  expect(carried.code).not.toBe(0);
  expect(carried.stderr).toContain('ROLLOUT_ENVIRONMENT_CARRIES_RUNTIME_SEEDS');
  expect(carried.stderr + carried.stdout).not.toContain(sentinel);
  for (const name of ['XLN_MESH_ROOT_SEED', 'XLN_RUNTIME_SEED', 'XLN_MESH_RADAPTER_AUTH_SEEDS_JSON']) {
    const blocked = guard({ [name]: sentinel });
    expect(blocked.code).not.toBe(0);
    expect(blocked.stderr).toContain(`ROLLOUT_ENVIRONMENT_CARRIES_RUNTIME_SEEDS: unset ${name}`);
    expect(blocked.stderr + blocked.stdout).not.toContain(sentinel);
  }

  // The rollout proves Custody identity before pausing the explorer or editing nginx.
  const productionBlock = deploy.slice(deploy.indexOf('if [ "$PRODUCTION" = "1" ]; then'));
  expect(productionBlock.indexOf('prove_custody_identity')).toBeGreaterThan(-1);
  expect(productionBlock.indexOf('prove_custody_identity')).toBeLessThan(productionBlock.indexOf('ensure_production_nginx_site_consistency'));
  expect(productionBlock.indexOf('prove_custody_identity')).toBeLessThan(productionBlock.indexOf('pause_production_explorer_backend'));

  // The rollout itself, on the host, with the variable in its environment: it ends with an error before it runs
  // a single command, so PM2 is never asked to stop or delete anything.
  const production = ['--production', '--runtime-only', '--code-only'];
  const refused = runDeploy(production, { XLN_MESH_RUNTIME_SEEDS_JSON: `{"CUSTODY":"${sentinel}"}` });
  expect(refused.code).toBe(1);
  expect(refused.err).toContain('ROLLOUT_ENVIRONMENT_CARRIES_RUNTIME_SEEDS');
  expect(refused.err).not.toContain(sentinel);
  expect(refused.calls).toEqual([]);
  // Without the variable the same rollout goes on: it asks PM2 about the host and installs dependencies.
  const allowed = runDeploy(production);
  expect(allowed.err).not.toContain('ROLLOUT_ENVIRONMENT_CARRIES_RUNTIME_SEEDS');
  const gate = allowed.calls.findIndex(call => call.includes('require-green-ci.ts'));
  expect(gate).toBeGreaterThan(-1);
  expect(allowed.calls.slice(gate + 1, gate + 3)).toEqual(['pm2 pid xln-mainnet', 'bun install --frozen-lockfile']);
  const blocked = runDeploy(production, { FAIL_CI: '41' });
  expect(blocked.code).toBe(41);
  expect(blocked.calls.some(call => call.startsWith('pm2 '))).toBe(false);

  const startServer = readFileSync(join(repoRoot, 'scripts/operations/start-server.sh'), 'utf8');
  expect(startServer).toContain('--custody-seed-file "$RDB_ROOT/secrets/custody.seed"');
  // The rollout names it the same way: as an argument of the program that compares it with the ledger.
  const comparedPath = '"$rdb_root/secrets/custody.seed" "${XLN_MESH_ROOT_SEED_FILE:-$rdb_root/secrets/mesh-root.seed}" 2>&1 >/dev/null)"';
  expect(deploy).toContain(comparedPath);
  // The testnet scripts never read that file and never build the seed map; only the real-funds start has one, for its Hubs.
  for (const path of new Bun.Glob('scripts/**/*.sh').scanSync({ cwd: repoRoot })) {
    const code = readFileSync(join(repoRoot, path), 'utf8').replace(/^\s*#.*$/gm, '')
      .replace('--custody-seed-file "$RDB_ROOT/secrets/custody.seed"', '').replace(comparedPath, '');
    const names = path === 'scripts/operations/start-mainnet.sh' ? /custody\.seed/ : /custody\.seed|XLN_MESH_RUNTIME_SEEDS_JSON=/;
    expect({ path, touches: code.match(names)?.[0] }).toEqual({ path, touches: undefined });
  }
});
