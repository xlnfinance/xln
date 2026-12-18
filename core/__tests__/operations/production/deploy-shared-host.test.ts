import { afterEach, expect, test } from 'bun:test';
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';

import { safeStringify } from '../../../protocol/serialization';

const repoRoot = resolve(import.meta.dir, '../../../..');
const deploy = readFileSync(join(repoRoot, 'scripts/deployment/deploy-platform.sh'), 'utf8');
const cleanups: Array<() => void> = [];

afterEach(() => {
  for (const cleanup of cleanups.splice(0).reverse()) cleanup();
});

const tempDir = (): string => {
  const dir = mkdtempSync(join(tmpdir(), 'xln-deploy-shared-host-'));
  cleanups.push(() => rmSync(dir, { recursive: true, force: true }));
  return dir;
};

/** Runs one line against the shared start library; paths travel in the environment, never in a command line. */
const shell = async (script: string, env: Record<string, string>) => {
  const child = Bun.spawn(['bash', '-c', `source scripts/lib/start-common.sh; ${script}`], {
    cwd: repoRoot,
    env: { ...process.env, XLN_MESH_RUNTIME_SEEDS_JSON: '', ...env },
    stdout: 'pipe',
    stderr: 'pipe',
  });
  const [code, stdout, stderr] = await Promise.all([
    child.exited,
    new Response(child.stdout).text(),
    new Response(child.stderr).text(),
  ]);
  return { code, stdout, stderr };
};

/** The named functions of the deploy script, in a file a test shell sources; the script itself runs a rollout. */
const deployFunctions = (...names: string[]): string => {
  const path = join(tempDir(), 'deploy-functions.sh');
  writeFileSync(path, names.map(name => {
    const body = new RegExp(`^${name}\\(\\) \\{\\n[\\s\\S]*?\\n\\}$`, 'm').exec(deploy);
    if (!body) throw new Error(`DEPLOY_FUNCTION_MISSING:${name}`);
    return body[0];
  }).join('\n'));
  return path;
};

const stub = (dir: string, name: string, body: string): void => {
  writeFileSync(join(dir, name), `#!/bin/sh\n${body}\n`);
  chmodSync(join(dir, name), 0o755);
};

/** Running means the kernel still schedules it: a killed child nobody has reaped yet is a zombie and answers kill(pid, 0). */
const running = (pid: number): boolean => {
  const state = Bun.spawnSync(['ps', '-o', 'stat=', '-p', String(pid)]).stdout.toString().trim();
  return state !== '' && !state.startsWith('Z');
};

const allEnded = async (pids: number[]): Promise<boolean> => {
  for (let attempt = 0; attempt < 50 && pids.some(running); attempt += 1) await Bun.sleep(100);
  return !pids.some(running);
};

const seed = 'ab'.repeat(32);
const override = (value: string): string => `{"CUSTODY":"${value}"}`;
const exportOverride = 'xln_export_custody_seed_override "$SEED_FILE" && printf %s "${XLN_MESH_RUNTIME_SEEDS_JSON:-}"';

test('the managed start reads a dedicated custody seed from its file and never creates one', async () => {
  const seedFile = join(tempDir(), 'custody.seed');
  const derived = await shell(exportOverride, { SEED_FILE: seedFile });
  expect(derived).toEqual({ code: 0, stdout: '', stderr: '' });
  expect(existsSync(seedFile)).toBeFalse();

  writeFileSync(seedFile, `${seed}\n`);
  expect((await shell(exportOverride, { SEED_FILE: seedFile })).stdout).toBe(override(seed));
  const same = await shell(exportOverride, { SEED_FILE: seedFile, XLN_MESH_RUNTIME_SEEDS_JSON: override(seed) });
  expect(same.stdout).toBe(override(seed));

  const other = await shell(exportOverride, { SEED_FILE: seedFile, XLN_MESH_RUNTIME_SEEDS_JSON: override('cd'.repeat(32)) });
  expect(other.code).not.toBe(0);
  expect(other.stdout).toBe('');
  expect(other.stderr).toContain('CUSTODY_SEED_SOURCES_DISAGREE');
  expect(other.stderr).not.toContain(seed);

  writeFileSync(seedFile, 'short\n');
  expect((await shell(exportOverride, { SEED_FILE: seedFile })).code).not.toBe(0);

  const startServer = readFileSync(join(repoRoot, 'scripts/operations/start-server.sh'), 'utf8');
  expect(startServer).toContain('xln_export_custody_seed_override "$RDB_ROOT/secrets/custody.seed"');
});

