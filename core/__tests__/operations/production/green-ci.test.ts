import { expect, test } from 'bun:test';
import { requireGreenPush } from '../../../../scripts/verification/require-green-ci';

const sha = 'a'.repeat(40);
const repository = { full_name: 'xlnfinance/xln' };
const green = {
  path: '.github/workflows/build-and-test.yml', head_sha: sha, head_branch: 'main', event: 'push',
  repository, head_repository: repository, run_number: 42, run_attempt: 1, status: 'completed', conclusion: 'success',
};
const payload = (...rows: unknown[]) => ({ total_count: rows.length, workflow_runs: rows });

test('only the latest completed successful main push for this SHA permits rollout', () => {
  expect(requireGreenPush(sha, { sha }, payload(green))).toContain('run=42 attempt=1');
  const failed = { ...green, conclusion: 'failure' };
  for (const next of [
    { ...failed, run_attempt: 2 }, { ...failed, run_number: 43 },
    { ...green, run_number: 43, status: 'in_progress', conclusion: null },
    { ...green, run_attempt: 2, conclusion: 'cancelled' },
  ]) {
    expect(() => requireGreenPush(sha, { sha }, payload(next, green))).toThrow('NOT_GREEN');
    expect(() => requireGreenPush(sha, { sha }, payload(green, next))).toThrow('NOT_GREEN');
  }
  expect(requireGreenPush(sha, { sha }, payload(failed, { ...green, run_attempt: 2 }))).toContain('attempt=2');
});

test('missing, partial, ambiguous and unrelated evidence all block deployment', () => {
  expect(() => requireGreenPush(sha, { sha: 'b'.repeat(40) }, payload(green))).toThrow('NOT_MAIN_TIP');
  for (const value of [undefined, {}, payload(), payload(null), payload(green, green), { ...payload(green), total_count: 2 }]) {
    expect(() => requireGreenPush(sha, { sha }, value)).toThrow();
  }
  for (const change of [
    { repository: {} }, { head_repository: {} }, { path: 'other.yml' }, { head_branch: 'work' },
    { head_sha: sha.slice(0, 9) }, { event: 'workflow_dispatch' }, { run_attempt: 0 }, { run_number: null },
  ]) {
    expect(() => requireGreenPush(sha, { sha }, payload({ ...green, ...change }))).toThrow('IDENTITY_MISMATCH');
  }
});

test('explicit ancestor rollback accepts green main ancestors and blocks non-ancestors or red runs', () => {
  const tip = { sha: 'b'.repeat(40) };
  expect(requireGreenPush(sha, tip, payload(green), {
    allowAncestor: true,
    compare: { status: 'ahead', ahead_by: 2 },
  })).toContain('run=42 attempt=1');
  expect(requireGreenPush(sha, { sha }, payload(green), { allowAncestor: true })).toContain('run=42 attempt=1');
  for (const compare of [
    undefined,
    { status: 'identical', ahead_by: 0 },
    { status: 'diverged', ahead_by: 1 },
    { status: 'behind', ahead_by: 0 },
    { status: 'ahead', ahead_by: 0 },
  ]) {
    expect(() => requireGreenPush(sha, tip, payload(green), { allowAncestor: true, compare }))
      .toThrow('NOT_MAIN_ANCESTOR');
  }
  expect(() => requireGreenPush(sha, tip, payload({ ...green, conclusion: 'failure' }), {
    allowAncestor: true,
    compare: { status: 'ahead', ahead_by: 1 },
  })).toThrow('NOT_GREEN');
  expect(() => requireGreenPush(sha, tip, payload(green))).toThrow('NOT_MAIN_TIP');
});
