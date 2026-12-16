import { afterAll, beforeEach, expect, test } from 'bun:test';
import { createHash } from 'node:crypto';
import { chmodSync, mkdirSync, mkdtempSync, readdirSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { safeStringify } from '../../../protocol/serialization';

const script = resolve(import.meta.dir, '../../../../scripts/operations/start-mainnet.sh');
const dir = mkdtempSync(join(tmpdir(), 'xln-start-mainnet-'));
afterAll(() => rmSync(dir, { recursive: true, force: true }));

const SECRETS = ['h1.seed', 'h2.seed', 'h3.seed', 'mm.seed', 'h1.access', 'h2.access', 'h3.access', 'mm.access', 'watchtower.key', 'operator.token'];
const secretValue = (name: string): string => createHash('sha256').update(`fixture ${name}`).digest('hex');
const state = join(dir, 'state');
const secrets = join(dir, 'secrets');
const record = join(dir, 'record.json');
const contracts = { account: '0x' + '11'.repeat(20), depository: '0x' + '22'.repeat(20),
  entityRegistry: '0x' + '33'.repeat(20), clauseEvaluator: '0x' + '44'.repeat(20) };
const base = { status: 'active', blockTimeMs: 1000, entityRegistryDeploymentBlock: 2, explorer: '', currency: 'USD', contracts,
  tokens: { USDT: { symbol: 'USDT', tokenId: 1, decimals: 6, address: '0x' + '55'.repeat(20) } } };
const text = safeStringify({ version: '1', lastUpdated: '2026-01-01T00:00:00Z', defaults: { timeout: 1000, retryAttempts: 1, gasLimit: 100000,
    rebalancePolicyUsd: { r2cRequestSoftLimit: 500, hardLimit: 10000, maxFee: 15 } },
  jurisdictions: { eth: { ...base, name: 'Ethereum', chainId: 1, mode: 'rpc', rpc: 'https://evm.example/rpc' },
    trx: { ...base, name: 'TRON', chainId: 728126428, mode: 'tron', rpc: 'https://native.example/jsonrpc',
      tronFullHost: 'https://native.example', tronSolidityHost: 'https://solid.example' } } });
const digest = createHash('sha256').update(text).digest('hex');

beforeEach(() => {
  for (const path of [state, secrets]) {
    rmSync(path, { recursive: true, force: true });
    mkdirSync(path, { mode: 0o700 });
  }
  for (const name of SECRETS) writeFileSync(join(secrets, name), `${secretValue(name)}\n`, { mode: 0o600 });
  writeFileSync(record, text, { mode: 0o600 });
  chmodSync(record, 0o600);
});

const start = (args: string[], env: NodeJS.ProcessEnv = {}) => {
  const result = Bun.spawnSync({ cmd: ['bash', script, ...args], cwd: dir, stdout: 'pipe', stderr: 'pipe',
    env: { PATH: process.env['PATH'], HOME: dir, XLN_MAINNET_STATE_ROOT: state, XLN_MAINNET_SECRET_DIR: secrets, ...env } });
  return { code: result.exitCode, out: result.stdout.toString(), err: result.stderr.toString() };
};
const plan = ['--plan', record, digest, 'https://bank.example'];

test('the plan reads every secret, names the accounts to fund and changes nothing', () => {
  const result = start(plan);
  expect(result.err).toBe('');
  expect(result.code).toBe(0);
  const report = JSON.parse(result.out);
  expect(report.accounts.filter((row: { name: string }) => /^H[123]$/.test(row.name))).toHaveLength(6);
  expect(new Set(report.accounts.map((row: { signerId: string }) => row.signerId)).size).toBe(report.accounts.length);
  for (const name of SECRETS) expect(result.out).not.toContain(secretValue(name));
  expect(readdirSync(state)).toEqual([]);
  expect(readdirSync(secrets).sort()).toEqual([...SECRETS].sort());
});

test('a missing, shared or malformed secret stops the start and is never created', () => {
  for (const name of SECRETS) {
    const path = join(secrets, name);
    rmSync(path);
    expect(start(plan).err, name).toContain(`MAINNET_PRIVATE_PATH_REQUIRED:${path}`);
    expect(readdirSync(secrets), name).not.toContain(name);
    writeFileSync(path, `${secretValue(name)}\n`, { mode: 0o600 });
    // A restrictive process umask masks group and other bits on creation.
    chmodSync(path, 0o644);
    expect(start(plan).err, name).toContain(`MAINNET_PRIVATE_PATH_REQUIRED:${path}`);
    writeFileSync(path, 'short\n');
    chmodSync(path, 0o600);
    expect(start(plan), name).toMatchObject({ code: 1, out: '' });
    expect(start(plan).err, name).toContain(`MAINNET_SECRET_INVALID:${path}`);
    writeFileSync(path, secretValue(name));
  }
  writeFileSync(join(secrets, 'h2.seed'), secretValue('h1.seed'));
  expect(start(plan)).toMatchObject({ code: 1, err: 'ATTACHED_SEED_REUSED\n' });
}, 60_000);

test('open directories, an open record, changed bytes, a wrong origin and testnet switches stop the start', () => {
  for (const path of [state, secrets]) {
    chmodSync(path, 0o755);
    expect(start(plan).err).toContain(`MAINNET_PRIVATE_PATH_REQUIRED:${path}`);
    chmodSync(path, 0o700);
  }
  rmSync(state, { recursive: true });
  expect(start(plan).err).toContain(`MAINNET_PRIVATE_PATH_REQUIRED:${state}`);
  mkdirSync(state, { mode: 0o700 });
  chmodSync(record, 0o644);
  expect(start(plan).err).toContain(`MAINNET_PRIVATE_PATH_REQUIRED:${record}`);
  chmodSync(record, 0o600);
  expect(start(['--plan', record, '0'.repeat(64), 'https://bank.example']).err).toContain('ATTACHED_HUB_RECORD_CHANGED_SINCE_PREFLIGHT');
  expect(start(['--plan', record, digest, 'http://bank.example']).err).toContain('MAINNET_ORIGIN_INVALID');
  expect(start(['--plan', record, digest]).err).toContain('MAINNET_START_ARGUMENTS_REQUIRED');
  for (const env of [{ USE_ANVIL: 'true' }, { XLN_PUBLIC_FAUCET: '1' }, { XLN_MESH_RESET_ALLOWED: '1' }, { XLN_MESH_ROOT_SEED: 'a'.repeat(64) }]) {
    expect(start([record, digest, 'https://bank.example'], env).err).toContain(`ATTACHED_FORBIDDEN_ENV:${Object.keys(env)[0]}`);
  }
  expect(readdirSync(state)).toEqual([]);
}, 60_000);
