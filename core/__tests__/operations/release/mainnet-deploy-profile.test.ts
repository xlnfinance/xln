import { expect, test } from 'bun:test';
import { chmodSync, copyFileSync, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, statSync, symlinkSync, writeFileSync } from 'node:fs';
import { createHash } from 'node:crypto';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import { safeStringify } from '../../../protocol/serialization';

const repoRoot = join(import.meta.dir, '..', '..', '..', '..');
const GUARD = 'core/scripts/operations/production/assert-mainnet-profile.ts';
const address = (nibble: string): string => `0x${nibble.repeat(40)}`;
const stack = (byte: string) => ({
  account: address(byte),
  depository: address('b'),
  entityRegistry: address('c'),
  clauseEvaluator: address('d'),
});
const runtime = { status: 'active', blockTimeMs: 1000, entityRegistryDeploymentBlock: 2, explorer: '', currency: 'USD' };
const ethereum = { ...runtime, name: 'Ethereum', mode: 'rpc', chainId: 1, rpc: 'https://eth.example/rpc', contracts: stack('a') };
const tron = { ...runtime, name: 'TRON', mode: 'tron', chainId: 728126428, rpc: 'https://tron.example/jsonrpc', contracts: stack('e'),
  tronFullHost: 'https://tron.example', tronSolidityHost: 'https://solid.example' };
const recordText = (jurisdictions: Record<string, unknown>): string => safeStringify({ version: '1', lastUpdated: '2026-01-01T00:00:00Z',
  defaults: { timeout: 1000, retryAttempts: 1, gasLimit: 100000,
    rebalancePolicyUsd: { r2cRequestSoftLimit: 500, hardLimit: 10000, maxFee: 15 } }, jurisdictions });

