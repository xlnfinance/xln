import { afterAll, describe, expect, test } from 'bun:test';
import { createHash } from 'node:crypto';
import { mkdirSync, mkdtempSync, readdirSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { safeStringify } from '../../../protocol/serialization';
import { enforceFaucetPolicy } from '../../../node/api/server/faucet/policy';
import { parseArgs } from '../../../node/orchestrator/orchestrator-config';
import { requireAttachedSeeds, requireAttachedStateRoot } from '../../../node/orchestrator/j-select/attached-stack';
import { readShardJurisdictions, toPublicJurisdictionsPayload } from '../../../node/orchestrator/j-select/jurisdictions';
import { buildAttachedPlan } from '../../../node/orchestrator/j-select/operator-pair';
import { buildWatchtowerEnv } from '../../../node/orchestrator/process/spawn/watchtower';
import { deriveAnvilDevPrivateKey } from '../../../node/orchestrator/support/anvil-dev-accounts';
import { buildManagedRuntimeChildSecretEnv } from '../../../support/process/child-secrets';

const dir = mkdtempSync(join(tmpdir(), 'xln-attached-stack-'));
afterAll(() => rmSync(dir, { recursive: true, force: true }));

const contracts = { account: '0x' + '11'.repeat(20), depository: '0x' + '22'.repeat(20),
  entityRegistry: '0x' + '33'.repeat(20), clauseEvaluator: '0x' + '44'.repeat(20) };
const base = { status: 'active', blockTimeMs: 1000, entityRegistryDeploymentBlock: 2, explorer: '', currency: 'USD', contracts };
const evm = { ...base, name: 'North', chainId: 1, mode: 'rpc', rpc: 'https://evm.example/rpc?key=fixture-secret' };
const native = { ...base, name: 'South', chainId: 728126428, mode: 'tron', rpc: 'https://native.example/jsonrpc',
  tronFullHost: 'https://native.example', tronSolidityHost: 'https://solid.example' };
const writeRecord = (name: string, primary: object = evm, extra: object = {}) => {
  const recordPath = join(dir, name);
  const text = safeStringify({ version: '1', lastUpdated: '2026-01-01T00:00:00Z',
    defaults: { timeout: 1000, retryAttempts: 1, gasLimit: 100000,
    rebalancePolicyUsd: { r2cRequestSoftLimit: 500, hardLimit: 10000, maxFee: 15 } }, jurisdictions: { eth: primary, trx: native, ...extra } });
  writeFileSync(recordPath, text);
  return { recordPath, recordSha256: createHash('sha256').update(text).digest('hex') };
};
const record = writeRecord('operator.json');
const recordFlags = ['--attached-record', record.recordPath, '--attached-record-sha256', record.recordSha256];

describe('attached mode refuses every way to reset, fund, mint or replace the chains', () => {
  test.each([
    'USE_ANVIL', 'XLN_LOCAL_SIMULATION', 'XLN_EPHEMERAL_TESTNET', 'XLN_USE_PREDEPLOYED_ADDRESSES', 'XLN_PUBLIC_FAUCET',
    'XLN_AUTO_PROVISION_EXTERNAL_FAUCET', 'XLN_CREDIT_OFFICER_TESTNET', 'XLN_MESH_RESET_ALLOWED', 'XLN_MESH_DEFER_INITIAL_RESET',
    'XLN_MESH_PRIMARY_JURISDICTION_ONLY', 'XLN_DISABLE_RUNTIME_RESTORE', 'XLN_MARKET_MAKER_DISABLE_RESTORE',
    'XLN_ALLOW_UNSAFE_RPC_PROXY', 'XLN_HLT_AUTHORITY_EVIDENCE', 'XLN_HLT_NATIVE_H1',
    'JADAPTER_DEV_PRIVATE_KEY', 'ANVIL_MNEMONIC', 'XLN_MESH_ROOT_SEED', 'XLN_MESH_RESET_TOKEN', 'RPC_TRON', 'ANVIL_RPC', 'ANVIL_RPC2', 'ANVIL_RPC8',
  ])('environment %s stops the start', key => {
    expect(() => buildAttachedPlan(record, { [key]: '1' })).toThrow(`ATTACHED_FORBIDDEN_ENV:${key}`);
    expect(buildAttachedPlan(record, { [key]: '' }).env).toMatchObject({ XLN_ATTACHED_PRIMARY_CHAIN_ID: '1', NODE_ENV: 'production' });
  });

  test.each([
    ['--allow-reset'], ['--defer-initial-reset'], ['--custody'], ['--manual-dispute-hub', 'H1'], ['--rpc-url', 'http://127.0.0.1:1'], ['--rpc2-url=http://127.0.0.1:1'],
  ])('flag %s stops the start', (...flag) => {
    expect(() => parseArgs([...recordFlags, ...flag])).toThrow(`ATTACHED_FORBIDDEN_FLAG:${flag[0]!.split('=')[0]}`);
  });

  test('the record alone decides both chains, and its digest is mandatory', () => {
    expect(parseArgs([...recordFlags, '--mm'])).toMatchObject({ attached: record, rpcUrl: evm.rpc, rpc2Url: native.rpc,
      rpcUrls: { 1: evm.rpc, 2: native.rpc }, resetAllowed: false, deferInitialReset: false, custodyEnabled: false, mmEnabled: true });
    expect(() => parseArgs(recordFlags.slice(0, 2))).toThrow('ATTACHED_RECORD_AND_SHA256_REQUIRED');
    expect(() => parseArgs([...recordFlags.slice(0, 3), '0'.repeat(64)])).toThrow('ATTACHED_HUB_RECORD_CHANGED_SINCE_PREFLIGHT');
    for (const chainId of [31337, 31338]) {
      expect(() => buildAttachedPlan(writeRecord(`dev-${chainId}.json`, { ...evm, chainId }), {})).toThrow(`ATTACHED_DEV_CHAIN_FORBIDDEN:${chainId}`);
    }
  });

  test('every signer needs its own secret and a root seed cannot replace one', () => {
    const seeds = (kind: string, omit = '') => safeStringify(Object.fromEntries(['H1', 'H2', 'H3', 'MM']
      .filter(name => name !== omit).map(name => [name, `${kind}-${name}`.padEnd(40, '.')])));
    const env = { XLN_MESH_RUNTIME_SEEDS_JSON: seeds('runtime'), XLN_MESH_RADAPTER_AUTH_SEEDS_JSON: seeds('access') };
    expect(() => requireAttachedSeeds(env)).not.toThrow();
    for (const name of ['H1', 'H2', 'H3', 'MM']) {
      expect(() => requireAttachedSeeds({ ...env, XLN_MESH_RUNTIME_SEEDS_JSON: seeds('runtime', name) }))
        .toThrow(`ATTACHED_SEED_REQUIRED:XLN_MESH_RUNTIME_SEEDS_JSON:${name}`);
    }
    expect(() => requireAttachedSeeds({ ...env, XLN_MESH_RADAPTER_AUTH_SEEDS_JSON: seeds('runtime') }))
      .toThrow('ATTACHED_SEED_REUSED:XLN_MESH_RADAPTER_AUTH_SEEDS_JSON:H1');
    expect(() => requireAttachedSeeds({ ...env, XLN_MESH_RUNTIME_SEEDS_JSON: safeStringify({ H1: 'short' }) }))
      .toThrow('ATTACHED_SEED_REQUIRED');
  });

  test('a missing state root and a testnet state root stop the start', () => {
    const root = join(dir, 'state');
    expect(() => requireAttachedStateRoot(root)).toThrow('ATTACHED_STATE_ROOT_MISSING');
    mkdirSync(root);
    expect(() => requireAttachedStateRoot(root)).not.toThrow();
    writeFileSync(join(root, 'jurisdictions.json'), '{}');
    expect(() => requireAttachedStateRoot(root)).toThrow('ATTACHED_STATE_ROOT_IS_TESTNET');
  });

  test('no caller, operator included, gets a faucet', async () => {
    for (const path of ['erc20', 'gas', 'reserve', 'offchain']) {
      const response = await enforceFaucetPolicy(new Request(`http://127.0.0.1/api/faucet/${path}`, { method: 'POST', body: '{}' }),
        true, { XLN_JURISDICTIONS_SHA256: record.recordSha256, XLN_PUBLIC_FAUCET: '1' });
      expect(response?.status).toBe(403);
      expect(await response?.json()).toMatchObject({ code: 'ATTACHED_FAUCET_FORBIDDEN' });
    }
  });

  test('the real orchestrator exits on a forbidden switch before it opens a port, a process or a store', async () => {
    const root = mkdtempSync(join(dir, 'cli-'));
    const guard = join(dir, 'no-services.cjs');
    writeFileSync(guard, `
      const deny = () => process.exit(92);
      for (const key of ['serve', 'spawn', 'spawnSync', 'connect']) Bun[key] = deny;
      const cp = require('node:child_process');
      for (const key of ['exec', 'execSync', 'execFile', 'execFileSync', 'spawn', 'spawnSync', 'fork']) cp[key] = deny;
      global.fetch = deny; require('node:fs').rmSync = deny;
      const net = require('node:net'); net.Server.prototype.listen = deny; net.Socket.prototype.connect = deny;
    `);
    const cli = resolve(import.meta.dir, '../../../node/orchestrator/orchestrator.ts');
    const start = async (flags: string[], env: NodeJS.ProcessEnv) => {
      const child = Bun.spawn([process.execPath, '--preload', guard, cli, '--db-root', root, ...recordFlags, ...flags],
        { cwd: root, env: { PATH: '', ...env }, stdout: 'pipe', stderr: 'pipe', timeout: 8_000 });
      const [code, stderr] = await Promise.all([child.exited, new Response(child.stderr).text()]);
      return { code, stderr };
    };
    const reset = await start(['--allow-reset'], {});
    expect(reset.code).toBe(1);
    expect(reset.stderr).toContain('ATTACHED_FORBIDDEN_FLAG:--allow-reset');
    const anvil = await start([], { USE_ANVIL: 'true' });
    expect(anvil.code).toBe(1);
    expect(anvil.stderr).toContain('ATTACHED_FORBIDDEN_ENV:USE_ANVIL');
    const seedless = await start([], {});
    expect(seedless.code).toBe(1);
    expect(seedless.stderr).toContain('ATTACHED_SEED_REQUIRED');
    expect(reset.stderr + anvil.stderr + seedless.stderr).not.toContain('fixture-secret');
    expect(readdirSync(root)).toEqual([]);
  }, 30_000);
});

describe('attached watchtower', () => {
  const plan = buildAttachedPlan(record, {});
  const options = { plan, dbRoot: '/state', publicOrigin: 'https://bank.example' };
  const env = { XLN_WATCHTOWER_PRIVATE_KEY: '0x' + '5a'.repeat(32), XLN_WATCHTOWER_PORT: '28100',
    XLN_MESH_RUNTIME_SEEDS_JSON: 'hub-secrets', XLN_ORCHESTRATOR_OPERATOR_TOKEN: 'operator-secret' };

  test('watches exactly the pinned chains with its own key and no hub secret', () => {
    const child = buildWatchtowerEnv(options, env);
    expect(child).toMatchObject({
      XLN_WATCHTOWER_HOST: '127.0.0.1', XLN_WATCHTOWER_PORT: '28100', XLN_WATCHTOWER_DB_PATH: '/state/watchtower',
      XLN_WATCHTOWER_ENABLE_LAST_RESORT: '1', XLN_WATCHTOWER_PRIVATE_KEY: env.XLN_WATCHTOWER_PRIVATE_KEY,
      XLN_WATCHTOWER_ALLOWED_RPC_URLS: `${evm.rpc},${native.rpc},https://bank.example/rpc,https://bank.example/rpc2`,
      XLN_WATCHTOWER_ALLOWED_DEPOSITORIES: `1:${contracts.depository},728126428:${contracts.depository}`,
      XLN_WATCHTOWER_FEE_RPCS: `1=${evm.rpc},728126428=${native.rpc}`,
      XLN_WATCHTOWER_TRON_FULL_HOST: native.tronFullHost, XLN_WATCHTOWER_TRON_SOLIDITY_HOST: native.tronSolidityHost,
    });
    expect(safeStringify(child)).not.toContain('hub-secrets');
    expect(safeStringify(child)).not.toContain('operator-secret');
    expect(buildManagedRuntimeChildSecretEnv(env)['XLN_WATCHTOWER_PRIVATE_KEY']).toBeUndefined();
  });

  test('refuses to run without its own key, with a public development key, or on an implied port', () => {
    expect(() => buildWatchtowerEnv(options, { ...env, XLN_WATCHTOWER_PRIVATE_KEY: '' })).toThrow('ATTACHED_WATCHTOWER_KEY_REQUIRED');
    expect(() => buildWatchtowerEnv(options, { ...env, XLN_WATCHTOWER_PRIVATE_KEY: deriveAnvilDevPrivateKey(3) })).toThrow('ATTACHED_WATCHTOWER_DEV_KEY_FORBIDDEN');
    expect(() => buildWatchtowerEnv(options, { ...env, XLN_WATCHTOWER_PORT: '' })).toThrow('ATTACHED_WATCHTOWER_PORT_REQUIRED');
  });
});

test('the public record names only the two pinned chains and hides the operator RPC endpoints', () => {
  const pinned = writeRecord('extra.json', evm, { old: { ...evm, name: 'Old', chainId: 5, status: 'inactive', rpc: 'https://old.example/?key=other-secret' } });
  const config = { shardJurisdictionsPath: pinned.recordPath, rpc2Url: native.rpc, rpcUrls: { 1: evm.rpc, 2: native.rpc },
    attachExisting: buildAttachedPlan(pinned, {}).attachExisting };
  // The served bytes are the verified ones even if the file changes afterwards.
  writeFileSync(pinned.recordPath, '{}');
  const published = toPublicJurisdictionsPayload(config, readShardJurisdictions(config));
  expect(published).not.toContain('secret');
  const payload = JSON.parse(published);
  expect(payload.ephemeralTestnet).toBe(false);
  expect(Object.entries(payload.jurisdictions).map(([key, entry]) => [key, (entry as { rpc: string }).rpc])).toEqual([['eth', '/rpc'], ['trx', '/rpc2']]);
});
