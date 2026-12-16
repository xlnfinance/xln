import { expect, test } from 'bun:test';
import { execFileSync } from 'node:child_process';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { plan, revision, selectGroups, smokeEnv } from '../../../../scripts/qa/changed';

test('one shard owns each whole journey, including swap unlock and the two Bridge specs', () => {
  const paths = [
    'frontend/src/lib/utils/xlnInvoice.ts', 'ui/src/components/home/TestMoney.tsx',
    'core/account/swap/orders.ts', 'core/node/orchestrator/mesh/local-growth.ts',
    'ui/tests/e2e-swap-cancel.spec.ts', 'cli/xln.ts',
  ];
  for (const path of ['core/entity/profile/hub-reach.ts', 'core/pathfinding/graph.ts', 'core/books/pay/payment-admission.ts']) {
    expect(selectGroups([path]).local.map(g => g.name)).toEqual(['pay-react', 'pay-svelte', 'growth']);
  }
  const all = selectGroups(paths);
  const first = selectGroups(paths, '1/2');
  const second = selectGroups(paths.toReversed(), '2/2');
  expect(all.uncovered).toEqual(['cli/xln.ts', 'ui/tests/e2e-swap-cancel.spec.ts']);
  expect(first.elsewhere).toEqual(second.local.map(g => g.name));
  expect([...first.local, ...second.local].map(g => g.name).sort()).toEqual([
    'bridge', 'faucet', 'growth', 'pay-react', 'pay-svelte', 'swap-react', 'swap-svelte',
  ]);
  const env = Object.fromEntries(all.local.map(g => [g.name, smokeEnv(g)]));
  expect(env['bridge']).toEqual({
    XLN_LOCAL_PROD_SMOKE_WALLET_UI: 'react',
    XLN_LOCAL_PROD_SMOKE_WALLET_TESTS: 'e2e-bridge-login.spec.ts,e2e-bridge-shop.spec.ts',
  });
  expect(env['swap-react']).toEqual({
    XLN_LOCAL_PROD_SMOKE_WALLET_UI: 'react', XLN_LOCAL_PROD_SMOKE_WALLET_TESTS: 'e2e-swap.spec.ts',
  });
  expect(env['pay-svelte']).toMatchObject({ XLN_LOCAL_PROD_SMOKE_WALLET_UI: 'svelte' });
  expect(env['pay-react']).toMatchObject({ XLN_LOCAL_PROD_SMOKE_WALLET_GREP: 'a stranger pays' });
  expect(env['growth']).toEqual({ XLN_LOCAL_PROD_SMOKE_GROWTH: '1' });
  for (const bad of ['0/2', '1/0', '3/2', '1/2/3', '1.0/2', '1/1000']) {
    expect(() => selectGroups(paths, bad)).toThrow('QA_SHARD_INVALID');
  }
});

test('committed, staged, working and new paths all count. A plan pins the revision and never runs a stand', () => {
  const root = mkdtempSync(join(tmpdir(), 'xln-qa-paths-'));
  const git = (...args: string[]) => execFileSync('git', [
    '-c', 'user.name=QA', '-c', 'user.email=qa@example.invalid', '-c', 'commit.gpgSign=false', ...args,
  ], { cwd: root, encoding: 'utf8' }).trim();
  const write = (file: string, text = 'one') => writeFileSync(join(root, 'ui/src/screens', file), text);
  try {
    git('init', '-q');
    mkdirSync(join(root, 'ui/src/screens'), { recursive: true });
    write('Pay.tsx');
    write('Home.tsx');
    git('add', 'ui');
    git('commit', '-qm', 'base');
    write('Pay.tsx', 'two');
    git('commit', '-qam', 'candidate');
    const head = git('rev-parse', 'HEAD');
    const preview = plan(['--base=HEAD^', '--shard=1/2'], root);
    expect(preview.values.run).toBeUndefined();
    expect(preview.commands[0]?.timeoutMs).toBe(60_000);
    const replay = preview.commands[0]!.argv.slice(2);
    expect(plan(replay, root).snapshot).toEqual(preview.snapshot);
    expect(() => plan(['--run', '--base=HEAD^', '--shard=1/2'], root)).toThrow('QA_SHARDS_REQUIRE_CLEAN_TREE_AND_HEAD');
    expect(() => plan(['--run', '--head=bad'], root)).toThrow('QA_HEAD_MISMATCH');
    expect(() => plan(['--run'], root)).toThrow('QA_NO_LOCAL_TESTS');
    write('Home.tsx', 'staged');
    git('add', 'ui');
    write('Home.tsx'); // The working copy cancels the staged diff against HEAD.
    write('Swap.tsx');
    write('Pay.tsx', 'local');
    const before = revision(root, 'HEAD^');
    expect(before.head).toBe(head);
    expect(before.paths).toEqual(['ui/src/screens/Home.tsx', 'ui/src/screens/Pay.tsx', 'ui/src/screens/Swap.tsx']);
    expect(before.dirty).toBe(3);
    write('Swap.tsx', 'two');
    expect(revision(root, 'HEAD^').fingerprint).not.toBe(before.fingerprint);
    expect(() => plan(replay, root)).toThrow('QA_SHARDS_REQUIRE_CLEAN_TREE_AND_HEAD');
    const explicit = plan(['--path=./ui/src/screens/Swap.tsx'], root);
    expect(explicit.selected.map(g => g.name)).toEqual(['swap-react']);
    expect(() => plan(['--path=../other'], root)).toThrow('QA_PATH_INVALID');
    expect(() => plan(['--path=cli/xln.ts', '--run'], root)).toThrow('QA_NO_LOCAL_TESTS');
  } finally {
    rmSync(root, { recursive: true });
  }
});

test('skin changes exercise all three shells and the two journals after payment', () => {
  const paths = ['frontend/src/lib/wallet-shells/skin.ts', 'frontend/src/lib/wallet-shells/gallery.json'];
  const plan = selectGroups(paths);
  expect(plan.uncovered).toEqual([]);
  expect(plan.local.map(g => [g.name, g.ui])).toEqual([
    ['skins-react', 'react'], ['skins-svelte', 'svelte'], ['ledger', 'react'], ['skin-format', 'unit'],
  ]);
  expect(selectGroups(['ui/tests/e2e-wallet-skins.spec.ts']).local.map(g => g.ui)).toEqual(['react', 'svelte']);
});

test('the QA selector maps its own source and test to one focused local check', () => {
  const groups = selectGroups(['scripts/qa/changed.ts', 'core/__tests__/operations/qa/changed.test.ts']);
  expect(groups.uncovered).toEqual([]);
  expect(groups.local.map(group => group.name)).toEqual(['qa-selector']);
});

test('a changed unit fixture selects just itself while a backup change covers restore and entry', () => {
  expect(selectGroups(['ui/src/runtime/backup-state.ts']).local.map(g => g.name)).toEqual(['wallet-entry', 'wallet-tower']);
  expect(selectGroups(['ui/src/styles/liquid-glass.css']).local.map(g => g.name)).toEqual(['skins-react']);
  const file = 'core/__tests__/payments/htlc/context/htlc-origin-catchup.test.ts';
  const result = selectGroups([file, 'ui/src/runtime/backup-file.ts']);
  expect(result.uncovered).toEqual([]);
  expect(result.local.filter(group => group.ui === 'unit').map(group => group.files)).toEqual([[file]]);
  expect(result.local.filter(group => group.ui === 'react').map(group => group.name)).toEqual(['wallet-entry', 'wallet-restore']);
  expect(selectGroups(['core/__tests__/payments/htlc/other.test.ts']).uncovered).toHaveLength(1);
});
