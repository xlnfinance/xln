#!/usr/bin/env bun

/**
 * Machine-wide semaphore for heavy local stands.
 *
 * Several agents work this repository from separate git worktrees on one Mac.
 * The existing port lease only stops two stands from binding the same socket;
 * it does not stop them from sharing 32 cores, and a contended run produces a
 * number nobody may trust. This lock is the missing serializer.
 *
 * Clones and worktrees under one local user share a lock in the home directory.
 * Each slot is a directory. A kernel advisory lock serializes publication, reaping and
 * release, so a stale reader cannot delete a new owner. Capacity is one today;
 * an owner may raise it once concurrent stands are
 * proven not to distort each other.
 */

import { spawnSync } from 'node:child_process';
import { existsSync, lstatSync, mkdirSync, readFileSync, readdirSync, rmSync, statSync, writeFileSync } from 'node:fs';
import { dirname, isAbsolute, join, resolve } from 'node:path';
import { randomUUID } from 'node:crypto';
import { pidAlive, withStandMetadata } from './stand/metadata';
import { standAgent, standQueueStatus, updateStandQueue, type StandWaiter } from './stand/queue';
import { safeStringify } from '../core/protocol/serialization';

export const STAND_LOCK_DIR_NAME = '.xln-stand-lock';
export const STAND_LOCK_SLOTS_ENV = 'XLN_STAND_LOCK_SLOTS';
export const STAND_LOCK_TOKEN_ENV = 'XLN_STAND_LOCK_TOKEN';
export const STAND_LOCK_DISABLE_ENV = 'XLN_STAND_LOCK_DISABLED';

export const buildStandLockChildEnv = (
  env: NodeJS.ProcessEnv,
  token: string,
): NodeJS.ProcessEnv => ({ ...env, [STAND_LOCK_TOKEN_ENV]: token });

export type StandLockHolder = Readonly<{
  pid: number;
  agent?: string;
  reason: string;
  worktree: string;
  startedAt: string;
  token: string;
  childGroup?: number;
}>;

// Bun 1.4.3 caches HOME even for os.userInfo(). Read the account home once in
// a clean child so wrappers with a private HOME still contend for the same slot.
let accountRoot: string | undefined;
export const standLockRoot = (): string => {
  if (accountRoot) return accountRoot;
  const result = spawnSync(process.execPath, ['-e', 'process.stdout.write(require("node:os").userInfo().homedir)'],
    { env: {}, encoding: 'utf8', timeout: 5_000 });
  if (result.status !== 0 || !isAbsolute(result.stdout)) throw new Error('STAND_LOCK_HOME_UNAVAILABLE');
  accountRoot = join(result.stdout, STAND_LOCK_DIR_NAME);
  return accountRoot;
};

export const standLockCapacity = (env: NodeJS.ProcessEnv = process.env): number => {
  const raw = Number(env[STAND_LOCK_SLOTS_ENV] ?? '1');
  if (!Number.isSafeInteger(raw) || raw < 1 || raw > 8) {
    throw new Error(`STAND_LOCK_SLOTS_INVALID:${String(env[STAND_LOCK_SLOTS_ENV])}`);
  }
  return raw;
};

const holderPath = (root: string, slot: number): string => join(root, `slot-${slot}`, 'holder.json');

export const readStandLockHolder = (root: string, slot: number): StandLockHolder | null => {
  const path = holderPath(root, slot);
  if (!existsSync(path)) return null;
  try {
    const value = JSON.parse(readFileSync(path, 'utf8'));
    if (!value || !Number.isSafeInteger(value.pid) || value.pid <= 0
      || (value.agent !== undefined && typeof value.agent !== 'string')
      || typeof value.reason !== 'string' || typeof value.worktree !== 'string'
      || typeof value.token !== 'string' || !value.token
      || typeof value.startedAt !== 'string' || !Number.isFinite(Date.parse(value.startedAt))
      || (value.childGroup !== undefined && (!Number.isSafeInteger(value.childGroup) || value.childGroup <= 0))) return null;
    return value;
  } catch {
    return null;
  }
};

const holderIsStale = (holder: StandLockHolder | null): boolean => {
  // Missing/corrupt metadata is not evidence of death. In particular another
  // process may have created the directory but not published its holder yet.
  if (!holder) return false;
  if (holder.childGroup && pidAlive(-holder.childGroup)) return false;
  return !pidAlive(holder.pid);
};

