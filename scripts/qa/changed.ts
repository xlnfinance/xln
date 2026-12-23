#!/usr/bin/env bun
// bun scripts/qa/changed.ts --base=origin/main [--shard=1/2] [--run]
// Repeat --path=... instead of --base to inspect only named paths. Reuse the
// printed --head on each clean shard. --run exits 2 for unmapped paths.
import { execFileSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { lstatSync, mkdtempSync, readFileSync, readlinkSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { parseArgs } from 'node:util';
import { XLN_RELEASE_PATHS } from '../../tools/release-snapshot/scope';
import { standLockStatus } from '../../tools/stand-lock';

type Group = {
  name: string;
  paths: RegExp[];
  ui: 'react' | 'svelte' | 'growth' | 'unit';
  files: string[];
  grep?: string;
};

const mesh = /^(core\/(pathfinding\/|entity\/profile\/|books\/pay\/)|frontend\/src\/lib\/utils\/onboarding\/hub-directory\.ts)/;
const pay = /^(core\/(?!__tests__\/).*(htlc|payment|paybook)|frontend\/src\/lib\/.*(xlnInvoice|paymentTerminalMonitor))/i;
const swap = /^core\/.*(swap|orderbook|market-maker)/i;
const stand = /^(core\/scripts\/operations\/production\/(local-prod-smoke|browser\/wallet-gate)\.ts|scripts\/operations\/start-server\.sh)$/;
const skins = /^(frontend\/src\/lib\/wallet-shells\/|ui\/src\/runtime\/wallet-skin\.)/;
const skinReact = /^ui\/(ui2\/Ledger|src\/(bootstrap|screens\/Desk|components\/(home\/(WalletActions|useWalletSkin|BalancePanel)|settings\/Appearance)))\./;
const timeoutMs = 60_000;
const shortCoreTests = [
  'core/__tests__/operations/health/prod-startup-wiring.test.ts',
  'core/__tests__/runtime/transport/runtime-cold-outbox.test.ts',
  'core/__tests__/payments/htlc/context/htlc-origin-catchup.test.ts',
  'core/__tests__/payments/htlc/htlc-same-frame-followup.test.ts',
];
// A file that writes state for a later test (notably swap + unlock) is indivisible.
const suites: Group[] = [
  { name: 'pay-react', ui: 'react', files: ['e2e-payment.spec.ts'], grep: 'a stranger pays',
    paths: [mesh, pay, /^ui\/(src\/.*(payment|\/pay\.|receive|invoice|scansheet)|tests\/payment-evidence)/i] },
  { name: 'pay-svelte', ui: 'svelte', files: ['e2e-svelte-pay.spec.ts'],
    paths: [mesh, pay, /^frontend\/src\/.*(payments?\/|paymentpanel|receivepanel)/i] },
  { name: 'bridge', ui: 'react', files: ['e2e-bridge-login.spec.ts', 'e2e-bridge-shop.spec.ts'],
    paths: [stand, /^custody\/(login\/|shop|server\.ts|static\/(shop\/|app\.js|index\.html))/,
      /^ui\/(tests\/bridge\.ts|src\/.*(xlnlogin|scansheet|\/pay\.tsx))|\/xlnInvoice\.ts$/i] },
  { name: 'faucet', ui: 'react', files: ['e2e-demo-sync.spec.ts', 'e2e-home-faucet.spec.ts'],
    paths: [/^(ui\/src\/.*(test-money|testmoney|gatewelcome|\/gate\.|\/home\.)|core\/.*faucet)/i] },
  { name: 'wallet-entry', ui: 'react', files: ['e2e-wallet-entry.spec.ts'], grep: 'a new wallet shows',
    paths: [/^ui\/src\/(components\/(gate\/(CreateWallet|WorkLevels)|home\/BackupFileCheck)|screens\/Sovereignty)\.tsx$/, /^ui\/src\/runtime\/backup-(file|records|state)\.ts$/] },
  { name: 'wallet-tower', ui: 'react', files: ['e2e-sovereignty.spec.ts'],
    paths: [/^ui\/src\/(components\/Watchtower\.tsx|screens\/Sovereignty\.tsx|runtime\/backup-(records|state)\.ts)$/] },
  { name: 'backup-records', ui: 'unit', files: ['ui/src/runtime/backup-records.test.ts'],
    paths: [/^ui\/src\/runtime\/backup-records\.ts$/] },
  { name: 'wallet-restore', ui: 'react', files: ['e2e-production-wallet.spec.ts'], grep: 'production wallet imports',
    paths: [/^ui\/src\/components\/home\/(HomeAside|RecoveryCoverageCard|BackupFileCheck)\.tsx$/, /^ui\/src\/runtime\/backup-file\.ts$/] },
  { name: 'wallet-tour', ui: 'react', files: ['e2e-tour.spec.ts'], grep: 'a fresh wallet finishes',
    paths: [/^ui\/src\/(tour\/first-steps\.ts|components\/history\/MovementDetail\.tsx)$/] },
  { name: 'history', ui: 'unit', files: ['ui/src/components/history/ActivityRow.test.ts', 'ui/src/runtime/format.test.ts'],
    paths: [/^ui\/src\/(runtime\/format\.ts|components\/history\/ActivityRow\.tsx)$/] },
  { name: 'custody-preview', ui: 'unit', files: ['custody/exchange/order-preview.test.ts'],
    paths: [/^custody\/static\/(market|ticket|delivery\/delivery)\.js$/] },
  { name: 'swap-react', ui: 'react', files: ['e2e-swap.spec.ts'],
    paths: [swap, /^ui\/(src\/.*(swap|orderbook)|tests\/swap-evidence)/i] },
  { name: 'swap-svelte', ui: 'svelte', files: ['e2e-svelte-swap-notification.spec.ts'],
    paths: [swap, /^frontend\/src\/.*(swap|orderbook)/i] },
  { name: 'skins-react', ui: 'react', files: ['e2e-wallet-skins.spec.ts'], paths: [skins, skinReact, /^ui\/src\/styles\/liquid-glass\.css$/] },
  { name: 'skins-svelte', ui: 'svelte', files: ['e2e-wallet-skins.spec.ts'],
    paths: [skins, /^frontend\/src\/(routes\/app\/\+page|lib\/tutorial\/WalletGuide|lib\/components\/Landing\/LandingPage|lib\/components\/Entity\/workspace\/(shell\/EntityPanelTabs|AccountWorkspaceView))\.svelte$/] },
  { name: 'ledger', ui: 'react', files: ['e2e-ledger-entry.spec.ts'],
    paths: [skins, skinReact, /^ui\/src\/(runtime\/views\.ts|components\/history\/ActivityRow\.tsx)$/] },
  { name: 'skin-format', ui: 'unit', files: ['ui/src/runtime/wallet-skin.test.ts'],
    paths: [skins, /^docs\/wallet-skins\.md$/] },
  { name: 'qa-selector', ui: 'unit', files: ['core/__tests__/operations/qa/changed.test.ts'],
    paths: [/^scripts\/qa\/changed\.ts$/] },
  { name: 'qa-flows', ui: 'unit', files: ['core/__tests__/operations/qa/flows.test.ts'],
    paths: [/^(core\/qa\/flow\/|tests\/utils\/flow\/)/] },
  { name: 'growth', ui: 'growth', files: [],
    paths: [mesh, stand, /^core\/(node\/(orchestrator|watchtower)\/|.*\/(local-growth|hub-reach))/] },
];

export function selectGroups(paths: string[], shard = '1/1') {
  const groups: Group[] = [...suites, { name: 'core', ui: 'unit', paths: [], files: shortCoreTests.filter(file => paths.includes(file)) }];
  if (!/^[1-9]\d*\/[1-9]\d*$/.test(shard)) throw new Error('QA_SHARD_INVALID');
  const [index, total] = shard.split('/').map(Number);
  if (!index || !total || index > total || total > groups.length) throw new Error('QA_SHARD_INVALID');
  const uncovered = new Set(paths);
  const selected = groups.filter(group => {
    const hits = paths.filter(file => group.files.some(spec => file === (group.ui === 'unit' ? spec : 'ui/tests/' + spec)) || group.paths.some(re => re.test(file)));
    for (const file of hits) uncovered.delete(file);
    return hits.length > 0;
  });
  const local = selected.filter((_, i) => i % total === index - 1);
  return { local, elsewhere: selected.filter(g => !local.includes(g)).map(g => g.name), uncovered: [...uncovered].sort() };
}

export function revision(root: string, base: string, explicit: string[] = []) {
  const git = (...args: string[]) => execFileSync('git', args, { cwd: root, encoding: 'utf8' });
  const commit = (ref: string) => git('rev-parse', '--verify', '--end-of-options', ref + '^{commit}').trim();
  const head = commit('HEAD');
  const from = commit(base);
  const diff = (...refs: string[]) => git('diff', '--no-renames', '--name-only', '-z', ...refs, '--', ...XLN_RELEASE_PATHS);
  const names = (text: string) => [...new Set(text.split('\0').filter(Boolean))].sort();
  const dirty = names(diff('--cached') + diff() + git('ls-files', '-z', '--others', '--exclude-standard', '--', ...XLN_RELEASE_PATHS));
  const hash = createHash('sha256').update(head).update(from);
  for (const file of dirty) {
    const path = join(root, file);
    const stat = lstatSync(path, { throwIfNoEntry: false });
    hash.update(JSON.stringify([file, stat?.mode, stat?.size]));
    if (stat?.isFile()) hash.update(readFileSync(path));
    if (stat?.isSymbolicLink()) hash.update(readlinkSync(path));
  }
  const paths = explicit.length ? [...new Set(explicit)].sort() : names(diff(from, head) + dirty.join('\0'));
  return { head, base: from, paths, dirty: dirty.length, fingerprint: hash.update(JSON.stringify(paths)).digest('hex') };
}

export function smokeEnv(group: Group) {
  if (group.ui === 'unit') return {};
  return group.ui === 'growth' ? { XLN_LOCAL_PROD_SMOKE_GROWTH: '1' } : {
    XLN_LOCAL_PROD_SMOKE_WALLET_UI: group.ui,
    XLN_LOCAL_PROD_SMOKE_WALLET_TESTS: group.files.join(','),
    ...(group.grep ? { XLN_LOCAL_PROD_SMOKE_WALLET_GREP: group.grep } : {}),
  };
}

async function run(group: Group) {
  const dir = mkdtempSync(join(tmpdir(), 'xln-qa-' + group.name + '-'));
  console.log(standLockStatus(), 'QA_WORK_DIR', dir);
  const env = Object.fromEntries(Object.entries(process.env).filter(([key]) =>
    !/^(XLN_(?!STAND_LOCK_)|BRIDGE_|UI_E2E_|VITE_|PW_)/.test(key)));
  const child = Bun.spawn([
    process.execPath, '--no-env-file', 'tools/stand-lock.ts', 'run', '--reason=qa-' + group.name,
    '--wait-ms=0', '--timeout-ms=' + timeoutMs, '--',
    process.execPath, '--no-env-file',
    ...(group.ui === 'unit' ? ['test', ...group.files] : ['core/scripts/operations/production/local-prod-smoke.ts']),
  ], {
    stdout: 'inherit', stderr: 'inherit',
    env: { ...env, ...smokeEnv(group), XLN_LOCAL_PROD_SMOKE_DIR: join(dir, 'stand'), XLN_SWAP_E2E_DIR: join(dir, 'swap') },
  });
  const code = await child.exited;
  if (code !== 0) process.exit(code);
}

export function plan(args: string[], root = process.cwd()) {
  const { values } = parseArgs({ args, options: {
    base: { type: 'string' }, head: { type: 'string' }, path: { type: 'string', multiple: true },
    shard: { type: 'string', default: '1/1' }, only: { type: 'string' }, run: { type: 'boolean' },
  } });
  if (values.base !== undefined && values.path) throw new Error('QA_CHOOSE_BASE_OR_PATH');
  const paths = values.path?.map(file => file.replace(/^\.\//, ''));
  if (paths?.some(file => file.split('/').some(part => !part || part === '..' || part === '.'))) throw new Error('QA_PATH_INVALID');
  const snapshot = revision(root, values.base ?? 'HEAD', paths);
  if (values.head !== undefined && values.head !== snapshot.head) throw new Error('QA_HEAD_MISMATCH');
  const { local, elsewhere, uncovered } = selectGroups(snapshot.paths, values.shard);
  const selected = local.filter(g => values.only === undefined || g.name === values.only);
  if (values.only !== undefined && !selected.length) throw new Error('QA_GROUP_NOT_SELECTED');
  if (values.run && !selected.length) throw new Error('QA_NO_LOCAL_TESTS');
  if (values.run && values.shard !== '1/1' && (!values.head || snapshot.dirty)) throw new Error('QA_SHARDS_REQUIRE_CLEAN_TREE_AND_HEAD');
  const source = paths ? paths.map(path => '--path=' + path) : ['--base=' + snapshot.base];
  const commands = selected.map(group => ({
    group: group.name, env: smokeEnv(group), timeoutMs,
    argv: ['bun', 'scripts/qa/changed.ts', ...source, '--head=' + snapshot.head, '--shard=' + values.shard, '--only=' + group.name, '--run'],
  }));
  return { values, snapshot, selected, elsewhere, uncovered, commands };
}

if (import.meta.main) {
  const { values, snapshot, selected, elsewhere, uncovered, commands } = plan(Bun.argv.slice(2));
  console.log(JSON.stringify({
    mode: values.run ? 'requested' : 'plan only', ...snapshot, shard: values.shard, elsewhere, uncovered,
    commands,
  }, null, 2));
  if (!values.run) process.exit(0);
  if (process.env['XLN_STAND_LOCK_DISABLED'] === '1') throw new Error('QA_STAND_LOCK_REQUIRED');
  for (const group of selected) {
    await run(group);
    if (snapshot.fingerprint !== revision(process.cwd(), snapshot.base, values.path && snapshot.paths).fingerprint) throw new Error('QA_TREE_CHANGED');
  }
  console.log('QA_LOCAL_ONLY', snapshot.head, selected.map(g => g.name).join(','));
  if (uncovered.length) process.exitCode = 2;
}
