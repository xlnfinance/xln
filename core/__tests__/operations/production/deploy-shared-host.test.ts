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
  writeFileSync(join(dir, 'pm2'), '#!/bin/sh\n[ "$1" = ping ] || cat "$PM2_JLIST"\n');
  chmodSync(join(dir, 'pm2'), 0o755);
  const guard = (runningEnv: Record<string, string>, env: Record<string, string> = {}) => {
    writeFileSync(jlist, safeStringify([{ name: 'anvil', pm2_env: {} }, { name: 'xln-server', pm2_env: runningEnv }]));
    return shell('xln_require_custody_seed_kept "$SEED_FILE"', {
      SEED_FILE: seedFile, PM2_JLIST: jlist, PATH: `${dir}:${process.env['PATH']}`, ...env,
    });
  };
  const running = { XLN_MESH_RUNTIME_SEEDS_JSON: override(seed) };

  const lost = await guard(running);
  expect(lost.code).not.toBe(0);
  expect(lost.stderr).toContain('CUSTODY_SEED_OVERRIDE_WOULD_BE_LOST');
  expect(lost.stderr).not.toContain(seed);
  expect((await guard(running, running)).code).toBe(0);
  expect((await guard({})).code).toBe(0);

  writeFileSync(seedFile, `${'cd'.repeat(32)}\n`);
  expect((await guard(running)).stderr).toContain('CUSTODY_SEED_OVERRIDE_WOULD_BE_LOST');
  writeFileSync(seedFile, `${seed}\n`);
  expect(await guard(running)).toEqual({ code: 0, stdout: '', stderr: '' });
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

test('a rollout ends its own PM2 tree and what names its own store, and leaves a test stand running', async () => {
  const dir = tempDir();
  const store = join(dir, 'rdb/core/prod-mesh');
  const hubScript = join(dir, 'core/node/orchestrator/hub-node.ts');
  mkdirSync(join(dir, 'core/node/orchestrator'), { recursive: true });
  writeFileSync(hubScript, 'sleep 120 &\nwait\n');
  const spawn = (...args: string[]) => {
    const child = Bun.spawn(['bash', hubScript, ...args], { stdout: 'ignore', stderr: 'ignore' });
    cleanups.push(() => child.kill('SIGKILL'));
    return child;
  };
  const alive = (pid: number): boolean => {
    try { process.kill(pid, 0); return true; } catch { return false; }
  };
  const supervisor = spawn('--port', '8080');
  const orphanHub = spawn('--db-path', join(store, 'h1'));
  const stand = spawn('--db-path', join(dir, 'rdb/core/prod-mesh-stand/h1'));
  await Bun.sleep(300);

  const listed = await shell('xln_stack_processes "$SUPERVISOR" "$STORE"', { SUPERVISOR: String(supervisor.pid), STORE: store });
  expect(listed.code).toBe(0);
  const pids = listed.stdout.trim().split('\n').map(line => Number(line.split(' ')[0]));
  expect(pids).toContain(supervisor.pid);
  expect(pids).toContain(orphanHub.pid);
  expect(pids).not.toContain(stand.pid);
  expect(pids).toHaveLength(4);
  expect((await shell('xln_stack_processes "" ""', {})).stderr).toContain('STACK_STORE_PATH_INVALID');

  // A recorded PID that now belongs to another command line is a reused PID and stays untouched.
  const recorded = `${listed.stdout}${stand.pid} bash some-earlier-process\n`;
  const ended = await shell('xln_end_stack_processes "$RECORDED" "$STORE"', { RECORDED: recorded, STORE: store });
  expect(ended.code).toBe(0);
  await Promise.all([supervisor.exited, orphanHub.exited]);
  expect(pids.some(alive)).toBeFalse();
  expect(alive(stand.pid)).toBeTrue();

  expect(deploy).not.toContain('pkill');
  const recordAt = deploy.indexOf('stack_processes="$(xln_stack_processes "$server_pid" "$XLN_RDB_ROOT/core/prod-mesh")"');
  const deleteAt = deploy.indexOf('pm2 delete xln-server', recordAt);
  expect(recordAt).toBeGreaterThan(0);
  expect(deploy.indexOf('pm2 delete xln-server')).toBe(deleteAt);
  expect(deploy.indexOf('xln_end_stack_processes "$stack_processes" "$XLN_RDB_ROOT/core/prod-mesh"')).toBeGreaterThan(deleteAt);
});

test('PM2 backs off a failing server start and the default production rollout keeps state', () => {
  const starts = deploy.split('\n').filter(line => line.includes('pm2 start scripts/operations/start-server.sh'));
  expect(starts).toHaveLength(1);
  expect(starts[0]).toContain('--exp-backoff-restart-delay 1000');
  expect(starts[0]).toContain('--no-treekill --kill-timeout 60000');

  const scripts = JSON.parse(readFileSync(join(repoRoot, 'package.json'), 'utf8')).scripts as Record<string, string>;
  const resetting = Object.keys(scripts).filter(name => scripts[name]!.includes('--reset-mesh'));
  expect(resetting).toEqual(['deploy:prod:reset-mesh']);
  expect(scripts['deploy:prod']).toContain('--production');
  expect(scripts['deploy:prod:runtime']).toContain('--runtime-only');
});