const EMPTY_SLOT_GRACE_MS = 60_000;

const hasGitEntryInAncestors = (startDir: string): boolean => {
  let dir = resolve(startDir);
  for (;;) {
    try {
      lstatSync(join(dir, '.git'));
      return true;
    } catch (error) {
      if (!(error instanceof Error && 'code' in error && error.code === 'ENOENT')) return true;
    }
    const parent = dirname(dir);
    if (parent === dir) return false;
    dir = parent;
  }
};

// During rollout an older binary may still own this checkout's previous slot.
// Never reap that slot here. Its owner uses a different metadata lock.
const assertCheckoutDrained = (requestedRoot: string): void => {
  const result = spawnSync('git', ['rev-parse', '--git-common-dir'], {
    encoding: 'utf8',
    timeout: 5_000,
    env: { ...process.env, LC_ALL: 'C' },
  });
  if (result.status !== 0) {
    if (
      result.status === 128 &&
      /not a git repository/i.test(String(result.stderr ?? '')) &&
      !hasGitEntryInAncestors(process.cwd())
    ) {
      return;
    }
    throw new Error('STAND_LOCK_GIT_COMMON_DIR_UNAVAILABLE');
  }
  if (!result.stdout.trim()) throw new Error('STAND_LOCK_GIT_COMMON_DIR_UNAVAILABLE');
  const root = join(dirname(resolve(result.stdout.trim())), STAND_LOCK_DIR_NAME);
  if (!existsSync(root) || root === requestedRoot) return;
  for (const entry of readdirSync(root)) {
    if (!/^slot-\d+$/.test(entry)) continue;
    const slotNumber = Number(entry.slice(5));
    const holder = readStandLockHolder(root, slotNumber);
    if (holder === null) {
      let holderMissing = false;
      try {
        lstatSync(holderPath(root, slotNumber));
      } catch (error) {
        if (error instanceof Error && 'code' in error && error.code === 'ENOENT') holderMissing = true;
        else throw error;
      }
      if (holderMissing) {
        let slotMtimeMs: number;
        try {
          slotMtimeMs = statSync(join(root, entry)).mtimeMs;
        } catch (error) {
          if (error instanceof Error && 'code' in error && error.code === 'ENOENT') continue;
          throw error;
        }
        if (Date.now() - slotMtimeMs > EMPTY_SLOT_GRACE_MS) continue;
      }
    }
    if (!holderIsStale(holder)) {
      throw new Error(`STAND_LOCK_CHECKOUT_OCCUPIED:${root}/${entry}`);
    }
  }
};

/** Drop slots whose owner exited without releasing, so a crash cannot wedge the machine. */
const reapSlots = (root: string): number => {
  if (!existsSync(root)) return 0;
  let reaped = 0;
  for (const entry of readdirSync(root)) {
    if (!/^slot-\d+$/.test(entry)) continue;
    const slot = Number(entry.slice(5));
    if (!holderIsStale(readStandLockHolder(root, slot))) continue;
    rmSync(join(root, entry), { recursive: true, force: true });
    reaped += 1;
  }
  return reaped;
};

export const reapStandLockSlots = (root: string): number =>
  withStandMetadata(root, () => updateStandQueue(root, () => reapSlots(root)));

const claimSlot = (root: string, slot: number, holder: StandLockHolder): boolean => {
  try {
    mkdirSync(join(root, `slot-${slot}`), { recursive: false, mode: 0o700 });
  } catch (error) {
    if (error instanceof Error && 'code' in error && error.code === 'EEXIST') return false;
    throw error;
  }
  writeFileSync(holderPath(root, slot), `${safeStringify(holder)}\n`, { mode: 0o600 });
  return true;
};

export type StandLockGrant = Readonly<{ root: string; slot: number; token: string }>;

