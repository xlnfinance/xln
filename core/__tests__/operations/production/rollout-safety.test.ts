import { afterEach, expect, test } from 'bun:test';
import { chmodSync, copyFileSync, mkdirSync, mkdtempSync, readFileSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';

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
const runDeploy = (args: string[]) => {
  const dir = tempDir();
  const root = join(dir, 'repo');
  const bin = join(dir, 'bin');
  const calls = join(dir, 'calls');
  for (const path of [bin, join(root, 'scripts/lib'), join(root, 'scripts/deployment'), join(root, 'core')]) {
    mkdirSync(path, { recursive: true });
  }
  for (const file of ['package.json', 'scripts/lib/start-common.sh', 'scripts/deployment/deploy-platform.sh', 'scripts/deployment/prepare-remote-main.sh']) {
    copyFileSync(join(repoRoot, file), join(root, file));
  }
  for (const file of ['scripts/sync-contract-artifacts.sh', 'scripts/build-runtime.sh']) {
    writeFileSync(join(root, file), '#!/bin/sh\n', { mode: 0o755 });
  }
  stub(bin, 'recorded', `name="\${0##*/}"
case "$name:$1" in
  bun:-p|bun:--version) exec "$TEST_BUN" "$@" ;;
  git:rev-parse) case "$*" in *verify*) echo ${'a1'.repeat(20)} ;; *) echo main ;; esac; exit 0 ;;
esac
printf '%s\\0' "$name $*" >> "$CALLS"`);
  for (const name of ['bun', 'git', 'ssh', 'scp', 'pm2']) symlinkSync(join(bin, 'recorded'), join(bin, name));
  for (const name of ['bash', 'dirname', 'basename', 'cat', 'grep']) symlinkSync(Bun.which(name)!, join(bin, name));
  writeFileSync(calls, '');
  const result = Bun.spawnSync({
    cmd: ['/bin/bash', join(root, 'scripts/deployment/deploy-platform.sh'), ...args],
    cwd: dir, stdout: 'pipe', stderr: 'pipe',
    env: { PATH: bin, TMPDIR: dir, TEST_BUN: process.execPath, CALLS: calls },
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
  expect(packageScriptArgs('deploy:prod')).toEqual(['--remote', 'root@xln.finance', '--push', '--frontend', '--production']);
});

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
