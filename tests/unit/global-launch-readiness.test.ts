import { afterEach, describe, expect, test } from 'bun:test';
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import {
  CORE_CONTRACTS,
  EIP170_MAX_BYTECODE_BYTES,
  computeDeployedBytecodeBytes,
  runGlobalLaunchReadiness,
  runLiveReadinessChecks,
  runLocalReadinessChecks,
} from '../../tools/launch/readiness-checks.ts';

const REPO_ROOT = resolve(import.meta.dir, '../..');
const DEP_ADDR = '0x1111111111111111111111111111111111111111';
const REG_ADDR = '0x2222222222222222222222222222222222222222';
const USDC_ADDR = '0x3333333333333333333333333333333333333333';
const HUB_ID = '0x0000000000000000000000000000000000000000000000000000000000000002';

const SEC_HEADERS: Record<string, string> = {
  'strict-transport-security': 'max-age=31536000; includeSubDomains',
  'x-content-type-options': 'nosniff',
  'content-security-policy': "default-src 'self'",
  'referrer-policy': 'strict-origin-when-cross-origin',
};

const tempDirs: string[] = [];
const servers: Array<ReturnType<typeof Bun.serve>> = [];

afterEach(() => {
  while (servers.length > 0) servers.pop()?.stop(true);
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop()!;
    rmSync(dir, { recursive: true, force: true });
  }
});

const startFixtureServer = (overrides: {
  health?: unknown;
  jurisdictions?: unknown;
  hubs?: unknown;
  tokens?: unknown;
  uiHeaders?: Record<string, string>;
  topupHeaders?: Record<string, string>;
  watchtowerStatus?: number;
  uiStatus?: number;
  hangHealth?: boolean;
} = {}) => {
  const server = Bun.serve({
    hostname: '127.0.0.1',
    port: 0,
    async fetch(req) {
      const url = new URL(req.url);
      if (url.pathname === '/api/health') {
        if (overrides.hangHealth) {
          await Bun.sleep(5_000);
        }
        return Response.json(overrides.health ?? {
          coreOk: true,
          systemOk: true,
          hubMesh: { ok: true },
          marketMaker: { ok: true },
          custody: { ok: true },
        });
      }
      if (url.pathname === '/api/jurisdictions') {
        return Response.json(overrides.jurisdictions ?? {
          jurisdictions: {
            ethereum: {
              status: 'active',
              chainId: 31337,
              rpc: 'http://127.0.0.1:8545',
              contracts: { depository: DEP_ADDR, entityRegistry: REG_ADDR },
            },
          },
        });
      }
      if (url.pathname === '/api/hubs') {
        return Response.json(overrides.hubs ?? {
          hubs: [
            {
              entityId: HUB_ID,
              online: true,
              metadata: { jurisdiction: { chainId: 31337, depositoryAddress: DEP_ADDR } },
            },
          ],
        });
      }
      if (url.pathname === '/api/tokens') {
        return Response.json(overrides.tokens ?? {
          tokens: [
            { tokenId: 1, symbol: 'USDC', address: USDC_ADDR, decimals: 6 },
          ],
        });
      }
      if (url.pathname === '/ui/') {
        return new Response('<html>ok</html>', {
          status: overrides.uiStatus ?? 200,
          headers: overrides.uiHeaders ?? SEC_HEADERS,
        });
      }
      if (url.pathname === '/topup/') {
        return new Response('<html>topup</html>', {
          status: 200,
          headers: overrides.topupHeaders ?? SEC_HEADERS,
        });
      }
      if (url.pathname === '/health') {
        return new Response('ok', { status: overrides.watchtowerStatus ?? 200 });
      }
      return new Response('not found', { status: 404 });
    },
  });
  servers.push(server);
  return server.url.origin;
};

const createTempRepoFixture = (opts: {
  bytecodeBytes?: number;
  abiDrift?: boolean;
  tamperBoard?: boolean;
  emptyManifest?: boolean;
} = {}): string => {
  const root = mkdtempSync(join(tmpdir(), 'xln-launch-readiness-'));
  tempDirs.push(root);
  const byteCount = opts.bytecodeBytes ?? 1_000;
  const deployedBytecode = `0x${'ab'.repeat(byteCount)}`;
  const abi = [{ type: 'function', name: 'ping', inputs: [], outputs: [] }];
  const feAbi = opts.abiDrift ? [{ type: 'function', name: 'pong', inputs: [], outputs: [] }] : abi;

  for (const name of CORE_CONTRACTS) {
    const solDir = join(root, 'jurisdictions', 'artifacts', 'solidity', `${name}.sol`);
    const feDir = join(root, 'frontend', 'static', 'contracts');
    mkdirSync(solDir, { recursive: true });
    mkdirSync(feDir, { recursive: true });
    writeFileSync(join(solDir, `${name}.json`), JSON.stringify({ abi, deployedBytecode }));
    writeFileSync(join(feDir, `${name}.json`), JSON.stringify({ abi: feAbi, deployedBytecode }));
  }

  const realBoard = JSON.parse(readFileSync(join(REPO_ROOT, 'foundation-release-board.json'), 'utf8')) as Record<string, unknown>;
  if (opts.tamperBoard) realBoard['threshold'] = 99;
  writeFileSync(join(root, 'foundation-release-board.json'), JSON.stringify(realBoard));

  const releasesDir = join(root, 'docs', 'releases');
  mkdirSync(releasesDir, { recursive: true });
  writeFileSync(
    join(releasesDir, 'manifest.json'),
    JSON.stringify({ schemaVersion: 1, latest: '0.1.31', releases: opts.emptyManifest ? [] : [{ version: '0.1.31' }] }),
  );
  return root;
};