/** Nested commands share the live parent's lease; a token alone is not a lease. */
export const inheritedStandLock = (
  root = standLockRoot(),
  env: NodeJS.ProcessEnv = process.env,
): StandLockGrant | undefined => {
  const token = env[STAND_LOCK_TOKEN_ENV];
  if (!token) return undefined;
  return withStandMetadata(root, () => {
    for (let slot = 0; slot < standLockCapacity(env); slot += 1) {
      const holder = readStandLockHolder(root, slot);
      if (holder?.token !== token) continue;
      if (!pidAlive(holder.pid) || !holder.childGroup || !pidAlive(-holder.childGroup)) break;
      return { root, slot, token };
    }
    throw new Error('STAND_LOCK_INHERITED_OWNER_INVALID');
  });
};

export const registerStandGroup = (grant: StandLockGrant, pid: number): void => {
  if (!Number.isSafeInteger(pid) || pid <= 0) throw new Error('STAND_LOCK_CHILD_PID_INVALID');
  withStandMetadata(grant.root, () => {
    const holder = readStandLockHolder(grant.root, grant.slot);
    if (!holder || holder.token !== grant.token) throw new Error('STAND_LOCK_OWNER_LOST');
    writeFileSync(holderPath(grant.root, grant.slot), safeStringify({ ...holder, childGroup: pid }), { mode: 0o600 });
  });
};

const sleep = (ms: number): Promise<void> => new Promise(done => setTimeout(done, ms));

/** A repeat request from a holder goes behind agents arriving during its turn. */
const takeTurn = (root: string, capacity: number, request: StandWaiter): number | 'wait' | 'busy' =>
  updateStandQueue(root, (queue, now) => {
    if (request.deadline && now >= request.deadline) return 'busy';
    if (!queue.length || queue[0]?.id === request.id) {
      for (let slot = 0; slot < capacity; slot += 1) {
        if (existsSync(join(root, `slot-${slot}`))) continue;
        queue.shift();
        return slot;
      }
    }
    if (!request.deadline) return 'busy';
    const prior = queue.find(row => row.agent === request.agent);
    if (prior) {
      if (prior.id !== request.id) throw new Error(`STAND_LOCK_AGENT_ALREADY_WAITING:${request.agent}`);
      return 'wait';
    }
    const active = new Set(Array.from({ length: capacity }, (_, slot) => readStandLockHolder(root, slot)?.agent));
    const before = active.has(request.agent) ? -1 : queue.findIndex(row => active.has(row.agent));
    queue.splice(before < 0 ? queue.length : before, 0, request);
    return 'wait';
  });

/**
 * Wait for a free slot. A refused acquisition is a hard failure, never a quiet
 * "run anyway": two concurrent stands invalidate both runs, and a measurement
 * nobody can trust is worse than a run that did not start.
 */
export const acquireStandLock = async (options: Readonly<{
  reason: string;
  waitMs: number;
  pollMs?: number;
  /** Tests pin their own directory; production always resolves the shared one. */
  root?: string;
}>): Promise<StandLockGrant> => {
  const pollMs = options.pollMs ?? 250;
  if (!Number.isSafeInteger(options.waitMs) || options.waitMs < 0 || options.waitMs > 2_147_483_647
    || !Number.isSafeInteger(pollMs) || pollMs < 1 || pollMs > 2_147_483_647) {
    throw new Error('STAND_LOCK_WAIT_INVALID');
  }
  const root = options.root ?? standLockRoot();
  assertCheckoutDrained(root);
  mkdirSync(root, { recursive: true, mode: 0o700 });
  const capacity = standLockCapacity();
  const token = randomUUID();
  const request: StandWaiter = {
    id: randomUUID(), agent: standAgent(), pid: process.pid, reason: options.reason,
    deadline: options.waitMs ? Date.now() + options.waitMs : 0,
  };
  let announced = false;
  for (;;) {
    const claimed = withStandMetadata(root, () => {
      reapSlots(root);
      const slot = takeTurn(root, capacity, request);
      if (typeof slot !== 'number') return slot;
      const holder = {
        agent: request.agent, pid: request.pid, reason: request.reason, worktree: process.cwd(),
        startedAt: new Date().toISOString(), token,
      };
      if (!claimSlot(root, slot, holder)) throw new Error('STAND_LOCK_SLOT_CHANGED');
      return { root, slot, token };
    });
    if (typeof claimed !== 'string') return claimed;
    if (claimed === 'busy') {
      const busy = Array.from({ length: capacity }, (_unused, slot) => readStandLockHolder(root, slot))
        .map(entry => (entry ? `${entry.reason}@${entry.worktree}#${entry.pid}` : 'free'))
        .join(',');
      throw new Error(`STAND_LOCK_BUSY:capacity=${capacity}:holders=${busy}`);
    }
    if (!announced) {
      console.log(`[stand-lock] waiting agent=${request.agent} reason=${options.reason} capacity=${capacity}`);
      announced = true;
    }
    await sleep(Math.min(pollMs, Math.max(1, request.deadline - Date.now())));
  }
};