const runGuard = (jurisdictions: Record<string, unknown>): { code: number; text: string } => {
  const dir = mkdtempSync(join(tmpdir(), 'xln-mainnet-profile-'));
  try {
    const file = join(dir, 'mainnet.json');
    writeFileSync(file, recordText(jurisdictions));
    const run = Bun.spawnSync({ cmd: ['bun', GUARD, file], cwd: repoRoot, stdout: 'pipe', stderr: 'pipe' });
    return { code: run.exitCode, text: `${run.stdout.toString()}${run.stderr.toString()}` };
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
};

test('a real-funds EVM + native TRON record is accepted without any chain access', () => {
  const result = runGuard({ 'ethereum-mainnet': ethereum, 'tron-mainnet': tron });
  expect(result.code, result.text).toBe(0);
  expect(result.text).toContain('MAINNET_PROFILE_OK active=ethereum-mainnet+tron-mainnet sha256=');
  const incomplete = runGuard({ 'ethereum-mainnet': ethereum, 'tron-mainnet': { ...tron, tronSolidityHost: undefined } });
  expect(incomplete.code).toBe(1);
  expect(incomplete.text).toContain('PREFLIGHT_TRON_SOLIDITY_HOST_REQUIRED');
});

test('the wrong network is refused: local, valueless, self-hosted and unknown chains never pass as mainnet', () => {
  const wrong: Array<[string, Record<string, unknown>, string]> = [
    ['local anvil', { chainId: 31337, rpc: 'https://eth.example/rpc' }, 'local_dev_chain:31337'],
    ['second local evm', { chainId: 31338, rpc: 'https://eth.example/rpc' }, 'local_dev_chain:31338'],
    ['sepolia', { chainId: 11155111, rpc: 'https://eth.example/rpc' }, 'valueless_testnet:11155111'],
    ['tron nile', { chainId: 3448148188, rpc: 'https://nile.trongrid.io/jsonrpc' }, 'valueless_testnet:3448148188'],
    ['self-hosted tvm', { chainId: 2414086651, rpc: 'https://tvm.example/jsonrpc' }, 'unknown_chain:2414086651'],
    ['mainnet id on loopback rpc', { chainId: 1, rpc: 'https://127.0.0.1/rpc' }, 'rpc_loopback'],
    ['mainnet id on relative proxy', { chainId: 1, rpc: '/rpc' }, 'rpc_relative_proxy'],
    ['mainnet id on plain http', { chainId: 1, rpc: 'http://eth.example/rpc' }, 'rpc_not_https'],
    ['incomplete stack', { chainId: 1, rpc: 'https://eth.example/rpc', contracts: { account: address('a') } }, 'contracts_invalid'],
  ];
  for (const [label, override, reason] of wrong) {
    const result = runGuard({
      'tron-mainnet': tron,
      'ethereum-mainnet': { ...ethereum, ...override },
    });
    expect(result.code, label).toBe(1);
    expect(result.text, label).toContain('DEPLOY_MAINNET_PROFILE_INVALID');
    expect(result.text, label).toContain(reason);
  }
});

test('both real-funds classes must be active; pending-only or single-class records are refused', () => {
  expect(runGuard({ 'ethereum-mainnet': ethereum }).text).toContain('missing_active_tron_mainnet:728126428');
  expect(runGuard({ 'tron-mainnet': tron }).text).toContain('missing_active_ethereum_mainnet:1');
  const pending = runGuard({ 'ethereum-mainnet': { ...ethereum, status: 'pending' }, 'tron-mainnet': tron });
  expect(pending.code).toBe(1);
  expect(pending.text).toContain('missing_active_ethereum_mainnet:1');
});

test('the committed testnet record is refused as a mainnet profile and stays unchanged', () => {
  const testnet = join(repoRoot, 'jurisdictions/deployments/testnet.json');
  const before = readFileSync(testnet, 'utf8');
  const run = Bun.spawnSync({ cmd: ['bun', GUARD, testnet], cwd: repoRoot, stdout: 'pipe', stderr: 'pipe' });
  expect(run.exitCode).toBe(1);
  expect(run.stderr.toString()).toContain('DEPLOY_MAINNET_PROFILE_INVALID');
  expect(readFileSync(testnet, 'utf8')).toBe(before);
});

test('deploy CLI checks mainnet profiles before any local or remote deployment action', () => {
  const dir = mkdtempSync(join(tmpdir(), 'xln-mainnet-deploy-'));
  try {
    const calls = join(dir, 'calls');
    const valid = join(dir, 'mainnet.json');
    writeFileSync(valid, recordText({ ethereum, tron }));
    writeFileSync(calls, '');
    // Only the real, read-only profile and Bun version checks may run in this PATH.
    const stub = join(dir, 'refuse-deploy-command');
    writeFileSync(stub, `#!/bin/sh
case "\${0##*/}:$1" in
  bun:-p|bun:--version|bun:${GUARD}) exec "$TEST_BUN" "$@" ;;
esac
printf '%s\\n' "\${0##*/}:$1" >> "$DEPLOY_CALLS"
exit 97
`, { mode: 0o755 });
    for (const name of ['bun', 'git', 'ssh', 'scp', 'tar', 'mktemp', 'cp', 'mv', 'install', 'nginx', 'systemctl', 'pm2']) {
      symlinkSync(stub, join(dir, name));
    }
    symlinkSync(Bun.which('dirname')!, join(dir, 'dirname'));
    const run = (args: string[], profile: string, mainnetEnv = '0') => Bun.spawnSync({
      cmd: ['/bin/bash', join(repoRoot, 'scripts/deployment/deploy-platform.sh'), ...args],
      cwd: dir,
      env: { PATH: dir, TEST_BUN: process.execPath, DEPLOY_CALLS: calls, XLN_MAINNET_PROFILE: profile, XLN_MAINNET: mainnetEnv },
      stdout: 'pipe', stderr: 'pipe',
    });
    const remote = ['--remote', 'root@unused.invalid'];
    const origin = ['--origin', 'https://bank.example'];
    const refused: Array<[string[], string, string]> = [
      [[...remote, ...origin], join(dir, 'absent.json'), 'ENOENT'],
      [[...remote, ...origin], join(repoRoot, 'jurisdictions/deployments/testnet.json'), 'DEPLOY_MAINNET_PROFILE_INVALID'],
      [[...origin], valid, 'DEPLOY_MAINNET_TARGET_REQUIRED'],
      [[...origin, '--remote', 'host; id'], valid, 'DEPLOY_MAINNET_TARGET_REQUIRED'],
      [[...remote], valid, 'DEPLOY_MAINNET_ORIGIN_REQUIRED'],
      [[...remote, '--origin'], valid, 'DEPLOY_MAINNET_ORIGIN_REQUIRED'],
      [[...remote, '--origin', 'http://bank.example'], valid, 'DEPLOY_MAINNET_ORIGIN_REQUIRED'],
      [[...remote, '--origin', "https://bank.example'; id"], valid, 'DEPLOY_MAINNET_ORIGIN_REQUIRED'],
      ...['--runtime-only', '--frontend-only', '--rpc-proxy-only'].map((mode): [string[], string, string] =>
        [[...remote, ...origin, mode], valid, 'DEPLOY_MAINNET_PARTIAL_ROLLOUT_FORBIDDEN']),
      ...['--reset-mesh', '--fresh'].map((mode): [string[], string, string] =>
        [[...remote, ...origin, mode], valid, 'DEPLOY_MAINNET_RESET_FORBIDDEN']),
    ];
    for (const [args, profile, error] of refused) {
      for (const [flags, env] of [[['--mainnet', ...args], '0'], [args, '1']] as const) {
        const result = run([...flags], profile, env);
        expect(result.exitCode, args.join(' ')).toBe(1);
        expect(result.stderr.toString(), args.join(' ')).toContain(error);
        expect(readFileSync(calls, 'utf8'), args.join(' ')).toBe('');
      }
    }
    for (const [args, error] of [[[], 'DEPLOY_MAINNET_TARGET_REQUIRED'], [[...remote, '--reset-mesh'], 'DEPLOY_MAINNET_RESET_FORBIDDEN']] as const) {
      expect(run(['--mainnet-rollback', ...args], valid).stderr.toString()).toContain(error);
      expect(readFileSync(calls, 'utf8')).toBe('');
    }
    const misplaced = run([...remote, ...origin], valid);
    expect(misplaced.exitCode).toBe(1);
    expect(misplaced.stderr.toString()).toContain('DEPLOY_ORIGIN_REQUIRES_MAINNET');

    // An ordinary testnet runtime still reaches dependency installation, intercepted here.
    expect(run(['--runtime-only'], valid).exitCode).toBe(97);
    expect(readFileSync(calls, 'utf8')).toBe('pm2:pid\nbun:install\n');
    writeFileSync(calls, '');
    expect(run([...remote, '--production', '--frontend-only'], valid).exitCode).toBe(97);
    expect(readFileSync(calls, 'utf8')).toContain('tools/release-snapshot/assert-clean.ts');
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

/** A checkout with only the deploy script in it; every command it calls is recorded and never reaches a host. */
const createRollout = () => {
  const dir = mkdtempSync(join(tmpdir(), 'xln-mainnet-rollout-'));
  const root = join(dir, 'repo');
  const bin = join(dir, 'bin');
  const calls = join(dir, 'calls');
  for (const path of [bin, join(root, 'scripts/lib'), join(root, 'scripts/deployment'), join(root, 'scripts/operations'), ...['core', 'frontend', 'ui', 'jurisdictions/build-tron'].map(name => join(root, name))]) {
    mkdirSync(path, { recursive: true });
  }
  for (const file of ['package.json', 'scripts/lib/start-common.sh', 'scripts/deployment/deploy-platform.sh', 'scripts/deployment/prepare-remote-main.sh', 'scripts/operations/mainnet-release.sh']) {
    copyFileSync(join(repoRoot, file), join(root, file));
  }
  for (const file of ['scripts/sync-contract-artifacts.sh', 'scripts/build-runtime.sh', 'scripts/deployment/web-artifacts.sh']) {
    writeFileSync(join(root, file), '#!/bin/sh\n', { mode: 0o755 });
  }
  const record = join(dir, 'mainnet.json');
  writeFileSync(record, recordText({ ethereum, tron }));
  const stub = join(dir, 'stub');
  writeFileSync(stub, `#!/bin/sh
name="\${0##*/}"
case "$name:$1" in
  bun:-p|bun:--version) exec "$TEST_BUN" "$@" ;;
  bun:${GUARD}) exec "$TEST_BUN" "$REAL_ROOT/$1" "$2" ;;
  git:rev-parse) case "$*" in *verify*) echo ${'a1'.repeat(20)} ;; *) echo main ;; esac; exit 0 ;;
  git:status) exit 0 ;;
esac
printf '%s\\0' "$name $*" >> "$CALLS"
if [ "$name" = ssh ]; then cat >> "$CALLS.stdin"; printf '%s\\n' "$SSH_PRINTS"; fi
case "$name $*" in $FAIL_AT) exit 41 ;; esac
`, { mode: 0o755 });
  for (const name of ['bun', 'git', 'ssh', 'scp', 'tar', 'pm2']) symlinkSync(stub, join(bin, name));
  for (const name of ['bash', 'dirname', 'basename', 'mktemp', 'rm', 'date', 'cat', 'sleep', 'sed']) symlinkSync(Bun.which(name)!, join(bin, name));
  const run = (failAt = 'never', mode = ['--mainnet', '--code-only', '--origin', 'https://bank.example'], sshPrints = '') => {
    for (const file of [calls, `${calls}.stdin`]) writeFileSync(file, '');
    const result = Bun.spawnSync({
      cmd: ['/bin/bash', join(root, 'scripts/deployment/deploy-platform.sh'), ...mode, '--remote', 'bank@host.example'],
      cwd: dir, stdout: 'pipe', stderr: 'pipe',
      env: { PATH: bin, TMPDIR: dir, TEST_BUN: process.execPath, REAL_ROOT: repoRoot, CALLS: calls, FAIL_AT: failAt, XLN_MAINNET_PROFILE: record, SSH_PRINTS: sshPrints },
    });
    return { code: result.exitCode, out: result.stdout.toString(), err: result.stderr.toString(),
      calls: readFileSync(calls, 'utf8').split('\0').filter(Boolean), stdin: readFileSync(`${calls}.stdin`, 'utf8') };
  };
  return { dir, record, run };
};

test('one command uploads, hands the release to the host and then proves the commit and both chains', () => {
  const rollout = createRollout();
  try {
    const result = rollout.run();
    expect(result.code, result.err).toBe(0);
    const sha256 = createHash('sha256').update(readFileSync(rollout.record)).digest('hex');
    expect(result.out).toContain(`DEPLOY_MAINNET_OK commit=${'a1'.repeat(20)} record=${sha256} origin=https://bank.example`);
    expect(result.stdin).toBe(readFileSync(rollout.record, 'utf8'));
    const at = (text: string) => result.calls.findIndex(call => call.includes(text));
    const order = ['release-snapshot/assert-clean.ts', 'require-green-ci.ts', 'DEPLOY_MAINNET_HOST_RUNS_TESTNET', 'contracts:tron:compile', 'scp ', 'pm2 start', 'prod-health-smoke.ts', ':8093/ws'].map(at);
    expect(order.every(index => index >= 0)).toBe(true);
    expect(order).toEqual([...order].sort((left, right) => left - right));

    // What the host does with it: mainnet-release.test.ts.
    const host = result.calls[at('pm2 start')]!;
    const uploads = result.calls.filter(call => call.startsWith('scp ')).map(call => call.split('bank@host.example:')[1]);
    expect(host).toStartWith(`ssh bank@host.example EXPECTED_DEPLOY_SHA='${'a1'.repeat(20)}'; STATE_ROOT='/var/lib/xln-mainnet'; ` +
      `RECORD_SHA256='${sha256}'; ORIGIN='https://bank.example'\nTVM_ARCHIVE='${uploads[0]}'; WEB_ARCHIVE='${uploads[1]}'\nxln_require_free_disk () `);
    expect(host).toContain(readFileSync(join(repoRoot, 'scripts/operations/mainnet-release.sh'), 'utf8').trim());
    for (const word of ['reset-mesh', '--fresh', 'start-server.sh', 'start-anvil', 'pkill', './scripts/deployment/deploy-platform.sh', 'rm -rf']) expect(host).not.toContain(word);
    const smoke = result.calls[at('prod-health-smoke.ts')]!;
    expect(smoke).toContain(`https://bank.example --expected-git-head ${'a1'.repeat(20)} --require-clean-source --expected-hubs 3`);
    expect(smoke).toContain('--expected-chain-ids 1,728126428 --expected-towers 1 --tower-url https://bank.example/api/tower/healthz');
  } finally {
    rmSync(rollout.dir, { recursive: true, force: true });
  }
}, 30_000);

test('the way back needs only the host: no build, no upload, no GitHub, and the proof of what the host started', () => {
  const rollout = createRollout();
  try {
    const back = (failAt?: string) => rollout.run(failAt, ['--mainnet-rollback'], `building\nDEPLOY_MAINNET_RELEASE ${'b2'.repeat(20)} f00d https://old.example`);
    const result = back();
    expect(result.code, result.err).toBe(0);
    expect(result.out).toContain(`DEPLOY_MAINNET_OK commit=${'b2'.repeat(20)} record=f00d origin=https://old.example`);
    expect(result.calls[0]).toStartWith("ssh bank@host.example EXPECTED_DEPLOY_SHA='';");
    expect(result.calls[1]).toContain(`prod-health-smoke.ts https://old.example --expected-git-head ${'b2'.repeat(20)}`);
    expect(result.calls.filter(call => /^(git|scp|tar|ssh) /.test(call))).toHaveLength(1);
    const refused = back('ssh*');
    expect(refused.code).not.toBe(0);
    expect(refused.calls).toHaveLength(1);
  } finally {
    rmSync(rollout.dir, { recursive: true, force: true });
  }
}, 30_000);

test('a testnet rollout to the mainnet host stops before it changes that host', () => {
  const rollout = createRollout();
  try {
    const result = rollout.run('never', ['--runtime-only', '--production', '--reset-mesh']);
    const host = result.calls.find(call => call.startsWith('ssh '))!.replace('ssh bank@host.example ', '');
    const marker = 'assert_remote_main_clean() {';
    expect(host).toContain(marker);
    const bin = join(rollout.dir, 'host-bin');
    mkdirSync(join(rollout.dir, 'xln'));
    mkdirSync(bin);
    const guard = `${host.slice(0, host.indexOf(marker))}\necho REACHED_CHECKOUT\n`;
    for (const [running, reached] of [['xln-mainnet', false], ['xln-server', true]] as const) {
      writeFileSync(join(bin, 'pm2'), `#!/bin/sh\n[ "$2" = "${running}" ] && echo 4242\nexit 0\n`, { mode: 0o755 });
      const guarded = Bun.spawnSync({ cmd: ['/bin/bash', '-c', guard], env: { PATH: `${bin}:/usr/bin:/bin`, HOME: rollout.dir }, stdout: 'pipe', stderr: 'pipe' });
      expect(guarded.stdout.toString().includes('REACHED_CHECKOUT')).toBe(reached);
      expect(guarded.stderr.toString().includes('DEPLOY_TESTNET_HOST_RUNS_MAINNET')).toBe(!reached);
    }
  } finally {
    rmSync(rollout.dir, { recursive: true, force: true });
  }
}, 30_000);

test('the command fails when the host refuses, the rollout fails or the public health proof fails', () => {
  const rollout = createRollout();
  try {
    for (const [failAt, last] of [['ssh*HOST_RUNS_TESTNET*', 'ssh'], ['ssh*pm2*start*', 'ssh'], ['*prod-health-smoke*', 'bun']] as const) {
      const result = rollout.run(failAt);
      expect(result.code, failAt).not.toBe(0);
      expect(result.out, failAt).not.toContain('DEPLOY_MAINNET_OK');
      if (last === 'ssh') expect(result.calls.at(-1)!.startsWith('ssh '), failAt).toBe(true);
    }
  } finally {
    rmSync(rollout.dir, { recursive: true, force: true });
  }
}, 30_000);

test('the host check refuses a testnet host and a missing state root before it writes the record', () => {
  const rollout = createRollout();
  try {
    const preflight = rollout.run().calls.find(call => call.includes('DEPLOY_MAINNET_HOST_RUNS_TESTNET'))!.replace('ssh bank@host.example ', '');
    const state = join(rollout.dir, 'state');
    const bin = join(rollout.dir, 'host-bin');
    mkdirSync(bin);
    const check = (runningService: string) => {
      writeFileSync(join(bin, 'pm2'), `#!/bin/sh\n[ "$2" = "${runningService}" ] && echo 4242\nexit 0\n`, { mode: 0o755 });
      chmodSync(join(bin, 'pm2'), 0o755);
      return Bun.spawnSync({ cmd: ['/bin/sh', '-c', preflight.replace('/var/lib/xln-mainnet', state)], stdin: Buffer.from('record-bytes'),
        env: { PATH: `${bin}:/usr/bin:/bin`, HOME: rollout.dir }, stdout: 'pipe', stderr: 'pipe' });
    };
    expect(check('none').stderr.toString()).toContain('DEPLOY_MAINNET_STATE_ROOT_MISSING');
    expect(existsSync(state)).toBe(false);
    mkdirSync(state);
    for (const service of ['xln-server', 'anvil', 'anvil2']) {
      const result = check(service);
      expect(result.exitCode).toBe(1);
      expect(result.stderr.toString()).toContain(`DEPLOY_MAINNET_HOST_RUNS_TESTNET:${service}`);
      expect(existsSync(join(state, 'records'))).toBe(false);
    }
    expect(check('xln-mainnet').exitCode).toBe(0);
    const written = join(state, 'records', `${createHash('sha256').update(readFileSync(rollout.record)).digest('hex')}.json`);
    expect(readFileSync(written, 'utf8')).toBe('record-bytes');
    expect(statSync(written).mode & 0o777).toBe(0o600);
  } finally {
    rmSync(rollout.dir, { recursive: true, force: true });
  }
}, 30_000);

test('the mainnet package command still carries --mainnet and never a reset', () => {
  const pkg = JSON.parse(readFileSync(join(repoRoot, 'package.json'), 'utf8')) as { scripts: Record<string, string> };
  expect(pkg.scripts['deploy:mainnet']).toContain('--mainnet --code-only');
  expect(pkg.scripts['deploy:mainnet:rollback']).toBe('./scripts/deployment/deploy-platform.sh --mainnet-rollback');
  expect(pkg.scripts['deploy:prod']).not.toContain('--mainnet');
});

test('the mainnet nginx site leads to the ports the start script opens, with the caller address on every one', () => {
  const start = readFileSync(join(repoRoot, 'scripts/operations/start-mainnet.sh'), 'utf8');
  const port = (name: string): number => Number(new RegExp(`${name}=(\\d+)`).exec(start)![1]);
  const site = readFileSync(join(repoRoot, 'scripts/deployment/nginx/mainnet-site.conf'), 'utf8');
  const upstreams = new Set([...site.matchAll(/proxy_pass http:\/\/127\.0\.0\.1:(\d+);/g)].map(match => Number(match[1])));
  const nodes = [0, 1, 2, 3].map(index => port('NODE_API_PORT_BASE') + index);
  expect([...upstreams].sort()).toEqual([port('API_PORT'), port('XLN_WATCHTOWER_PORT'), ...nodes].sort());
  const listens = [...site.matchAll(/listen (\d+) ssl;/g)].map(match => Number(match[1]));
  expect(listens).toEqual([443, ...[0, 1, 2, 3].map(index => port('DIRECT_PUBLIC_PORT_BASE') + index)]);
  expect(site.match(/proxy_set_header X-Forwarded-For \$proxy_add_x_forwarded_for;/g)).toHaveLength(listens.length);
});
