import { expect, test } from 'bun:test';
import { spawnSync } from 'node:child_process';
import { mkdirSync, mkdtempSync, readFileSync, rmSync, utimesSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import {
  acquireStandLock, readStandLockHolder, releaseStandLock, standLockRoot, standLockStatus,
} from '../../../../../tools/stand-lock';
import { runStandChild } from '../../../../../tools/stand/run';
import { safeStringify } from '../../../../protocol/serialization';

for (const code of [0, 7]) {
  test(`stand supervisor cleans remaining children after exit ${code}`, async () => {
    const root = mkdtempSync(join(tmpdir(), 'xln-stand-run-test-'));
    const pidFile = join(root, 'child.pid');
    try {
      const grant = await acquireStandLock({ reason: 'supervisor-test', waitMs: 0, root });
      const source = `import {spawn} from 'node:child_process';
        import {writeFileSync} from 'node:fs';
        const child=spawn(process.execPath,['-e','setInterval(()=>{},1000)'],{stdio:'ignore'});
        writeFileSync(${safeStringify(pidFile)},String(child.pid));
        process.exit(${code});`;
      expect(await runStandChild(grant, [process.execPath, '-e', source], 3_000)).toBe(code);
      expect(readStandLockHolder(root, 0)).toBeNull();
      const pid = Number(readFileSync(pidFile, 'utf8'));
      expect(() => process.kill(pid, 0)).toThrow();
    } finally { rmSync(root, { recursive: true, force: true }); }
  });
}

test('stand timeout waits for termination before releasing', async () => {
  const root = mkdtempSync(join(tmpdir(), 'xln-stand-run-test-'));
  try {
    const grant = await acquireStandLock({ reason: 'timeout-test', waitMs: 0, root });
    expect(await runStandChild(grant, [process.execPath, '-e', 'setInterval(()=>{},1000)'], 100)).toBe(124);
    expect(readStandLockHolder(root, 0)).toBeNull();
  } finally { rmSync(root, { recursive: true, force: true }); }
});

test('independent competing processes never overlap slot ownership', async () => {
  const root = mkdtempSync(join(tmpdir(), 'xln-stand-race-test-'));
  const events = join(root, 'events');
  const modulePath = new URL('../../../../../tools/stand-lock.ts', import.meta.url).pathname;
  const source = `import {acquireStandLock,releaseStandLock} from ${safeStringify(modulePath)};
    import {appendFileSync} from 'node:fs';
    const grant=await acquireStandLock({root:${safeStringify(root)},reason:'race',waitMs:3000,pollMs:2});
    appendFileSync(${safeStringify(events)},'start '+process.pid+'\\n');
    await Bun.sleep(10);
    appendFileSync(${safeStringify(events)},'end '+process.pid+'\\n');
    releaseStandLock(grant);`;
  const children = Array.from({ length: 12 }, (_, index) => Bun.spawn([process.execPath, '-e', source], {
    env: { ...process.env, XLN_STAND_AGENT: `racer-${index}` }, stdout: 'ignore', stderr: 'inherit',
  }));
  try {
    expect(await Promise.all(children.map(child => child.exited))).toEqual(Array(12).fill(0));
    const rows = readFileSync(events, 'utf8').trim().split('\n');
    expect(rows.length).toBe(24);
    for (let index = 0; index < rows.length; index += 2) {
      expect(rows[index]).toMatch(/^start \d+$/);
      expect(rows[index + 1]).toBe(rows[index]!.replace('start ', 'end '));
    }
  } finally {
    for (const child of children) if (child.exitCode === null) child.kill();
    await Promise.all(children.map(child => child.exited));
    rmSync(root, { recursive: true, force: true });
  }
});

test('a waiter killed before its turn cannot hold up the next agent', async () => {
  const root = mkdtempSync(join(tmpdir(), 'xln-stand-dead-waiter-'));
  const grant = await acquireStandLock({ root, reason: 'running', waitMs: 0 });
  const modulePath = new URL('../../../../../tools/stand-lock.ts', import.meta.url).pathname;
  const child = Bun.spawn([process.execPath, '-e', `
    import {acquireStandLock} from ${safeStringify(modulePath)};
    await acquireStandLock({root:${safeStringify(root)},reason:'waiting',waitMs:10000});
  `], { env: { ...process.env, XLN_STAND_AGENT: 'waiting-child' }, stdout: 'ignore', stderr: 'inherit' });
  try {
    const deadline = Date.now() + 2_000;
    while (!standLockStatus(root).includes('waiters=1') && Date.now() < deadline) await Bun.sleep(10);
    expect(standLockStatus(root)).toContain('waiter-1 agent=waiting-child');
    child.kill('SIGKILL');
    await child.exited;
    releaseStandLock(grant);
    const next = await acquireStandLock({ root, reason: 'next', waitMs: 0 });
    expect(standLockStatus(root)).toContain('waiters=0');
    releaseStandLock(next);
  } finally {
    if (child.exitCode === null && child.signalCode === null) child.kill();
    await child.exited;
    rmSync(root, { recursive: true, force: true });
  }
});


// A private CLI entry point keeps nested lease tests off the account's real slot.
const isolatedCli = (dir: string, root = join(dir, '.xln-stand-lock')): string => {
  const modulePath = new URL('../../../../../tools/stand-lock.ts', import.meta.url).pathname;
  const file = join(dir, 'stand-cli.ts');
  writeFileSync(file, `import {runStandCli} from ${safeStringify(modulePath)};
    export {readStandLockHolder,STAND_LOCK_TOKEN_ENV} from ${safeStringify(modulePath)};
    export const standLockRoot=()=>${safeStringify(root)};
    if(import.meta.main) await runStandCli(standLockRoot());`);
  return file;
};

test('nested stand CLI preserves the parent lease through child exit and timeout', async () => {
  const root = mkdtempSync(join(tmpdir(), 'xln-nested-stand-test-'));
  const cli = isolatedCli(root);
  const resultFile = join(root, 'result.json');
  try {
    // Neither this test nor its children touch the live machine's stand metadata.
    const initialized = spawnSync('git', ['init', '-q', root]);
    expect(initialized.status).toBe(0);
    const source = `import {readStandLockHolder,standLockRoot,STAND_LOCK_TOKEN_ENV} from ${safeStringify(cli)};
      import {writeFileSync} from 'node:fs';
      const root=standLockRoot();
      const before=readStandLockHolder(root,0);
      const outcomes=[];
      for (const [body,timeout,token] of [
        ['process.exit(0)',1000,process.env[STAND_LOCK_TOKEN_ENV]],
        ['process.exit(7)',1000,process.env[STAND_LOCK_TOKEN_ENV]],
        ['setInterval(()=>{},1000)',100,process.env[STAND_LOCK_TOKEN_ENV]],
        ['process.exit(0)',1000,'foreign-token']
      ]) {
        const child=Bun.spawn([process.execPath,${safeStringify(cli)},'run','--reason','nested','--wait-ms','0','--timeout-ms',String(timeout),'--',process.execPath,'-e',body],
          {env:{...process.env,[STAND_LOCK_TOKEN_ENV]:token},stdout:'ignore',stderr:'inherit'});
        outcomes.push({code:await child.exited,holder:readStandLockHolder(root,0)});
      }
      writeFileSync(${safeStringify(resultFile)},JSON.stringify({before,outcomes}));`;
    const outer = Bun.spawn(
      [
        process.execPath,
        cli,
        'run',
        '--reason',
        'outer',
        '--wait-ms',
        '0',
        '--timeout-ms',
        '5000',
        '--',
        process.execPath,
        '-e',
        source,
      ],
      { cwd: root, env: { ...process.env, XLN_STAND_LOCK_TOKEN: '' }, stdout: 'ignore', stderr: 'inherit' },
    );
    expect(await outer.exited).toBe(0);
    const result = JSON.parse(readFileSync(resultFile, 'utf8'));
    expect(result.outcomes.map((entry: { code: number }) => entry.code)).toEqual([0, 7, 124, 1]);
    for (const outcome of result.outcomes) expect(outcome.holder).toEqual(result.before);
    expect(readStandLockHolder(join(root, '.xln-stand-lock'), 0)).toBeNull();
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test('stand CLI reads --flag=value and never the child argv', async () => {
  const root = mkdtempSync(join(tmpdir(), 'xln-stand-flags-test-'));
  const cli = isolatedCli(root);
  try {
    expect(spawnSync('git', ['init', '-q', root]).status).toBe(0);
    const run = async (args: string[]) => {
      const child = Bun.spawn([process.execPath, cli, 'run', ...args], {
        cwd: root,
        env: { ...process.env, XLN_STAND_LOCK_TOKEN: '' },
        stdout: 'ignore',
        stderr: 'inherit',
      });
      return await child.exited;
    };
    // The default timeout is 30 s, so an ignored `=` form would outlive this test.
    expect(await run(['--reason=equals', '--wait-ms=0', '--timeout-ms=100', '--',
      process.execPath, '-e', 'setInterval(()=>{},1000)'])).toBe(124);
    // A child flag of the same name must not replace the supervisor's own.
    expect(await run(['--reason=child-flag', '--wait-ms=0', '--timeout-ms=5000', '--',
      process.execPath, '-e', 'setTimeout(()=>process.exit(0),200)', '--timeout-ms', '1'])).toBe(0);
    expect(readStandLockHolder(join(root, '.xln-stand-lock'), 0)).toBeNull();
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test('independent checkouts and overridden HOME share one stand per OS account', () => {
  const home = mkdtempSync(join(tmpdir(), 'xln-stand-home-'));
  const cli = new URL('../../../../../tools/stand-lock.ts', import.meta.url).pathname;
  try {
    for (const name of ['first', 'second']) {
      const cwd = join(home, name);
      expect(spawnSync('git', ['init', '-q', cwd]).status).toBe(0);
      const result = spawnSync(process.execPath, [cli, 'status'], { cwd, env: { ...process.env, HOME: cwd } });
      expect(result.status).toBe(0);
      expect(result.stdout.toString()).toContain(`root=${standLockRoot()}`);
    }
  } finally {
    rmSync(home, { recursive: true, force: true });
  }
});

test('a checkout with an occupied old slot cannot start a second stand', () => {
  const cwd = mkdtempSync(join(tmpdir(), 'xln-stand-upgrade-'));
  const cli = new URL('../../../../../tools/stand-lock.ts', import.meta.url).pathname;
  try {
    expect(spawnSync('git', ['init', '-q', cwd]).status).toBe(0);
    const slot = join(cwd, '.xln-stand-lock', 'slot-0');
    mkdirSync(slot, { recursive: true });
    writeFileSync(join(slot, 'holder.json'), safeStringify({
      pid: process.pid, startedAt: new Date().toISOString(), worktree: cwd, reason: 'dev', token: 'occupied',
    }));
    const result = spawnSync(process.execPath, [cli, 'run', '--wait-ms=0', '--', process.execPath, '-e', 'process.exit(0)'],
      { cwd, env: { ...process.env, HOME: cwd, XLN_STAND_LOCK_TOKEN: '' } });
    expect(result.status).not.toBe(0);
    expect(result.stderr.toString()).toContain('STAND_LOCK_CHECKOUT_OCCUPIED');
  } finally {
    rmSync(cwd, { recursive: true, force: true });
  }
});

// Keep the simulated host slot separate from the old checkout slot. HOME
// overrides deliberately cannot isolate the real OS account's stand.
test('fresh empty prior slot blocks while abandoned empty prior slot (>60s) allows acquisition', () => {
  const cwd = mkdtempSync(join(tmpdir(), 'xln-stand-empty-prior-'));
  const cli = isolatedCli(cwd, join(cwd, 'host-slot'));
  try {
    expect(spawnSync('git', ['init', '-q', cwd]).status).toBe(0);
    const slot = join(cwd, '.xln-stand-lock', 'slot-0');
    mkdirSync(slot, { recursive: true });
    const blocked = spawnSync(process.execPath, [cli, 'run', '--wait-ms=0', '--', process.execPath, '-e', 'process.exit(0)'],
      { cwd, env: { ...process.env, HOME: cwd, XLN_STAND_LOCK_TOKEN: '' } });
    expect(blocked.status).not.toBe(0);
    expect(blocked.stderr.toString()).toContain('STAND_LOCK_CHECKOUT_OCCUPIED');
    const stale = new Date(Date.now() - 120_000);
    utimesSync(slot, stale, stale);
    const allowed = spawnSync(process.execPath, [cli, 'run', '--wait-ms=0', '--', process.execPath, '-e', 'process.exit(0)'],
      { cwd, env: { ...process.env, HOME: cwd, XLN_STAND_LOCK_TOKEN: '' } });
    expect(allowed.status).toBe(0);
  } finally {
    rmSync(cwd, { recursive: true, force: true });
  }
});

test('corrupt holder metadata still blocks after 60s and git failures fail closed while non-repos succeed', () => {
  const cwd = mkdtempSync(join(tmpdir(), 'xln-stand-corrupt-'));
  const nonRepo = mkdtempSync(join(tmpdir(), 'xln-stand-nonrepo-'));
  const fakeBin = mkdtempSync(join(tmpdir(), 'xln-stand-fakegit-'));
  const cli = isolatedCli(cwd, join(cwd, 'host-slot'));
  try {
    expect(spawnSync('git', ['init', '-q', cwd]).status).toBe(0);
    const slot = join(cwd, '.xln-stand-lock', 'slot-0');
    mkdirSync(slot, { recursive: true });
    writeFileSync(join(slot, 'holder.json'), '{not-json');
    const stale = new Date(Date.now() - 120_000);
    utimesSync(slot, stale, stale);
    const corrupt = spawnSync(process.execPath, [cli, 'run', '--wait-ms=0', '--', process.execPath, '-e', 'process.exit(0)'],
      { cwd, env: { ...process.env, HOME: cwd, XLN_STAND_LOCK_TOKEN: '' } });
    expect(corrupt.status).not.toBe(0);
    expect(corrupt.stderr.toString()).toContain('STAND_LOCK_CHECKOUT_OCCUPIED');

    writeFileSync(join(fakeBin, 'git'), '#!/bin/sh\necho "fatal: timeout" >&2\nexit 1\n', { mode: 0o755 });
    const gitErr = spawnSync(process.execPath, [cli, 'run', '--wait-ms=0', '--', process.execPath, '-e', 'process.exit(0)'],
      { cwd, env: { ...process.env, HOME: cwd, PATH: `${fakeBin}:${process.env.PATH ?? ''}`, XLN_STAND_LOCK_TOKEN: '' } });
    expect(gitErr.status).not.toBe(0);
    expect(gitErr.stderr.toString()).toContain('STAND_LOCK_GIT_COMMON_DIR_UNAVAILABLE');

    const outside = spawnSync(process.execPath, [cli, 'run', '--wait-ms=0', '--', process.execPath, '-e', 'process.exit(0)'],
      { cwd: nonRepo, env: { ...process.env, HOME: nonRepo, GIT_CEILING_DIRECTORIES: tmpdir(), XLN_STAND_LOCK_TOKEN: '' } });
    expect(outside.status).toBe(0);

    // Counterexample: broken `.git` worktree pointer also returns exit 128 "not a git repository" — must fail closed.
    const brokenWorktree = join(nonRepo, 'broken-wt');
    mkdirSync(brokenWorktree, { recursive: true });
    writeFileSync(join(brokenWorktree, '.git'), 'gitdir: /nonexistent/xln-worktree\n');
    const broken = spawnSync(process.execPath, [cli, 'run', '--wait-ms=0', '--', process.execPath, '-e', 'process.exit(0)'],
      { cwd: brokenWorktree, env: { ...process.env, HOME: nonRepo, XLN_STAND_LOCK_TOKEN: '' } });
    expect(broken.status).not.toBe(0);
    expect(broken.stderr.toString()).toContain('STAND_LOCK_GIT_COMMON_DIR_UNAVAILABLE');
  } finally {
    rmSync(cwd, { recursive: true, force: true });
    rmSync(nonRepo, { recursive: true, force: true });
    rmSync(fakeBin, { recursive: true, force: true });
  }
});
