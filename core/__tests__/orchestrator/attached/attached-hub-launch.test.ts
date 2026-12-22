import { expect, test } from 'bun:test';
import { createHash } from 'node:crypto';
import { mkdtempSync, readdirSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { safeStringify } from '../../../protocol/serialization';
import { prepareHubProcess } from '../../../node/orchestrator/process/spawn/hub';

const contracts = { account: '0x' + '11'.repeat(20), depository: '0x' + '22'.repeat(20),
  entityRegistry: '0x' + '33'.repeat(20), clauseEvaluator: '0x' + '44'.repeat(20) };
// A `tokens` key names a reference asset, so each row carries that asset's decimals and its own contract.
const token = (symbol: string, tokenId: number, decimals = 6) =>
  ({ [symbol]: { symbol, tokenId, decimals, address: '0x' + (0x50 + tokenId).toString(16).repeat(20) } });
const base = { status: 'active', blockTimeMs: 1000, entityRegistryDeploymentBlock: 2, explorer: '', currency: 'USD', contracts };
const evm = { ...base, name: 'North', chainId: 1, mode: 'rpc', rpc: 'https://evm.example/rpc?key=fixture-secret',
  tokens: { ...token('USDT', 1), ...token('WETH', 2, 18), ...token('USDC', 3) } };
const native = { ...base, name: 'South', chainId: 728126428, mode: 'tron', rpc: 'https://native.example/jsonrpc',
  tronFullHost: 'https://native.example', tronSolidityHost: 'https://solid.example',
  tokens: token('USDT', 1) };
const text = safeStringify({ version: '1', lastUpdated: '2026-01-01T00:00:00Z',
  defaults: { timeout: 1000, retryAttempts: 1, gasLimit: 100000,
    rebalancePolicyUsd: { r2cRequestSoftLimit: 500, hardLimit: 10000, maxFee: 15 } }, jurisdictions: { eth: evm, trx: native } });
const digest = createHash('sha256').update(text).digest('hex');

test('offline CLI plans exactly the operator pair consumed by every supervised hub launch', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'xln-attached-hub-'));
  const recordPath = join(dir, 'operator.json');
  const guard = join(dir, 'no-services.cjs');
  writeFileSync(recordPath, text);
  writeFileSync(guard, `
    const deny = () => process.exit(92);
    for (const method of ['serve', 'spawn', 'spawnSync', 'connect']) Bun[method] = deny;
    const cp = require('node:child_process');
    for (const method of ['exec', 'execSync', 'execFile', 'execFileSync', 'spawn', 'spawnSync', 'fork']) cp[method] = deny;
    global.fetch = deny; const net = require('node:net');
    net.Server.prototype.listen = deny; net.Socket.prototype.connect = deny;
  `);
  const root = resolve(import.meta.dir, '../../../..');
  const cli = join(root, 'core/node/orchestrator/orchestrator.ts');
  const flags = ['--plan-attached', recordPath, '--record-sha256', digest];
  const seeds = (kind: string) => safeStringify(Object.fromEntries(
    ['H1', 'H2', 'H3', 'MM'].map(name => [name, `fixture-${kind}-seed-for-${name}`.padEnd(40, '.')])));
  const seedEnv = { XLN_MESH_RUNTIME_SEEDS_JSON: seeds('runtime'), XLN_MESH_RADAPTER_AUTH_SEEDS_JSON: seeds('access'),
    XLN_WATCHTOWER_PRIVATE_KEY: '0x' + '5a'.repeat(32), XLN_WATCHTOWER_PORT: '28100' };
  const run = async (args: string[], env: NodeJS.ProcessEnv = seedEnv) => {
    const child = Bun.spawn([process.execPath, '--preload', guard, ...args], {
      cwd: dir, env: { PATH: '', ...env }, stdout: 'pipe', stderr: 'pipe', timeout: 6_000,
    });
    const [code, out, err] = await Promise.all([child.exited, new Response(child.stdout).text(), new Response(child.stderr).text()]);
    return { code, out: out.trim(), err: err.trim() };
  };
  try {
    const preview = await run([cli, ...flags]);
    expect(preview).toMatchObject({ code: 0, err: '' });
    expect(preview.out).not.toContain('fixture-secret');
    const report = JSON.parse(preview.out);
    expect(report.activation).toBe('not_started');
    expect(report.jurisdictionArgvOrigins).toEqual(['--rpc-url', 'https://evm.example', '--rpc2-url', 'https://native.example']);
    const fail = (): never => { throw new Error('SIMULATOR_HELPER_CALLED'); };
    const child = {
      name: 'H1', region: 'g', signerLabel: 'owner', apiPort: 9000, publicPort: 9001, dbPath: dir, deployTokens: true,
    };
    const deps = {
      args: { host: '127.0.0.1', publicWsBaseUrl: 'ws://localhost', rpcUrl: 'http://simulator', rpcUrls: {}, manualDisputeHub: '' },
      relayUrl: 'ws://localhost/relay', attached: { recordPath, recordSha256: digest },
      shardJurisdictionsPath: recordPath, orchestratorOwnerId: 'test', startupTimeoutMs: 1000,
      getHubIdentities: () => [], getMarketMakerIdentities: () => [], buildSecondaryRpcArgs: fail, buildRpcChildEnv: fail,
    };
    const invocation = prepareHubProcess(child, deps, {});
    expect(preview.out).not.toContain('fixture-runtime-seed');
    expect(report.accounts.filter((row: { name: string }) => row.name === 'H2').map((row: { chainId: number }) => row.chainId))
      .toEqual([1, native.chainId]);
    // One market maker per pair of listed assets; a chain with one asset keeps the maker that quotes cross-chain.
    expect(report.accounts.filter((row: { name: string }) => row.name.startsWith('MM')).map((row: { chainId: number }) => row.chainId))
      .toEqual([1, 1, 1, native.chainId]);
    for (const name of ['H2', 'H3']) {
      const sibling = prepareHubProcess({ ...child, name }, deps, {});
      expect(sibling.env).toMatchObject(report.jurisdictionEnv);
      expect(sibling.processArgs).toContain(native.rpc);
    }
    expect(() => prepareHubProcess(child, { ...deps, shardJurisdictionsPath: '/other.json' }, {}))
      .toThrow('ATTACHED_HUB_LAUNCH_CONTEXT_MISMATCH');
    expect(invocation.processArgs.slice(invocation.processArgs.indexOf('--rpc-url'), invocation.processArgs.indexOf('--rpc-url') + 4))
      .toEqual(['--rpc-url', evm.rpc, '--rpc2-url', native.rpc]);
    expect(invocation.processArgs).not.toContain('--deploy-tokens');
    expect(invocation.env).toMatchObject(report.jurisdictionEnv);
    expect(invocation.env).toMatchObject({ XLN_JURISDICTIONS_PATH: recordPath, XLN_JURISDICTIONS_SHA256: digest,
      XLN_ATTACHED_NATIVE_KEY: 'trx', XLN_ATTACHED_NATIVE_CHAIN_ID: String(native.chainId), XLN_AUTO_PROVISION_EXTERNAL_FAUCET: '0' });
    expect(invocation.env.USE_ANVIL).toBeUndefined();
    const meshPath = join(root, 'core/node/orchestrator/mesh/mesh-jurisdictions.ts');
    const select = `import { resolveMeshJurisdictionConfig, resolveSecondaryJurisdictions } from ${safeStringify(meshPath)};
      const primary = resolveMeshJurisdictionConfig(${safeStringify(evm.rpc)});
      console.log(JSON.stringify([primary, ...resolveSecondaryJurisdictions(primary.rpc)].map(j => [j.name, j.chainId])))`;
    const selected = await run(['-e', select], invocation.env);
    expect(selected).toEqual({ code: 0, out: safeStringify([['North', 1], ['South', native.chainId]]), err: '' });
    const wrongChain = await run(['-e', select], { ...invocation.env, XLN_ATTACHED_NATIVE_CHAIN_ID: '2' });
    expect(wrongChain.code).toBe(1);
    expect(wrongChain.err).toContain('ATTACHED_HUB_NATIVE_BINDING_MISMATCH');
    expect(await run([cli, ...flags, '--reset'])).toEqual({ code: 1, out: '', err: 'ATTACHED_PLAN_EXPECTED_RECORD_AND_SHA256' });
    expect(await run([cli, ...flags], { ...seedEnv, USE_ANVIL: 'true' })).toEqual({ code: 1, out: '', err: 'ATTACHED_FORBIDDEN_ENV' });
    expect(await run([cli, ...flags], {})).toEqual({ code: 1, out: '', err: 'ATTACHED_SEED_REQUIRED' });
    expect(await run([cli, ...flags], { ...seedEnv, XLN_WATCHTOWER_PRIVATE_KEY: '' }))
      .toEqual({ code: 1, out: '', err: 'ATTACHED_WATCHTOWER_KEY_REQUIRED' });
    for (const { tronAddress } of [report.watchtower, report.watchtowerRevealWallet]) {
      expect(tronAddress).toMatch(/^T[1-9A-HJ-NP-Za-km-z]{33}$/);
    }
    expect(report.watchtowerRevealWallet.address).not.toBe(report.watchtower.address);
    expect(preview.out).not.toContain('5a'.repeat(32));
    writeFileSync(recordPath, text.replace('https://native.example/jsonrpc', 'https://changed.example/jsonrpc'));
    const drift = await run(['-e', select], invocation.env);
    expect(drift.code).toBe(1);
    expect(drift.err).toContain('ATTACHED_HUB_RECORD_CHANGED_SINCE_PREFLIGHT');
    expect(await run([cli, ...flags])).toEqual({ code: 1, out: '', err: 'ATTACHED_HUB_RECORD_CHANGED_SINCE_PREFLIGHT' });
    expect(readdirSync(dir).sort()).toEqual(['no-services.cjs', 'operator.json']);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
}, 30_000);
