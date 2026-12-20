import { mkdirSync, mkdtempSync, readFileSync, rmSync, utimesSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { expect, test } from 'bun:test';

import {
  assertRustHubBinaryFresh,
  buildRustHubProcessPlan,
  buildRustNodeProcessPlan,
  canonicalHubEngine,
  parseRustHubStatus,
} from '../../../node/orchestrator/process/hub-engine-plan';
import { buildRustHubGenesisConfig, buildRustNodeGenesisConfig } from '../../../node/orchestrator/process/rust-hub-genesis';
import { readPositiveIntegerEnv } from '../../../config/environment';
import { buildPublicDirectWsUrl } from '../../../node/orchestrator/replica-import/runtime-import-manifest';
import { safeStringify } from '../../../protocol/serialization';
import { planNativeHubBootstrapPeers } from '../../../node/orchestrator/process/reset-startup';

test('native two-jurisdiction bootstrap requires primary hub mesh and every MM owner in input order', () => {
  const owner = (name: string, jurisdictionName: string) => ({
    entityId: `${name}:${jurisdictionName}`, signerId: `${name}:${jurisdictionName}:signer`, jurisdictionName,
  });
  const primary = owner('H1', 'Testnet');
  const secondary = owner('H1', 'Tron');
  const hubs = ['H2', 'H3'].map(name => ({ name, owners: [owner(name, 'Tron'), owner(name, 'Testnet')] }));
  const support = [
    ...Array.from({ length: 3 }, (_, index) => ({ name: `MM${index + 1}`, chainId: 31337, ...owner(`MM${index + 1}`, 'Testnet'), depositoryAddress: 'testnet-depository' })),
    ...Array.from({ length: 10 }, (_, index) => ({ name: `MM${index + 1}`, chainId: 31338, ...owner(`MM${index + 1}`, 'Tron'), depositoryAddress: 'tron-depository' })),
  ];
  // Native info is key-ordered: the secondary owner may precede the primary.
  const peers = planNativeHubBootstrapPeers(primary.entityId, [secondary, primary], hubs, support);
  expect(peers).toHaveLength(15);
  expect(peers.map(peer => [peer.entityId, peer.ownerEntityId, peer.ownerSignerId, peer.tokenIds])).toEqual([
    ...Array.from({ length: 10 }, (_, index) => [`MM${index + 1}:Tron`, secondary.entityId, secondary.signerId, [1, 2, 3, 4, 5]]),
    ...['H2', 'H3'].map(name => [`${name}:Testnet`, primary.entityId, primary.signerId, [1, 3, 2]]),
    ...Array.from({ length: 3 }, (_, index) => [`MM${index + 1}:Testnet`, primary.entityId, primary.signerId, [1, 2, 3]]),
  ]);
  expect(peers.filter(peer => peer.isHub).map(peer => peer.name)).toEqual(['H2', 'H3']);
  expect(planNativeHubBootstrapPeers(primary.entityId, [secondary, primary], hubs, [])).toEqual(peers.filter(peer => peer.isHub));
});

test('default and explicit TS selection keep every hub on TypeScript', () => {
  expect(['H1', 'H2', 'H3'].map(name => canonicalHubEngine(name, { XLN_HLT_ENGINE: 'ts' }))).toEqual([
    'typescript',
    'typescript',
    'typescript',
  ]);
  expect(['H1', 'H2', 'H3'].map(name => canonicalHubEngine(name, {}))).toEqual([
    'typescript',
    'typescript',
    'typescript',
  ]);
  expect(canonicalHubEngine('H1', {})).toBe('typescript');
  expect(canonicalHubEngine('H1', {
    XLN_RSCORE_AUTHORITY: '0',
    XLN_RSCORE_SHADOW: '0',
    XLN_HUB_RSCORE_AUTHORITY_H2: '0',
    XLN_RSCORE_AUTHORITY_RECORD: '0',
    XLN_TS_ACCOUNT_WORKERS: '4',
  })).toBe('typescript');
  expect(() => canonicalHubEngine('H1', { XLN_HLT_ENGINE: 'native' })).toThrow('RUNTIME_ACCOUNT_ENGINE_INVALID:native');
  expect(() => canonicalHubEngine('MM')).toThrow('HUB_ENGINE_NAME_INVALID:MM');
});

test('TS-only launch rejects retired engine activation before configuration', () => {
  expect(() => canonicalHubEngine('H1', { XLN_HLT_ENGINE: 'rust' }))
    .toThrow('RUNTIME_ACCOUNT_ENGINE_RETIRED:XLN_HLT_ENGINE:typescript-only');
  for (const key of [
    'XLN_RSCORE_AUTHORITY', 'XLN_RSCORE_SHADOW', 'XLN_RSCORE_AUTHORITY_RECORD',
    'XLN_RSCORE_AUTHORITY_REPLAY', 'XLN_RSCORE_AUTHORITY_IMPORT', 'XLN_RSCORE_ENTITY_AUTHORITY',
    'XLN_HUB_RSCORE_AUTHORITY_H2',
  ]) {
    expect(() => canonicalHubEngine('H1', { [key]: '1' }))
      .toThrow(`RUNTIME_ACCOUNT_ENGINE_RETIRED:${key}:typescript-only`);
  }
});

test('native same-J HLT selects only the isolated local H1, with TS still owning client accounts', () => {
  const env = {
    XLN_HLT_ENGINE: 'ts',
    XLN_HLT_NATIVE_H1: '1',
    XLN_HLT_DURATION_S: '20',
    XLN_HLT_H1_ONLY: '1',
    XLN_HUB_COUNT: '1',
    XLN_MM_CROSS_J: '0',
    XLN_LOCAL_PROD_SMOKE_SWAP_LOAD_SMOKE: '1',
    XLN_LOCAL_PROD_SMOKE_SWAP_LOAD_MODE: 'same',
    XLN_MESH_PRIMARY_JURISDICTION_ONLY: '1',
    XLN_STAND_LOCK_TOKEN: 'held',
  };
  expect(canonicalHubEngine('H1', env)).toBe('rust');
  const probe = { ...env, XLN_HLT_BOUNDED_SAME: 'probe', XLN_HLT_DURATION_S: '2',
    XLN_HLT_USERS: '1200', XLN_HLT_RATE_PER_USER: '10' };
  expect(canonicalHubEngine('H1', probe)).toBe('rust');
  expect(() => canonicalHubEngine('H1', { ...probe, XLN_HLT_BOUNDED_SAME: '1' })).toThrow('STAND_REQUIRED');
  expect(() => canonicalHubEngine('H1', { ...probe, XLN_STAND_LOCK_TOKEN: '' })).toThrow('STAND_REQUIRED');
  expect(() => canonicalHubEngine('H2', probe)).toThrow('STAND_REQUIRED');
  expect(() => canonicalHubEngine('H1', { ...probe, XLN_LOCAL_PROD_SMOKE_SWAP_LOAD_MODE: 'payments' }))
    .toThrow('PROBE_INVALID');
  expect(canonicalHubEngine('H1', { ...env, XLN_LOCAL_PROD_SMOKE_SWAP_LOAD_MODE: 'payments' })).toBe('rust');
  expect(() => canonicalHubEngine('H2', { ...env, XLN_LOCAL_PROD_SMOKE_SWAP_LOAD_MODE: 'payments' })).toThrow('NATIVE_H1_STAND_REQUIRED');
  expect(() => canonicalHubEngine('H1', { ...env, XLN_LOCAL_PROD_SMOKE_SWAP_LOAD_MODE: 'mixed' })).toThrow('NATIVE_H1_STAND_REQUIRED');
  expect(() => canonicalHubEngine('H2', env)).toThrow('NATIVE_H1_STAND_REQUIRED');
  expect(() => canonicalHubEngine('H1', { ...env, XLN_HLT_DURATION_S: '5' })).toThrow('NATIVE_H1_STAND_REQUIRED');
  for (const key of Object.keys(env)) {
    if (key === 'XLN_HLT_NATIVE_H1') continue;
    expect(() => canonicalHubEngine('H1', { ...env, [key]: '' })).toThrow('NATIVE_H1_STAND_REQUIRED');
  }
  expect(() => canonicalHubEngine('H1', { ...env, XLN_RSCORE_AUTHORITY: '1' })).toThrow('RUNTIME_ACCOUNT_ENGINE_RETIRED');
  expect(canonicalHubEngine('H1', { ...env, XLN_HLT_NATIVE_H1: '0' })).toBe('typescript');
});

test('only the exact native same-J smoke admits two TS forwarding hubs beside Rust H1', () => {
  const env = {
    XLN_HLT_ENGINE: 'ts', XLN_HLT_NATIVE_H1: '1', XLN_STAND_LOCK_TOKEN: 'held',
    XLN_LOCAL_PROD_SMOKE_SWAP_LOAD_SMOKE: '1', XLN_LOCAL_PROD_SMOKE_SWAP_LOAD_MODE: 'same',
    XLN_MESH_PRIMARY_JURISDICTION_ONLY: '1', XLN_MM_CROSS_J: '0',
    XLN_HLT_DURATION_S: '5', XLN_HLT_USERS: '1000', XLN_HLT_RATE_PER_USER: '1',
    XLN_HLT_H1_ONLY: '0', XLN_HUB_COUNT: '3',
  };
  expect(['H1', 'H2', 'H3'].map(name => canonicalHubEngine(name, env))).toEqual(['rust', 'typescript', 'typescript']);
  expect(() => canonicalHubEngine('H4', env)).toThrow('NATIVE_H1_STAND_REQUIRED');
  for (const invalid of [
    { XLN_HLT_DURATION_S: '20' }, { XLN_HLT_USERS: '1002' }, { XLN_HLT_RATE_PER_USER: '2' },
    { XLN_HLT_H1_ONLY: '1' }, { XLN_HUB_COUNT: '2' }, { XLN_MM_CROSS_J: '1' },
    { XLN_HLT_H1_ONLY: '1', XLN_HUB_COUNT: '1' }, { XLN_STAND_LOCK_TOKEN: '' },
    { XLN_LOCAL_PROD_SMOKE_SWAP_LOAD_MODE: 'mixed' }, { XLN_MESH_PRIMARY_JURISDICTION_ONLY: '0' },
  ]) {
    for (const name of ['H1', 'H2', 'H3']) {
      expect(() => canonicalHubEngine(name, { ...env, ...invalid })).toThrow('NATIVE_H1_STAND_REQUIRED');
    }
  }
  expect(() => canonicalHubEngine('H2', { ...env, XLN_HUB_RSCORE_AUTHORITY_H2: '1' }))
    .toThrow('RUNTIME_ACCOUNT_ENGINE_RETIRED');
});

test('mesh supervisor dispatches canonical per-hub process kinds', () => {
  const supervisor = ['orchestrator.ts', 'bootstrap/native-h1-bootstrap.ts', 'bootstrap/readiness-waits.ts']
    .map(file => readFileSync(join(import.meta.dir, '../../../node/orchestrator', file), 'utf8'))
    .join('\n');
  const hubSpawner = readFileSync(join(import.meta.dir, '../../../node/orchestrator/process/spawn/hub.ts'), 'utf8');
  const source = `${supervisor}\n${hubSpawner}`;
  expect(supervisor).toContain('const engine = canonicalHubEngine(name)');
  expect(supervisor).toContain('engine,');
  expect(hubSpawner).not.toContain("child.engine === 'rust'");
  expect(hubSpawner).toContain("{ executable: 'bun', processArgs }");
  expect(supervisor).toContain("? 'rscore/target/release/xlnrs'");
  expect(hubSpawner).toContain("stdio: native ? ['pipe', 'pipe', 'pipe'] : ['pipe', 'pipe', 'pipe', 'ipc']");
  expect(hubSpawner).toContain("if (!native) attachManagedChildFatalIpc");
  const spawnEntry = hubSpawner.slice(hubSpawner.indexOf('export const createHubSpawner'));
  expect(spawnEntry.indexOf('canonicalHubEngine(child.name)'))
    .toBeLessThan(spawnEntry.indexOf('await deps.reapStaleHubProcess(child)'));
  expect(spawnEntry).toContain('HUB_ENGINE_SELECTION_MISMATCH:');
  expect(supervisor).toContain('driveH1Bootstrap(h1, shouldStartMarketMaker)');
  expect(supervisor).toContain("if (h1.engine === 'rust') {");
  expect(supervisor).toContain('child.lastInfo?.hubEntities?.some(entity => entity.entityId)');
  expect(supervisor).toContain('/api/control/runtime/entity-inputs');
  expect(supervisor).toContain('/api/account/status');
  expect(source).not.toContain('offlineTsImport');
  expect(source).not.toContain('rust-handoff');
  expect(hubSpawner).not.toContain('buildRustHubInvocation');
});

test('dev validates the TS-only selector before setup without a native build preflight', () => {
  const launcher = readFileSync(join(import.meta.dir, '../../../../scripts/dev/run-dev.ts'), 'utf8');
  const startup = launcher.slice(launcher.indexOf('const runDev ='));
  expect(startup.indexOf('assertTypeScriptAccountExecution()')).toBeGreaterThan(-1);
  expect(startup.indexOf('assertTypeScriptAccountExecution()')).toBeLessThan(startup.indexOf('parseInvocation()'));
  expect(launcher).not.toContain('check-rscore-runtime-freshness.ts');
});

test('live Rust H1 smoke rejects a stale production binary', () => {
  const smoke = readFileSync(
    join(import.meta.dir, '../../../scripts/operations/production/local-prod-smoke.ts'),
    'utf8',
  );
  expect(smoke).toContain("if (process.env['XLN_HLT_ENGINE'] === 'rust')");
  expect(smoke).toContain("assertRustHubBinaryFresh(repoRoot, process.env['XLN_RSCORE_BINARY'])");
});

test('Rust H1 process plan has no TS bootstrap/import/handoff path', () => {
  const root = mkdtempSync(join(tmpdir(), 'xln-rust-h1-plan-'));
  const binary = join(root, 'xlnrs');
  writeFileSync(binary, 'binary');
  try {
    const config = {
      name: 'H1',
      apiHost: '127.0.0.1',
      apiPort: 18090,
      directHost: '127.0.0.1',
      directPort: readPositiveIntegerEnv('XLN_RSCORE_DIRECT_PORT', 8090, { XLN_RSCORE_DIRECT_PORT: '18094' }),
      dbPath: join(root, 'h1'),
      routesFile: join(root, 'routes.json'),
      genesisFile: join(root, 'genesis.json'),
      jurisdictionsPath: join(root, 'jurisdictions.json'),
      runtimeSignerLabel: '1',
      entitySignerLabel: 'h1-hub',
      primaryEntityId: `0x${'11'.repeat(32)}`,
      workers: 8,
      binary,
    };
    const plan = buildRustHubProcessPlan({
      ...config, runtimeSeedFile: join(root, 'seed'), entityKeyFile: join(root, 'entity-key'),
    });
    expect(plan.args).not.toContain('--managed-stdin');
    expect(plan.args).toContain('--runtime-seed-file');
    expect(plan.args).toContain('--entity-encryption-private-key-file');
    const managed = buildRustHubProcessPlan({ ...config, managedStdin: true });
    const local = { ...config, name: 'U1', managedStdin: true } as const;
    const user = buildRustNodeProcessPlan(local);
    expect(user.args[user.args.indexOf('--name') + 1]).toBe('U1');
    expect(user.args).toContain('--managed-stdin');
    expect(() => buildRustHubProcessPlan(local)).toThrow('RUST_HUB_ROLE_INVALID');
    expect(() => buildRustNodeProcessPlan({ ...local, directHost: '0.0.0.0' })).toThrow('RUST_NODE_LOCAL_MANAGED_REQUIRED');
    expect(() => buildRustNodeProcessPlan({ ...local, name: '--api-bind' })).toThrow('RUST_NODE_NAME_INVALID');
    expect(managed.args).toContain('--managed-stdin');
    expect(managed.args).not.toContain('--runtime-seed-file');
    expect(managed.args).not.toContain('--entity-encryption-private-key-file');
    expect(managed.args).not.toContain(join(root, 'seed'));
    expect(managed.args).not.toContain(join(root, 'entity-key'));
    expect(plan.executable).toBe(binary);
    expect(plan.args[plan.args.indexOf('--api-bind') + 1]).toBe('127.0.0.1:18090');
    expect(plan.args[plan.args.indexOf('--bind') + 1]).toBe('127.0.0.1:18094');
    expect(buildPublicDirectWsUrl('wss://xln.finance', 8090)).toBe('wss://xln.finance:8090/ws');
    expect(plan.args).toContain('--jurisdictions');
    expect(plan.args).toContain('--genesis-config');
    expect(plan.args).toContain('--primary-entity-id');
    expect(plan.args).not.toContain('--offline-ts-import');
    expect(plan.args.join(' ')).not.toContain('hub-node.ts');
    expect(plan.args.join(' ')).not.toContain('handoff');
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test('Rust H1 refuses to bind its HTTP and direct listeners to one socket', () => {
  expect(() =>
    buildRustHubProcessPlan({
      name: 'H1',
      apiHost: '127.0.0.1',
      apiPort: 21001,
      directHost: '127.0.0.1',
      directPort: 21001,
      dbPath: '/tmp/h1',
      runtimeSeedFile: '/tmp/seed',
      entityKeyFile: '/tmp/key',
      routesFile: '/tmp/routes',
      genesisFile: '/tmp/genesis',
      jurisdictionsPath: '/tmp/j',
      runtimeSignerLabel: '1',
      entitySignerLabel: 'h1-hub',
      primaryEntityId: `0x${'11'.repeat(32)}`,
      workers: 8,
      binary: process.execPath,
    }),
  ).toThrow('RUST_HUB_LISTENER_COLLISION:127.0.0.1:21001');
});

test('dev freshness detector rejects stale native H1 bytes before the bounded build', () => {
  const root = mkdtempSync(join(tmpdir(), 'xln-rust-h1-fresh-'));
  const source = join(root, 'rscore/crates/runtime/src/lib.rs');
  const binary = join(root, 'rscore/target/release/xlnrs');
  mkdirSync(join(root, 'rscore/crates/runtime/src'), { recursive: true });
  mkdirSync(join(root, 'rscore/target/release'), { recursive: true });
  writeFileSync(source, 'source');
  writeFileSync(binary, 'binary');
  try {
    const now = new Date();
    const older = new Date(now.getTime() - 1_000);
    utimesSync(binary, older, older);
    utimesSync(source, now, now);
    expect(() => assertRustHubBinaryFresh(root)).toThrow('RUST_HUB_BINARY_STALE:');
    utimesSync(binary, now, now);
    expect(assertRustHubBinaryFresh(root)).toBe(binary);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test('Rust stdout readiness is strict and process-owned', () => {
  expect(parseRustHubStatus('noise')).toBeNull();
  expect(
    parseRustHubStatus(
      safeStringify({
        status: 'ready',
        runtimeId: `0x${'11'.repeat(20)}`,
        listen: '127.0.0.1:22001',
        height: 0,
      }),
    ),
  ).toEqual({
    status: 'ready',
    runtimeId: `0x${'11'.repeat(20)}`,
    listen: '127.0.0.1:22001',
    height: 0,
  });
});

test('a malformed Rust status line is rejected without throwing out of the stdout listener', () => {
  expect(parseRustHubStatus('{"status":"ready","height":0}')).toBeNull();
  expect(parseRustHubStatus('{"status":"metrics","height":-1}')).toBeNull();
  expect(parseRustHubStatus('{"status":"metrics","height":"7"}')).toBeNull();
  expect(parseRustHubStatus('{"status":"metrics","height":7}')).toEqual({ status: 'metrics', height: 7 });
});

test.each([
  { primaryJurisdictionOnly: false, nativeTron: false },
  { primaryJurisdictionOnly: true, nativeTron: false },
  { primaryJurisdictionOnly: false, nativeTron: true },
])('Rust H1 genesis preserves owner selection and explicit native receipt policy (%j)', ({ primaryJurisdictionOnly, nativeTron }) => {
  const address = (byte: string): string => `0x${byte.repeat(40)}`;
  const input = {
    name: 'H1',
    runtimeId: address('1'),
    seed: 'native-genesis-test',
    primaryJurisdictionOnly,
    signerLabel: 'h1-hub',
    jurisdictionsJson: safeStringify({
      jurisdictions: {
        arrakis: {
          name: 'Testnet',
          primary: true,
          status: 'active',
          chainId: 31337,
          rpc: '/rpc',
          blockTimeMs: 10_000,
          entityRegistryDeploymentBlock: 3,
          contracts: {
            account: address('3'),
            depository: address('4'),
            entityRegistry: address('5'),
            clauseEvaluator: address('6'),
          },
          tokens: { USDC: { address: address('7'), tokenId: 1, decimals: 6 } },
          tokenRegistry: [
            {
              symbol: 'USDC',
              name: 'USD Coin',
              address: address('7'),
              decimals: 6,
              tokenId: 1,
              tokenType: 0,
              externalTokenId: '0',
            },
          ],
        },
        tron: {
          ...(nativeTron ? { mode: 'tron', tronFullHost: 'http://127.0.0.1:19090', tronSolidityHost: 'http://127.0.0.1:19091' } : {}),
          name: 'Tron',
          primary: false,
          status: 'active',
          chainId: 31338,
          rpc: '/rpc2',
          blockTimeMs: 3_000,
          entityRegistryDeploymentBlock: 3,
          contracts: {
            account: address('3'),
            depository: address('4'),
            entityRegistry: address('5'),
            clauseEvaluator: address('6'),
          },
          tokenRegistry: [
            {
              symbol: 'USDC',
              name: 'USD Coin',
              address: address('7'),
              decimals: 6,
              tokenId: 1,
              tokenType: 0,
              externalTokenId: '0',
            },
          ],
        },
      },
    }),
    rpcUrls: { 1: 'http://127.0.0.1:8545', 2: 'http://127.0.0.1:8546' },
    minFrameDelayMs: 5,
  };
  const genesis = buildRustHubGenesisConfig(input);
  const user = buildRustNodeGenesisConfig({ ...input, name: 'U1', role: 'user' });
  expect(user.machine).toEqual(genesis.machine);
  const refs = [{ asset: 'USDC', tokenId: 1, address: address('7') }];
  expect(user.entities[0]?.entityAuthorityJurisdiction.usdReferenceTokens).toEqual(refs);
  // The native J envelope holds the registry. Price authority belongs to the Entity.
  expect(user.machine.jReplicas[0]?.[1]).not.toHaveProperty('usdReferenceTokens');
  expect(user.entities[1]?.entityAuthorityJurisdiction.usdReferenceTokens).toBeUndefined();
  const bad = input.jurisdictionsJson.replace(address('7'), address('8'));
  expect(() => buildRustHubGenesisConfig({ ...input, jurisdictionsJson: bad })).toThrow('USD_REFERENCE_TOKEN_MISMATCH');
  expect(user.entities).toHaveLength(genesis.entities.length);
  for (const owner of user.entities) {
    expect(owner.entityProfile).toMatchObject({ name: 'U1', isHub: false, entityKind: 'person', sectors: [] });
  }
  expect(() => buildRustNodeGenesisConfig({ ...input, role: 'user' })).toThrow('RUST_NODE_RESERVED_HUB_NAME');
  expect(buildRustNodeGenesisConfig({ ...input, name: 'H2', role: 'hub' }).entities[0]?.entityProfile.isHub).toBe(true);
  expect(genesis.machine.runtimeId).toBe(address('1'));
  expect(genesis.machine.activeJurisdiction).toBe('Testnet');
  expect(genesis.machine.jReplicas).toHaveLength(primaryJurisdictionOnly ? 1 : 2);
  expect(genesis.entities.map(owner => owner.signerLabel)).toEqual(primaryJurisdictionOnly ? ['h1-hub'] : ['h1-hub', 'h1-hub:Tron']);
  expect(genesis).not.toHaveProperty('entityProfile');
  for (const owner of genesis.entities) expect(owner.entityProfile).toMatchObject({ name: 'H1', isHub: true });
  expect(safeStringify(genesis.machine.jReplicas)).toContain('tokenRegistry');
  expect(safeStringify(genesis.machine.jReplicas).includes('tron-rpc-attested')).toBe(nativeTron);
  expect(genesis.entities[0]!.entityProfile).toMatchObject({ name: 'H1', isHub: true });
  expect(safeStringify(genesis)).not.toContain('checkpoint');
  expect(safeStringify(genesis)).not.toContain('import');
});
