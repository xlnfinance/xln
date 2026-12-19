import assert from 'node:assert/strict';
import { lstat } from 'node:fs/promises';
import { join } from 'node:path';
import { requireBoundaryRecord } from '../../../../core/protocol/boundary-validation';
import { safeStringify } from '../../../../core/protocol/serialization';
import type { startJourneyOperators } from '../operators';

type Operators = Awaited<ReturnType<typeof startJourneyOperators>>;
type Role = 'hub' | 'mm';
const stages = ['before', 'stopped', 'midpoint', 'restarting', 'resumed'] as const;

// LevelDB files can rotate while the operators continue committing frames.
// Check the identity of the directories without opening a second database handle.
async function directoryId(path: string) {
  const stat = await lstat(path, { bigint: true });
  assert(stat.isDirectory(), 'Expected an operator database directory');
  return `${stat.dev}:${stat.ino}`;
}

async function health(port: number, role: Role) {
  const response = await fetch(`http://127.0.0.1:${port}/api/health`, {
    redirect: 'error',
    signal: AbortSignal.timeout(2000),
  });
  assert.equal(response.status, 200, role + ' health unavailable');
  const data = requireBoundaryRecord(await response.json(), 'OPERATOR_HEALTH_INVALID');
  const runtime = requireBoundaryRecord(data['runtime'], 'OPERATOR_RUNTIME_INVALID');
  assert.equal(runtime['halted'], false, role + ' halted');
  if (role === 'mm') assert.equal(data['live'], true);
  const { runtimeId, entityId, height, ok } = data;
  assert(typeof runtimeId === 'string' && typeof entityId === 'string');
  assert(typeof height === 'number' && Number.isSafeInteger(height) && height > 0);
  // MM can replenish offers during recovery. Record readiness independently of liveness.
  assert(typeof ok === 'boolean');
  return { runtimeId, entityId, height, ready: ok };
}

function observeRole(operators: Operators, role: Role, index: number) {
  const child = operators.operators[index];
  const identity = operators.identities.find(item => item.role === role);
  assert(child && child.pid && identity && identity.chains[0]);
  const pid = child.pid;
  const runtimeId = identity.chains[0].signerId.toLowerCase();
  const port = role === 'hub' ? operators.hubPort : operators.mmPort;
  const db = join(operators.stores[role], 'db');
  let baseline: { dbId: string; walId: string; entityId: string } | undefined;
  let lastHeight = 0;
  return async () => {
    const [status, dbId, walId] = await Promise.all([
      health(port, role),
      directoryId(db),
      directoryId(join(db, runtimeId + '-wal')),
    ]);
    assert(operators.operators[index] === child && child.pid === pid, role + ' process changed');
    assert(!child.killed && child.exitCode === null && child.signalCode === null, role + ' exited');
    assert.equal(status.runtimeId, runtimeId);
    assert(
      identity.chains.some(chain => chain.entityId === status.entityId),
      role + ' unexpected Entity',
    );
    const current = { dbId, walId, entityId: status.entityId };
    baseline ??= current;
    assert.deepEqual(current, baseline, role + ' store or Entity changed');
    assert(status.height >= lastHeight, role + ' height regressed');
    lastHeight = status.height;
    return { role, pid, dbId, walId, ...status };
  };
}

export function monitorOperators(operators: Operators) {
  assert.equal(operators.operators.length, 2);
  const hub = observeRole(operators, 'hub', 0);
  const mm = observeRole(operators, 'mm', 1);
  let next = 0;
  return {
    async sample(stage: (typeof stages)[number]) {
      assert.equal(stage, stages[next], 'Unexpected operator continuity stage');
      const [hubState, mmState] = await Promise.all([hub(), mm()]);
      assert.notEqual(hubState.pid, mmState.pid);
      assert.notEqual(hubState.walId, mmState.walId);
      const snapshot = { stage, at: new Date().toISOString(), hub: hubState, mm: mmState };
      next++;
      console.log('OPERATOR_CONTINUITY', safeStringify(snapshot));
      return snapshot;
    },
  };
}
