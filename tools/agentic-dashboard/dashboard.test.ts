import { expect, test } from 'bun:test';
import { createHash, webcrypto } from 'node:crypto';
import { readFileSync } from 'node:fs';
import { runInNewContext } from 'node:vm';
import { buildMainnetPreflightSteps } from '../../core/scripts/release/run-mainnet-preflight-gate';
import { MAINNET_GATE } from '../../core/scripts/release/mainnet-gate-constants';
import { getMinDiskFreeBytes } from '../../core/support/storage-monitor';
import { collectEvidence } from './collect';

const html = readFileSync(new URL('../../frontend/static/agentic/index.html', import.meta.url), 'utf8');
const script = html.split('<script>')[1]!.split('</script>')[0]!;
const source = script.slice(0, script.indexOf("by('filter').oninput"));
const {
  healthReading, ciReading, activity, checklist, checklistProgress,
  classifyTask, sortOpenTasks, receipt, unpack, reviewState, gateTone,
} = runInNewContext(
  source + '\n({healthReading,ciReading,activity,checklist,checklistProgress,classifyTask,sortOpenTasks,receipt,unpack,reviewState,gateTone})',
  { crypto: webcrypto, TextEncoder },
);
const head = 'a'.repeat(40);
const tree = 'b'.repeat(40);
const now = Date.now();
const iso = (offset = 0) => new Date(now + offset).toISOString();

test('only the tracked page script and styles are enabled and all response data renders as text', () => {
  for (const tag of ['script', 'style']) {
    const bytes = html.split(`<${tag}>`)[1]!.split(`</${tag}>`)[0]!;
    expect(html).toContain(`${tag}-src 'sha256-${createHash('sha256').update(bytes).digest('base64')}'`);
  }
  expect(html).not.toMatch(/innerHTML|data\.json|globalPercent|stagePercent|MASTER_BACKLOG|transcript|unsafe-inline/);
});

test('zero is observed, unknown remains unknown and expired health is discarded', () => {
  const body = { timestamp: now, source: { gitHead: head, codeHash: tree, dirty: true }, hubs: [] };
  expect(healthReading(body, now)).toMatchObject({ head, code: tree, dirty: true, online: '0 / 0' });
  const code = tree + '-dirty';
  expect(healthReading({ ...body, source: { gitHead: head, codeHash: code, dirty: false } }, now).code).toBe(code);
  expect(healthReading(body, now).allOnline).toBe(false);
  expect(healthReading({ ...body, hubs: [{ online: false }] }, now)).toMatchObject({
    online: '0 / 1',
    allOnline: false,
  });
  expect(healthReading({ ...body, hubs: [{ online: true }, { online: false }] }, now).allOnline).toBe(false);
  expect(healthReading({ ...body, hubs: [{ online: true }] }, now).allOnline).toBe(true);
  expect(healthReading({ ...body, hubs: [{}] }, now).online).toBeNull();
  expect(healthReading({ timestamp: now }, now).head).toBeNull();
  expect(healthReading(body, now + 90001)).toBeNull();
  expect(healthReading(null, now)).toBeNull();
});

test('the newest unambiguous main push must match the entire candidate', () => {
  const repo = { full_name: 'xlnfinance/xln' };
  const run = {
    id: 10,
    run_attempt: 1,
    run_number: 3,
    repository: repo,
    head_repository: repo,
    head_sha: head,
    head_branch: 'main',
    event: 'push',
    path: '.github/workflows/build-and-test.yml',
    status: 'completed',
    conclusion: 'success',
  };
  const ci = (...runs: unknown[]) => ciReading({ total_count: runs.length, workflow_runs: runs }, head);
  expect(ci(run).tone).toBe('ok');
  expect(ci(run, { ...run, run_attempt: 2, conclusion: 'failure' }).tone).toBe('bad');
  expect(ci(run, { ...run, run_number: 4, conclusion: null, status: 'in_progress' }).tone).toBe('warn');
  for (const change of [
    { head_sha: head.slice(0, 9) },
    { event: 'pull_request' },
    { head_branch: 'other' },
    { path: 'other' },
    { status: 'queued' },
    { conclusion: null },
  ])
    expect(ci({ ...run, ...change })).toBeNull();
  expect(ci()).toBeNull();
  expect(ci(run, run)).toBeNull();
  expect(ciReading({ total_count: 2, workflow_runs: [run] }, head)).toBeNull();
});

test('future commits do not count and only open checklist lines are displayed', () => {
  const events = [10, -5, -125, -60].map(t => ({ commit: { committer: { date: iso(t * 60000) } } }));
  expect(activity(events, now)).toEqual([2, 3, 3]);
  expect(checklist('# XLN work\n## Next\n- [x] old\n- [ ] <img>\n  second line')).toEqual([
    { group: 'Next', title: '<img> second line' },
  ]);
  expect(checklist(null)).toBeNull();
});

