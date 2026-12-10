import { expect, test } from 'bun:test';
import { mkdtempSync, readFileSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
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
const ethereum = { chainId: 1, rpc: 'https://eth.example/rpc', status: 'active', contracts: stack('a') };
const tron = { chainId: 728126428, rpc: 'https://tron.example/jsonrpc', status: 'active', contracts: stack('e') };

const runGuard = (jurisdictions: Record<string, unknown>): { code: number; text: string } => {
  const dir = mkdtempSync(join(tmpdir(), 'xln-mainnet-profile-'));
  try {
    const file = join(dir, 'mainnet.json');
    writeFileSync(file, safeStringify({ jurisdictions }));
    const run = Bun.spawnSync({ cmd: ['bun', GUARD, file], cwd: repoRoot, stdout: 'pipe', stderr: 'pipe' });
    return { code: run.exitCode, text: `${run.stdout.toString()}${run.stderr.toString()}` };
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
};

test('a real-funds EVM + native TRON record is accepted without any chain access', () => {
  const result = runGuard({ 'ethereum-mainnet': ethereum, 'tron-mainnet': tron });
  expect(result.code, result.text).toBe(0);
  expect(result.text).toContain('MAINNET_PROFILE_OK active=ethereum-mainnet+tron-mainnet');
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
    writeFileSync(valid, safeStringify({ jurisdictions: { ethereum, tron } }));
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
    const remote = ['--remote', 'unused.invalid', '--push'];
    const profiles = [
      [join(dir, 'absent.json'), 'ENOENT'],
      [join(repoRoot, 'jurisdictions/deployments/testnet.json'), 'DEPLOY_MAINNET_PROFILE_INVALID'],
      [valid, 'DEPLOY_MAINNET_RUNTIME_TOPOLOGY_NOT_WIRED'],
    ] as const;
    for (const [profile, error] of profiles) {
      for (const mode of [[], ['--frontend', '--code-only'], ['--runtime-only'], ['--frontend-only'], ['--rpc-proxy-only']]) {
        for (const target of [remote, []]) {
          const args = ['--mainnet', ...target, ...mode];
          const result = run(args, profile);
          expect(result.exitCode, args.join(' ')).toBe(1);
          expect(result.stderr.toString(), args.join(' ')).toContain(error);
          expect(readFileSync(calls, 'utf8'), args.join(' ')).toBe('');
        }
      }
    }
    const envMainnet = run([...remote, '--frontend-only'], valid, '1');
    expect(envMainnet.exitCode).toBe(1);
    expect(envMainnet.stderr.toString()).toContain('DEPLOY_MAINNET_RUNTIME_TOPOLOGY_NOT_WIRED');
    expect(readFileSync(calls, 'utf8')).toBe('');

    // An ordinary testnet runtime still reaches dependency installation, intercepted here.
    expect(run(['--runtime-only'], valid).exitCode).toBe(97);
    expect(readFileSync(calls, 'utf8')).toBe('bun:install\n');
    writeFileSync(calls, '');
    expect(run([...remote, '--production', '--frontend-only'], valid).exitCode).toBe(97);
    expect(readFileSync(calls, 'utf8')).toContain('tools/release-snapshot/assert-clean.ts');
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('the mainnet package command still carries --mainnet and never a reset', () => {
  const pkg = JSON.parse(readFileSync(join(repoRoot, 'package.json'), 'utf8')) as { scripts: Record<string, string> };
  expect(pkg.scripts['deploy:mainnet']).toContain('--mainnet --code-only');
  expect(pkg.scripts['deploy:prod']).not.toContain('--mainnet');
});