export const releaseStandLock = (grant: StandLockGrant): void => {
  withStandMetadata(grant.root, () => {
    const holder = readStandLockHolder(grant.root, grant.slot);
    if (!holder || holder.token !== grant.token) return;
    if (holder.childGroup && pidAlive(-holder.childGroup)) throw new Error('STAND_LOCK_CHILDREN_STILL_ALIVE');
    rmSync(join(grant.root, `slot-${grant.slot}`), { recursive: true, force: true });
  });
};

export const standLockStatus = (rootOverride?: string): string => {
  const root = rootOverride ?? standLockRoot();
  const capacity = standLockCapacity();
  const rows = Array.from({ length: capacity }, (_unused, slot) => {
    const holder = readStandLockHolder(root, slot);
    return holder
      ? `slot-${slot} HELD pid=${holder.pid} since=${holder.startedAt} reason=${holder.reason} worktree=${holder.worktree} agent=${holder.agent ?? 'unknown'}`
      : existsSync(join(root, `slot-${slot}`)) ? `slot-${slot} BLOCKED unknown owner` : `slot-${slot} free`;
  });
  return [`root=${root}`, `capacity=${capacity}`, ...rows, ...standQueueStatus(root)].join('\n');
};

export const runStandCli = async (root: string): Promise<void> => {
  const command = String(process.argv[2] ?? 'status');
  // Own flags end at `--`; the child's argv is never read as ours. Both
  // `--name value` and `--name=value` are accepted.
  const separator = process.argv.indexOf('--');
  const ownArgs = separator >= 0 ? process.argv.slice(0, separator) : process.argv;
  const flag = (name: string): string => {
    const inline = ownArgs.find(arg => arg.startsWith(`--${name}=`));
    if (inline !== undefined) return inline.slice(name.length + 3);
    const index = ownArgs.indexOf(`--${name}`);
    return index >= 0 ? String(ownArgs[index + 1] ?? '') : '';
  };
  if (command === 'status') console.log(standLockStatus(root));
  else if (command === 'reap') console.log(`reaped=${reapStandLockSlots(root)}`);
  else if (command === 'acquire') {
    const grant = await acquireStandLock({
      root, reason: flag('reason') || 'manual',
      waitMs: Number(flag('wait-ms') || '0'),
    });
    console.log(`STAND_LOCK_ACQUIRED slot=${grant.slot} token=${grant.token}`);
  } else if (command === 'run') {
    // The manual primitive: hold the machine for any command that is not yet
    // wired (cargo bench, an ad-hoc profile run), and release it on exit.
    const child = separator >= 0 ? process.argv.slice(separator + 1) : [];
    if (child.length === 0) throw new Error('STAND_LOCK_RUN_COMMAND_REQUIRED');
    const inherited = inheritedStandLock(root);
    const grant = inherited ?? await acquireStandLock({
      root, reason: flag('reason') || child.join(' ').slice(0, 60),
      waitMs: Number(flag('wait-ms') || '1800000'),
    });
    const { runStandChild } = await import('./stand/run');
    process.exit(await runStandChild(
      grant, child, Number(flag('timeout-ms') || '30000'), inherited ? 'inherited' : 'owned',
    ));
  } else if (command === 'release') {
    const slot = Number(flag('slot'));
    if (!Number.isSafeInteger(slot) || slot < 0) throw new Error('STAND_LOCK_RELEASE_SLOT_REQUIRED');
    releaseStandLock({ root, slot, token: flag('token') });
    console.log(`STAND_LOCK_RELEASED slot=${slot}`);
  } else throw new Error(`STAND_LOCK_COMMAND_UNKNOWN:${command}`);
};

if (import.meta.main) await runStandCli(standLockRoot());