test('tasks classify into three priority tiers, assign owners, sort P0 to P2 and report verified progress', () => {
  const todo = [
    '# XLN release checklist',
    '## Testnet acceptance',
    '- [ ] Reconcile three historical hub failures from December 6.',
    '- [ ] Check the Svelte wallet payment link scan path.',
    '- [ ] Recheck deferred cross-jurisdiction close and replay.',
    '- [x] Completed checklist item.',
    '## Next on main',
    '- [ ] Run `bun run gate:predeploy` on clean source.',
    '## XLNC full-node acceptance',
    '- [ ] Before a shared network, agree on independent validator hosts.',
  ].join('\n');
  const completedDoc = [
    '# Completed testnet work',
    '| Outcome | Evidence |',
    '|---|---|',
    '| First verified outcome. | test |',
    '| Second verified outcome. | test |',
    '- Third verified bullet.',
  ].join('\n');
  const progress = checklistProgress(todo, completedDoc);
  expect(progress).toEqual({
    openCount: 5,
    doneInTodo: 1,
    doneInLog: 3,
    doneCount: 4,
    totalCount: 9,
    pct: 44,
  });
  const tasks = checklist(todo).map((item: unknown, i: number) => classifyTask(item, i));
  const sorted = sortOpenTasks(tasks, 'priority');
  expect(sorted.map((t: { tierCode: string }) => t.tierCode)).toEqual(['P0', 'P1', 'P1', 'P2', 'P2']);
  expect(sorted[0].ownerKey).toBe('antigravity');
  expect(tasks.find((t: { title: string }) => t.title.includes('Svelte')).ownerKey).toBe('neon');
  expect(tasks.find((t: { title: string }) => t.title.includes('independent validator')).ownerKey).toBe('owner');
  expect(tasks.find((t: { title: string }) => t.title.includes('cross-jurisdiction')).ownerKey).toBe('codex');
  expect(classifyTask({ group: 'Testnet', title: '[P0] @owner Urgent sign-off' }, 0)).toMatchObject({
    tier: 0,
    tierCode: 'P0',
    ownerKey: 'owner',
  });
});

test('a vote is one unambiguous seat receipt for the exact SHA, never a transcript', async () => {
  const opus = `SHA: ${head}\nSEAT: opus\nAT: ${iso()}\nVERDICT: AGREE`;
  const data = collectEvidence(head, tree, undefined, { opus }, now);
  expect(reviewState(null).label).toBe('Unknown');
  expect(reviewState(collectEvidence(head, tree, undefined, {}, now)).label).toBe('Unknown');
  expect(reviewState(data).label).toBe('1 / 4 agree · Pending');
  expect(reviewState({ votes: [{ status: 'invalid' }] }).tone).toBe('bad');
  expect(data.votes.map(v => v.status)).toEqual(['agree', 'missing', 'missing', 'missing']);
  for (const text of [
    '',
    opus + '\nVERDICT: AMEND',
    opus.replace(head, tree),
    opus.replace('opus', 'neon'),
    opus.replace(iso(), iso(-86400000)),
    opus.replace(iso(), iso(1)),
  ]) {
    expect(() => collectEvidence(head, tree, undefined, { opus: text }, now)).toThrow();
  }
  expect(collectEvidence(head, tree, undefined, { opus: opus.replace('AGREE', 'AMEND') }).votes[0]?.status).toBe(
    'amend',
  );
  const sha256 = createHash('sha256').update(JSON.stringify(data)).digest('hex');
  expect(await unpack({ data, sha256 })).toEqual(data);
  expect(await unpack({ data: { ...data, sha: tree }, sha256 })).toBeNull();
  expect(receipt(data, head, tree, now)).toBeTruthy();
  for (const change of [
    { schema: 2 },
    { sha: tree },
    { tree: head },
    { votes: data.votes.slice(0, 1) },
    { generatedAt: iso(30001) },
    { generatedAt: iso(-86400000) },
  ]) {
    expect(receipt({ ...data, ...change }, head, tree, now)).toBeNull();
  }
});

test('core stays partial and no mismatched plan, missing result, dirty or dry receipt can pass', () => {
  const { expectedHubs, expectedTowers, regressionThresholdPct, soakMinutes } = MAINNET_GATE;
  const thresholds = {
    expectedHubs,
    expectedTowers,
    regressionThresholdPct,
    soakMinutes,
    minDiskFreeBytes: getMinDiskFreeBytes(),
  };
  const steps = buildMainnetPreflightSteps({ gitHead: head, layer: 'core' });
  const results = steps.map(step => ({ ...step, durationMs: 10, status: 'pass', code: 0 }));
  const report = {
    gitHead: head,
    gitTree: tree,
    dirty: false,
    gitStatus: '',
    args: { dryRun: false, layer: 'core' },
    startedAt: iso(-1000),
    finishedAt: iso(),
    steps,
    results,
    thresholds,
    verdict: 'MAINNET_PREFLIGHT_PARTIAL',
  };
  const collect = (changes = {}) => collectEvidence(head, tree, JSON.stringify({ ...report, ...changes }), {}, now);
  const data = collect();
  expect(receipt(data, head, tree, now).gate.scope).toBe('core');
  const olderGate = { ...data.gate, finishedAt: iso(-86399999) };
  expect(receipt({ ...data, gate: olderGate }, head, tree, now + 1).gate).toBeNull();
  expect(receipt({ ...data, gate: { ...data.gate, failed: true, next: 5 } }, head, tree, now)).toBeNull();
  expect(JSON.stringify(data)).not.toContain('command');
  for (const change of [
    { gitHead: tree },
    { gitTree: head },
    { dirty: true },
    { startedAt: iso(-86400001), finishedAt: iso(-86400000) },
    { startedAt: '2020-01-01' },
    { finishedAt: iso().replace('Z', '+00:00') },
    { thresholds: {} },
    { results: [] },
    { steps: steps.slice(1) },
    { args: { ...report.args, dryRun: true } },
    { verdict: 'MAINNET_PREFLIGHT_PASS' },
  ]) {
    expect(() => collect(change)).toThrow();
  }
  expect(collect({ verdict: 'MAINNET_PREFLIGHT_FAIL', results: [] }).gate?.next).toBe(steps[0]!.name);
  expect(gateTone({ scope: 'full', failed: false })).toBe('ok');
  expect(gateTone({ scope: 'core', failed: false })).toBe('warn');
  expect(gateTone({ scope: 'full', failed: true })).toBe('bad');
  expect(gateTone(null)).toBe('warn');
});
