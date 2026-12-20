import { afterEach, beforeEach, describe, expect, test } from 'bun:test';
import { mkdirSync, mkdtempSync, rmSync, statSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import { safeStringify } from '../../../../protocol/serialization';
import {
  STAND_LOCK_SLOTS_ENV,
  STAND_LOCK_TOKEN_ENV,
  acquireStandLock,
  buildStandLockChildEnv,
  readStandLockHolder,
  reapStandLockSlots,
  releaseStandLock,
  standLockCapacity,
  standLockStatus,
} from '../../../../../tools/stand-lock';
import { standAgent } from '../../../../../tools/stand/queue';

/**
 * The semaphore serializes heavy stands across agent worktrees on one machine.
 * Every case below pins its own root: a test that touched the real lock could
 * hand another agent's running stand away mid-measurement.
 */
describe('stand lock', () => {
  let root = '';
  const request = (agent: string, waitMs = 3_000, pollMs = 10) => {
    const previous = process.env['XLN_STAND_AGENT'];
    process.env['XLN_STAND_AGENT'] = agent;
    try {
      return acquireStandLock({ root, reason: `job-${agent}`, waitMs, pollMs });
    } finally {
      if (previous === undefined) delete process.env['XLN_STAND_AGENT'];
      else process.env['XLN_STAND_AGENT'] = previous;
    }
  };

  beforeEach(() => {
    root = mkdtempSync(join(tmpdir(), 'xln-stand-lock-test-'));
  });

  afterEach(() => {
    rmSync(root, { recursive: true, force: true });
    delete process.env[STAND_LOCK_SLOTS_ENV];
  });

  test('capacity defaults to one and rejects a nonsense override', () => {
    expect(standLockCapacity({})).toBe(1);
    expect(standLockCapacity({ [STAND_LOCK_SLOTS_ENV]: '2' })).toBe(2);
    expect(() => standLockCapacity({ [STAND_LOCK_SLOTS_ENV]: '0' })).toThrow('STAND_LOCK_SLOTS_INVALID');
    expect(() => standLockCapacity({ [STAND_LOCK_SLOTS_ENV]: '9' })).toThrow('STAND_LOCK_SLOTS_INVALID');
  });

  test('explicit names take priority over opaque session identities', () => {
    const session = { CODEX_THREAD_ID: 'private-codex', CLAUDE_CODE_SESSION_ID: 'private-claude' };
    expect(standAgent({ ...session, XLN_STAND_AGENT: 'alice' })).toBe('alice');
    expect(standAgent(session)).toBe(standAgent({ CODEX_THREAD_ID: session.CODEX_THREAD_ID }));
    expect(standAgent(session)).not.toContain('private-codex');
    expect(standAgent({ CLAUDE_CODE_SESSION_ID: session.CLAUDE_CODE_SESSION_ID })).not.toContain('private-claude');
    expect(standAgent({})).toBe(`parent-${process.ppid}`);
  });

  test('a holder yields to waiting agents in arrival order even on a fast retry', async () => {
    const first = await request('alice', 0);
    const repeat = request('alice', 3_000, 2);
    const bob = request('bob', 3_000, 50);
    const carol = request('carol', 3_000, 2);
    await expect(request('bob')).rejects.toThrow('STAND_LOCK_AGENT_ALREADY_WAITING');
    const status = standLockStatus(root);
    expect(status).toContain('waiters=3');
    expect(status).toContain('waiter-1 agent=bob');
    expect(status).toContain('waiter-2 agent=carol');
    expect(status).toContain('waiter-3 agent=alice');
    expect(status).not.toContain(first.token);
    const queuePath = join(root, 'queue.json');
    const before = statSync(queuePath);
    await Bun.sleep(25);
    expect(statSync(queuePath).ino).toBe(before.ino);
    expect(statSync(queuePath).mtimeMs).toBe(before.mtimeMs);
    releaseStandLock(first);
    await expect(request('impatient', 0)).rejects.toThrow('STAND_LOCK_BUSY');
    for (const next of [bob, carol, repeat]) {
      const grant = await next;
      expect(readStandLockHolder(root, 0)?.token).toBe(grant.token);
      releaseStandLock(grant);
    }
    expect(standLockStatus(root)).toContain('waiters=0');
  });

  test('a deadline removes only the expired waiter even with a long polling interval', async () => {
    const owner = await request('running', 0);
    const impatient = request('first', 100, 10_000);
    const patient = request('second');
    await expect(impatient).rejects.toThrow('STAND_LOCK_BUSY');
    expect(standLockStatus(root)).toContain('waiter-1 agent=second');
    releaseStandLock(owner);
    releaseStandLock(await patient);
    expect(standLockStatus(root)).toContain('waiters=0');
  });

  test('invalid wait or polling budgets never reserve a place', async () => {
    for (const invalid of [NaN, -1, Infinity, 1.5]) {
      await expect(request('invalid', invalid)).rejects.toThrow('STAND_LOCK_WAIT_INVALID');
      await expect(request('invalid', 10, invalid)).rejects.toThrow('STAND_LOCK_WAIT_INVALID');
    }
    expect(standLockStatus(root)).toContain('waiters=0');
  });

  test('manual wrapper passes its grant to auto-wired child stands', () => {
    const inherited = buildStandLockChildEnv({ KEEP: 'yes' }, 'owned-token');
    expect(inherited['KEEP']).toBe('yes');
    expect(inherited[STAND_LOCK_TOKEN_ENV]).toBe('owned-token');
  });

  test('a second acquisition is refused while the slot is held, and allowed after release', async () => {
    const first = await acquireStandLock({ reason: 'first', waitMs: 0, root });
    expect(first.slot).toBe(0);
    expect(readStandLockHolder(root, 0)?.reason).toBe('first');
    await expect(acquireStandLock({ reason: 'second', waitMs: 0, root }))
      .rejects.toThrow('STAND_LOCK_BUSY:capacity=1:holders=first@');
    releaseStandLock(first);
    const second = await acquireStandLock({ reason: 'second', waitMs: 0, root });
    expect(second.slot).toBe(0);
    releaseStandLock(second);
  });

  test('capacity two admits exactly two concurrent holders', async () => {
    process.env[STAND_LOCK_SLOTS_ENV] = '2';
    const first = await acquireStandLock({ reason: 'first', waitMs: 0, root });
    const second = await acquireStandLock({ reason: 'second', waitMs: 0, root });
    expect([first.slot, second.slot].sort()).toEqual([0, 1]);
    await expect(acquireStandLock({ reason: 'third', waitMs: 0, root }))
      .rejects.toThrow('STAND_LOCK_BUSY:capacity=2');
    releaseStandLock(first);
    releaseStandLock(second);
  });

  test('a slot whose owner is gone is reclaimed instead of wedging the machine', async () => {
    mkdirSync(join(root, 'slot-0'), { recursive: true });
    writeFileSync(join(root, 'slot-0', 'holder.json'), `${safeStringify({
      // PID 0 is never a live user process here; `process.kill(0, 0)` targets
      // the whole process group, so a real dead pid is emulated with a value
      // that cannot own this slot.
      pid: 2_147_483_646,
      reason: 'crashed',
      worktree: root,
      startedAt: new Date().toISOString(),
      token: 'stale',
    })}\n`);
    expect(reapStandLockSlots(root)).toBe(1);
    const grant = await acquireStandLock({ reason: 'recovered', waitMs: 0, root });
    expect(grant.slot).toBe(0);
    releaseStandLock(grant);
  });

  test('release by a foreign token leaves the current holder alone', async () => {
    const held = await acquireStandLock({ reason: 'holder', waitMs: 0, root });
    releaseStandLock({ root, slot: 0, token: 'not-mine' });
    expect(readStandLockHolder(root, 0)?.reason).toBe('holder');
    releaseStandLock(held);
    expect(readStandLockHolder(root, 0)).toBeNull();
  });

  test('a live owner is never evicted because its run is old', async () => {
    const grant = await acquireStandLock({ reason: 'long-run', waitMs: 0, root });
    const holder = readStandLockHolder(root, 0);
    writeFileSync(join(root, 'slot-0', 'holder.json'), safeStringify({
      ...holder, startedAt: '2000-01-01T00:00:00.000Z',
    }));
    expect(reapStandLockSlots(root)).toBe(0);
    await expect(acquireStandLock({ reason: 'intruder', waitMs: 0, root })).rejects.toThrow('STAND_LOCK_BUSY');
    releaseStandLock(grant);
  });

  test('an unpublished holder fails closed instead of being stolen or released', async () => {
    mkdirSync(join(root, 'slot-0'));
    expect(reapStandLockSlots(root)).toBe(0);
    releaseStandLock({ root, slot: 0, token: 'unknown' });
    await expect(acquireStandLock({ reason: 'intruder', waitMs: 0, root })).rejects.toThrow('STAND_LOCK_BUSY');
  });

  test('status names the holder so a contended measurement is explainable', async () => {
    const grant = await acquireStandLock({ reason: 'hlt-mixed', waitMs: 0, root });
    const status = standLockStatus(root);
    expect(status).toContain('slot-0 HELD');
    expect(status).toContain('reason=hlt-mixed');
    releaseStandLock(grant);
    expect(standLockStatus(root)).toContain('slot-0 free');
  });
});