describe('computeDeployedBytecodeBytes', () => {
  test('counts hex bytes and normalizes Solidity link placeholders to 20 bytes', () => {
    expect(computeDeployedBytecodeBytes('0x60016002')).toBe(4);
    const placeholder = `__$${'a'.repeat(34)}$__`;
    expect(computeDeployedBytecodeBytes(`0x60${placeholder}00`)).toBe(22);
    expect(() => computeDeployedBytecodeBytes('0x123')).toThrow('INVALID_DEPLOYED_BYTECODE_LENGTH');
  });
});

describe('runLiveReadinessChecks', () => {
  test('all live checks pass against healthy fixture server incl. watchtower', async () => {
    const origin = startFixtureServer();
    const checks = await runLiveReadinessChecks({
      siteUrl: origin,
      topupUrl: `${origin}/topup`,
      watchtowerUrl: origin,
      timeoutMs: 2_000,
    });
    expect(checks.length).toBe(7);
    expect(checks.every(c => c.status === 'pass')).toBe(true);
  });

  test('detects unhealthy coreOk, missing security headers, hub mismatch, empty tokens, HTTP 500, and timeout', async () => {
    const origin = startFixtureServer({
      health: { coreOk: false, systemOk: true, hubMesh: { ok: true }, marketMaker: { ok: true }, custody: { ok: true } },
      hubs: {
        hubs: [{ entityId: HUB_ID, online: true, metadata: { jurisdiction: { chainId: 31337, depositoryAddress: '0x9999999999999999999999999999999999999999' } } }],
      },
      tokens: { tokens: [] },
      uiHeaders: { 'x-content-type-options': 'nosniff' },
      topupHeaders: { 'strict-transport-security': 'max-age=31536000', 'x-content-type-options': 'nosniff', 'referrer-policy': 'no-referrer' },
      watchtowerStatus: 500,
    });
    const checks = await runLiveReadinessChecks({
      siteUrl: origin,
      topupUrl: `${origin}/topup`,
      watchtowerUrl: origin,
      timeoutMs: 2_000,
    });
    const byId = new Map(checks.map(c => [c.id, c.status]));
    expect(byId.get('site-health')).toBe('fail');
    expect(byId.get('site-hubs')).toBe('fail');
    expect(byId.get('site-hub-tokens')).toBe('fail');
    expect(byId.get('site-ui-headers')).toBe('fail');
    expect(byId.get('topup-headers')).toBe('fail');
    expect(byId.get('watchtower-health')).toBe('fail');

    const hangOrigin = startFixtureServer({ hangHealth: true });
    const timeoutChecks = await runLiveReadinessChecks({
      siteUrl: hangOrigin,
      topupUrl: `${hangOrigin}/topup`,
      timeoutMs: 120,
    });
    expect(timeoutChecks.find(c => c.id === 'site-health')?.status).toBe('fail');
  });
});

describe('runLocalReadinessChecks', () => {
  test('passes against the real repository root', () => {
    const checks = runLocalReadinessChecks({ repoRoot: REPO_ROOT });
    expect(checks.length).toBe(4);
    expect(checks.every(c => c.status === 'pass')).toBe(true);
  });

  test('fails on oversized EIP-170 bytecode, ABI drift, tampered board, and empty manifest; warns below 5% headroom', () => {
    const oversized = createTempRepoFixture({
      bytecodeBytes: EIP170_MAX_BYTECODE_BYTES + 1,
      abiDrift: true,
      tamperBoard: true,
      emptyManifest: true,
    });
    const checks = runLocalReadinessChecks({ repoRoot: oversized });
    expect(checks.every(c => c.status === 'fail')).toBe(true);

    const lowHeadroom = createTempRepoFixture({ bytecodeBytes: 23_500 });
    const warnChecks = runLocalReadinessChecks({ repoRoot: lowHeadroom });
    expect(warnChecks.find(c => c.id === 'contract-bytecode-sizes')?.status).toBe('warn');
  });
});

describe('global-launch-readiness CLI', () => {
  test('emits valid JSON with --local-only and rejects invalid flags with exit 2', async () => {
    const proc = Bun.spawn([
      'bun',
      join(REPO_ROOT, 'tools/launch/global-launch-readiness.ts'),
      '--local-only',
      '--json',
      `--repo=${REPO_ROOT}`,
    ], { stdout: 'pipe', stderr: 'pipe' });
    const [stdout, exitCode] = await Promise.all([new Response(proc.stdout).text(), proc.exited]);
    expect(exitCode).toBe(0);
    const report = JSON.parse(stdout) as { ok: boolean; failCount: number; passCount: number };
    expect(report.ok).toBe(true);
    expect(report.failCount).toBe(0);
    expect(report.passCount).toBe(4);

    const bad = Bun.spawn([
      'bun',
      join(REPO_ROOT, 'tools/launch/global-launch-readiness.ts'),
      '--bogus',
    ], { stdout: 'pipe', stderr: 'pipe' });
    expect(await bad.exited).toBe(2);

    const conflict = await runGlobalLaunchReadiness({ local: { repoRoot: REPO_ROOT } });
    expect(conflict.ok).toBe(true);
  });
});