test('a rollout stops before ending anything when the next start would lose the running custody seed', async () => {
  const dir = tempDir();
  const seedFile = join(dir, 'custody.seed');
  const jlist = join(dir, 'jlist.json');
  stub(dir, 'pm2', '[ "$1" = ping ] || cat "$PM2_JLIST"');
  const guard = (runningEnv: Record<string, string>, env: Record<string, string> = {}) => {
    writeFileSync(jlist, safeStringify([{ name: 'anvil', pm2_env: {} }, { name: 'xln-server', pm2_env: runningEnv }]));
    return shell('xln_require_custody_seed_kept "$SEED_FILE"', {
      SEED_FILE: seedFile, PM2_JLIST: jlist, PATH: `${dir}:${process.env['PATH']}`, ...env,
    });
  };
  const withSeed = { XLN_MESH_RUNTIME_SEEDS_JSON: override(seed) };

  const lost = await guard(withSeed);
  expect(lost.code).not.toBe(0);
  expect(lost.stderr).toContain('CUSTODY_SEED_OVERRIDE_WOULD_BE_LOST');
  expect(lost.stderr).not.toContain(seed);
  expect((await guard(withSeed, withSeed)).code).toBe(0);
  expect((await guard({})).code).toBe(0);

  writeFileSync(seedFile, `${'cd'.repeat(32)}\n`);
  expect((await guard(withSeed)).stderr).toContain('CUSTODY_SEED_OVERRIDE_WOULD_BE_LOST');
  writeFileSync(seedFile, `${seed}\n`);
  expect(await guard(withSeed)).toEqual({ code: 0, stdout: '', stderr: '' });
  expect((await guard({})).code).toBe(0);

  const guardAt = deploy.indexOf('xln_require_custody_seed_kept "$XLN_RDB_ROOT/secrets/custody.seed"');
  const before = deploy.slice(deploy.indexOf('run_local_deploy() {'), guardAt);
  expect(guardAt).toBeGreaterThan(0);
  expect(before).not.toMatch(/pm2 (delete|stop)|kill|rm -rf "\$XLN/);
  const identityAt = deploy.indexOf('require_custody_identity_unchanged "$custody_entity_before"');
  expect(deploy.indexOf('custody_entity_before="$(custody_entity_id)"')).toBeGreaterThan(guardAt);
  expect(identityAt).toBeGreaterThan(deploy.indexOf('if ! wait_for_custody; then'));
  expect(identityAt).toBeLessThan(deploy.lastIndexOf('pm2 save'));
});

test('a rollout ends its own PM2 tree and its own programs on its own store, and nothing else that names either', async () => {
  const dir = tempDir();
  const store = join(dir, 'rdb/core/prod-mesh');
  const hubScript = join(dir, 'core/node/orchestrator/hub-node.ts');
  const backupScript = join(dir, 'backup.sh');
  mkdirSync(join(dir, 'core/node/orchestrator'), { recursive: true });
  writeFileSync(hubScript, 'sleep 120 &\nwait\n');
  writeFileSync(backupScript, 'sleep 120 &\nwait\n');
  const spawn = (script: string, ...args: string[]) => {
    const child = Bun.spawn(['bash', script, ...args], { stdout: 'ignore', stderr: 'ignore' });
    cleanups.push(() => child.kill('SIGKILL'));
    return child;
  };
  const supervisor = spawn(hubScript, '--port', '8080');
  const orphanHub = spawn(hubScript, '--db-path', join(store, 'h1'));
  const stand = spawn(hubScript, '--db-path', join(dir, 'rdb/core/prod-mesh-stand/h1'));
  // A backup, a log reader or a database shell names the store and is not the stack.
  const backup = spawn(backupScript, '--from', join(store, 'h1'));
  await Bun.sleep(300);

  const listed = await shell('xln_stack_processes "$SUPERVISOR" "$STORE"', { SUPERVISOR: String(supervisor.pid), STORE: store });
  expect(listed.code).toBe(0);
  const pids = listed.stdout.trim().split('\n').map(line => Number(line.split(' ')[0]));
  expect(pids).toContain(supervisor.pid);
  expect(pids).toContain(orphanHub.pid);
  expect(pids).not.toContain(stand.pid);
  expect(pids).not.toContain(backup.pid);
  expect(pids).toHaveLength(4);
  expect((await shell('xln_stack_processes "" ""', {})).stderr).toContain('STACK_STORE_PATH_INVALID');

  // A recorded PID that now belongs to another command line is a reused PID and stays untouched.
  const recorded = `${listed.stdout}${stand.pid} bash some-earlier-process\n`;
  const ended = await shell('xln_end_stack_processes "$RECORDED" "$STORE"', { RECORDED: recorded, STORE: store });
  expect(ended.code).toBe(0);
  expect(await allEnded(pids)).toBeTrue();
  expect(running(stand.pid)).toBeTrue();
  expect(running(backup.pid)).toBeTrue();

  expect(deploy).not.toContain('pkill');
  const rollout = deploy.slice(deploy.indexOf('run_local_deploy() {'));
  const endAt = rollout.indexOf('run_or_fail_deploy "failed to end the processes of this stack" end_xln_server_stack');
  expect(endAt).toBeGreaterThan(0);
  expect(rollout.indexOf('pm2 delete xln-server')).toBeGreaterThan(rollout.indexOf('else', endAt));
});

test('custody that comes back as another entity is ended, not left serving', async () => {
  const dir = tempDir();
  const store = join(dir, 'rdb/core/prod-mesh');
  const orchestrator = join(dir, 'core/node/orchestrator/orchestrator.ts');
  const pm2Calls = join(dir, 'pm2-calls');
  const health = join(dir, 'health.json');
  mkdirSync(join(dir, 'core/node/orchestrator'), { recursive: true });
  writeFileSync(orchestrator, 'sleep 120 &\nwait\n');
  writeFileSync(join(dir, 'jlist.json'), safeStringify([{ name: 'xln-server', pm2_env: {} }]));
  stub(dir, 'curl', 'cat "$HEALTH"');
  stub(dir, 'pm2', 'echo "$*" >> "$PM2_CALLS"\ncase "$1" in pid) echo "$SERVER_PID" ;; jlist) cat "$PM2_JLIST" ;; esac');
  const functions = deployFunctions('custody_entity_id', 'end_xln_server_stack', 'require_custody_identity_unchanged');
  const check = (serverPid: number, after: string) => {
    writeFileSync(health, safeStringify({ custody: { entityId: after } }));
    writeFileSync(pm2Calls, '');
    return shell('source "$FUNCTIONS"; require_custody_identity_unchanged 0xbefore', {
      FUNCTIONS: functions, HEALTH: health, PM2_CALLS: pm2Calls, PM2_JLIST: join(dir, 'jlist.json'),
      SERVER_PID: String(serverPid), XLN_RDB_ROOT: join(dir, 'rdb'), PATH: `${dir}:${process.env['PATH']}`,
    });
  };
  const server = Bun.spawn(['bash', orchestrator, '--db-root', store], { stdout: 'ignore', stderr: 'ignore' });
  cleanups.push(() => server.kill('SIGKILL'));
  await Bun.sleep(300);

  const same = await check(server.pid, '0xbefore');
  expect(same.code).toBe(0);
  expect(readFileSync(pm2Calls, 'utf8')).toBe('');
  expect(running(server.pid)).toBeTrue();

  // The override was never in the PM2 environment and the seed file is gone: the guard before the stop has nothing
  // to compare, the start derives Custody from the mesh root seed, and only this check sees the other entity.
  const guard = await shell('xln_require_custody_seed_kept "$SEED_FILE"', {
    SEED_FILE: join(dir, 'custody.seed'), PM2_JLIST: join(dir, 'jlist.json'), PM2_CALLS: pm2Calls,
    PATH: `${dir}:${process.env['PATH']}`,
  });
  expect(guard.code).toBe(0);
  const changed = await check(server.pid, '0xafter');
  expect(changed.code).not.toBe(0);
  expect(changed.stderr).toContain('CUSTODY_IDENTITY_CHANGED:before=0xbefore:after=0xafter');
  expect(changed.stderr).toContain('CUSTODY_IDENTITY_CONTAINED');
  expect(readFileSync(pm2Calls, 'utf8')).toBe('pid xln-server\ndelete xln-server\nsave --force\n');
  expect(await allEnded([server.pid])).toBeTrue();

  expect(deploy).toMatch(/run_or_fail_deploy "Custody came back as another entity; xln-server was ended[^"]*" require_custody_identity_unchanged "\$custody_entity_before"/);
});

test('a debug dump of a failed rollout prints no PM2 environment', async () => {
  const dir = tempDir();
  const sentinel = `sentinel-${'ef'.repeat(28)}`;
  const jlist = join(dir, 'jlist.json');
  // Everything PM2 can say about a process carries its environment; only `ls` and `logs` do not.
  writeFileSync(jlist, safeStringify(['xln-server', 'anvil'].map((name, index) => ({
    name, pid: 4000 + index,
    pm2_env: {
      status: 'online', restart_time: 3, unstable_restarts: 0, exit_code: 1, pm_uptime: 1, max_memory_restart: 0,
      pm_exec_path: `/root/xln/scripts/${name}.sh`,
      XLN_MESH_RUNTIME_SEEDS_JSON: override(sentinel), env: { XLN_MESH_RUNTIME_SEEDS_JSON: override(sentinel) },
    },
  }))));
  stub(dir, 'pm2', 'case "$1" in ls|logs) echo "table $*" ;; *) cat "$PM2_JLIST" ;; esac');
  const dump = await shell('source "$FUNCTIONS"; debug_dump_pm2 2>&1; debug_dump_runtime_logs 2>&1', {
    FUNCTIONS: deployFunctions('debug_dump_pm2', 'debug_dump_runtime_logs'), PM2_JLIST: jlist,
    PATH: `${dir}:${process.env['PATH']}`,
  });
  expect(dump.code).toBe(0);
  expect(dump.stdout).toContain('xln-server status=online pid=4000 restarts=3');
  expect(dump.stdout).toContain('script=/root/xln/scripts/anvil.sh');
  expect(dump.stdout).not.toContain(sentinel);

  // A process list that is not what jq expects fails without quoting it.
  writeFileSync(jlist, safeStringify([{ name: 'xln-server', pm2_env: override(sentinel) }]));
  const broken = await shell('xln_pm2_process_summary xln-server 2>&1; xln_require_custody_seed_kept "$SEED_FILE" 2>&1', {
    SEED_FILE: join(dir, 'custody.seed'), PM2_JLIST: jlist, PATH: `${dir}:${process.env['PATH']}`,
  });
  expect(broken.stdout).not.toContain(sentinel);

  for (const path of new Bun.Glob('scripts/{deployment,lib,operations}/**/*.sh').scanSync({ cwd: repoRoot })) {
    const code = readFileSync(join(repoRoot, path), 'utf8').replace(/^\s*#.*$/gm, '');
    expect({ path, prints: code.match(/pm2 (describe|show|info|env|prettylist)\b|set -[a-z]*x|bash -[a-z]*x|^\s*(env|printenv|export -p|declare -p)\s*$/m)?.[0] }).toEqual({ path, prints: undefined });
  }
});

test('PM2 backs off a failing server start and the default production rollout keeps state', () => {
  const starts = deploy.split('\n').filter(line => line.includes('pm2 start scripts/operations/start-server.sh'));
  expect(starts).toHaveLength(1);
  expect(starts[0]).toContain('--exp-backoff-restart-delay 1000');
  expect(starts[0]).toContain('--no-treekill --kill-timeout 60000');
  const towerStarts = deploy.split('\n').filter(line => line.includes('pm2 start scripts/operations/start-watchtower.sh'));
  expect(towerStarts).toHaveLength(1);
  expect(towerStarts[0]).toContain('--exp-backoff-restart-delay 1000');

  const scripts = JSON.parse(readFileSync(join(repoRoot, 'package.json'), 'utf8')).scripts as Record<string, string>;
  const resetting = Object.keys(scripts).filter(name => scripts[name]!.includes('--reset-mesh'));
  expect(resetting).toEqual(['deploy:prod:reset-mesh']);
  expect(scripts['deploy:prod']).toContain('--production');
  expect(scripts['deploy:prod:runtime']).toContain('--runtime-only');
});
