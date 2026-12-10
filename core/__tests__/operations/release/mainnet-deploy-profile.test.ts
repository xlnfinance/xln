import { expect, test } from 'bun:test';
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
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

test('deploy-platform forwards --mainnet to the remote and gates the local runtime before any Anvil step', () => {
  const deploy = readFileSync(join(repoRoot, 'scripts/deployment/deploy-platform.sh'), 'utf8');
  const remote = deploy.indexOf('--runtime-only"');
  expect(deploy.slice(remote, remote + 420)).toContain('remote_cmd="$remote_cmd --mainnet"');
  const local = deploy.slice(deploy.indexOf('run_local_deploy() {'));
  const gate = local.indexOf('assert-mainnet-profile.ts');
  expect(gate).toBeGreaterThan(0);
  expect(gate).toBeLessThan(local.indexOf('bun install --frozen-lockfile'));
  expect(gate).toBeLessThan(local.indexOf('start_production_anvil'));
  expect(local).toContain('DEPLOY_MAINNET_RUNTIME_TOPOLOGY_NOT_WIRED');
  // The test profile keeps its path: Anvil still starts when --mainnet is absent.
  expect(local).toContain('start_production_anvil anvil scripts/operations/start-anvil.sh');
});

test('the mainnet package command still carries --mainnet and never a reset', () => {
  const pkg = JSON.parse(readFileSync(join(repoRoot, 'package.json'), 'utf8')) as { scripts: Record<string, string> };
  expect(pkg.scripts['deploy:mainnet']).toContain('--mainnet --code-only');
  expect(pkg.scripts['deploy:prod']).not.toContain('--mainnet');
});
